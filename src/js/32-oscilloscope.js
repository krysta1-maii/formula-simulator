/* =========================================================================
   32-oscilloscope.js — native Canvas 2D time-domain oscilloscope, A/B ghost
   overlay, maneuver summary metrics (CPLV/bottoming/lift) & kinematics plot
   ========================================================================= */

const OSC_CAPACITY = 600; // 6.0 s at 100 Hz
const OSC_DT = 0.01;      // 100 Hz sampling period

const OSC_CHANNEL_DEFS = {
  attitude: {
    id: 'attitude',
    label: '姿态车高',
    zeroLine: 0,
    unit: 'mm / °×10',
    series: [
      { key: 'rhF', label: 'RH-F', unit: 'mm', color: '#45d9c8', get: (s) => s.rhF },
      { key: 'rhR', label: 'RH-R', unit: 'mm', color: '#ddb573', get: (s) => s.rhR },
      { key: 'pitch', label: 'θ×10', unit: '°', rawUnit: '°', scale: 10, color: '#ff6738', get: (s) => s.pitchDeg * 10, raw: (s) => s.pitchDeg },
      { key: 'roll', label: 'φ×10', unit: '°', rawUnit: '°', scale: 10, color: '#6eb2ff', get: (s) => s.rollDeg * 10, raw: (s) => s.rollDeg }
    ]
  },
  loads: {
    id: 'loads',
    label: '四角轮载',
    zeroLine: 0,
    unit: 'N',
    series: [
      { key: 'fl', label: 'FL', color: '#45d9c8', get: (s, u) => (u === 'kg' ? s.loads[0] / GRAVITY : s.loads[0]) },
      { key: 'fr', label: 'FR', color: '#6eb2ff', get: (s, u) => (u === 'kg' ? s.loads[1] / GRAVITY : s.loads[1]) },
      { key: 'rl', label: 'RL', color: '#ff865d', get: (s, u) => (u === 'kg' ? s.loads[2] / GRAVITY : s.loads[2]) },
      { key: 'rr', label: 'RR', color: '#ddb573', get: (s, u) => (u === 'kg' ? s.loads[3] / GRAVITY : s.loads[3]) }
    ]
  },
  forces: {
    id: 'forces',
    label: '力元分解',
    zeroLine: 0,
    unit: 'N',
    series: [
      { key: 'spring', label: 'ΔFs(FL)', color: '#45d9c8', get: (s, u, base) => { const v = s.springF[0] - (base ? base.spring0 : 0); return u === 'kg' ? v / GRAVITY : v; } },
      { key: 'damper', label: 'Fd(FL)', color: '#6eb2ff', get: (s, u) => (u === 'kg' ? s.damperF[0] / GRAVITY : s.damperF[0]) },
      { key: 'arb', label: 'Farb(FL)', color: '#ddb573', get: (s, u) => (u === 'kg' ? s.arbF[0] / GRAVITY : s.arbF[0]) },
      { key: 'bump', label: 'Fbump(FL)', color: '#ff7474', get: (s, u) => (u === 'kg' ? s.bumpF[0] / GRAVITY : s.bumpF[0]) }
    ]
  },
  road: {
    id: 'road',
    label: '路面行程',
    zeroLine: 0,
    unit: 'mm',
    series: [
      { key: 'uFL', label: 'u-FL', color: '#ddb573', get: (s) => s.roadMm[0] },
      { key: 'uRL', label: 'u-RL', color: '#ff865d', get: (s) => s.roadMm[2] },
      { key: 'trFL', label: 'δ-FL', color: '#45d9c8', get: (s) => s.travelMm[0] },
      { key: 'gapFL', label: '余量', color: '#5ee2a0', get: (s) => s.remGapMm[0] }
    ]
  },
  wheelSpeed: {
    id: 'wheelSpeed',
    label: '车速轮速',
    zeroLine: 0,
    unit: 'km/h',
    series: [
      { key: 'vCar', label: '车速', color: '#e9edf2', get: (s) => (Number.isFinite(s.speedKph) ? s.speedKph : 0) },
      { key: 'wFL', label: 'FL', color: '#45d9c8', get: (s) => (s.wheelKph ? s.wheelKph[0] : 0) },
      { key: 'wFR', label: 'FR', color: '#6eb2ff', get: (s) => (s.wheelKph ? s.wheelKph[1] : 0) },
      { key: 'wRL', label: 'RL', color: '#ff865d', get: (s) => (s.wheelKph ? s.wheelKph[2] : 0) },
      { key: 'wRR', label: 'RR', color: '#ddb573', get: (s) => (s.wheelKph ? s.wheelKph[3] : 0) }
    ]
  }
};

const OSC = {
  channel: 'attitude',
  samples: [],
  sampleHead: 0,
  run: null,
  baselineA: null,
  lastSummary: null,
  summaryDirty: false,
  hoverIndex: -1,
  hoverX: null,
  replayIndex: -1,
  dragging: false,
  onScrub: null,
  onScrubClear: null,
  cursorPinned: false,
  cursorKeyboard: false,
  generation: 0,
  canvas: null,
  ctx: null,
  lastDrawAt: 0,
  dirty: true
};

// True 3.0 s fading G-G comet trail history per corner (stored in normalized force space + sim time).
const FRICTION_TRAIL_WINDOW_S = 3.0;
const FRICTION_TRAIL_MAX = 120;
const FRICTION_TRAILS = [[], [], [], []];
let FRICTION_TRAIL_LAST_T = -1;

function resetFrictionTrails() {
  for (let i = 0; i < 4; i += 1) FRICTION_TRAILS[i].length = 0;
  FRICTION_TRAIL_LAST_T = -1;
}

function oscRingCount() {
  return Math.max(0, OSC.samples.length - OSC.sampleHead);
}

function oscLiveSamples() {
  if (OSC.sampleHead > 0) {
    OSC.samples = OSC.samples.slice(OSC.sampleHead);
    OSC.sampleHead = 0;
  }
  return OSC.samples;
}

function oscSetupTag() {
  return `${state.tireCompound || 'C3'} · BB ${Math.round(state.brakeBias || 56)}% · k ${Math.round(state.wheelRateF)}/${Math.round(state.wheelRateR)} · ARB ${Math.round(state.arbFront)}/${Math.round(state.arbRear)}`;
}

const OSC_CURSOR_HINT = '点击、触摸或拖动波形定格3D姿态，或聚焦后左右方向键逐帧查看；Home / End 跳首尾';

function oscResetBuffer() {
  OSC.samples = [];
  OSC.sampleHead = 0;
  OSC.run = null;
  OSC.lastSummary = null;
  OSC.summaryDirty = false;
  OSC.hoverIndex = -1;
  OSC.hoverX = null;
  OSC.replayIndex = -1;
  OSC.dragging = false;
  OSC.cursorPinned = false;
  OSC.cursorKeyboard = false;
  OSC.yRange = null;
  OSC.dirty = true;
  const readout = document.getElementById('oscHoverReadout');
  if (readout) readout.textContent = OSC_CURSOR_HINT;
  if (OSC.canvas) {
    OSC.canvas.setAttribute('aria-valuenow', '0');
    OSC.canvas.setAttribute('aria-valuetext', OSC_CURSOR_HINT);
  }
  resetFrictionTrails();
}

function oscResetExperiment() {
  OSC.generation += 1;
  oscResetBuffer();
  return OSC.generation;
}

/**
 * Invalidate incompatible live/run replay series after physics parameter edits
 * while preserving any pinned A/B baseline (`OSC.baselineA`).
 */
function oscInvalidateReplaySeries() {
  OSC.samples = [];
  OSC.sampleHead = 0;
  OSC.run = null;
  OSC.lastSummary = null;
  OSC.summaryDirty = false;
  OSC.hoverIndex = -1;
  OSC.hoverX = null;
  OSC.replayIndex = -1;
  OSC.dragging = false;
  OSC.cursorPinned = false;
  OSC.cursorKeyboard = false;
  OSC.yRange = null;
  OSC.dirty = true;
  const readout = document.getElementById('oscHoverReadout');
  if (readout) readout.textContent = OSC_CURSOR_HINT;
  if (OSC.canvas) {
    OSC.canvas.setAttribute('aria-valuenow', '0');
    OSC.canvas.setAttribute('aria-valuetext', OSC_CURSOR_HINT);
  }
}

function oscCreateSampleSink() {
  const generation = OSC.generation;
  return (sample) => oscRecordSample(sample, generation);
}

function oscBindSimulation(sim) {
  if (!sim) return null;
  sim.onSample = oscCreateSampleSink();
  return sim.onSample;
}

function oscEndRun() {
  if (!OSC.run) return null;
  OSC.run.active = false;
  OSC.lastSummary = oscComputeSummary(OSC.run.samples, OSC.run);
  OSC.summaryDirty = false;
  OSC.dirty = true;
  return OSC.lastSummary;
}

function oscEnsureSummary() {
  if (!OSC.summaryDirty) return OSC.lastSummary;
  OSC.summaryDirty = false;
  if (OSC.run) {
    OSC.lastSummary = OSC.run.samples.length ? oscComputeSummary(OSC.run.samples, OSC.run) : null;
  } else {
    const live = oscLiveSamples();
    OSC.lastSummary = live.length >= 2 ? oscComputeSummary(live, null) : null;
  }
  return OSC.lastSummary;
}

function oscBeginRun(kind, startTime, meta = {}) {
  const duration = Number.isFinite(meta.duration) ? meta.duration : 2.0;
  const tailDuration = Number.isFinite(meta.tailDuration) ? meta.tailDuration : 0.8;
  OSC.generation += 1;
  OSC.samples = [];
  OSC.sampleHead = 0;
  OSC.run = {
    kind: kind || 'manual',
    label: meta.label || kind || '工况',
    startTime: Number.isFinite(startTime) ? startTime : 0,
    duration,
    captureUntil: (Number.isFinite(startTime) ? startTime : 0) + duration + tailDuration,
    active: true,
    generation: OSC.generation,
    samples: [],
    setupTag: oscSetupTag()
  };
  OSC.lastSummary = null;
  OSC.summaryDirty = false;
  OSC.hoverIndex = -1;
  OSC.hoverX = null;
  OSC.replayIndex = -1;
  OSC.dragging = false;
  OSC.cursorPinned = false;
  OSC.cursorKeyboard = false;
  OSC.yRange = null;
  if (typeof SIM !== 'undefined' && SIM) oscBindSimulation(SIM);
  OSC.dirty = true;
}

function oscRecordSample(sample, generation = OSC.generation) {
  if (!sample || !Number.isFinite(sample.t) || generation !== OSC.generation) return false;
  if (OSC.run && generation === OSC.run.generation && sample.t + 1e-9 < OSC.run.startTime) return false;
  OSC.samples.push(sample);
  if (OSC.samples.length - OSC.sampleHead > OSC_CAPACITY) {
    OSC.sampleHead += 1;
    if (OSC.sampleHead >= OSC_CAPACITY) {
      OSC.samples = OSC.samples.slice(OSC.sampleHead);
      OSC.sampleHead = 0;
    }
  }
  if (OSC.run && OSC.run.active) {
    if (sample.t <= OSC.run.captureUntil && OSC.run.samples.length < OSC_CAPACITY) {
      const relSample = Object.assign({}, sample, {
        tRel: sample.t - OSC.run.startTime
      });
      OSC.run.samples.push(relSample);
      OSC.summaryDirty = true;
    } else {
      oscEndRun();
    }
  } else if (!OSC.run && oscRingCount() >= 2) {
    OSC.summaryDirty = true;
  }
  OSC.dirty = true;
  return true;
}

function oscComputeSummary(samples, runMeta) {
  const n = samples ? samples.length : 0;
  if (!n) return null;
  const meanLoads = [0, 0, 0, 0];
  let minGapMm = Infinity;
  let minRideHeightMm = Infinity;
  let bottomCount = 0;
  let liftCount = 0;
  const first = samples[0];
  const heave0 = first.heaveMm;
  const pitch0 = first.pitchDeg;
  const roll0 = first.rollDeg;
  let peakHeaveMm = 0;
  let peakPitchDeg = 0;
  let peakRollDeg = 0;
  let maxBumpN = 0;
  let peakDecelG = 0;
  let peakAccelG = 0;
  let peakLatG = 0;
  let peakSpeedKph = 0;
  let firstLockup = null;
  let brakeStartIdx = -1;
  let brakeDistM = 0;
  let maxYawRateDeg = 0;
  let steerStartT = null;
  let understeerSum = 0;
  let understeerCount = 0;

  for (let i = 0; i < n; i += 1) {
    const s = samples[i];
    for (let c = 0; c < 4; c += 1) {
      meanLoads[c] += s.loads[c];
      if (s.remGapMm[c] < minGapMm) minGapMm = s.remGapMm[c];
      if (s.bumpF[c] > maxBumpN) maxBumpN = s.bumpF[c];
    }
    const minRh = Math.min(s.rhF, s.rhR);
    if (minRh < minRideHeightMm) minRideHeightMm = minRh;
    if (s.bottomed) bottomCount += 1;
    if (s.lifted) liftCount += 1;
    peakHeaveMm = Math.max(peakHeaveMm, Math.abs(s.heaveMm - heave0));
    peakPitchDeg = Math.max(peakPitchDeg, Math.abs(s.pitchDeg - pitch0));
    peakRollDeg = Math.max(peakRollDeg, Math.abs(s.rollDeg - roll0));

    const spd = Number.isFinite(s.speedKph) ? s.speedKph : 0;
    const axG = Number.isFinite(s.accelLongG) ? s.accelLongG : 0;
    const ayG = Number.isFinite(s.accelLatG) ? s.accelLatG : 0;
    const yr = Number.isFinite(s.yawRateDeg) ? Math.abs(s.yawRateDeg) : 0;
    const tRel = Number.isFinite(s.tRel) ? s.tRel : i * OSC_DT;
    if (spd > peakSpeedKph) peakSpeedKph = spd;
    if (-axG > peakDecelG) peakDecelG = -axG;
    if (axG > peakAccelG) peakAccelG = axG;
    if (Math.abs(ayG) > peakLatG) peakLatG = Math.abs(ayG);
    if (yr > maxYawRateDeg) maxYawRateDeg = yr;
    if (!firstLockup && s.lockWheel) {
      firstLockup = { wheel: s.lockWheel, speedKph: spd, tRel };
    }
    if (brakeStartIdx < 0 && axG < -0.25 && spd > 5) brakeStartIdx = i;
    if (brakeStartIdx >= 0 && i > brakeStartIdx && spd > 0.5) {
      const prev = samples[i - 1];
      if (Number.isFinite(s.posX) && Number.isFinite(prev.posX)) {
        brakeDistM += Math.hypot(s.posX - prev.posX, s.posZ - prev.posZ);
      } else {
        brakeDistM += (spd / 3.6) * OSC_DT;
      }
    }
    if (steerStartT == null && Number.isFinite(s.steerDeg) && Math.abs(s.steerDeg) > 0.5) {
      steerStartT = tRel;
    }
    if (Math.abs(ayG) > 0.35 && Number.isFinite(s.understeerDeg)) {
      understeerSum += s.understeerDeg;
      understeerCount += 1;
    }
  }
  for (let c = 0; c < 4; c += 1) meanLoads[c] /= n;

  // Yaw response delay (ms): time from steer onset to 50% of peak yaw rate.
  let yawDelayMs = 0;
  if (steerStartT != null && maxYawRateDeg > 5) {
    const targetYr = maxYawRateDeg * 0.5;
    for (let i = 0; i < n; i += 1) {
      const s = samples[i];
      const tRel = Number.isFinite(s.tRel) ? s.tRel : i * OSC_DT;
      if (tRel >= steerStartT && Math.abs(s.yawRateDeg || 0) >= targetYr) {
        yawDelayMs = Math.max(0, (tRel - steerStartT) * 1000);
        break;
      }
    }
  }
  const steadyUndersteerDeg = understeerCount > 0 ? understeerSum / understeerCount : 0;
  const presetMeta = runMeta && typeof EXCITATION_PRESETS !== 'undefined' ? EXCITATION_PRESETS[runMeta.kind] : null;
  const isManeuver = Boolean(presetMeta && presetMeta.category === 'maneuver');

  let varSum = 0;
  for (let i = 0; i < n; i += 1) {
    const s = samples[i];
    for (let c = 0; c < 4; c += 1) {
      const diff = s.loads[c] - meanLoads[c];
      varSum += diff * diff;
    }
  }
  const cplvN = Math.sqrt(varSum / (4 * n));

  // Estimate settling time after excitation end (time until heave & roll stay within 10% of peak).
  let settleS = 0;
  if (runMeta && Number.isFinite(runMeta.duration)) {
    const endT = runMeta.duration;
    const tolH = Math.max(0.25, peakHeaveMm * 0.1);
    const tolR = Math.max(0.03, peakRollDeg * 0.1);
    let lastExceedT = endT;
    for (let i = 0; i < n; i += 1) {
      const s = samples[i];
      const tRel = Number.isFinite(s.tRel) ? s.tRel : i * OSC_DT;
      if (tRel < endT) continue;
      if (Math.abs(s.heaveMm - heave0) > tolH || Math.abs(s.rollDeg - roll0) > tolR) {
        lastExceedT = tRel;
      }
    }
    settleS = Math.max(0, lastExceedT - endT);
  }

  return {
    samples: n,
    kind: runMeta ? runMeta.kind : 'live',
    label: runMeta ? runMeta.label : '实时窗口',
    isManeuver,
    setupTag: runMeta ? runMeta.setupTag : oscSetupTag(),
    cplvN,
    minGapMm: Number.isFinite(minGapMm) ? minGapMm : 50,
    minRideHeightMm: Number.isFinite(minRideHeightMm) ? minRideHeightMm : 30,
    bottomMs: bottomCount * OSC_DT * 1000,
    liftMs: liftCount * OSC_DT * 1000,
    peakHeaveMm,
    peakPitchDeg,
    peakRollDeg,
    maxBumpN,
    settleS,
    brakeDistM,
    peakDecelG,
    peakAccelG,
    peakLatG,
    peakSpeedKph,
    firstLockup,
    yawDelayMs,
    steadyUndersteerDeg
  };
}

function oscUseRunSamples() {
  if (!OSC.run) return false;
  if (OSC.run.active) return true;
  const live = oscLiveSamples();
  const runSamples = OSC.run.samples;
  if (!live.length) return true;
  if (!runSamples.length) return false;
  const runLastT = runSamples[runSamples.length - 1].t;
  const liveLastT = live[live.length - 1].t;
  return liveLastT <= runLastT + OSC_DT * 0.5;
}

function oscActiveSeriesSamples() {
  if (oscUseRunSamples()) return OSC.run.samples;
  return oscLiveSamples();
}

function oscPinBaselineA() {
  const useRunMeta = oscUseRunSamples();
  const src = oscActiveSeriesSamples();
  if (!src || !src.length) return false;
  const cloned = src.map((s, idx) => ({
    t: s.t,
    tRel: Number.isFinite(s.tRel) ? s.tRel : idx * OSC_DT,
    heaveMm: s.heaveMm,
    pitchDeg: s.pitchDeg,
    rollDeg: s.rollDeg,
    rhF: s.rhF,
    rhR: s.rhR,
    loads: s.loads.slice(),
    roadMm: s.roadMm.slice(),
    travelMm: s.travelMm.slice(),
    remGapMm: s.remGapMm.slice(),
    springF: s.springF.slice(),
    damperF: s.damperF.slice(),
    arbF: s.arbF.slice(),
    bumpF: s.bumpF.slice(),
    speedKph: Number.isFinite(s.speedKph) ? s.speedKph : 0,
    wheelKph: s.wheelKph ? s.wheelKph.slice() : [0, 0, 0, 0],
    accelLongG: Number.isFinite(s.accelLongG) ? s.accelLongG : 0,
    accelLatG: Number.isFinite(s.accelLatG) ? s.accelLatG : 0,
    yawRateDeg: Number.isFinite(s.yawRateDeg) ? s.yawRateDeg : 0,
    understeerDeg: Number.isFinite(s.understeerDeg) ? s.understeerDeg : 0,
    lockWheel: s.lockWheel || null,
    steerDeg: Number.isFinite(s.steerDeg) ? s.steerDeg : 0,
    posX: Number.isFinite(s.posX) ? s.posX : 0,
    posZ: Number.isFinite(s.posZ) ? s.posZ : 0,
    lifted: s.lifted,
    bottomed: s.bottomed
  }));
  const meta = (useRunMeta && OSC.run) ? OSC.run : { kind: 'live', label: '基准 A', duration: cloned.length * OSC_DT, setupTag: oscSetupTag() };
  OSC.baselineA = {
    kind: meta.kind,
    label: meta.label,
    setupTag: meta.setupTag || oscSetupTag(),
    samples: cloned,
    summary: oscComputeSummary(cloned, meta)
  };
  OSC.yRange = null;
  OSC.dirty = true;
  oscDraw(true);
  oscRenderSummaryDOM();
  return true;
}

function oscClearBaselineA() {
  OSC.baselineA = null;
  OSC.yRange = null;
  OSC.dirty = true;
  oscDraw(true);
  oscRenderSummaryDOM();
  return oscGetState();
}

function oscSetChannel(group) {
  if (!OSC_CHANNEL_DEFS[group]) return oscGetState();
  OSC.channel = group;
  OSC.yRange = null;
  OSC.dirty = true;
  oscDraw(true);
  return oscGetState();
}

function oscGetState() {
  const activeSamples = oscActiveSeriesSamples();
  const summary = oscEnsureSummary() || (activeSamples.length ? oscComputeSummary(activeSamples, OSC.run) : null);
  return {
    channel: OSC.channel,
    samplesCount: activeSamples.length,
    ringCount: oscRingCount(),
    hasBaselineA: Boolean(OSC.baselineA),
    runKind: OSC.run ? OSC.run.kind : null,
    runActive: Boolean(OSC.run && OSC.run.active),
    generation: OSC.generation,
    runGeneration: OSC.run ? OSC.run.generation : null,
    runSampleCount: OSC.run ? OSC.run.samples.length : 0,
    cursorIndex: OSC.hoverIndex,
    replayIndex: OSC.replayIndex,
    cursorPinned: OSC.cursorPinned,
    cursorKeyboard: OSC.cursorKeyboard,
    summary: summary ? Object.assign({}, summary) : null,
    baselineA: OSC.baselineA && OSC.baselineA.summary ? Object.assign({}, OSC.baselineA.summary) : null
  };
}

function oscEnsureCanvas() {
  const canvas = document.getElementById('oscCanvas');
  if (!canvas) return null;
  OSC.canvas = canvas;
  OSC.ctx = canvas.getContext('2d');
  return canvas;
}

function oscDraw(force = false) {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (!force && !OSC.dirty) return;
  if (!force && now - OSC.lastDrawAt < 45) return;
  const canvas = OSC.canvas || oscEnsureCanvas();
  if (!canvas || !OSC.ctx) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) {
    return;
  }
  const cssW = Math.max(160, Math.round(rect.width));
  const cssH = Math.max(100, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = OSC.ctx;
  ctx.save();
  ctx.scale(dpr, dpr);

  // Background
  ctx.fillStyle = '#070c12';
  ctx.fillRect(0, 0, cssW, cssH);

  const def = OSC_CHANNEL_DEFS[OSC.channel] || OSC_CHANNEL_DEFS.attitude;
  const units = state.units === 'kg' ? 'kg' : 'N';
  const samplesB = oscActiveSeriesSamples();
  const samplesA = OSC.baselineA ? OSC.baselineA.samples : null;
  const baseB = samplesB.length ? { spring0: samplesB[0].springF[0] } : null;
  const baseA = samplesA && samplesA.length ? { spring0: samplesA[0].springF[0] } : null;

  const padL = 38;
  const padR = 8;
  const padT = 18;
  const padB = 18;
  const plotW = Math.max(20, cssW - padL - padR);
  const plotH = Math.max(20, cssH - padT - padB);

  // Determine vertical scale across both A and B using an exact full-sample scan
  // (no subsampling step-phase jitter) with monotonic envelope hold during runs.
  let vMin = Infinity;
  let vMax = -Infinity;
  const scanSeries = (list, baseRef) => {
    if (!list || !list.length) return;
    for (let i = 0; i < list.length; i += 1) {
      const s = list[i];
      for (let k = 0; k < def.series.length; k += 1) {
        const val = def.series[k].get(s, units, baseRef);
        if (Number.isFinite(val)) {
          if (val < vMin) vMin = val;
          if (val > vMax) vMax = val;
        }
      }
    }
  };
  scanSeries(samplesB, baseB);
  scanSeries(samplesA, baseA);
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
    vMin = -10;
    vMax = 50;
  }
  if (def.zeroLine != null) {
    vMin = Math.min(vMin, def.zeroLine);
    vMax = Math.max(vMax, def.zeroLine);
  }
  const activeRun = Boolean(OSC.run && OSC.run.active);
  if (activeRun && OSC.yRange && OSC.yRange.channel === def.id && OSC.yRange.units === units) {
    vMin = Math.min(vMin, OSC.yRange.min);
    vMax = Math.max(vMax, OSC.yRange.max);
    OSC.yRange.min = vMin;
    OSC.yRange.max = vMax;
  } else if (activeRun) {
    OSC.yRange = { channel: def.id, units, min: vMin, max: vMax };
  } else {
    OSC.yRange = null;
  }
  const span = Math.max(vMax - vMin, (def.id === 'loads' || def.id === 'forces') ? (units === 'kg' ? 50 : 500) : 10);
  vMin -= span * 0.1;
  vMax += span * 0.12;
  const yOf = (val) => padT + plotH - ((val - vMin) / (vMax - vMin)) * plotH;

  const maxLen = Math.max(samplesB.length, samplesA ? samplesA.length : 0, 2);
  const maxTime = Math.max(1.0, (maxLen - 1) * OSC_DT);
  canvas.setAttribute('aria-valuemax', maxTime.toFixed(2));
  const xOfIndex = (idx, list) => {
    const tVal = (list && list[idx] && Number.isFinite(list[idx].tRel)) ? list[idx].tRel : idx * OSC_DT;
    return padL + clamp(tVal / maxTime, 0, 1) * plotW;
  };

  // Grid lines
  ctx.strokeStyle = 'rgba(130,144,163,0.14)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let g = 0; g <= 4; g += 1) {
    const gy = padT + (plotH * g) / 4;
    ctx.moveTo(padL, gy);
    ctx.lineTo(padL + plotW, gy);
  }
  for (let g = 0; g <= 4; g += 1) {
    const gx = padL + (plotW * g) / 4;
    ctx.moveTo(gx, padT);
    ctx.lineTo(gx, padT + plotH);
  }
  ctx.stroke();

  // Zero reference line
  if (def.zeroLine != null && def.zeroLine >= vMin && def.zeroLine <= vMax) {
    const zy = yOf(def.zeroLine);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,116,116,0.45)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, zy);
    ctx.lineTo(padL + plotW, zy);
    ctx.stroke();
    ctx.restore();
  }

  // Y-axis tick labels
  ctx.fillStyle = '#9aa8ba';
  ctx.font = '9px ui-monospace, monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  const fmtTick = (val) => (Math.abs(val) >= 100 ? Math.round(val) : val.toFixed(1));
  ctx.fillText(fmtTick(vMax), padL - 4, padT + 2);
  ctx.fillText(fmtTick((vMin + vMax) * 0.5), padL - 4, padT + plotH * 0.5);
  ctx.fillText(fmtTick(vMin), padL - 4, padT + plotH - 2);

  // X-axis tick labels (align endpoints inward so rightmost timestamp never clips)
  ctx.textBaseline = 'top';
  for (let g = 0; g <= 4; g += 1) {
    const gx = padL + (plotW * g) / 4;
    ctx.textAlign = g === 0 ? 'left' : g === 4 ? 'right' : 'center';
    ctx.fillText(((maxTime * g) / 4).toFixed(1) + 's', gx, padT + plotH + 4);
  }

  // Draw helper
  const drawTraceList = (list, baseRef, isGhost) => {
    if (!list || list.length < 2) return;
    ctx.save();
    if (isGhost) {
      ctx.setLineDash([4, 3]);
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1.15;
    } else {
      ctx.lineWidth = 1.5;
    }
    for (let k = 0; k < def.series.length; k += 1) {
      const ser = def.series[k];
      ctx.strokeStyle = ser.color;
      ctx.beginPath();
      let penDown = false;
      for (let i = 0; i < list.length; i += 1) {
        const val = ser.get(list[i], units, baseRef);
        if (!Number.isFinite(val)) {
          penDown = false;
          continue;
        }
        const x = xOfIndex(i, list);
        const y = yOf(val);
        if (!penDown) {
          ctx.moveTo(x, y);
          penDown = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }
    ctx.restore();
  };

  // Ghost baseline A behind live B
  if (samplesA) drawTraceList(samplesA, baseA, true);
  drawTraceList(samplesB, baseB, false);

  // Legend row along top
  let lx = padL;
  ctx.font = '9px ui-monospace, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (let k = 0; k < def.series.length; k += 1) {
    const ser = def.series[k];
    ctx.fillStyle = ser.color;
    ctx.fillRect(lx, 6, 8, 2.5);
    ctx.fillStyle = '#c8d2de';
    ctx.fillText(ser.label, lx + 11, 7.5);
    lx += ctx.measureText(ser.label).width + 20;
  }
  if (samplesA) {
    ctx.fillStyle = '#9aa8ba';
    ctx.textAlign = 'right';
    ctx.fillText('虚线:A 实线:B', padL + plotW, 7.5);
  }

  // Hover crosshair + full-series readout (with cross-duration bounds checks for A/B).
  const sampleTimeOf = (list, idx) => (list && list[idx] && Number.isFinite(list[idx].tRel)) ? list[idx].tRel : idx * OSC_DT;
  const findSampleAtTime = (list, t) => {
    if (!list || !list.length) return null;
    const tFirst = sampleTimeOf(list, 0);
    const tLast = sampleTimeOf(list, list.length - 1);
    if (t < tFirst - OSC_DT * 0.5 || t > tLast + OSC_DT * 0.5) return null;
    const idx = clamp(Math.round((t - tFirst) / OSC_DT), 0, list.length - 1);
    return { idx, sample: list[idx] };
  };
  let replayPinDrawn = false;
  const canHover = samplesB.length >= 2 ||
    (samplesA && samplesA.length >= 2) ||
    (samplesB.length >= 1 && (OSC.replayIndex >= 0 || OSC.cursorPinned));
  if (OSC.hoverX != null && OSC.hoverX >= padL && OSC.hoverX <= padL + plotW && canHover) {
    const frac = clamp((OSC.hoverX - padL) / plotW, 0, 1);
    let hoverT = frac * maxTime;
    let idxB = -1;
    let sB = null;
    if (OSC.cursorKeyboard && OSC.hoverIndex >= 0 && samplesB.length) {
      idxB = clamp(OSC.hoverIndex, 0, samplesB.length - 1);
      sB = samplesB[idxB];
      hoverT = sampleTimeOf(samplesB, idxB);
    } else {
      const hitB = findSampleAtTime(samplesB, hoverT);
      if (hitB) {
        idxB = hitB.idx;
        sB = hitB.sample;
      }
    }
    OSC.hoverIndex = idxB;
    const cx = padL + clamp(hoverT / maxTime, 0, 1) * plotW;
    const isReplayPin = OSC.replayIndex >= 0 && OSC.replayIndex === idxB;
    ctx.strokeStyle = isReplayPin ? 'rgba(255,176,66,0.92)' : 'rgba(233,237,242,0.55)';
    ctx.lineWidth = isReplayPin ? 1.6 : 1;
    ctx.beginPath();
    ctx.moveTo(cx, padT);
    ctx.lineTo(cx, padT + plotH);
    ctx.stroke();
    if (isReplayPin) {
      replayPinDrawn = true;
      ctx.fillStyle = '#ffb042';
      ctx.beginPath();
      ctx.moveTo(cx, padT - 1);
      ctx.lineTo(cx + 4.5, padT - 6.5);
      ctx.lineTo(cx - 4.5, padT - 6.5);
      ctx.closePath();
      ctx.fill();
    }

    const hitA = samplesA && samplesA.length ? findSampleAtTime(samplesA, hoverT) : null;
    const sA = hitA ? hitA.sample : null;
    const displayT = (sB && Number.isFinite(sB.t))
      ? sB.t
      : ((sA && Number.isFinite(sA.t)) ? sA.t : hoverT);
    const parts = [`t ${displayT.toFixed(3)}s`];
    const fmtV = (v) => {
      if (!Number.isFinite(v)) return '—';
      const abs = Math.abs(v);
      if (abs >= 100) return String(Math.round(v));
      const clean = abs < 0.05 ? 0 : v;
      return clean.toFixed(1);
    };
    for (let k = 0; k < def.series.length; k += 1) {
      const ser = def.series[k];
      const plotVal = sB ? ser.get(sB, units, baseB) : NaN;
      if (sB && Number.isFinite(plotVal)) {
        ctx.fillStyle = ser.color;
        ctx.beginPath();
        ctx.arc(cx, yOf(plotVal), 2.7, 0, Math.PI * 2);
        ctx.fill();
      }
      const vB = sB ? (ser.raw ? ser.raw(sB) : plotVal) : NaN;
      const vA = sA ? (ser.raw ? ser.raw(sA) : ser.get(sA, units, baseA)) : NaN;
      const uLabel = ser.rawUnit || ((def.id === 'loads' || def.id === 'forces') ? units : (ser.unit || def.unit));
      if (sB && sA && Number.isFinite(vB) && Number.isFinite(vA)) {
        const dv = vB - vA;
        parts.push(`${ser.label} ${fmtV(vB)}(Δ${dv >= 0 ? '+' : ''}${fmtV(dv)}${uLabel})`);
      } else if (sB && Number.isFinite(vB)) {
        parts.push(`${ser.label} ${fmtV(vB)}${uLabel}${samplesA ? '(A:—)' : ''}`);
      } else if (sA && Number.isFinite(vA)) {
        parts.push(`${ser.label} —(A:${fmtV(vA)}${uLabel})`);
      } else {
        parts.push(`${ser.label} —`);
      }
    }
    const text = parts.join(' · ');
    const readout = document.getElementById('oscHoverReadout');
    if (readout) readout.textContent = text;
    canvas.setAttribute('aria-valuenow', displayT.toFixed(3));
    canvas.setAttribute('aria-valuetext', text);
  }

  // Draw dedicated freeze-frame pin whenever replay is frozen and wasn't drawn with the crosshair.
  if (OSC.replayIndex >= 0 && OSC.replayIndex < samplesB.length && !replayPinDrawn) {
    const rT = sampleTimeOf(samplesB, OSC.replayIndex);
    const rx = padL + clamp(rT / maxTime, 0, 1) * plotW;
    ctx.save();
    ctx.strokeStyle = 'rgba(255,176,66,0.9)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(rx, padT);
    ctx.lineTo(rx, padT + plotH);
    ctx.stroke();
    ctx.fillStyle = '#ffb042';
    ctx.beginPath();
    ctx.moveTo(rx, padT - 1);
    ctx.lineTo(rx + 4.5, padT - 6.5);
    ctx.lineTo(rx - 4.5, padT - 6.5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  const chip = document.getElementById('oscDockChip');
  if (chip) {
    const usingRun = Boolean(OSC.run && samplesB === OSC.run.samples);
    const runTag = usingRun && OSC.run.label ? `${OSC.run.label} · ` : '';
    const replayTag = OSC.replayIndex >= 0 && OSC.replayIndex < samplesB.length ? ' · 定格回放' : '';
    chip.textContent = `${runTag}${def.label} · ${samplesB.length} 采样${samplesA ? ' · A/B 对比中' : ''}${replayTag}`;
  }

  ctx.restore();
  OSC.lastDrawAt = now;
  OSC.dirty = false;
}

function oscRenderSummaryDOM() {
  const summary = oscEnsureSummary();
  const baseA = OSC.baselineA ? OSC.baselineA.summary : null;
  const sameKindA = Boolean(summary && baseA && summary.kind === baseA.kind);
  const badgeA = document.getElementById('oscBaselineTag');
  if (badgeA) {
    if (OSC.baselineA) {
      badgeA.hidden = false;
      const mismatchNote = summary && baseA && !sameKindA ? ' · 跨工况对比' : '';
      badgeA.textContent = `A: ${OSC.baselineA.label}${mismatchNote} (${OSC.baselineA.setupTag})`;
    } else {
      badgeA.hidden = true;
    }
  }
  const btnClearA = document.getElementById('btnClearA');
  if (btnClearA) btnClearA.disabled = !OSC.baselineA;

  const setMetric = (valId, deltaId, value, baseValue, fmtFn, lowerIsBetter) => {
    const elV = document.getElementById(valId);
    const elD = document.getElementById(deltaId);
    if (elV) elV.textContent = summary && Number.isFinite(value) ? fmtFn(value) : '—';
    if (elD) {
      if (summary && baseA && Number.isFinite(value) && Number.isFinite(baseValue)) {
        const diff = value - baseValue;
        if (Math.abs(diff) < 1e-3) {
          elD.textContent = 'Δ 0';
          elD.className = 'osc-delta';
        } else {
          const formatted = fmtFn(diff);
          const sign = diff > 0 && !formatted.startsWith('+') ? '+' : '';
          elD.textContent = 'Δ ' + sign + formatted;
          if (!sameKindA || lowerIsBetter == null) {
            elD.className = 'osc-delta';
          } else {
            const better = lowerIsBetter ? diff < 0 : diff > 0;
            elD.className = 'osc-delta ' + (better ? 'is-better' : 'is-worse');
          }
        }
      } else {
        elD.textContent = '';
        elD.className = 'osc-delta';
      }
    }
  };

  const setLabel = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  const showManeuverMetrics = Boolean(summary && summary.isManeuver);
  if (showManeuverMetrics) {
    const isBrake = summary.kind === 'heavyBrake' || summary.kind === 'trailBrake' || summary.kind === 'aeroHeavyBrake';
    const isSteer = summary.kind === 'stepSteer' || summary.kind === 'chicaneFlick' || summary.kind === 'exitPower' || summary.kind === 'aeroSlowSteer' || summary.kind === 'aeroFastSteer';
    if (isBrake) {
      setLabel('sumLabel0', '制动距离');
      setMetric('sumCplv', 'sumCplvDelta', summary.brakeDistM, baseA ? baseA.brakeDistM : NaN, (v) => v.toFixed(1) + ' m', true);
      setLabel('sumLabel1', '峰值减速度');
      setMetric('sumMinGap', 'sumMinGapDelta', summary.peakDecelG, baseA ? baseA.peakDecelG : NaN, (v) => v.toFixed(2) + ' G', false);
      setLabel('sumLabel2', '首次抱死');
      const elLock = document.getElementById('sumBottomMs');
      const elLockD = document.getElementById('sumBottomMsDelta');
      if (elLock) elLock.textContent = summary.firstLockup ? `${summary.firstLockup.wheel} @ ${Math.round(summary.firstLockup.speedKph)} km/h` : '无抱死';
      if (elLockD) {
        elLockD.textContent = baseA && baseA.firstLockup ? `A: ${baseA.firstLockup.wheel} @ ${Math.round(baseA.firstLockup.speedKph)}` : '';
        elLockD.className = 'osc-delta';
      }
      setLabel('sumLabel3', '最小行程余量');
      setMetric('sumLiftMs', 'sumLiftMsDelta', summary.minGapMm, baseA ? baseA.minGapMm : NaN, (v) => v.toFixed(1) + ' mm', false);
    } else if (isSteer) {
      setLabel('sumLabel0', '峰值侧向 G');
      setMetric('sumCplv', 'sumCplvDelta', summary.peakLatG, baseA ? baseA.peakLatG : NaN, (v) => v.toFixed(2) + ' G', false);
      setLabel('sumLabel1', '横摆响应延迟');
      setMetric('sumMinGap', 'sumMinGapDelta', summary.yawDelayMs, baseA ? baseA.yawDelayMs : NaN, (v) => Math.round(v) + ' ms', true);
      setLabel('sumLabel2', '不足转向 Δα');
      setMetric('sumBottomMs', 'sumBottomMsDelta', summary.steadyUndersteerDeg, baseA ? baseA.steadyUndersteerDeg : NaN, (v) => (v >= 0 ? '+' : '') + v.toFixed(2) + '°', null);
      setLabel('sumLabel3', '首次抱死/悬空');
      const elSteerLim = document.getElementById('sumLiftMs');
      const elSteerLimD = document.getElementById('sumLiftMsDelta');
      const fmtSteerLimit = (sum) => {
        if (!sum) return '—';
        const parts = [];
        if (sum.firstLockup) parts.push(`${sum.firstLockup.wheel}@${Math.round(sum.firstLockup.speedKph)}`);
        if (sum.liftMs > 0) parts.push(`悬空 ${Math.round(sum.liftMs)}ms`);
        return parts.length ? parts.join(' · ') : '0 ms';
      };
      if (elSteerLim) elSteerLim.textContent = fmtSteerLimit(summary);
      if (elSteerLimD) {
        if (summary && baseA) {
          if (summary.firstLockup || baseA.firstLockup) {
            elSteerLimD.textContent = baseA.firstLockup ? `A: ${baseA.firstLockup.wheel}@${Math.round(baseA.firstLockup.speedKph)}` : 'A: 无抱死';
            elSteerLimD.className = 'osc-delta';
          } else {
            const diff = summary.liftMs - baseA.liftMs;
            elSteerLimD.textContent = Math.abs(diff) < 1e-3 ? 'Δ 0' : `Δ ${diff > 0 ? '+' : ''}${Math.round(diff)} ms`;
            elSteerLimD.className = (!sameKindA || Math.abs(diff) < 1e-3) ? 'osc-delta' : ('osc-delta ' + (diff < 0 ? 'is-better' : 'is-worse'));
          }
        } else {
          elSteerLimD.textContent = '';
          elSteerLimD.className = 'osc-delta';
        }
      }
    } else {
      setLabel('sumLabel0', '峰值车速');
      setMetric('sumCplv', 'sumCplvDelta', summary.peakSpeedKph, baseA ? baseA.peakSpeedKph : NaN, (v) => v.toFixed(1) + ' km/h', false);
      setLabel('sumLabel1', '峰值加速度');
      setMetric('sumMinGap', 'sumMinGapDelta', summary.peakAccelG, baseA ? baseA.peakAccelG : NaN, (v) => v.toFixed(2) + ' G', false);
      setLabel('sumLabel2', '最小行程余量');
      setMetric('sumBottomMs', 'sumBottomMsDelta', summary.minGapMm, baseA ? baseA.minGapMm : NaN, (v) => v.toFixed(1) + ' mm', false);
      setLabel('sumLabel3', '触底时长');
      setMetric('sumLiftMs', 'sumLiftMsDelta', summary.bottomMs, baseA ? baseA.bottomMs : NaN, (v) => Math.round(v) + ' ms', true);
    }
    return;
  }

  setLabel('sumLabel0', 'CPLV 轮载波动');
  setLabel('sumLabel1', '最小行程余量');
  setLabel('sumLabel2', '触底时长');
  setLabel('sumLabel3', '悬空卸载');
  const units = state.units === 'kg' ? 'kg' : 'N';
  const cplvScale = units === 'kg' ? 1 / GRAVITY : 1;
  setMetric('sumCplv', 'sumCplvDelta',
    summary ? summary.cplvN * cplvScale : NaN,
    baseA ? baseA.cplvN * cplvScale : NaN,
    (v) => (units === 'kg' ? v.toFixed(1) + ' kg' : Math.round(v) + ' N'), true);
  setMetric('sumMinGap', 'sumMinGapDelta',
    summary ? summary.minGapMm : NaN,
    baseA ? baseA.minGapMm : NaN,
    (v) => v.toFixed(1) + ' mm', false);
  setMetric('sumBottomMs', 'sumBottomMsDelta',
    summary ? summary.bottomMs : NaN,
    baseA ? baseA.bottomMs : NaN,
    (v) => Math.round(v) + ' ms', true);
  setMetric('sumLiftMs', 'sumLiftMsDelta',
    summary ? summary.liftMs : NaN,
    baseA ? baseA.liftMs : NaN,
    (v) => Math.round(v) + ' ms', true);
}

/**
 * Draw 2x2 Breathing Friction Circles (FL, FR, RL, RR).
 * Outer circle radius breathes dynamically with live peak grip F_max(N_i);
 * inner arrow shows tangential tire force (Fy horizontal, +Fx upward).
 */
function drawFrictionCirclesCanvas(model) {
  const canvas = document.getElementById('frictionCanvas');
  if (!canvas || !model || !Array.isArray(model.tires) || model.tires.length < 4) return;
  const panel = document.getElementById('panelTelemetry');
  if (panel && !panel.classList.contains('is-open')) return;
  if (typeof UI !== 'undefined' && UI && UI.zenMode) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return;
  const cssW = Math.max(180, Math.round(rect.width));
  const cssH = Math.max(120, Math.round(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);

  ctx.fillStyle = '#070c12';
  ctx.fillRect(0, 0, cssW, cssH);

  // Divider lines for 2x2 layout.
  ctx.strokeStyle = 'rgba(255,255,255,0.06)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(cssW * 0.5, 4); ctx.lineTo(cssW * 0.5, cssH - 4);
  ctx.moveTo(4, cssH * 0.5); ctx.lineTo(cssW - 4, cssH * 0.5);
  ctx.stroke();

  const cellW = cssW * 0.5;
  const cellH = cssH * 0.5;
  const maxR = Math.min(cellW * 0.28, cellH * 0.38);
  const fRef = Math.max(3800, (model.totalWeight || 7825) * 0.58);
  const statusColor = (st) => {
    if (st === 'LOCK') return '#ff5a52';
    if (st === 'SPIN') return '#ff865d';
    if (st === 'SLIDE') return '#ffbe5c';
    if (st === 'LIFT') return '#667589';
    return '#45d9c8';
  };
  const statusZh = (st) => {
    if (st === 'LOCK') return 'LOCK 抱死';
    if (st === 'SPIN') return 'SPIN 空转';
    if (st === 'SLIDE') return 'SLIDE 极限';
    if (st === 'LIFT') return 'LIFT 腾空';
    return 'GRIP';
  };

  const simT = model.sim && Number.isFinite(model.sim.time) ? model.sim.time : 0;
  const isReplayFrame = Boolean(model.replay && model.replay.active);
  if (!isReplayFrame && simT < FRICTION_TRAIL_LAST_T - 0.05) {
    resetFrictionTrails();
  }
  const shouldRecordTrail = !isReplayFrame && (FRICTION_TRAIL_LAST_T < 0 || (simT - FRICTION_TRAIL_LAST_T >= 0.03));
  if (shouldRecordTrail) FRICTION_TRAIL_LAST_T = simT;

  for (let i = 0; i < 4; i += 1) {
    const t = model.tires[i];
    const col = i % 2;
    const row = i < 2 ? 0 : 1;
    const x0 = col * cellW;
    const y0 = row * cellH;
    const cx = x0 + cellW * 0.25;
    const cy = y0 + cellH * 0.52;
    const colTone = statusColor(t.status);

    // Outer dashed reference capacity ring.
    ctx.save();
    ctx.strokeStyle = 'rgba(130,144,163,0.24)';
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Breathing grip circle proportional to live F_max(N_i).
    const breatheR = t.fMax > 1 ? clamp(t.fMax / fRef, 0.16, 1.0) * maxR : maxR * 0.12;
    ctx.fillStyle = t.status === 'LOCK' || t.status === 'SPIN'
      ? 'rgba(255, 90, 82, 0.15)'
      : t.status === 'SLIDE'
        ? 'rgba(255, 190, 92, 0.13)'
        : 'rgba(69, 217, 200, 0.07)';
    ctx.beginPath();
    ctx.arc(cx, cy, breatheR, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = colTone;
    ctx.lineWidth = t.usage >= 0.85 ? 1.8 : 1.25;
    ctx.stroke();

    // Crosshairs
    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 0.8;
    ctx.beginPath();
    ctx.moveTo(cx - breatheR, cy); ctx.lineTo(cx + breatheR, cy);
    ctx.moveTo(cx, cy - breatheR); ctx.lineTo(cx, cy + breatheR);
    ctx.stroke();

    // Record & draw true 3.0-second fading G-G comet trail per corner (normalized force space).
    const fxNorm = t.fx / fRef;
    const fyNorm = t.fy / fRef;
    const vx = fyNorm * maxR;
    const vy = -fxNorm * maxR;
    const vLen = Math.hypot(vx, vy);
    const clampedLen = Math.min(vLen, breatheR);
    const nx = vLen > 1.2 ? (vx / vLen) * clampedLen : 0;
    const ny = vLen > 1.2 ? (vy / vLen) * clampedLen : 0;
    const trail = FRICTION_TRAILS[i];
    if (shouldRecordTrail && (Math.hypot(fxNorm, fyNorm) > 0.02 || trail.length > 0)) {
      const capRatio = t.fMax > 1 ? clamp(t.fMax / fRef, 0.16, 1.0) : 0.12;
      const nLen = Math.hypot(fyNorm, fxNorm);
      const scale = nLen > capRatio && nLen > 1e-6 ? capRatio / nLen : 1;
      trail.push({ t: simT, xNorm: fyNorm * scale, yNorm: -fxNorm * scale, color: colTone });
    }
    if (!isReplayFrame) {
      while (trail.length > 0 && (simT - trail[0].t > FRICTION_TRAIL_WINDOW_S || trail.length > FRICTION_TRAIL_MAX)) {
        trail.shift();
      }
    }
    if (!isReplayFrame && trail.length > 1) {
      ctx.save();
      ctx.lineWidth = 1.3;
      for (let k = 1; k < trail.length; k += 1) {
        const pt = trail[k];
        const prev = trail[k - 1];
        const age = clamp(1 - (simT - pt.t) / FRICTION_TRAIL_WINDOW_S, 0.05, 1);
        ctx.globalAlpha = age * 0.52;
        ctx.strokeStyle = pt.color;
        ctx.beginPath();
        ctx.moveTo(cx + prev.xNorm * maxR, cy + prev.yNorm * maxR);
        ctx.lineTo(cx + pt.xNorm * maxR, cy + pt.yNorm * maxR);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Live tangential force vector (Fy right, +Fx up).
    if (vLen > 1.2) {
      const ex = cx + nx;
      const ey = cy + ny;
      ctx.strokeStyle = colTone;
      ctx.lineWidth = 2.0;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.fillStyle = colTone;
      ctx.beginPath();
      ctx.arc(ex, ey, 2.8, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.fillStyle = 'rgba(200,210,222,0.5)';
      ctx.beginPath();
      ctx.arc(cx, cy, 2.0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Right-side telemetry text per corner (clipped safely inside each cell).
    const tx = x0 + cellW * 0.49;
    const maxTextW = Math.max(40, cellW * 0.48);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.font = '700 10.5px ui-monospace, monospace';
    ctx.fillStyle = '#edf2f7';
    ctx.fillText(t.key, tx, y0 + 5, maxTextW);

    ctx.font = '600 9.5px ui-monospace, monospace';
    ctx.fillStyle = colTone;
    ctx.fillText(statusZh(t.status), tx, y0 + 18, maxTextW);

    ctx.font = '500 9.5px ui-monospace, monospace';
    ctx.fillStyle = '#c5cfdc';
    ctx.fillText(`${Math.round(clamp(t.usage, 0, 1) * 100)}% ${Math.round(t.fMax)}N`, tx, y0 + 32, maxTextW);

    ctx.fillStyle = '#98a8be';
    ctx.fillText(`${(t.wheelSpeedKph || 0).toFixed(0)} km/h`, tx, y0 + 46, maxTextW);
  }
  ctx.restore();
}

/** Draw +/-30 mm wheel-travel kinematics curve (motion ratio i(delta) & camber) */
function drawKinematicsCanvas(curve) {
  const canvas = document.getElementById('kinematicsCanvas');
  if (!canvas || !curve || !curve.front || !curve.rear) return;
  const rect = canvas.getBoundingClientRect();
  const cssW = Math.max(160, Math.round(rect.width || 290));
  const cssH = Math.max(84, Math.round(rect.height || 104));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#070c12';
  ctx.fillRect(0, 0, cssW, cssH);

  const padL = 32, padR = 8, padT = 16, padB = 18;
  const plotW = cssW - padL - padR;
  const plotH = cssH - padT - padB;
  let rMin = Infinity, rMax = -Infinity;
  for (const list of [curve.front, curve.rear]) {
    for (const pt of list) {
      if (Number.isFinite(pt.motionRatio)) {
        rMin = Math.min(rMin, pt.motionRatio);
        rMax = Math.max(rMax, pt.motionRatio);
      }
    }
  }
  if (!Number.isFinite(rMin)) { rMin = 0.8; rMax = 1.5; }
  const span = Math.max(0.2, rMax - rMin);
  rMin -= span * 0.15;
  rMax += span * 0.15;
  const xOf = (mm) => padL + ((mm + 30) / 60) * plotW;
  const yOf = (r) => padT + plotH - ((r - rMin) / (rMax - rMin)) * plotH;

  ctx.strokeStyle = 'rgba(130,144,163,0.15)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(xOf(0), padT);
  ctx.lineTo(xOf(0), padT + plotH);
  ctx.moveTo(padL, padT + plotH * 0.5);
  ctx.lineTo(padL + plotW, padT + plotH * 0.5);
  ctx.stroke();

  const drawCurve = (list, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    let started = false;
    for (const pt of list) {
      if (!Number.isFinite(pt.motionRatio)) continue;
      const x = xOf(pt.bumpMm), y = yOf(pt.motionRatio);
      if (!started) { ctx.moveTo(x, y); started = true; }
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  };
  drawCurve(curve.front, '#45d9c8');
  drawCurve(curve.rear, '#ff865d');

  ctx.fillStyle = '#9aa8ba';
  ctx.font = '9px ui-monospace, monospace';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillText(rMax.toFixed(2), padL - 4, padT + 2);
  ctx.fillText(rMin.toFixed(2), padL - 4, padT + plotH - 2);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('-30', xOf(-30), padT + plotH + 4);
  ctx.fillText('0 mm', xOf(0), padT + plotH + 4);
  ctx.fillText('+30', xOf(30), padT + plotH + 4);

  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#45d9c8';
  ctx.fillRect(padL, 6, 8, 2.5);
  ctx.fillStyle = '#c8d2de';
  ctx.fillText('前轴 i(δ)', padL + 11, 7.5);
  ctx.fillStyle = '#ff865d';
  ctx.fillRect(padL + 74, 6, 8, 2.5);
  ctx.fillStyle = '#c8d2de';
  ctx.fillText('后轴 i(δ)', padL + 85, 7.5);
  ctx.restore();
}

function oscSetScrubHandlers(onScrub, onScrubClear) {
  OSC.onScrub = typeof onScrub === 'function' ? onScrub : null;
  OSC.onScrubClear = typeof onScrubClear === 'function' ? onScrubClear : null;
}

function oscSyncReplayCursor(index, { keepHover = false } = {}) {
  const samples = oscActiveSeriesSamples();
  if (index == null || index < 0 || !samples.length) {
    OSC.replayIndex = -1;
    if (!keepHover && OSC.cursorPinned && !OSC.cursorKeyboard) {
      OSC.cursorPinned = false;
      OSC.hoverX = null;
      OSC.hoverIndex = -1;
      const readout = document.getElementById('oscHoverReadout');
      if (readout) readout.textContent = OSC_CURSOR_HINT;
      if (OSC.canvas) {
        OSC.canvas.setAttribute('aria-valuenow', '0');
        OSC.canvas.setAttribute('aria-valuetext', OSC_CURSOR_HINT);
      }
    }
    OSC.dirty = true;
    oscDraw(true);
    return -1;
  }
  const next = clamp(Math.round(index), 0, samples.length - 1);
  const maxLen = Math.max(samples.length, OSC.baselineA ? OSC.baselineA.samples.length : 0, 2);
  const maxTime = Math.max(1.0, (maxLen - 1) * OSC_DT);
  const sample = samples[next];
  const tRel = Number.isFinite(sample.tRel) ? sample.tRel : next * OSC_DT;
  const canvas = OSC.canvas || oscEnsureCanvas();
  const rect = canvas ? canvas.getBoundingClientRect() : null;
  const cssW = Math.max(160, Math.round((rect && rect.width) || 316));
  const plotW = Math.max(20, cssW - 38 - 8);
  OSC.replayIndex = next;
  OSC.hoverIndex = next;
  OSC.hoverX = 38 + clamp(tRel / maxTime, 0, 1) * plotW;
  OSC.cursorPinned = true;
  OSC.dirty = true;
  oscDraw(true);
  return next;
}

function oscMoveCursor(index) {
  const samples = oscActiveSeriesSamples();
  if (!samples.length) return false;
  const maxLen = Math.max(samples.length, OSC.baselineA ? OSC.baselineA.samples.length : 0, 2);
  const maxTime = Math.max(1.0, (maxLen - 1) * OSC_DT);
  const next = clamp(index, 0, samples.length - 1);
  const sample = samples[next];
  const tRel = Number.isFinite(sample.tRel) ? sample.tRel : next * OSC_DT;
  const rect = (OSC.canvas || oscEnsureCanvas()).getBoundingClientRect();
  const cssW = Math.max(160, Math.round(rect.width || 316));
  const plotW = Math.max(20, cssW - 38 - 8);
  OSC.hoverIndex = next;
  OSC.hoverX = 38 + clamp(tRel / maxTime, 0, 1) * plotW;
  OSC.cursorPinned = true;
  OSC.cursorKeyboard = true;
  OSC.dirty = true;
  oscDraw(true);
  if (typeof OSC.onScrub === 'function') {
    OSC.onScrub(next, { source: 'keyboard', pinned: true });
  }
  return true;
}

function bindOscilloscopeUI() {
  const canvas = oscEnsureCanvas();
  if (canvas && typeof listenUI === 'function') {
    const locatePointer = (event, pinned, scrub) => {
      const rect = canvas.getBoundingClientRect();
      const plotW = Math.max(20, rect.width - 38 - 8);
      OSC.hoverX = clamp(event.clientX - rect.left, 38, Math.max(38, rect.width - 8));
      if (pinned) {
        OSC.cursorPinned = true;
        OSC.cursorKeyboard = false;
      }
      OSC.dirty = true;
      oscDraw(true);
      if (scrub && typeof OSC.onScrub === 'function') {
        const listB = oscActiveSeriesSamples();
        if (listB.length) {
          let scrubIdx = OSC.hoverIndex;
          if (scrubIdx < 0) {
            // Pointer landed in A/B ghost overhang or on a 1-sample trace: clamp cleanly into B.
            const maxLen = Math.max(listB.length, OSC.baselineA ? OSC.baselineA.samples.length : 0, 2);
            const maxTime = Math.max(1.0, (maxLen - 1) * OSC_DT);
            const hoverT = clamp((OSC.hoverX - 38) / plotW, 0, 1) * maxTime;
            const tFirstB = Number.isFinite(listB[0].tRel) ? listB[0].tRel : 0;
            scrubIdx = hoverT < tFirstB ? 0 : (listB.length - 1);
            const tAxis = Number.isFinite(listB[scrubIdx].tRel) ? listB[scrubIdx].tRel : scrubIdx * OSC_DT;
            OSC.hoverX = 38 + clamp(tAxis / maxTime, 0, 1) * plotW;
            OSC.hoverIndex = scrubIdx;
          }
          OSC.replayIndex = scrubIdx;
          OSC.dirty = true;
          oscDraw(true);
          OSC.onScrub(scrubIdx, { source: OSC.dragging ? 'drag' : 'pointer', pinned: true });
        }
      }
    };
    listenUI(canvas, 'pointermove', (event) => {
      if (OSC.dragging) {
        OSC.cursorKeyboard = false;
        locatePointer(event, true, true);
        return;
      }
      if (event.pointerType === 'touch' && !OSC.cursorPinned) return;
      if (OSC.cursorPinned && !OSC.cursorKeyboard) return;
      // A deliberate pointer gesture takes over from keyboard navigation even
      // while the canvas retains focus; no extra click or blur is required.
      OSC.cursorKeyboard = false;
      locatePointer(event, false, false);
    });
    listenUI(canvas, 'pointerdown', (event) => {
      if (event.button !== 0 && event.pointerType === 'mouse') return;
      event.preventDefault();
      canvas.focus({ preventScroll: true });
      OSC.dragging = true;
      locatePointer(event, true, true);
      if (canvas.setPointerCapture) {
        try { canvas.setPointerCapture(event.pointerId); } catch (_error) { /* Pointer may already be released. */ }
      }
    });
    const endDrag = () => {
      OSC.dragging = false;
    };
    listenUI(window, 'pointerup', endDrag);
    listenUI(window, 'pointercancel', endDrag);
    const clearCursor = (notifyClear = false) => {
      const hadReplay = OSC.replayIndex >= 0;
      OSC.dragging = false;
      OSC.cursorPinned = false;
      OSC.cursorKeyboard = false;
      OSC.hoverX = null;
      OSC.hoverIndex = -1;
      OSC.replayIndex = -1;
      const readout = document.getElementById('oscHoverReadout');
      if (readout) readout.textContent = OSC_CURSOR_HINT;
      canvas.setAttribute('aria-valuenow', '0');
      canvas.setAttribute('aria-valuetext', OSC_CURSOR_HINT);
      OSC.dirty = true;
      oscDraw(true);
      if (notifyClear && hadReplay && typeof OSC.onScrubClear === 'function') {
        OSC.onScrubClear();
      }
    };
    listenUI(canvas, 'dblclick', () => clearCursor(true));
    listenUI(canvas, 'pointerleave', () => {
      if (OSC.dragging || OSC.cursorPinned || document.activeElement === canvas) return;
      clearCursor(false);
    });
    listenUI(canvas, 'keydown', (event) => {
      if (event.key === 'Escape') {
        if (OSC.cursorPinned || OSC.hoverX != null || OSC.replayIndex >= 0) {
          event.preventDefault();
          event.stopPropagation();
          clearCursor(true);
        }
        return;
      }
      const samples = oscActiveSeriesSamples();
      if (!samples.length) return;
      const step = event.shiftKey ? 10 : 1;
      let next = OSC.hoverIndex;
      if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
        next = (next < 0 ? -1 : next) + step;
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
        next = (next < 0 ? samples.length : next) - step;
      } else if (event.key === 'Home') {
        next = 0;
      } else if (event.key === 'End') {
        next = samples.length - 1;
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      oscMoveCursor(next);
    });
  }
  $$('[data-osc-channel]').forEach((btn) => {
    listenUI(btn, 'click', () => {
      const ch = btn.dataset.oscChannel;
      oscSetChannel(ch);
      $$('[data-osc-channel]').forEach((b) => {
        const active = b.dataset.oscChannel === ch;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      });
    });
  });
  const btnPinA = document.getElementById('btnPinA');
  if (btnPinA) listenUI(btnPinA, 'click', () => {
    const pinned = oscPinBaselineA();
    if (typeof showToast === 'function') {
      showToast(pinned ? '已锁定当前波形为基准 A（虚线）' : '暂无采样数据，无法锁定基准 A');
    }
  });
  const btnClearA = document.getElementById('btnClearA');
  if (btnClearA) listenUI(btnClearA, 'click', () => {
    oscClearBaselineA();
    if (typeof showToast === 'function') showToast('已清除基准 A');
  });
  const btnClearOsc = document.getElementById('btnClearOsc');
  if (btnClearOsc) listenUI(btnClearOsc, 'click', () => {
    if (typeof OSC.onScrubClear === 'function') OSC.onScrubClear();
    oscResetBuffer();
    oscDraw(true);
    oscRenderSummaryDOM();
  });
}

if (typeof FS !== 'undefined' && FS && FS.osc) {
  Object.assign(FS.osc, {
    OSC,
    OSC_CHANNEL_DEFS,
    oscResetBuffer,
    oscResetExperiment,
    oscInvalidateReplaySeries,
    oscCreateSampleSink,
    oscBindSimulation,
    oscEndRun,
    oscBeginRun,
    oscRecordSample,
    oscComputeSummary,
    oscActiveSeriesSamples,
    oscPinBaselineA,
    oscClearBaselineA,
    oscSetChannel,
    oscGetState,
    oscDraw,
    oscRenderSummaryDOM,
    oscSetScrubHandlers,
    oscSyncReplayCursor,
    oscMoveCursor,
    drawFrictionCirclesCanvas,
    drawKinematicsCanvas,
    bindOscilloscopeUI
  });
}
