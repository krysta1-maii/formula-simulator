/* =========================================================================
   40-app.js — boot, state orchestration, render loop and export
   ========================================================================= */

const REBUILD_KEYS = new Set(['wheelbase', 'trackFront', 'trackRear', 'wheelRadius', 'tireWidthF', 'tireWidthR']);
const PHYSICS_KEYS = [
  'mass', 'dryMass', 'fuelMass', 'inertiaScale',
  'maxDriveTorque', 'maxBrakeTorque', 'aeroRefClA', 'aeroRefCdA',
  'frontWeightPct', 'cgHeight', 'cgLateral',
  'wheelRateF', 'wheelRateR', 'dampingF', 'dampingR', 'arbFront', 'arbRear',
  'rideHeightF', 'rideHeightR', 'bumpStopGapF', 'bumpStopGapR',
  'tireCompound', 'brakeBias', 'aeroLevel', 'aeroBalance',
  'venue', 'regime', 'speedKph', 'targetLatG', 'turnRadiusM', 'speedHold',
  'slope', 'bank', 'friction'
];
const PENDING = {
  rebuild: false,
  reason: '',
  requestedAt: 0,
  lastBuildAt: 0,
  commits: 0,
  failures: 0,
  lastPolicy: 'none'
};

function physicsSignature(source = state) {
  return PHYSICS_KEYS.map((key) => {
    const raw = source[key];
    if (typeof raw === 'string' || typeof raw === 'boolean') return String(raw);
    const value = Number(raw);
    return Number.isFinite(value) ? value.toPrecision(10) : '0';
  }).join('|');
}

function stampReference(sim, source = state) {
  if (!sim || !sim.reference) return;
  sim.geometryRevision = sim.reference.geometryRevision;
  sim.reference.physicsSignature = physicsSignature(source);
  const trimSteer = (sim.trim && sim.trim.u0 && Number.isFinite(sim.trim.u0.steerDeg)) ? sim.trim.u0.steerDeg : 0;
  sim.steerApplied = clamp(trimSteer + (Number.isFinite(source.steer) ? source.steer : 0), -18, 18);
}

let booted = false;
let firstFrameRendered = false;
let loaderShownAt = 0;
let lastFrameTime = 0;
let screenshotCount = 0;
let frameRequest = 0;
let loaderTimer = 0;
let lastFrameDt = 0;
let appDisposed = false;
let appSuspended = false;
let consecutiveFrameErrors = 0;
const MAX_CONSECUTIVE_FRAME_ERRORS = 5;
let webglContextLost = false;
let webglCanvas = null;

const REPLAY = {
  active: false,
  wasRunning: false,
  index: -1,
  snapshot: null,
  model: null,
  tRel: 0
};

function replaySamples() {
  const raw = typeof oscActiveSeriesSamples === 'function' ? oscActiveSeriesSamples() : [];
  if (!raw.length) return raw;
  let allCompatible = true;
  for (let i = 0; i < raw.length; i += 1) {
    const s = raw[i];
    if (!s || !s.replay || !isReplaySnapshotCompatible(s.replay)) {
      allCompatible = false;
      break;
    }
  }
  if (allCompatible) return raw;
  return raw.filter((s) => s && s.replay && isReplaySnapshotCompatible(s.replay));
}

function isReplaySnapshotCompatible(snap) {
  if (!snap || !snap.state || !SIM || !SIM.reference) return false;
  if (snap.geometryRevision !== SIM.geometryRevision) return false;
  if (snap.physicsSignature && SIM.reference.physicsSignature && snap.physicsSignature !== SIM.reference.physicsSignature) {
    return false;
  }
  return true;
}

function clearReplayState() {
  REPLAY.active = false;
  REPLAY.wasRunning = false;
  REPLAY.index = -1;
  REPLAY.snapshot = null;
  REPLAY.model = null;
  REPLAY.tRel = 0;
}

function liveModel() {
  if (!SIM) return computeStatic(state);
  return simBuildModel(SIM, state);
}

function activeDisplayModel() {
  if (REPLAY.active && REPLAY.snapshot && SIM && isReplaySnapshotCompatible(REPLAY.snapshot) && typeof simBuildReplayModel === 'function') {
    const samples = replaySamples();
    return simBuildReplayModel(SIM, REPLAY.snapshot, state, {
      index: REPLAY.index,
      tRel: REPLAY.tRel,
      count: samples.length
    });
  }
  return liveModel();
}

function getReplayState() {
  const samples = replaySamples();
  const count = samples.length;
  const dtSec = typeof OSC_DT === 'number' ? OSC_DT : 0.01;
  const liveTime = SIM && Number.isFinite(SIM.time) ? SIM.time : 0;
  const active = Boolean(REPLAY.active && REPLAY.snapshot && isReplaySnapshotCompatible(REPLAY.snapshot));
  const index = active ? clamp(REPLAY.index, 0, Math.max(0, count - 1)) : (count > 0 ? count - 1 : -1);
  const time = active && REPLAY.snapshot ? REPLAY.snapshot.t : liveTime;
  const startTime = count > 0 ? samples[0].t : liveTime;
  const endTime = count > 0 ? samples[count - 1].t : liveTime;
  return {
    active,
    index,
    count,
    time,
    tRel: active ? REPLAY.tRel : (count > 0 && Number.isFinite(samples[count - 1].tRel) ? samples[count - 1].tRel : Math.max(0, endTime - startTime)),
    liveTime,
    startTime,
    endTime,
    durationSec: count > 1 ? Math.max(0, endTime - startTime) : 0,
    dtSec,
    playbackRate: Number.isFinite(state.playbackRate) ? state.playbackRate : 1,
    running: Boolean(!active && SIM && SIM.running)
  };
}

function seekReplay(index, options = {}) {
  const samples = replaySamples();
  const rawIdx = Number(index);
  if (!SIM || !samples.length || !Number.isFinite(rawIdx)) {
    return window.FSApp ? window.FSApp.getSnapshot() : null;
  }
  const clamped = clamp(Math.round(rawIdx), 0, samples.length - 1);
  const sample = samples[clamped];
  const snap = sample && sample.replay ? sample.replay : null;
  if (!snap || !isReplaySnapshotCompatible(snap) || typeof simBuildReplayModel !== 'function') {
    return window.FSApp ? window.FSApp.getSnapshot() : null;
  }
  const dtSec = typeof OSC_DT === 'number' ? OSC_DT : 0.01;
  if (!REPLAY.active) {
    REPLAY.wasRunning = Boolean(SIM.running);
  }
  SIM.running = false;
  SIM.accumulator = 0;
  REPLAY.active = true;
  REPLAY.index = clamped;
  REPLAY.snapshot = snap;
  REPLAY.tRel = Number.isFinite(sample.tRel) ? sample.tRel : clamped * dtSec;
  const model = simBuildReplayModel(SIM, snap, state, {
    index: clamped,
    tRel: REPLAY.tRel,
    count: samples.length
  });
  REPLAY.model = model;
  updateSceneFromModel(model);
  if (typeof snapCameraToCar === 'function') snapCameraToCar({ snapChaseYaw: true });
  UI.refreshTelemetry(model);
  if (options.syncOsc !== false && typeof oscSyncReplayCursor === 'function') {
    oscSyncReplayCursor(clamped);
  } else if (typeof OSC !== 'undefined' && OSC) {
    OSC.replayIndex = clamped;
    OSC.dirty = true;
    if (typeof oscDraw === 'function') oscDraw(true);
  }
  if (UI.syncSimControls) UI.syncSimControls(model);
  return window.FSApp ? window.FSApp.getSnapshot() : null;
}

function seekReplayTime(tSec, options = {}) {
  const samples = replaySamples();
  const target = Number(tSec);
  if (!samples.length || !Number.isFinite(target)) {
    return window.FSApp ? window.FSApp.getSnapshot() : null;
  }
  const useRel = Boolean(options && options.relative === true);
  const tFirst = Number.isFinite(samples[0].t) ? samples[0].t : 0;
  const dtSec = typeof OSC_DT === 'number' ? OSC_DT : 0.01;
  let bestIdx = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    const candidate = useRel
      ? (Number.isFinite(s.tRel) ? s.tRel : (Number.isFinite(s.t) ? s.t - tFirst : i * dtSec))
      : (Number.isFinite(s.t) ? s.t : i * dtSec);
    const diff = Math.abs(candidate - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return seekReplay(bestIdx, options);
}

function exitReplay(options = {}) {
  const restoreRunning = Boolean(options && options.restoreRunning);
  const resume = restoreRunning ? Boolean(REPLAY.wasRunning) : Boolean(options && options.resume);
  const silent = Boolean(options && options.silent);
  const wasActive = REPLAY.active;
  clearReplayState();
  if (!options.skipOscSync && typeof oscSyncReplayCursor === 'function') {
    oscSyncReplayCursor(-1, { keepHover: Boolean(options.keepOscHover) });
  }
  if (SIM && resume) SIM.running = true;
  if (!options.skipRender && SIM && !appDisposed && booted) {
    const model = liveModel();
    updateSceneFromModel(model);
    if (wasActive && typeof snapCameraToCar === 'function') snapCameraToCar({ snapChaseYaw: true });
    UI.refreshTelemetry(model);
    if (UI.syncSimControls) UI.syncSimControls(model);
  } else if (UI.syncSimControls) {
    UI.syncSimControls(UI.lastModel);
  }
  if (!silent && wasActive && typeof showToast === 'function') {
    showToast(resume ? '已退出回放定格，恢复实时仿真' : '已退出回放定格，回到最新时刻');
  }
  return window.FSApp ? window.FSApp.getSnapshot() : null;
}

function stepSimulation(dtSec = 0.01) {
  if (PENDING.rebuild) flushPendingRebuild();
  if (!SIM) SIM = simCreate(state);
  const dt = dtSec === undefined ? 0.01 : Number(dtSec);
  if (!Number.isFinite(dt) || Math.abs(dt) < 1e-9) {
    return window.FSApp ? window.FSApp.getSnapshot() : null;
  }
  const oscDt = typeof OSC_DT === 'number' ? OSC_DT : 0.01;
  const samples = replaySamples();
  if (dt < 0) {
    const frames = Math.max(1, Math.round(Math.abs(dt) / oscDt));
    if (!samples.length) {
      SIM.running = false;
      SIM.accumulator = 0;
      if (UI.syncSimControls) UI.syncSimControls(UI.lastModel);
      if (typeof showToast === 'function') showToast('暂无可回退的 100 Hz 回放缓冲帧');
      return window.FSApp ? window.FSApp.getSnapshot() : null;
    }
    if (REPLAY.active) {
      return seekReplay(Math.max(0, REPLAY.index - frames));
    }
    const lastIdx = samples.length - 1;
    const lastT = samples[lastIdx] ? samples[lastIdx].t : -Infinity;
    const targetIdx = Math.abs(SIM.time - lastT) <= oscDt * 0.55
      ? Math.max(0, lastIdx - frames)
      : lastIdx;
    return seekReplay(targetIdx);
  }
  if (REPLAY.active && samples.length) {
    const frames = Math.max(1, Math.round(dt / oscDt));
    if (REPLAY.index < samples.length - 1) {
      return seekReplay(Math.min(samples.length - 1, REPLAY.index + frames));
    }
    exitReplay({ resume: false, silent: true, skipRender: true });
  }
  SIM.running = false;
  SIM.accumulator = 0;
  SIM.advanceCarry = 0;
  const clampedDt = clamp(dt, SIM_DT, 10);
  const steps = Math.max(1, Math.round(clampedDt / SIM_DT));
  if (typeof simStep === 'function') {
    for (let i = 0; i < steps; i += 1) simStep(SIM, SIM_DT);
  }
  if (typeof simSyncPrevVisual === 'function') simSyncPrevVisual(SIM);
  const model = simBuildModel(SIM, state);
  updateSceneFromModel(model);
  if (typeof snapCameraToCar === 'function') snapCameraToCar({ snapChaseYaw: true });
  UI.refreshTelemetry(model);
  if (UI.syncSimControls) UI.syncSimControls(model);
  if (typeof oscDraw === 'function') oscDraw(true);
  return window.FSApp ? window.FSApp.getSnapshot() : null;
}

function calibrateRack(sim, steerDeg) {
  if (!sim || !sim.reference || !sim.reference.suspension) return 0;
  const st = sim.state;
  // B1-1: sim.state is the centre of mass; the linkage solver expects the
  // body reference point.
  const ref = simReferencePoint(sim);
  return suspRackForSteer(
    sim.reference.suspension.corners,
    { x: ref.x, y: ref.y, z: ref.z },
    new THREE.Quaternion(st.qx, st.qy, st.qz, st.qw),
    steerDeg * DEG
  );
}

function updateSceneFromModel(model, { updateLabels = true } = {}) {
  if (appDisposed || !S.scene || !S.roadGroup || !S.carRoot) return;
  if (typeof applyXray === 'function') applyXray();
  if (typeof applyWheelVisibility === 'function') applyWheelVisibility();
  S.roadGroup.quaternion.copy(model.frame.q);
  S.roadGroup.updateMatrixWorld(true);
  updateCar(model);
  S.scene.updateMatrixWorld(true);
  updateOverlays(model);
  if (updateLabels && UI.initialized) UI.updateLabelPositions();
}

function cancelExperimentCapture(sim) {
  clearReplayState();
  if (sim && typeof simStopExcitation === 'function') simStopExcitation(sim);
  RIG_CONFIG.input.excitation = null;
  if (typeof oscResetExperiment === 'function') oscResetExperiment();
  if (sim && typeof oscBindSimulation === 'function') oscBindSimulation(sim);
}

function resetSimulationExperiment(sim, source = state, options = {}) {
  cancelExperimentCapture(sim);
  const res = simReset(sim, source, options);
  lastFrameTime = 0;
  lastFrameDt = 0;
  if (sim && typeof bindSimulationLoopHook === 'function') bindSimulationLoopHook(sim);
  return res;
}

function requestRebuild(reason = 'explicit') {
  cancelExperimentCapture(SIM);
  if (!PENDING.rebuild) PENDING.requestedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  PENDING.rebuild = true;
  PENDING.reason = reason;
  PENDING.lastPolicy = reason === 'geometry' ? 'geometry-forced' : (reason || 'explicit');
}

function processPendingRebuild(now, { force = false } = {}) {
  if (appDisposed || !booted || !PENDING.rebuild) return;
  if (!force && now - PENDING.lastBuildAt < 85) return;
  PENDING.lastBuildAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  try {
    if (!SIM) SIM = simCreate(state);
    const rebuildSettle = (state.regime === 'cruise' || state.regime === 'corner') ? 0 : 0.5;
    resetSimulationExperiment(SIM, state, { settle: rebuildSettle });
    if (typeof oscBindSimulation === 'function') oscBindSimulation(SIM);
    if (typeof bindSimulationLoopHook === 'function') bindSimulationLoopHook(SIM);
    SIM.advanceCarry = 0;
    stampReference(SIM, state);
    const model = simBuildModel(SIM, state);
    S.roadGroup.quaternion.copy(model.frame.q);
    S.roadGroup.updateMatrixWorld(true);
    buildCar(model);
    updateSceneFromModel(model, { updateLabels: true });
    UI.refreshSelfTests({ dynamic: false });
    UI.refreshTelemetry(model);
    PENDING.rebuild = false;
    PENDING.commits += 1;
    PENDING.failures = 0;
  } catch (error) {
    PENDING.failures += 1;
    if (PENDING.failures >= 3) {
      PENDING.rebuild = false;
      showFatalError(error);
    } else {
      PENDING.rebuild = true;
    }
  }
}

function flushPendingRebuild() {
  if (!PENDING.rebuild || appDisposed || !booted) return false;
  processPendingRebuild(0, { force: true });
  return !PENDING.rebuild;
}

function refreshAll({ rebuild = false, reason = 'params' } = {}) {
  if (!booted || appDisposed) return;
  if (PENDING.rebuild) { PENDING.lastPolicy = 'pending'; return; }
  const staleGeometry = !SIM || geometryRevisionFor(state) !== SIM.geometryRevision;
  if (rebuild || staleGeometry) {
    if (REPLAY.active) exitReplay({ resume: false, silent: true, skipRender: true });
    requestRebuild(staleGeometry ? 'geometry' : reason);
    return;
  }
  const stalePhysics = !SIM.reference || SIM.reference.physicsSignature !== physicsSignature(state);
  if (stalePhysics) {
    const wasReplay = REPLAY.active;
    if (wasReplay) exitReplay({ resume: false, silent: true, skipRender: true });
    const prevRegime = SIM.reference && SIM.reference.source ? SIM.reference.source.regime : 'static';
    const prevSpeed = SIM.reference && SIM.reference.source ? SIM.reference.source.speedKph : 0;
    const prevLatG = SIM.reference && SIM.reference.source ? SIM.reference.source.targetLatG : 0;
    const prevRadius = SIM.reference && SIM.reference.source ? SIM.reference.source.turnRadiusM : 0;
    simRetargetReference(SIM, state);
    const condTrimChanged = prevRegime !== state.regime ||
      !nearly(prevSpeed || 0, state.speedKph || 0, 1e-6) ||
      !nearly(prevLatG || 0, state.targetLatG || 0, 1e-6) ||
      !nearly(prevRadius || 0, state.turnRadiusM || 0, 1e-6);
    if (typeof simApplyTrim === 'function' && (state.regime === 'cruise' || state.regime === 'corner')) {
      if (!SIM.running || condTrimChanged) {
        if (state.speedKph > 0.1) {
          simApplyTrim(SIM);
        } else {
          const wasRunning = SIM.running;
          resetSimulationExperiment(SIM, state, { settle: 0 });
          SIM.running = wasRunning;
        }
      }
    } else if (state.regime === 'static' && prevRegime !== 'static') {
      const wasRunning = SIM.running;
      resetSimulationExperiment(SIM, state, { settle: 0 });
      SIM.running = wasRunning;
    }
    stampReference(SIM, state);
    if (typeof oscInvalidateReplaySeries === 'function') oscInvalidateReplaySeries();
    const wantSteer = SIM.steerApplied;
    if (!SIM.trim || SIM.trim.regime === 'static' || Math.abs(state.steer) > 1e-9) {
      SIM.rackShift = calibrateRack(SIM, wantSteer);
    }
    const model = simBuildModel(SIM, state);
    updateSceneFromModel(model);
    UI.refreshTelemetry(model);
    if (typeof oscDraw === 'function') oscDraw(true);
    if (typeof oscRenderSummaryDOM === 'function') oscRenderSummaryDOM();
    if (wasReplay && typeof showToast === 'function') {
      showToast('物理参数已变更，已退出回放定格并重置回放缓冲');
    }
    PENDING.lastPolicy = 'params';
    return;
  }
  const trimSteer = (SIM.trim && SIM.trim.u0 && Number.isFinite(SIM.trim.u0.steerDeg)) ? SIM.trim.u0.steerDeg : 0;
  const wantSteer = clamp(trimSteer + state.steer, -18, 18);
  const staleSteer = !nearly(SIM.steerApplied, wantSteer, 1e-12);
  if (staleSteer) {
    if (REPLAY.active) exitReplay({ resume: false, silent: true, skipRender: true });
    SIM.rackShift = calibrateRack(SIM, wantSteer);
    SIM.steerApplied = wantSteer;
    const model = simBuildModel(SIM, state);
    updateSceneFromModel(model);
    UI.refreshTelemetry(model);
    PENDING.lastPolicy = 'display';
    return;
  }
  PENDING.lastPolicy = 'display';
  if (typeof applyXray === 'function') applyXray();
  if (typeof applyWheelVisibility === 'function') applyWheelVisibility();
  const displayModel = REPLAY.active ? activeDisplayModel() : UI.lastModel;
  if (displayModel) {
    if (REPLAY.active) updateSceneFromModel(displayModel);
    else {
      updateOverlays(displayModel);
      S.scene.updateMatrixWorld(false);
    }
  }
  UI.refreshTelemetry(displayModel);
  if (UI.initialized) UI.updateLabelPositions();
}

function formatStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function drawRoundRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function formatLocalDate(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function exportScreenshot() {
  if (!S.renderer) return false;
  const model = PENDING.rebuild && UI.lastModel ? UI.lastModel : activeDisplayModel();
  updateSceneFromModel(model);
  S.renderer.render(S.scene, S.camera);

  const source = S.renderer.domElement;
  const width = source.width;
  const height = source.height;
  const canvas = makeCanvas(width, height);
  const ctx = canvas.getContext('2d');

  const background = ctx.createLinearGradient(0, 0, 0, height);
  background.addColorStop(0, '#0b111a');
  background.addColorStop(0.44, '#080d14');
  background.addColorStop(1, '#04070b');
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, width, height);

  const glow = ctx.createRadialGradient(width * 0.54, height * 0.36, 0, width * 0.54, height * 0.36, width * 0.62);
  glow.addColorStop(0, 'rgba(63,85,112,0.30)');
  glow.addColorStop(0.5, 'rgba(25,40,58,0.10)');
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, width, height);

  const warm = ctx.createRadialGradient(width * 0.82, height * 0.78, 0, width * 0.82, height * 0.78, width * 0.42);
  warm.addColorStop(0, 'rgba(255,103,56,0.075)');
  warm.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = warm;
  ctx.fillRect(0, 0, width, height);

  ctx.drawImage(source, 0, 0, width, height);

  const vignette = ctx.createRadialGradient(width / 2, height * 0.45, Math.min(width, height) * 0.2, width / 2, height * 0.45, Math.max(width, height) * 0.75);
  vignette.addColorStop(0, 'rgba(0,0,0,0)');
  vignette.addColorStop(1, 'rgba(0,0,0,0.38)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, width, height);

  const scale = Math.max(0.55, Math.min(1.6, Math.min(width / 470, height / 1000)));
  const pad = Math.round(34 * scale);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = 'rgba(236,241,246,0.95)';
  ctx.font = `600 ${Math.round(22 * scale)}px "Helvetica Neue", Arial, sans-serif`;
  ctx.fillText('FS-01  /  DYNAMIC CHASSIS RIG', pad, pad + 26 * scale);
  ctx.fillStyle = 'rgba(255,103,56,0.95)';
  ctx.fillRect(pad, pad + 37 * scale, 38 * scale, 3 * scale);
  ctx.fillStyle = 'rgba(151,167,185,0.8)';
  ctx.font = `500 ${Math.round(11 * scale)}px ui-monospace, monospace`;
  ctx.fillText('FS-01 · v' + APP_VERSION + '  ·  SIX-DOF · 7-POST & MANEUVER  ·  ' + formatLocalDate(), pad, pad + 58 * scale);

  const cardW = Math.round(392 * scale);
  const cardH = Math.round(216 * scale);
  const cardX = pad;
  const cardY = height - pad - cardH;
  ctx.fillStyle = 'rgba(6,10,15,0.82)';
  drawRoundRect(ctx, cardX, cardY, cardW, cardH, 13 * scale);
  ctx.fill();
  ctx.strokeStyle = 'rgba(255,255,255,0.13)';
  ctx.lineWidth = 1 * scale;
  ctx.stroke();
  ctx.fillStyle = 'rgba(69,217,200,0.9)';
  ctx.fillRect(cardX + 16 * scale, cardY + 17 * scale, 26 * scale, 2 * scale);
  ctx.fillStyle = 'rgba(160,177,195,0.82)';
  ctx.font = `500 ${Math.round(10 * scale)}px ui-monospace, monospace`;
  ctx.fillText('DYNAMIC CORNER LOADS', cardX + 50 * scale, cardY + 22 * scale);
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.moveTo(cardX + cardW / 2, cardY + 38 * scale);
  ctx.lineTo(cardX + cardW / 2, cardY + 154 * scale);
  ctx.stroke();
  const unit = unitDisplay();
  const positions = [
    ['FL', 16, 58], ['FR', cardW / 2 / scale + 18, 58],
    ['RL', 16, 120], ['RR', cardW / 2 / scale + 18, 120]
  ];
  for (const [key, dx, dy] of positions) {
    const index = CORNERS.findIndex((corner) => corner.key === key);
    const value = formatLoadValue(model.loads[index], state.units);
    ctx.fillStyle = 'rgba(69,217,200,0.92)';
    ctx.font = `700 ${Math.round(12 * scale)}px ui-monospace, monospace`;
    ctx.fillText(key, cardX + dx * scale, cardY + dy * scale);
    ctx.fillStyle = 'rgba(243,247,250,0.97)';
    ctx.font = `500 ${Math.round(30 * scale)}px "SFMono-Regular", ui-monospace, monospace`;
    ctx.fillText(value, cardX + dx * scale, cardY + (dy + 29) * scale);
    const valueWidth = ctx.measureText(value).width;
    ctx.fillStyle = 'rgba(142,158,175,0.72)';
    ctx.font = `500 ${Math.round(10 * scale)}px ui-monospace, monospace`;
    ctx.fillText(unit, cardX + dx * scale + valueWidth + 7 * scale, cardY + (dy + 29) * scale);
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.moveTo(cardX + 16 * scale, cardY + 164 * scale);
  ctx.lineTo(cardX + cardW - 16 * scale, cardY + 164 * scale);
  ctx.stroke();
  ctx.fillStyle = 'rgba(156,173,191,0.8)';
  ctx.font = `500 ${Math.round(9.5 * scale)}px ui-monospace, monospace`;
  ctx.fillText(
    `ΣN ${loadDisplay(model.sumLoads)} ${unit}    ·    β ${model.frame.betaDeg.toFixed(2)}°    ·    μreq ${model.frictionDemand.toFixed(3)}`,
    cardX + 16 * scale,
    cardY + 184 * scale
  );
  const isReplayShot = Boolean(REPLAY.active || (model.replay && model.replay.active));
  ctx.fillText(
    `h ${formatSigned(model.heave * 1000, 1)} mm    ·    θ ${formatSigned(model.poseDeg.pitch, 2)}°    ·    φ ${formatSigned(model.poseDeg.roll, 2)}°    ·    ${isReplayShot ? 'REPLAY' : (model.sim ? (model.sim.running ? 'RUN' : 'PAUSE') : 'STATIC')}`,
    cardX + 16 * scale,
    cardY + 201 * scale
  );

  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(133,149,168,0.55)';
  ctx.font = `500 ${Math.round(9 * scale)}px ui-monospace, monospace`;
  const creditY = cardX + cardW > width - 260 * scale ? cardY - 10 * scale : height - pad;
  ctx.fillText('FORMULA SIMULATOR  ·  DESIGN.md v' + APP_VERSION + '  ·  THREE.JS r149', width - pad, creditY);
  ctx.textAlign = 'left';

  const link = document.createElement('a');
  screenshotCount += 1;
  const mode = isReplayShot ? 'REPLAY' : (model.sim ? (model.sim.running ? 'dynamic' : 'paused') : 'static');
  link.download = `FS-01_${mode}_${formatStamp()}_${screenshotCount}.png`;
  link.href = canvas.toDataURL('image/png');
  link.click();
  return true;
}

function showFatalError(error) {
  console.error(error);
  const loading = document.getElementById('loading');
  if (loading) loading.classList.add('is-done');
  const screen = document.getElementById('errorScreen');
  const message = document.getElementById('errorMessage');
  if (screen) screen.hidden = false;
  if (message && error && error.message) {
    message.textContent = '当前浏览器无法启动三维动态底盘演示：' + error.message;
  }
}

function suspensionPackagingProbe() {
  const enclosures = [];
  if (CAR.bodyworkGroup) {
    CAR.bodyworkGroup.traverse((object) => {
      if (object.isMesh && /^envelope-/.test(object.name || '')) enclosures.push(object);
    });
  }
  S.scene.updateMatrixWorld(true);
  const bodyInverse = S.bodyPivot.matrixWorld.clone().invert();
  const bodyQuaternion = S.bodyPivot.getWorldQuaternion(new THREE.Quaternion());
  const direction = new THREE.Vector3(0.923, 0.271, 0.277).normalize().applyQuaternion(bodyQuaternion);
  const ray = new THREE.Raycaster(new THREE.Vector3(), direction, 0, 20);
  const boxes = enclosures.map((mesh) => ({ mesh, box: new THREE.Box3().setFromObject(mesh) }));
  const materials = enclosures.map((mesh) => ({ material: mesh.material, side: mesh.material.side }));
  for (const entry of materials) entry.material.side = THREE.DoubleSide;

  try {
  const inside = (point) => {
    for (const entry of boxes) {
      if (!entry.box.containsPoint(point)) continue;
      ray.ray.origin.copy(point);
      const hits = ray.intersectObject(entry.mesh, false);
      if (hits.length % 2 === 1) return true;
    }
    return false;
  };
  const localPoint = (point) => point.clone().applyMatrix4(bodyInverse).toArray().map((value) => Number(value.toFixed(5)));
  const components = [];
  const objectLabel = (object) => {
    const names = [];
    let current = object;
    for (let depth = 0; current && depth < 4; depth += 1) {
      if (current.name) names.unshift(current.name);
      current = current.parent;
    }
    return names.join('/') || object.type;
  };
  const sampleRoot = (root, label, perMesh = 72) => {
    if (!root) return;
    const result = { label, samples: 0, outside: 0, examples: [] };
    root.traverse((object) => {
      if (!object.isMesh || !object.geometry || !object.geometry.attributes.position) return;
      const positions = object.geometry.attributes.position;
      const step = Math.max(1, Math.ceil(positions.count / perMesh));
      const point = new THREE.Vector3();
      for (let i = 0; i < positions.count; i += step) {
        point.fromBufferAttribute(positions, i).applyMatrix4(object.matrixWorld);
        result.samples += 1;
        if (!inside(point)) {
          result.outside += 1;
          if (result.examples.length < 32) {
            result.examples.push({ object: objectLabel(object), geometry: object.geometry.type, point: localPoint(point) });
          }
        }
      }
    });
    components.push(result);
  };

  sampleRoot(CAR.internalGroup, 'inboard-suspension-and-driveline');
  for (const spring of CAR.springs || []) {
    sampleRoot(spring.assembly, 'coilover-' + spring.corner.key);
    sampleRoot(spring.jointMount, 'mount-' + spring.corner.key, 24);
    sampleRoot(spring.jointDamper, 'damper-eye-' + spring.corner.key, 24);
  }

  const hardpoints = [];
  for (const corner of CAR.corners || []) {
    const points = {
      rocker: corner.rocker.pivot,
      damperMount: corner.body.damper,
      pushTip: suspRockerPoint(corner, corner.rocker.pushArm, corner.angle),
      damperTip: suspRockerPoint(corner, corner.rocker.damperArm, corner.angle)
    };
    for (const [name, local] of Object.entries(points)) {
      const world = local.clone().applyMatrix4(S.bodyPivot.matrixWorld);
      hardpoints.push({ corner: corner.key, name, inside: inside(world), point: local.toArray() });
    }
  }
  const coilAxes = (CAR.corners || []).map((corner) => {
    const a = corner.body.damper;
    const b = suspRockerPoint(corner, corner.rocker.damperArm, corner.angle);
    const axis = b.clone().sub(a);
    const length = axis.length();
    return {
      corner: corner.key,
      actuation: corner.front ? 'pushrod' : 'pullrod',
      length,
      tiltDeg: length > 1e-9 ? Math.asin(Math.abs(axis.y) / length) * RAD : 90,
      longitudinalDominant: length > 1e-9 && Math.abs(axis.x) > Math.abs(axis.z),
      a: a.toArray(),
      b: b.toArray()
    };
  });
  const internalVisible = CAR.internalGroup ? CAR.internalGroup.visible : false;
  const springVisibility = (CAR.springs || []).every((spring) =>
    spring.assembly.visible === internalVisible &&
    spring.jointMount.visible === internalVisible &&
    spring.jointDamper.visible === internalVisible);
  const samples = components.reduce((sum, row) => sum + row.samples, 0);
  const outside = components.reduce((sum, row) => sum + row.outside, 0);
  const exposedHardpoints = hardpoints.filter((row) => !row.inside);
  const skinMountVisible = Boolean(CAR.skinMountGroup && CAR.skinMountGroup.visible);
  const torsionBars = (CAR.torsionBars || []).map((tb) => ({
    corner: tb.corner.key,
    axle: tb.axle,
    rockerDeltaDeg: Number.isFinite(tb.twistDeg) ? tb.twistDeg : (tb.corner.angle - tb.corner.rocker.baseAngle) * RAD,
    visualEndDeg: Number.isFinite(tb.visualEndDeg) ? tb.visualEndDeg : 0,
    vernierNeedleDeg: tb.vernierNeedle ? tb.vernierNeedle.rotation.z * RAD : 0,
    dialOutboardMm: tb.hubDial ? (tb.hubDial.position.z - tb.z1) * tb.corner.zSign * 1000 : 0,
    vernierOutboardMm: tb.hubDial && tb.vernierNeedle ? (tb.vernierNeedle.position.z - tb.hubDial.position.z) * tb.corner.zSign * 1000 : 0,
    hubKeyDatumDeg: tb.corner && tb.corner.rocker && Number.isFinite(tb.corner.rocker.hubKeyDatum) ? tb.corner.rocker.hubKeyDatum * RAD : 0,
    torqueNm: Number.isFinite(tb.torqueNm) ? tb.torqueNm : 0,
    deltaTorqueNm: Number.isFinite(tb.deltaTorqueNm) ? tb.deltaTorqueNm : 0,
    colorHex: tb.material ? tb.material.color.getHexString() : '',
    emissiveIntensity: tb.material ? tb.material.emissiveIntensity : 0,
    ringAnglesDeg: Array.isArray(tb.ringSampleDeg) ? tb.ringSampleDeg.slice() : [],
    maxRadiusErrMm: Number.isFinite(tb.maxRadiusErrMm) ? tb.maxRadiusErrMm : 0
  }));
  const arbs = (CAR.arbs || []).map((arb) => ({
    axle: arb.axle,
    polaritySign: arb.polaritySign || 1,
    twistDeg: Number.isFinite(arb.twistDeg) ? arb.twistDeg : 0,
    kinematicTwistDeg: Number.isFinite(arb.kinematicTwistDeg) ? arb.kinematicTwistDeg : 0,
    signedTwistDeg: Number.isFinite(arb.signedTwistDeg) ? arb.signedTwistDeg : 0,
    visualSpanDeg: Number.isFinite(arb.visualSpanDeg) ? arb.visualSpanDeg : 0,
    arbForceN: Number.isFinite(arb.arbForceN) ? arb.arbForceN : 0,
    torqueNm: Number.isFinite(arb.torqueNm) ? arb.torqueNm : 0,
    colorHex: arb.barMaterial ? arb.barMaterial.color.getHexString() : '',
    emissiveIntensity: arb.barMaterial ? arb.barMaterial.emissiveIntensity : 0,
    ringAnglesDeg: Array.isArray(arb.ringSampleDeg) ? arb.ringSampleDeg.slice() : [],
    maxRadiusErrMm: Number.isFinite(arb.maxRadiusErrMm) ? arb.maxRadiusErrMm : 0
  }));
  const torqueOverlay = {
    visible: Boolean(CAR.torqueOverlay && CAR.torqueOverlay.visible),
    arrows: (CAR.torqueArrows || []).map((arrow) => ({
      key: arrow.key,
      kind: arrow.kind,
      visible: Boolean(arrow.group && arrow.group.visible),
      sweepDeg: Number.isFinite(arrow.sweepDeg) ? arrow.sweepDeg : 0,
      direction: arrow.direction || 0,
      torqueNm: Number.isFinite(arrow.torqueNm) ? arrow.torqueNm : 0,
      colorHex: arrow.material ? arrow.material.color.getHexString() : ''
    }))
  };
  return {
    ok: outside === 0 && exposedHardpoints.length === 0 && internalVisible === Boolean(state.xray) && springVisibility && skinMountVisible,
    samples,
    outside,
    hardpoints,
    exposedHardpoints,
    components: components.filter((row) => row.samples > 0),
    coilAxes,
    torsionBars,
    arbs,
    torqueOverlay,
    enclosures: enclosures.map((mesh) => mesh.name),
    visibility: { xray: Boolean(state.xray), internalVisible, springVisibility, skinMountVisible }
  };
  } finally {
    for (const entry of materials) entry.material.side = entry.side;
  }
}

function commitRigLayerPatch(layer, patch, options = {}) {
  if (!patch || typeof patch !== 'object') return window.FSApp.getSnapshot();
  const result = applyRigPatch(layer, patch);
  const forced = options.rebuild === true;
  const rebuild = result.dimensionsChanged || forced;
  if (!rebuild && PENDING.rebuild) flushPendingRebuild();
  if (options.rebuild === false && result.dimensionsChanged) {
    console.warn('[FS-01] geometry dimensions changed; rebuild:false is ignored');
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'xray')) applyXray();
  if (Object.prototype.hasOwnProperty.call(patch, 'showTires') && typeof applyWheelVisibility === 'function') applyWheelVisibility();
  if (Object.prototype.hasOwnProperty.call(patch, 'cameraMode') && typeof setCameraMode === 'function') {
    setCameraMode(state.cameraMode);
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'excitationLoop') && typeof syncExcitationLoopLive === 'function') {
    syncExcitationLoopLive(state.excitationLoop);
  }
  const pedalChanged = Object.prototype.hasOwnProperty.call(patch, 'throttle') || Object.prototype.hasOwnProperty.call(patch, 'brake');
  if (SIM && typeof simSetDriverInput === 'function' && pedalChanged) {
    simSetDriverInput(SIM, { throttle: state.throttle, brake: state.brake });
    if (REPLAY.active) exitReplay({ resume: false, silent: true });
  }
  syncControlsFromState();
  if (layer !== 'input') {
    const layers = layer === 'view'
      ? ['view']
      : layer === 'condition'
        ? ['condition']
        : (layer === 'spec' || layer === 'setup')
          ? ['setup']
          : ['setup', 'condition', 'view'];
    persistRigLayers(layers);
  }
  refreshAll({
    rebuild,
    reason: result.dimensionsChanged ? 'geometry' : (forced ? 'explicit' : (layer === 'view' || layer === 'input' ? 'display' : 'params'))
  });
  return window.FSApp.getSnapshot();
}

function bindGlobalAPI() {
  window.FSApp = {
    ready: false,
    version: APP_VERSION,
    getState: () => cloneState(state),
    getRigConfig: () => cloneRigConfig(RIG_CONFIG),
    getStaticFeatures: () => {
      const model = liveModel();
      const base = model.staticFeatures ? Object.assign({}, model.staticFeatures) : null;
      const corners = SIM && SIM.reference && SIM.reference.suspension ? SIM.reference.suspension.corners : null;
      const kinematicsCurve = corners && typeof suspKinematicsSweep === 'function'
        ? suspKinematicsSweep(corners, 30, 12)
        : null;
      return Object.assign({}, base, { kinematicsCurve });
    },
    getSnapshot: () => {
      const model = activeDisplayModel();
      const tests = (UI.selfTestCache && UI.selfTestCache.staticTests) || (UI.selfTests.length ? UI.selfTests : runSelfTests(state));
      const diag = getCarDiagnostics();
      return {
        version: APP_VERSION,
        state: cloneState(state),
        rigConfig: cloneRigConfig(RIG_CONFIG),
        venue: model.venue || state.venue || 'rig',
        speedKph: Number.isFinite(model.speedKph) ? model.speedKph : 0,
        wheelOmega: model.wheelOmega ? model.wheelOmega.slice() : [0, 0, 0, 0],
        wheelAngle: model.wheelAngle ? model.wheelAngle.slice() : [0, 0, 0, 0],
        wheelSpeedKph: model.wheelSpeedKph ? model.wheelSpeedKph.slice() : [0, 0, 0, 0],
        accelG: model.accelG ? Object.assign({}, model.accelG) : { long: 0, lat: 0 },
        tires: model.tires ? model.tires.map((t) => Object.assign({}, t)) : null,
        balance: model.balance ? Object.assign({}, model.balance) : null,
        aero: model.aero ? Object.assign({}, model.aero, {
          copRoad: model.aero.copRoad ? model.aero.copRoad.slice() : [0, 0, 0]
        }) : null,
        trim: model.trim ? Object.assign({}, model.trim) : null,
        staticFeatures: model.staticFeatures ? Object.assign({}, model.staticFeatures) : null,
        loads: model.loads.slice(),
        rawLoads: model.rawLoads.slice(),
        levelLoads: model.levelLoads.slice(),
        totalNormal: model.sumLoads,
        totalWeight: model.totalWeight,
        betaDeg: model.frame.betaDeg,
        frictionDemand: model.frictionDemand,
        frictionCapacity: model.frictionCapacity,
        frontShare: model.frontShare,
        rearShare: model.rearShare,
        leftShare: model.leftShare,
        rightShare: model.rightShare,
        frontLoad: model.frontLoad,
        rearLoad: model.rearLoad,
        leftLoad: model.leftLoad,
        rightLoad: model.rightLoad,
        heaveMm: model.heave * 1000,
        pitchDeg: model.poseDeg.pitch,
        rollDeg: model.poseDeg.roll,
        yawDeg: model.poseDeg.yaw,
        bodyPos: model.bodyPos ? { x: model.bodyPos.x, y: model.bodyPos.y, z: model.bodyPos.z } : null,
        solved: model.solved || null,
        solverOk: model.solverOk === true,
        solverState: solverStateOf(model),
        rockerResidualMm: model.rockerResidualMm ? model.rockerResidualMm.slice() : null,
        rockerFeasible: model.rockerFeasible ? model.rockerFeasible.slice() : null,
        motionRatioState: model.motionRatioState ? model.motionRatioState.slice() : null,
        bodyVelocity: model.bodyVelocity ? { x: model.bodyVelocity.x, y: model.bodyVelocity.y, z: model.bodyVelocity.z } : null,
        bodyRatesDeg: model.bodyRatesDeg || null,
        travelMm: model.travelMm.slice(),
        roadY: model.roadY ? model.roadY.slice() : [0, 0, 0, 0],
        roadVelY: model.roadVelY ? model.roadVelY.slice() : [0, 0, 0, 0],
        bumpStopForce: model.bumpStopForce ? model.bumpStopForce.slice() : [0, 0, 0, 0],
        remainingGapMm: model.remainingGapMm ? model.remainingGapMm.slice() : [50, 50, 55, 55],
        bumpStopActive: Boolean(model.bumpStopActive),
        bottomed: Boolean(model.bottomed),
        rideHeightDynamicMm: model.rideHeightDynamicMm ? Object.assign({}, model.rideHeightDynamicMm) : null,
        excitation: model.excitation ? Object.assign({}, model.excitation) : null,
        osc: typeof oscGetState === 'function' ? oscGetState() : null,
        springCompressionMm: model.springCompressionMm ? model.springCompressionMm.slice() : null,
        damperCompressionRate: model.damperCompressionRate ? model.damperCompressionRate.slice() : null,
        springForce: model.springForce ? model.springForce.slice() : null,
        dampingForce: model.dampingForce ? model.dampingForce.slice() : null,
        arbForce: model.arbForce ? model.arbForce.slice() : null,
        inertia: model.inertia ? Object.assign({}, model.inertia) : null,
        frequencies: model.frequencies ? Object.assign({}, model.frequencies) : null,
        motionRatio: model.motionRatio ? Object.assign({}, model.motionRatio) : null,
        springType: model.springType || 'torsion-bar',
        torsionRatio: model.torsionRatio ? Object.assign({}, model.torsionRatio) : null,
        torsionBarRate: model.torsionBarRate ? model.torsionBarRate.slice() : null,
        torsionBarRateDeg: model.torsionBarRateDeg ? model.torsionBarRateDeg.slice() : null,
        torsionTwistDeg: model.torsionTwistDeg
          ? model.torsionTwistDeg.slice()
          : (Array.isArray(diag.torsionTwistDeg) ? diag.torsionTwistDeg.slice() : null),
        torsionTorqueNm: model.torsionTorqueNm ? model.torsionTorqueNm.slice() : null,
        torsionDeltaTorqueNm: model.torsionDeltaTorqueNm ? model.torsionDeltaTorqueNm.slice() : null,
        arbTorqueNm: model.arbTorqueNm ? Object.assign({}, model.arbTorqueNm) : null,
        arbForceTransferN: model.arbForceTransferN ? Object.assign({}, model.arbForceTransferN) : null,
        replay: getReplayState(),
        springRateCoil: model.springRateCoil ? model.springRateCoil.slice() : null,
        damperRateWheel: model.damperRateWheel ? model.damperRateWheel.slice() : null,
        damperRateShaft: model.damperRateShaft ? model.damperRateShaft.slice() : null,
        sim: model.sim ? Object.assign({}, model.sim) : null,
        arbRate: Object.assign({}, model.arbRate),
        arbBladeAngleDeg: Object.assign({}, model.arbBladeAngleDeg),
        arbRollStiffness: model.arbRollStiffness,
        arbMoment: model.arbMoment,
        arbTwistDeg: diag.arbTwistDeg,
        arbStretchMm: diag.arbStretchMm,
        cgX: model.xCG,
        cgProjectionX: model.px,
        cgProjectionZ: model.pz,
        forceError: model.forceError,
        momentXError: model.momentXError,
        momentZError: model.momentZError,
        frictionOk: model.frictionOk,
        equilibriumOk: model.equilibriumOk,
        contactOk: model.contactOk,
        liftedCount: model.liftedCount,
        diag,
        selfTests: tests.map((test) => ({ name: test.name, ok: test.ok, detail: test.detail })),
        camera: {
          theta: CAMERA.theta,
          localTheta: Number.isFinite(CAMERA.localTheta) ? CAMERA.localTheta : CAMERA.theta,
          phi: CAMERA.phi,
          zoom: CAMERA.zoom,
          radius: cameraDistance(),
          projection: CAMERA.projection,
          preset: CAMERA.preset,
          mode: CAMERA.mode || 'preset',
          headingLocked: Boolean(CAMERA.headingLocked),
          target: CAMERA.target.toArray(),
          transition: Boolean(CAMERA.transition)
        },
        pendingRebuild: PENDING.rebuild,
        setupRevision: typeof SETUP_REVISION === 'number' ? SETUP_REVISION : 0,
        selfTestRuns: UI.selfTestCache && UI.selfTestCache.runs ? Object.assign({}, UI.selfTestCache.runs) : { static: 0, dynamic: 0 },
        selfTestDynamic: {
          running: Boolean(UI.selfTestCache.dynamicRunning),
          revision: UI.selfTestCache.dynamicRevision,
          setupRevision: UI.selfTestCache.dynamicSetupRevision,
          token: UI.selfTestCache.dynamicToken
        },
        geometry: {
          sceneRevision: CAR.geometryRevision || null,
          physicsRevision: SIM && SIM.reference ? SIM.reference.geometryRevision : null,
          pending: PENDING.rebuild,
          policy: PENDING.lastPolicy,
          commitCount: PENDING.commits,
          mismatch: Boolean(CAR.diag.geometryMismatch),
          dims: {
            wheelbase: state.wheelbase,
            trackFront: state.trackFront,
            trackRear: state.trackRear,
            wheelRadius: state.wheelRadius,
            tireWidthF: state.tireWidthF,
            tireWidthR: state.tireWidthR
          }
        },
        assets: CAR.assets ? {
          totals: Object.assign({}, CAR.assets.totals),
          lastBuild: CAR.assets.lastBuild ? Object.assign({}, CAR.assets.lastBuild) : null,
          lastTeardown: CAR.assets.lastTeardown ? Object.assign({}, CAR.assets.lastTeardown) : null
        } : null,
        frameCount: UI.frameCount || 0,
        lifecycle: {
          disposed: appDisposed,
          suspended: appSuspended,
          contextLost: webglContextLost,
          consecutiveFrameErrors,
          frameScheduled: Boolean(frameRequest),
          lastFrameDt
        }
      };
    },
    setState: (patch, options = {}) => {
      if (!patch || typeof patch !== 'object') return window.FSApp.getSnapshot();
      const previous = cloneState(state);
      const merged = sanitizeState(patch, previous);
      const dimensionsChanged = geometrySignature(merged) !== geometrySignature(previous);
      const forced = options.rebuild === true;
      const rebuild = dimensionsChanged || forced;
      if (!rebuild && PENDING.rebuild) flushPendingRebuild();
      if (options.rebuild === false && dimensionsChanged) {
        console.warn('[FS-01] geometry dimensions changed; rebuild:false is ignored');
      }
      syncRigFromFlat(merged);
      if (Object.prototype.hasOwnProperty.call(patch, 'xray')) applyXray();
      if (Object.prototype.hasOwnProperty.call(patch, 'showTires') && typeof applyWheelVisibility === 'function') applyWheelVisibility();
      if (Object.prototype.hasOwnProperty.call(patch, 'cameraMode') && typeof setCameraMode === 'function') {
        setCameraMode(state.cameraMode);
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'excitationLoop') && typeof syncExcitationLoopLive === 'function') {
        syncExcitationLoopLive(state.excitationLoop);
      }
      const pedalChanged = Object.prototype.hasOwnProperty.call(patch, 'throttle') || Object.prototype.hasOwnProperty.call(patch, 'brake');
      if (SIM && typeof simSetDriverInput === 'function' && pedalChanged) {
        simSetDriverInput(SIM, { throttle: state.throttle, brake: state.brake });
        if (REPLAY.active) exitReplay({ resume: false, silent: true });
      }
      syncControlsFromState();
      const keys = Object.keys(patch);
      const nonInput = keys.some((key) => !INPUT_KEYS.has(key));
      if (nonInput) {
        const layers = [];
        if (keys.some((k) => SPEC_KEYS.has(k) || SETUP_ONLY_KEYS.has(k) || k === 'mass')) layers.push('setup');
        if (keys.some((k) => CONDITION_KEYS.has(k))) layers.push('condition');
        if (keys.some((k) => VIEW_KEYS.has(k))) layers.push('view');
        if (layers.length) persistRigLayers(layers);
      }
      refreshAll({ rebuild, reason: dimensionsChanged ? 'geometry' : (forced ? 'explicit' : 'params') });
      return window.FSApp.getSnapshot();
    },
    setSpec: (patch, options = {}) => commitRigLayerPatch('spec', patch, options),
    setSetup: (patch) => commitRigLayerPatch('setup', patch),
    setCondition: (patch) => commitRigLayerPatch('condition', patch),
    setInput: (patch) => commitRigLayerPatch('input', patch),
    setView: (patch) => commitRigLayerPatch('view', patch),
    computeTrim: (patch = null) => {
      if (typeof computeTrim !== 'function') return null;
      const merged = patch && typeof patch === 'object' ? sanitizeState(patch, state) : cloneState(state);
      return computeTrim(merged);
    },
    previewTrim: () => {
      if (!SIM) SIM = simCreate(state);
      const wasRunning = SIM.running;
      resetSimulationExperiment(SIM, state, { settle: 0 });
      SIM.running = wasRunning;
      stampReference(SIM, state);
      const model = simBuildModel(SIM, state);
      updateSceneFromModel(model);
      UI.refreshTelemetry(model);
      if (UI.syncSimControls) UI.syncSimControls(model);
      return window.FSApp.getSnapshot();
    },
    applyChassisPreset: (name) => {
      if (!CHASSIS_PRESETS[name]) return window.FSApp.getSnapshot();
      return commitRigLayerPatch('spec', { chassisPreset: name });
    },
    reset: () => {
      resetAll();
      return window.FSApp.getSnapshot();
    },
    setSimRunning: (running) => {
      const next = Boolean(running);
      if (next && REPLAY.active) {
        return exitReplay({ resume: true, silent: true });
      }
      if (SIM) SIM.running = next;
      if (UI.syncSimControls) UI.syncSimControls(activeDisplayModel());
      return window.FSApp.getSnapshot();
    },
    toggleSimRunning: () => {
      if (REPLAY.active) {
        return exitReplay({ resume: true, silent: true });
      }
      if (SIM) SIM.running = !SIM.running;
      if (UI.syncSimControls) UI.syncSimControls(activeDisplayModel());
      return window.FSApp.getSnapshot();
    },
    stepSimulation: (dtSec = 0.01) => stepSimulation(dtSec),
    seekReplay: (index) => seekReplay(index),
    seekReplayTime: (tSec) => seekReplayTime(tSec),
    exitReplay: (options = {}) => exitReplay(options),
    getReplayState: () => getReplayState(),
    resetDynamics: (options = {}) => {
      if (PENDING.rebuild) flushPendingRebuild();
      if (!SIM) SIM = simCreate(state);
      if (SIM.geometryRevision !== geometryRevisionFor(state)) {
        requestRebuild('geometry');
        return window.FSApp.getSnapshot();
      }
      const settle = Number.isFinite(options.settle) ? options.settle : 0;
      resetSimulationExperiment(SIM, state, { settle });
      if (UI.resetHealthHysteresis) UI.resetHealthHysteresis();
      SIM.advanceCarry = 0;
      stampReference(SIM, state);
      const model = simBuildModel(SIM, state);
      updateSceneFromModel(model);
      if (typeof snapCameraToCar === 'function') snapCameraToCar({ snapChaseYaw: true });
      UI.refreshTelemetry(model);
      if (UI.syncSimControls) UI.syncSimControls();
      return window.FSApp.getSnapshot();
    },
    impulse: (kind = 'heave', scale = 1) => {
      if (PENDING.rebuild) flushPendingRebuild();
      if (!SIM) SIM = simCreate(state);
      if (REPLAY.active) exitReplay({ resume: false, silent: true, skipRender: true });
      simApplyImpulse(SIM, kind, scale);
      if (typeof oscBeginRun === 'function') oscBeginRun('impulse' + kind.charAt(0).toUpperCase() + kind.slice(1), SIM.time, { duration: SIM_IMPULSE_SECONDS, tailDuration: 1.8 });
      if (UI.syncSimControls) UI.syncSimControls();
      return window.FSApp.getSnapshot();
    },
    runExcitation: (kind, params = {}) => {
      if (PENDING.rebuild) flushPendingRebuild();
      if (REPLAY.active) exitReplay({ resume: false, silent: true, skipRender: true });
      const preset = typeof EXCITATION_PRESETS !== 'undefined' ? EXCITATION_PRESETS[kind] : null;
      if (preset && preset.category === 'maneuver' && typeof simulationManeuver === 'function') {
        simulationManeuver(kind, params);
        return window.FSApp.getSnapshot();
      }
      if (!SIM) SIM = simCreate(state);
      if (typeof bindSimulationLoopHook === 'function') bindSimulationLoopHook(SIM);
      const excParams = Object.assign({}, params || {}, {
        loop: params && typeof params.loop === 'boolean' ? params.loop : Boolean(state.excitationLoop)
      });
      const exc = simStartExcitation(SIM, kind, excParams);
      if (exc) {
        RIG_CONFIG.input.excitation = {
          kind: exc.kind,
          label: exc.label,
          startTime: exc.startTime,
          duration: exc.duration,
          loop: Boolean(exc.loop),
          loopMode: exc.loopMode || 'continuous',
          cycleCount: exc.cycleCount || 1
        };
        if (typeof oscBeginRun === 'function') oscBeginRun(exc.kind, exc.startTime, { label: exc.label, duration: exc.duration, tailDuration: exc.tailDuration });
      }
      if (UI.syncSimControls) UI.syncSimControls();
      return window.FSApp.getSnapshot();
    },
    runManeuver: (kind, params = {}) => {
      if (PENDING.rebuild) flushPendingRebuild();
      if (typeof simulationManeuver === 'function') simulationManeuver(kind, params);
      return window.FSApp.getSnapshot();
    },
    stopExcitation: () => {
      if (SIM) simStopExcitation(SIM);
      RIG_CONFIG.input.excitation = null;
      if (typeof oscEndRun === 'function') oscEndRun();
      if (REPLAY.active) {
        exitReplay({ resume: false, silent: true });
      } else if (UI.syncSimControls) {
        UI.syncSimControls();
      }
      return window.FSApp.getSnapshot();
    },
    getOscilloscopeState: () => (typeof oscGetState === 'function' ? oscGetState() : null),
    createOscilloscopeSampleSink: () => (typeof oscCreateSampleSink === 'function' ? oscCreateSampleSink() : null),
    pinBaselineA: () => (typeof oscPinBaselineA === 'function' ? oscPinBaselineA() : null),
    clearBaselineA: () => (typeof oscClearBaselineA === 'function' ? oscClearBaselineA() : null),
    setOscChannel: (group) => {
      const res = typeof oscSetChannel === 'function' ? oscSetChannel(group) : null;
      $$('[data-osc-channel]').forEach((b) => {
        const active = b.dataset.oscChannel === group;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      return res;
    },
    advanceSimulation: (seconds = 0.5) => {
      if (PENDING.rebuild) flushPendingRebuild();
      if (!SIM) SIM = simCreate(state);
      if (REPLAY.active) exitReplay({ resume: false, silent: true, skipRender: true });
      const duration = clamp(Number(seconds) || 0, 0, 10);
      const carry = Number.isFinite(SIM.advanceCarry) ? SIM.advanceCarry : 0;
      const total = carry + duration;
      const steps = Math.floor((total + 1e-12) / SIM_DT);
      SIM.advanceCarry = total - steps * SIM_DT;
      for (let i = 0; i < steps; i += 1) simStep(SIM, SIM_DT);
      if (typeof simSyncPrevVisual === 'function') simSyncPrevVisual(SIM);
      const model = simBuildModel(SIM, state);
      updateSceneFromModel(model);
      UI.refreshTelemetry(model);
      if (UI.syncSimControls) UI.syncSimControls();
      return window.FSApp.getSnapshot();
    },
    openModel: UI.openModelModal,
    closeModel: UI.closeModelModal,
    getSuspensionPackaging: () => suspensionPackagingProbe(),
    getSceneProbe: () => ({
      springs: (CAR.springs || []).map((spring) => spring.lastA.distanceTo(spring.lastB)),
      wireLengths: SIM && SIM.reference && SIM.reference.suspension
        ? SIM.reference.suspension.design.map((row) => row.length0)
        : [],
      rockerAngles: (CAR.corners || []).map((corner) => corner.angle),
      torsionTwistDeg: Array.isArray(CAR.diag.torsionTwistDeg) ? CAR.diag.torsionTwistDeg.slice() : [],
      torsionBars: (CAR.torsionBars || []).map((tb) => ({
        corner: tb.corner.key,
        rockerDeltaDeg: Number.isFinite(tb.twistDeg) ? tb.twistDeg : 0,
        visualEndDeg: Number.isFinite(tb.visualEndDeg) ? tb.visualEndDeg : 0,
        vernierNeedleDeg: tb.vernierNeedle ? tb.vernierNeedle.rotation.z * RAD : 0,
        hubKeyDatumDeg: tb.corner && tb.corner.rocker && Number.isFinite(tb.corner.rocker.hubKeyDatum) ? tb.corner.rocker.hubKeyDatum * RAD : 0,
        torqueNm: Number.isFinite(tb.torqueNm) ? tb.torqueNm : 0,
        deltaTorqueNm: Number.isFinite(tb.deltaTorqueNm) ? tb.deltaTorqueNm : 0,
        colorHex: tb.material ? tb.material.color.getHexString() : '',
        emissiveIntensity: tb.material ? tb.material.emissiveIntensity : 0,
        ringAnglesDeg: Array.isArray(tb.ringSampleDeg) ? tb.ringSampleDeg.slice() : []
      })),
      arbs: (CAR.arbs || []).map((arb) => ({
        axle: arb.axle,
        polaritySign: arb.polaritySign || 1,
        kinematicTwistDeg: Number.isFinite(arb.kinematicTwistDeg) ? arb.kinematicTwistDeg : 0,
        signedTwistDeg: Number.isFinite(arb.signedTwistDeg) ? arb.signedTwistDeg : 0,
        visualSpanDeg: Number.isFinite(arb.visualSpanDeg) ? arb.visualSpanDeg : 0,
        arbForceN: Number.isFinite(arb.arbForceN) ? arb.arbForceN : 0,
        torqueNm: Number.isFinite(arb.torqueNm) ? arb.torqueNm : 0,
        colorHex: arb.barMaterial ? arb.barMaterial.color.getHexString() : '',
        emissiveIntensity: arb.barMaterial ? arb.barMaterial.emissiveIntensity : 0,
        ringAnglesDeg: Array.isArray(arb.ringSampleDeg) ? arb.ringSampleDeg.slice() : []
      })),
      torqueOverlay: {
        visible: Boolean(CAR.torqueOverlay && CAR.torqueOverlay.visible),
        arrows: (CAR.torqueArrows || []).map((arrow) => ({
          key: arrow.key,
          kind: arrow.kind,
          visible: Boolean(arrow.group && arrow.group.visible),
          sweepDeg: Number.isFinite(arrow.sweepDeg) ? arrow.sweepDeg : 0,
          direction: arrow.direction || 0,
          colorHex: arrow.material ? arrow.material.color.getHexString() : ''
        }))
      },
      wheelPos: (CAR.corners || []).map((corner) => (corner.wheelRoot ? corner.wheelRoot.position.toArray() : null)),
      tiresVisible: (CAR.tyreGroups || []).map((group) => Boolean(group && group.visible)),
      wheelSpinZ: (CAR.corners || []).map((corner) => (corner.spinner ? corner.spinner.rotation.z : 0)),
      rackShiftMm: CAR.diag.rackTravelMm,
      stretch: {
        susp: CAR.diag.maxSuspLinkStretchMm,
        tie: CAR.diag.tieRodStretchMm,
        push: CAR.diag.pushRodStretchMm,
        arb: CAR.diag.arbStretchMm
      },
      solverOk: CAR.diag.rockerSolveOk,
      solverState: solverStateOf(UI.lastModel),
      rockerResidualMm: UI.lastModel && Array.isArray(UI.lastModel.rockerResidualMm) ? UI.lastModel.rockerResidualMm.slice() : [],
      loadArrowHeights: (S.loadArrows || []).map((entry) => entry.arrow.shaft.scale.y + entry.arrow.head),
      aeroCopPos: Array.isArray(S.aeroCopPos) ? S.aeroCopPos.slice() : [0, 0, 0],
      aeroArrowLen: Number.isFinite(S.aeroArrowLen) ? S.aeroArrowLen : 0,
      aeroFlapAngles: CAR.diag && CAR.diag.aeroFlapAngles ? Object.assign({}, CAR.diag.aeroFlapAngles) : null,
      geometryRevision: CAR.geometryRevision || null,
      physicsRevision: SIM && SIM.reference ? SIM.reference.geometryRevision : null,
      geometryMismatch: Boolean(CAR.diag.geometryMismatch),
      cameraFraming: cameraFramingProbe()
    }),
    runSelfTests: () => runSelfTests(state),
    runDynamicSelfTests: () => runDynamicSelfTests(state),
    dispose: disposeApp,
    getAssetStats: () => {
      let assetPack = null;
      if (typeof FS_CAR_ASSET_CACHE !== 'undefined' && FS_CAR_ASSET_CACHE && FS_CAR_ASSET_CACHE.parts) {
        let tris = 0;
        let verts = 0;
        FS_CAR_ASSET_CACHE.parts.forEach((p) => {
          verts += p.positions ? p.positions.length / 3 : 0;
          tris += p.indices ? p.indices.length / 3 : 0;
        });
        assetPack = {
          parts: FS_CAR_ASSET_CACHE.parts.size,
          verts: Math.round(verts),
          tris: Math.round(tris),
          compressedBytes: FS_CAR_ASSET_CACHE.compressedBytes,
          rawBytes: FS_CAR_ASSET_CACHE.rawBytes
        };
      }
      return {
        totals: CAR.assets ? Object.assign({}, CAR.assets.totals) : null,
        lastBuild: CAR.assets && CAR.assets.lastBuild ? Object.assign({}, CAR.assets.lastBuild) : null,
        lastTeardown: CAR.assets && CAR.assets.lastTeardown ? Object.assign({}, CAR.assets.lastTeardown) : null,
        assetPack,
        renderer: S.renderer ? { geometries: S.renderer.info.memory.geometries, textures: S.renderer.info.memory.textures, programs: S.renderer.info.programs ? S.renderer.info.programs.length : 0 } : null
      };
    },
    setOscDockCollapsed: (collapsed) => {
      if (typeof UI.setOscDockCollapsed === 'function') UI.setOscDockCollapsed(collapsed, { user: true, immediate: true });
    },
    setActiveControlTab: (tabId) => {
      if (typeof UI.setActiveControlTab === 'function') UI.setActiveControlTab(tabId);
    },
    setZenMode: (enabled) => {
      if (typeof UI.setZenMode === 'function') UI.setZenMode(enabled);
    },
    exportScreenshot,
    setCameraPreset,
    setCameraMode: (mode, options) => {
      if (typeof setCameraMode === 'function') setCameraMode(mode, options);
      if (typeof updateCameraModeChips === 'function') updateCameraModeChips();
      return window.FSApp.getSnapshot();
    },
    setCameraProjection
  };
}

function scheduleFrame() {
  if (frameRequest || appDisposed || appSuspended || webglContextLost || !booted) return;
  frameRequest = requestAnimationFrame(animate);
}

function cancelFrame() {
  if (frameRequest) cancelAnimationFrame(frameRequest);
  frameRequest = 0;
}

function animate(now) {
  frameRequest = 0;
  if (appDisposed || appSuspended || webglContextLost || !booted || !S.renderer || !S.scene || !S.camera) return;
  try {
    // A BFCache restore or tab wakeup starts a fresh frame clock instead of
    // integrating the time spent outside the active page. The first callback
    // therefore has dt=0.
    const frameDt = lastFrameTime ? Math.max(0, (now - lastFrameTime) / 1000) : 0;
    lastFrameTime = now;
    lastFrameDt = frameDt;

    UI.frameCount = (UI.frameCount || 0) + 1;
    processPendingRebuild(now);

    if (SIM && !REPLAY.active) {
      const rate = Number.isFinite(state.playbackRate) ? state.playbackRate : 1;
      const prevAcc = SIM.accumulator;
      const steps = simAdvance(SIM, frameDt * rate);
      const visualAdvanced = steps > 0 || (SIM.running && Math.abs(SIM.accumulator - prevAcc) > 1e-9) || !UI.lastDynamicUpdate;
      if (visualAdvanced) {
        const alpha = SIM.running ? clamp(SIM.accumulator / SIM_DT, 0, 1) : 1;
        const renderModel = simBuildModel(SIM, state, { alpha });
        updateSceneFromModel(renderModel, { updateLabels: false });
        UI.lastDynamicUpdate = now;
        if (!UI.lastTelemetryAt || now - UI.lastTelemetryAt > 110) {
          UI.lastTelemetryAt = now;
          const exactModel = alpha < 1 - 1e-6 ? simBuildModel(SIM, state) : renderModel;
          UI.refreshTelemetry(exactModel);
        }
      }
    }

    if (typeof oscDraw === 'function' && typeof OSC !== 'undefined' && OSC && OSC.dirty) {
      oscDraw(false);
    }

    updateCamera(Math.min(frameDt, 0.05));
    S.scene.updateMatrixWorld(false);
    if (UI.initialized) UI.updateLabelPositions();
    S.renderer.render(S.scene, S.camera);

    if (!firstFrameRendered) {
      firstFrameRendered = true;
      const wait = Math.max(0, 480 - (now - loaderShownAt));
      loaderTimer = window.setTimeout(() => {
        loaderTimer = 0;
        if (appDisposed) return;
        const loading = document.getElementById('loading');
        if (loading) loading.classList.add('is-done');
        document.documentElement.dataset.fsReady = '1';
        if (window.FSApp) window.FSApp.ready = true;
      }, wait);
    }

    consecutiveFrameErrors = 0;
    scheduleFrame();
  } catch (error) {
    consecutiveFrameErrors += 1;
    console.error('[FS-01] render loop error (' + consecutiveFrameErrors + '/' + MAX_CONSECUTIVE_FRAME_ERRORS + '):', error);
    if (consecutiveFrameErrors >= MAX_CONSECUTIVE_FRAME_ERRORS) {
      if (SIM) SIM.running = false;
      if (UI.syncSimControls) UI.syncSimControls();
      if (typeof showToast === 'function') showToast('渲染循环连续异常，已暂停仿真');
      showFatalError(error);
      return;
    }
    lastFrameTime = 0;
    scheduleFrame();
  }
}

function onVisibilityChange() {
  if (appDisposed || !booted) return;
  if (document.hidden) {
    cancelFrame();
    lastFrameTime = 0;
    lastFrameDt = 0;
    return;
  }
  if (!appSuspended && !webglContextLost) {
    lastFrameTime = 0;
    lastFrameDt = 0;
    scheduleFrame();
  }
}

function onWebGLContextLost(event) {
  if (event && typeof event.preventDefault === 'function') event.preventDefault();
  webglContextLost = true;
  cancelFrame();
  lastFrameTime = 0;
  lastFrameDt = 0;
  if (typeof showToast === 'function') showToast('WebGL 渲染上下文已丢失，等待浏览器恢复…');
}

function onWebGLContextRestored() {
  if (appDisposed) return;
  webglContextLost = false;
  consecutiveFrameErrors = 0;
  lastFrameTime = 0;
  lastFrameDt = 0;
  if (typeof setupEnvironment === 'function' && S.renderer && S.scene) {
    try { setupEnvironment(); } catch (_) { /* noop */ }
  }
  if (typeof resizeScene === 'function') resizeScene();
  if (booted && !appSuspended && !document.hidden) scheduleFrame();
  if (typeof showToast === 'function') showToast('WebGL 渲染上下文已恢复');
}

function onPageHide(event) {
  if (event.persisted) {
    appSuspended = true;
    cancelFrame();
    lastFrameTime = 0;
    lastFrameDt = 0;
    return;
  }
  disposeApp();
}

function onPageShow(event) {
  if (!event.persisted || appDisposed) return;
  appSuspended = false;
  lastFrameTime = 0;
  lastFrameDt = 0;
  if (!document.hidden && !webglContextLost) scheduleFrame();
}

function disposeApp() {
  if (appDisposed) return CAR.assets.lastTeardown;
  appDisposed = true;
  appSuspended = false;
  webglContextLost = false;
  consecutiveFrameErrors = 0;
  booted = false;
  cancelFrame();
  window.clearTimeout(loaderTimer);
  loaderTimer = 0;
  window.removeEventListener('pagehide', onPageHide);
  window.removeEventListener('pageshow', onPageShow);
  document.removeEventListener('visibilitychange', onVisibilityChange);
  if (webglCanvas) {
    webglCanvas.removeEventListener('webglcontextlost', onWebGLContextLost, false);
    webglCanvas.removeEventListener('webglcontextrestored', onWebGLContextRestored, false);
    webglCanvas = null;
  }
  PENDING.rebuild = false;
  clearReplayState();
  if (typeof oscSetScrubHandlers === 'function') oscSetScrubHandlers(null, null);
  teardownUI();
  const result = teardownScene();
  if (window.FSApp) window.FSApp.ready = false;
  return result;
}

function boot() {
  if (booted) return;
  try {
    loaderShownAt = performance.now();
    const restored = loadPersistedState();
    if (restored) syncRigFromFlat(restored);
    else syncRigFromFlat(state);
    const restoredCameraMode = state.cameraMode || 'preset';

    initScene();
    const initialSettle = (state.regime === 'cruise' || state.regime === 'corner') ? 0 : 1.8;
    SIM = simCreate(state, { settle: initialSettle });
    if (typeof oscBindSimulation === 'function') oscBindSimulation(SIM);
    if (typeof bindSimulationLoopHook === 'function') bindSimulationLoopHook(SIM);
    stampReference(SIM, state);
    const initialModel = simBuildModel(SIM, state);
    S.roadGroup.quaternion.copy(initialModel.frame.q);
    S.roadGroup.updateMatrixWorld(true);
    buildCar(initialModel);
    updateSceneFromModel(initialModel);

    initUI();
    if (typeof oscSetScrubHandlers === 'function') {
      oscSetScrubHandlers(
        (index) => { seekReplay(index, { syncOsc: false }); },
        () => { exitReplay({ restoreRunning: true, silent: true, skipOscSync: true }); }
      );
    }
    if (
      state.venue === 'provingGround' &&
      (restoredCameraMode === 'followOrbit' || restoredCameraMode === 'chase') &&
      typeof setCameraMode === 'function'
    ) {
      setCameraMode(restoredCameraMode, { immediate: true });
    } else if (typeof snapCameraToCar === 'function') {
      snapCameraToCar({ snapChaseYaw: true });
    }
    UI.refreshTelemetry(initialModel);
    UI.refreshSelfTests({ dynamic: false });
    syncControlsFromState();
    persistState();
    bindGlobalAPI();
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', onVisibilityChange);
    if (S.renderer && S.renderer.domElement) {
      webglCanvas = S.renderer.domElement;
      webglCanvas.addEventListener('webglcontextlost', onWebGLContextLost, false);
      webglCanvas.addEventListener('webglcontextrestored', onWebGLContextRestored, false);
    }

    booted = true;
    lastFrameTime = 0;
    lastFrameDt = 0;
    scheduleFrame();

    console.info('[FS-01] stage 02 dynamic chassis v' + APP_VERSION + ' ready');
  } catch (error) {
    showFatalError(error);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
