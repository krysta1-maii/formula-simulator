/* =========================================================================
   02-excitation.js — 7-post shaker road displacement & parametric impulse generator
   ========================================================================= */

const EXCITATION_PRESETS = Object.freeze({
  kerbStrike: Object.freeze({
    kind: 'kerbStrike',
    label: '单侧吃路肩',
    category: 'road',
    loopMode: 'continuous',
    amplitudeMm: 25,
    speedKph: 120,
    side: 'left',
    pulseLengthM: 2.2,
    duration: 1.8
  }),
  kerbSawtooth: Object.freeze({
    kind: 'kerbSawtooth',
    label: '连续锯齿路肩',
    category: 'road',
    loopMode: 'continuous',
    amplitudeMm: 18,
    freqHz: 8,
    speedKph: 110,
    side: 'left',
    cycles: 6,
    duration: 2.2
  }),
  heaveSweep: Object.freeze({
    kind: 'heaveSweep',
    label: '同相升沉扫频',
    category: 'road',
    loopMode: 'continuous',
    amplitudeMm: 10,
    fStartHz: 1.0,
    fEndHz: 8.0,
    sweepDuration: 3.2,
    duration: 4.0
  }),
  rollWarp: Object.freeze({
    kind: 'rollWarp',
    label: '反相侧倾激励',
    category: 'road',
    loopMode: 'continuous',
    amplitudeMm: 12,
    fStartHz: 1.0,
    fEndHz: 6.0,
    sweepDuration: 2.7,
    duration: 3.5
  }),
  impulseHeave: Object.freeze({
    kind: 'impulseHeave',
    label: '垂向脉冲',
    category: 'impulse',
    loopMode: 'continuous',
    impulseKind: 'heave',
    scale: 1.0,
    duration: 0.12
  }),
  impulseRoll: Object.freeze({
    kind: 'impulseRoll',
    label: '侧倾脉冲',
    category: 'impulse',
    loopMode: 'continuous',
    impulseKind: 'roll',
    scale: 1.0,
    duration: 0.12
  }),
  impulsePitch: Object.freeze({
    kind: 'impulsePitch',
    label: '俯仰脉冲',
    category: 'impulse',
    loopMode: 'continuous',
    impulseKind: 'pitch',
    scale: 1.0,
    duration: 0.12
  }),
  launch: Object.freeze({
    kind: 'launch',
    label: '起步加速',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'static',
    defaultSpeedKph: 0,
    defaultSpeedHold: false,
    throttlePeak: 0.64,
    duration: 3.8
  }),
  heavyBrake: Object.freeze({
    kind: 'heavyBrake',
    label: '高速重刹',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 200,
    defaultSpeedHold: false,
    brakePeak: 0.345,
    duration: 4.5
  }),
  trailBrake: Object.freeze({
    kind: 'trailBrake',
    label: '带刹入弯',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 160,
    defaultSpeedHold: false,
    brakePeak: 0.32,
    steerDeg: 3.2,
    duration: 3.5
  }),
  stepSteer: Object.freeze({
    kind: 'stepSteer',
    label: '阶跃转向',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 140,
    defaultSpeedHold: true,
    steerDeg: 2.2,
    duration: 3.5
  }),
  chicaneFlick: Object.freeze({
    kind: 'chicaneFlick',
    label: 'S 弯翻身',
    category: 'maneuver',
    loopMode: 'continuous',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 150,
    defaultSpeedHold: true,
    steerDeg: 2.2,
    duration: 3.4
  }),
  exitPower: Object.freeze({
    kind: 'exitPower',
    label: '出弯给油',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 85,
    defaultSpeedHold: false,
    steerDeg: 3.2,
    throttlePeak: 0.34,
    duration: 3.2
  }),
  aeroHeavyBrake: Object.freeze({
    kind: 'aeroHeavyBrake',
    label: '300→80 高速重刹',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 300,
    defaultSpeedHold: false,
    brakePeak: 0.385,
    duration: 3.4
  }),
  aeroHighSpeedKerb: Object.freeze({
    kind: 'aeroHighSpeedKerb',
    label: '290 高速吃路肩',
    category: 'maneuver',
    loopMode: 'continuous',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 290,
    defaultSpeedHold: true,
    amplitudeMm: 22,
    pulseLengthM: 3.0,
    side: 'left',
    duration: 1.8
  }),
  aeroSlowSteer: Object.freeze({
    kind: 'aeroSlowSteer',
    label: '90 慢弯阶跃',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 90,
    defaultSpeedHold: true,
    steerDeg: 3.8,
    duration: 3.2
  }),
  aeroFastSteer: Object.freeze({
    kind: 'aeroFastSteer',
    label: '240 快弯阶跃',
    category: 'maneuver',
    loopMode: 'reset',
    defaultVenue: 'provingGround',
    defaultRegime: 'cruise',
    defaultSpeedKph: 240,
    defaultSpeedHold: true,
    steerDeg: 1.2,
    duration: 3.2
  })
});

function excitationCreate(kind, startTime = 0, params = {}) {
  const preset = EXCITATION_PRESETS[kind];
  if (!preset) return null;
  const merged = Object.assign({}, preset, params || {});
  const duration = Math.max(0.05, Number.isFinite(Number(merged.duration)) ? Number(merged.duration) : preset.duration);
  const loopMode = merged.loopMode === 'reset' || merged.loopMode === 'continuous'
    ? merged.loopMode
    : (preset.loopMode || (preset.category === 'maneuver' ? 'reset' : 'continuous'));
  const initParams = params && typeof params === 'object' ? Object.assign({}, params) : {};
  delete initParams.cycleCount;
  return {
    kind: preset.kind,
    label: merged.label || preset.label,
    category: preset.category,
    loopMode,
    loop: Boolean(merged.loop),
    cycleCount: Math.max(1, Math.round(Number(merged.cycleCount) || 1)),
    initParams,
    startTime: Number.isFinite(startTime) ? startTime : 0,
    duration,
    tailDuration: preset.category === 'road' ? 0.6 : (preset.category === 'maneuver' ? 0.4 : 1.4),
    defaultVenue: preset.defaultVenue || null,
    defaultRegime: preset.defaultRegime || null,
    defaultSpeedKph: Number.isFinite(merged.speedKph) ? clamp(Number(merged.speedKph), 0, 330) : (preset.defaultSpeedKph || 0),
    defaultSpeedHold: typeof merged.speedHold === 'boolean' ? merged.speedHold : Boolean(preset.defaultSpeedHold),
    params: {
      amplitudeMm: clamp(Number(merged.amplitudeMm != null ? merged.amplitudeMm : (preset.amplitudeMm || 0)), 0, 45),
      speedKph: clamp(Number(merged.speedKph != null ? merged.speedKph : (preset.speedKph != null ? preset.speedKph : (preset.defaultSpeedKph || 120))), 0, 340),
      side: merged.side === 'right' ? 'right' : 'left',
      pulseLengthM: clamp(Number(merged.pulseLengthM != null ? merged.pulseLengthM : (preset.pulseLengthM || 2.2)), 0.6, 8.0),
      freqHz: clamp(Number(merged.freqHz != null ? merged.freqHz : (preset.freqHz || 8)), 1, 20),
      cycles: clamp(Math.round(Number(merged.cycles != null ? merged.cycles : (preset.cycles || 6))), 1, 16),
      fStartHz: clamp(Number(merged.fStartHz != null ? merged.fStartHz : (preset.fStartHz || 1)), 0.5, 15),
      fEndHz: clamp(Number(merged.fEndHz != null ? merged.fEndHz : (preset.fEndHz || 8)), 0.5, 15),
      sweepDuration: clamp(Number(merged.sweepDuration != null ? merged.sweepDuration : (preset.sweepDuration || Math.max(0.5, duration - 0.8))), 0.2, duration),
      scale: clamp(Number(merged.scale != null ? merged.scale : (preset.scale || 1)), 0.2, 2.5),
      steerDeg: clamp(Number(merged.steerDeg != null ? merged.steerDeg : (preset.steerDeg || 6)), -18, 18),
      throttlePeak: clamp(Number(merged.throttlePeak != null ? merged.throttlePeak : (preset.throttlePeak != null ? preset.throttlePeak : 1)), 0, 1),
      brakePeak: clamp(Number(merged.brakePeak != null ? merged.brakePeak : (preset.brakePeak != null ? preset.brakePeak : 1)), 0, 1),
      speedHold: typeof merged.speedHold === 'boolean' ? merged.speedHold : Boolean(preset.defaultSpeedHold),
      impulseKind: preset.impulseKind || null
    }
  };
}

const _excEnvScratch = { w: 0, dw: 0 };
const _excFrontScratch = { y: 0, dy: 0 };
const _excRearScratch = { y: 0, dy: 0 };
const _excWaveScratch = { y: 0, dy: 0 };

/** Smooth C1 cosine taper window on [0, total] with ramp width ramp. */
function excitationWindow(tau, total, ramp, out) {
  const res = out || { w: 0, dw: 0 };
  if (tau <= 0 || tau >= total) { res.w = 0; res.dw = 0; return res; }
  const r = Math.min(ramp, total * 0.45);
  if (r <= 1e-9) { res.w = 1; res.dw = 0; return res; }
  if (tau < r) {
    const a = (Math.PI * tau) / r;
    res.w = 0.5 * (1 - Math.cos(a));
    res.dw = (0.5 * Math.PI / r) * Math.sin(a);
    return res;
  }
  if (tau > total - r) {
    const u = total - tau;
    const a = (Math.PI * u) / r;
    res.w = 0.5 * (1 - Math.cos(a));
    res.dw = -(0.5 * Math.PI / r) * Math.sin(a);
    return res;
  }
  res.w = 1;
  res.dw = 0;
  return res;
}

/** Single C1 raised-cosine kerb pulse on [t0, t0 + width]. */
function evalKerbPulse(t, t0, width, ampM, out) {
  const res = out || { y: 0, dy: 0 };
  const tau = t - t0;
  if (tau <= 0 || tau >= width || width <= 1e-6) { res.y = 0; res.dy = 0; return res; }
  const w = (2 * Math.PI) / width;
  const phase = w * tau;
  res.y = 0.5 * ampM * (1 - Math.cos(phase));
  res.dy = 0.5 * ampM * w * Math.sin(phase);
  return res;
}

/** Smooth windowed sawtooth kerb burst on [t0, t0 + burst]. */
function evalSawtoothBurst(t, t0, burst, freqHz, ampM, out) {
  const res = out || { y: 0, dy: 0 };
  const tau = t - t0;
  if (tau <= 0 || tau >= burst || burst <= 1e-6) { res.y = 0; res.dy = 0; return res; }
  const ramp = Math.min(0.5 / Math.max(freqHz, 0.5), burst * 0.25);
  const env = excitationWindow(tau, burst, ramp, _excEnvScratch);
  const omega = 2 * Math.PI * freqHz;
  const th = omega * tau;
  // Smooth asymmetric tooth in [0, ~1.12], normalized by 1.12 so peak <= ampM.
  const norm = 1 / 1.12;
  const raw = 0.5 * (1 - Math.cos(th) + 0.24 * Math.sin(2 * th)) * norm;
  const dRaw = 0.5 * (omega * Math.sin(th) + 0.48 * omega * Math.cos(2 * th)) * norm;
  const y = ampM * env.w * raw;
  // Differentiate the same non-negative function that is returned. On a
  // clipped platform the analytical derivative is exactly zero.
  if (y <= 0) { res.y = 0; res.dy = 0; return res; }
  res.y = y;
  res.dy = ampM * (env.dw * raw + env.w * dRaw);
  return res;
}

/** Smooth linear chirp sine wave on [0, sweepDuration] with cosine taper. */
function evalChirp(tau, sweepDuration, f0, f1, ampM, out) {
  const res = out || { y: 0, dy: 0 };
  if (tau <= 0 || tau >= sweepDuration || sweepDuration <= 1e-6) { res.y = 0; res.dy = 0; return res; }
  const ramp = Math.min(0.2, sweepDuration * 0.15);
  const env = excitationWindow(tau, sweepDuration, ramp, _excEnvScratch);
  const k = (f1 - f0) / sweepDuration;
  const fInst = f0 + k * tau;
  const phase = 2 * Math.PI * (f0 * tau + 0.5 * k * tau * tau);
  const dPhase = 2 * Math.PI * fInst;
  const s = Math.sin(phase);
  const c = Math.cos(phase);
  res.y = ampM * env.w * s;
  res.dy = ampM * (env.dw * s + env.w * dPhase * c);
  return res;
}

const _excControls = {
  steerDeg: 0,
  throttle: 0,
  brake: 0,
  speedHold: false
};

const _excOut = {
  active: false,
  done: true,
  progress: 1,
  elapsed: 0,
  hasRoad: false,
  roadY: [0, 0, 0, 0],
  roadVelY: [0, 0, 0, 0],
  controls: null,
  bodyForceRoad: null,
  bodyForceOffset: null,
  bodyForceAtCg: false
};

function smoothRamp(t, t0, t1, y0, y1) {
  if (t <= t0) return y0;
  if (t >= t1 || t1 <= t0) return y1;
  const u = (t - t0) / (t1 - t0);
  const s = u * u * (3 - 2 * u);
  return y0 + (y1 - y0) * s;
}

/**
 * Deterministic evaluation of an active excitation at simTime.
 * Returns reusable scalar buffers (roadY, roadVelY, controls) to avoid per-substep GC.
 */
function excitationEvaluate(excitation, simTime, context = {}) {
  const roadY = _excOut.roadY;
  const roadVelY = _excOut.roadVelY;
  roadY[0] = 0; roadY[1] = 0; roadY[2] = 0; roadY[3] = 0;
  roadVelY[0] = 0; roadVelY[1] = 0; roadVelY[2] = 0; roadVelY[3] = 0;
  _excOut.hasRoad = false;
  _excOut.controls = null;
  _excOut.bodyForceRoad = null;
  _excOut.bodyForceOffset = null;
  _excOut.bodyForceAtCg = false;

  if (!excitation) {
    _excOut.active = false;
    _excOut.done = true;
    _excOut.progress = 1;
    _excOut.elapsed = 0;
    return _excOut;
  }

  const elapsed = simTime - excitation.startTime;
  const duration = excitation.duration;
  if (elapsed < 0 || elapsed >= duration) {
    _excOut.active = false;
    _excOut.done = elapsed >= duration;
    _excOut.progress = elapsed < 0 ? 0 : 1;
    _excOut.elapsed = Math.max(0, elapsed);
    return _excOut;
  }

  const p = excitation.params;
  const L = Number.isFinite(context.wheelbase) ? context.wheelbase : 3.55;
  const ampM = (p.amplitudeMm || 0) / 1000;
  const kind = excitation.kind;

  if (kind === 'kerbStrike') {
    const v = Math.max(5, p.speedKph / 3.6);
    const delayRear = L / v;
    const width = p.pulseLengthM / v;
    const lead = 0.05;
    const front = evalKerbPulse(elapsed, lead, width, ampM, _excFrontScratch);
    const rear = evalKerbPulse(elapsed, lead + delayRear, width, ampM, _excRearScratch);
    const idxF = p.side === 'right' ? 1 : 0;
    const idxR = p.side === 'right' ? 3 : 2;
    roadY[idxF] = front.y;
    roadVelY[idxF] = front.dy;
    roadY[idxR] = rear.y;
    roadVelY[idxR] = rear.dy;
    _excOut.hasRoad = true;
  } else if (kind === 'kerbSawtooth') {
    const v = Math.max(5, p.speedKph / 3.6);
    const delayRear = L / v;
    const burst = p.cycles / Math.max(p.freqHz, 1);
    const lead = 0.05;
    const front = evalSawtoothBurst(elapsed, lead, burst, p.freqHz, ampM, _excFrontScratch);
    const rear = evalSawtoothBurst(elapsed, lead + delayRear, burst, p.freqHz, ampM, _excRearScratch);
    const idxF = p.side === 'right' ? 1 : 0;
    const idxR = p.side === 'right' ? 3 : 2;
    roadY[idxF] = front.y;
    roadVelY[idxF] = front.dy;
    roadY[idxR] = rear.y;
    roadVelY[idxR] = rear.dy;
    _excOut.hasRoad = true;
  } else if (kind === 'heaveSweep') {
    const w = evalChirp(elapsed, p.sweepDuration, p.fStartHz, p.fEndHz, ampM, _excWaveScratch);
    roadY[0] = w.y; roadY[1] = w.y; roadY[2] = w.y; roadY[3] = w.y;
    roadVelY[0] = w.dy; roadVelY[1] = w.dy; roadVelY[2] = w.dy; roadVelY[3] = w.dy;
    _excOut.hasRoad = true;
  } else if (kind === 'rollWarp') {
    const w = evalChirp(elapsed, p.sweepDuration, p.fStartHz, p.fEndHz, ampM, _excWaveScratch);
    // Left (+u) vs Right (-u) anti-phase excitation drives roll and ARB.
    roadY[0] = w.y; roadY[1] = -w.y; roadY[2] = w.y; roadY[3] = -w.y;
    roadVelY[0] = w.dy; roadVelY[1] = -w.dy; roadVelY[2] = w.dy; roadVelY[3] = -w.dy;
    _excOut.hasRoad = true;
  } else if (excitation.category === 'maneuver') {
    let steerDeg = 0;
    let throttle = 0;
    let brake = 0;
    let speedHold = Boolean(p.speedHold);
    if (kind === 'launch') {
      const bite = 0.86 * p.throttlePeak;
      if (elapsed < 0.20) throttle = smoothRamp(elapsed, 0, 0.20, 0, bite);
      else if (elapsed < duration - 0.22) throttle = smoothRamp(elapsed, 0.20, duration - 0.22, bite, p.throttlePeak);
      else throttle = smoothRamp(elapsed, duration - 0.22, duration, p.throttlePeak, 0);
    } else if (kind === 'heavyBrake') {
      const tailBrake = 0.77 * p.brakePeak;
      if (elapsed < 0.10) brake = 0;
      else if (elapsed < 0.32) brake = smoothRamp(elapsed, 0.10, 0.32, 0, p.brakePeak);
      else if (elapsed < 0.65) brake = p.brakePeak;
      else brake = smoothRamp(elapsed, 0.65, Math.max(1.2, duration - 0.9), p.brakePeak, tailBrake);
    } else if (kind === 'aeroHeavyBrake') {
      // High-speed 300 -> 80 km/h constant-pressure braking: high downforce holds
      // the tyres early, then downforce decay triggers late-braking front lockup.
      if (elapsed < 0.08) brake = 0;
      else if (elapsed < 0.24) brake = smoothRamp(elapsed, 0.08, 0.24, 0, p.brakePeak);
      else if (elapsed < duration - 0.55) brake = p.brakePeak;
      else brake = smoothRamp(elapsed, duration - 0.55, duration - 0.25, p.brakePeak, 0);
    } else if (kind === 'aeroHighSpeedKerb') {
      // 290 km/h cruise over a single-side kerb: aero compression + kerb stroke.
      const v = Math.max(15, p.speedKph / 3.6);
      const delayRear = L / v;
      const width = p.pulseLengthM / v;
      const lead = 0.20;
      const front = evalKerbPulse(elapsed, lead, width, ampM, _excFrontScratch);
      const rear = evalKerbPulse(elapsed, lead + delayRear, width, ampM, _excRearScratch);
      const idxF = p.side === 'right' ? 1 : 0;
      const idxR = p.side === 'right' ? 3 : 2;
      roadY[idxF] = front.y;
      roadVelY[idxF] = front.dy;
      roadY[idxR] = rear.y;
      roadVelY[idxR] = rear.dy;
      _excOut.hasRoad = true;
    } else if (kind === 'trailBrake') {
      if (elapsed < 0.12) {
        brake = 0; steerDeg = 0;
      } else if (elapsed < 0.22) {
        brake = smoothRamp(elapsed, 0.12, 0.22, 0, p.brakePeak);
      } else if (elapsed < 0.72) {
        brake = p.brakePeak;
      } else if (elapsed < 1.52) {
        brake = smoothRamp(elapsed, 0.72, 1.52, p.brakePeak, 0);
        steerDeg = smoothRamp(elapsed, 0.72, 1.52, 0, p.steerDeg);
      } else if (elapsed < duration - 0.3) {
        steerDeg = p.steerDeg;
      } else {
        steerDeg = smoothRamp(elapsed, duration - 0.3, duration, p.steerDeg, 0);
      }
    } else if (kind === 'stepSteer' || kind === 'aeroSlowSteer' || kind === 'aeroFastSteer') {
      if (elapsed < 0.25) steerDeg = 0;
      else if (elapsed < 0.40) steerDeg = smoothRamp(elapsed, 0.25, 0.40, 0, p.steerDeg);
      else steerDeg = p.steerDeg;
    } else if (kind === 'chicaneFlick') {
      if (elapsed < 0.20) steerDeg = 0;
      else if (elapsed < 0.35) steerDeg = smoothRamp(elapsed, 0.20, 0.35, 0, p.steerDeg);
      else if (elapsed < 1.15) steerDeg = p.steerDeg;
      else if (elapsed < 1.40) steerDeg = smoothRamp(elapsed, 1.15, 1.40, p.steerDeg, -p.steerDeg);
      else if (elapsed < 2.45) steerDeg = -p.steerDeg;
      else if (elapsed < 2.75) steerDeg = smoothRamp(elapsed, 2.45, 2.75, -p.steerDeg, 0);
      else steerDeg = 0;
    } else if (kind === 'exitPower') {
      const maint = 0.14;
      if (elapsed < 0.20) {
        steerDeg = smoothRamp(elapsed, 0, 0.20, 0, p.steerDeg);
        throttle = maint;
      } else if (elapsed < 0.95) {
        steerDeg = p.steerDeg;
        throttle = maint;
      } else if (elapsed < 1.15) {
        steerDeg = smoothRamp(elapsed, 0.95, 1.15, p.steerDeg, 0.85 * p.steerDeg);
        throttle = smoothRamp(elapsed, 0.95, 1.15, maint, p.throttlePeak);
      } else if (elapsed < duration - 0.3) {
        steerDeg = smoothRamp(elapsed, 1.15, duration - 0.3, 0.85 * p.steerDeg, 0.30 * p.steerDeg);
        throttle = p.throttlePeak;
      } else {
        steerDeg = smoothRamp(elapsed, duration - 0.3, duration, 0.30 * p.steerDeg, 0);
        throttle = smoothRamp(elapsed, duration - 0.3, duration, p.throttlePeak, 0);
      }
    }
    _excControls.steerDeg = steerDeg;
    _excControls.throttle = throttle;
    _excControls.brake = brake;
    _excControls.speedHold = speedHold;
    _excOut.controls = _excControls;
  }

  _excOut.active = true;
  _excOut.done = false;
  _excOut.progress = clamp(elapsed / duration, 0, 1);
  _excOut.elapsed = elapsed;
  return _excOut;
}

if (typeof FS !== 'undefined' && FS && FS.excitation) {
  Object.assign(FS.excitation, {
    EXCITATION_PRESETS,
    excitationCreate,
    excitationEvaluate
  });
}
