/* =========================================================================
   02-excitation.js — 7-post shaker road displacement & parametric impulse generator
   ========================================================================= */

const EXCITATION_PRESETS = Object.freeze({
  kerbStrike: Object.freeze({
    kind: 'kerbStrike',
    label: '单侧吃路肩',
    category: 'road',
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
    impulseKind: 'heave',
    scale: 1.0,
    duration: 0.12
  }),
  impulseRoll: Object.freeze({
    kind: 'impulseRoll',
    label: '侧倾脉冲',
    category: 'impulse',
    impulseKind: 'roll',
    scale: 1.0,
    duration: 0.12
  }),
  impulsePitch: Object.freeze({
    kind: 'impulsePitch',
    label: '俯仰脉冲',
    category: 'impulse',
    impulseKind: 'pitch',
    scale: 1.0,
    duration: 0.12
  })
});

function excitationCreate(kind, startTime = 0, params = {}) {
  const preset = EXCITATION_PRESETS[kind];
  if (!preset) return null;
  const merged = Object.assign({}, preset, params || {});
  const duration = Math.max(0.05, Number.isFinite(Number(merged.duration)) ? Number(merged.duration) : preset.duration);
  return {
    kind: preset.kind,
    label: merged.label || preset.label,
    category: preset.category,
    startTime: Number.isFinite(startTime) ? startTime : 0,
    duration,
    tailDuration: preset.category === 'road' ? 0.6 : 1.4,
    params: {
      amplitudeMm: clamp(Number(merged.amplitudeMm != null ? merged.amplitudeMm : (preset.amplitudeMm || 0)), 0, 45),
      speedKph: clamp(Number(merged.speedKph != null ? merged.speedKph : (preset.speedKph || 120)), 20, 340),
      side: merged.side === 'right' ? 'right' : 'left',
      pulseLengthM: clamp(Number(merged.pulseLengthM != null ? merged.pulseLengthM : (preset.pulseLengthM || 2.2)), 0.6, 8.0),
      freqHz: clamp(Number(merged.freqHz != null ? merged.freqHz : (preset.freqHz || 8)), 1, 20),
      cycles: clamp(Math.round(Number(merged.cycles != null ? merged.cycles : (preset.cycles || 6))), 1, 16),
      fStartHz: clamp(Number(merged.fStartHz != null ? merged.fStartHz : (preset.fStartHz || 1)), 0.5, 15),
      fEndHz: clamp(Number(merged.fEndHz != null ? merged.fEndHz : (preset.fEndHz || 8)), 0.5, 15),
      sweepDuration: clamp(Number(merged.sweepDuration != null ? merged.sweepDuration : (preset.sweepDuration || Math.max(0.5, duration - 0.8))), 0.2, duration),
      scale: clamp(Number(merged.scale != null ? merged.scale : (preset.scale || 1)), 0.2, 2.5),
      impulseKind: preset.impulseKind || null
    }
  };
}

/** Smooth C1 cosine taper window on [0, total] with ramp width ramp. */
function excitationWindow(tau, total, ramp) {
  if (tau <= 0 || tau >= total) return { w: 0, dw: 0 };
  const r = Math.min(ramp, total * 0.45);
  if (r <= 1e-9) return { w: 1, dw: 0 };
  if (tau < r) {
    const a = (Math.PI * tau) / r;
    return { w: 0.5 * (1 - Math.cos(a)), dw: (0.5 * Math.PI / r) * Math.sin(a) };
  }
  if (tau > total - r) {
    const u = total - tau;
    const a = (Math.PI * u) / r;
    return { w: 0.5 * (1 - Math.cos(a)), dw: -(0.5 * Math.PI / r) * Math.sin(a) };
  }
  return { w: 1, dw: 0 };
}

/** Single C1 raised-cosine kerb pulse on [t0, t0 + width]. */
function evalKerbPulse(t, t0, width, ampM) {
  const tau = t - t0;
  if (tau <= 0 || tau >= width || width <= 1e-6) return { y: 0, dy: 0 };
  const w = (2 * Math.PI) / width;
  const phase = w * tau;
  return {
    y: 0.5 * ampM * (1 - Math.cos(phase)),
    dy: 0.5 * ampM * w * Math.sin(phase)
  };
}

/** Smooth windowed sawtooth kerb burst on [t0, t0 + burst]. */
function evalSawtoothBurst(t, t0, burst, freqHz, ampM) {
  const tau = t - t0;
  if (tau <= 0 || tau >= burst || burst <= 1e-6) return { y: 0, dy: 0 };
  const ramp = Math.min(0.5 / Math.max(freqHz, 0.5), burst * 0.25);
  const env = excitationWindow(tau, burst, ramp);
  const omega = 2 * Math.PI * freqHz;
  const th = omega * tau;
  // Smooth asymmetric tooth in [0, ~1.12], normalized by 1.12 so peak <= ampM.
  const norm = 1 / 1.12;
  const raw = 0.5 * (1 - Math.cos(th) + 0.24 * Math.sin(2 * th)) * norm;
  const dRaw = 0.5 * (omega * Math.sin(th) + 0.48 * omega * Math.cos(2 * th)) * norm;
  return {
    y: Math.max(0, ampM * env.w * raw),
    dy: ampM * (env.dw * raw + env.w * dRaw)
  };
}

/** Smooth linear chirp sine wave on [0, sweepDuration] with cosine taper. */
function evalChirp(tau, sweepDuration, f0, f1, ampM) {
  if (tau <= 0 || tau >= sweepDuration || sweepDuration <= 1e-6) return { y: 0, dy: 0 };
  const ramp = Math.min(0.2, sweepDuration * 0.15);
  const env = excitationWindow(tau, sweepDuration, ramp);
  const k = (f1 - f0) / sweepDuration;
  const fInst = f0 + k * tau;
  const phase = 2 * Math.PI * (f0 * tau + 0.5 * k * tau * tau);
  const dPhase = 2 * Math.PI * fInst;
  const s = Math.sin(phase);
  const c = Math.cos(phase);
  return {
    y: ampM * env.w * s,
    dy: ampM * (env.dw * s + env.w * dPhase * c)
  };
}

const _excOut = {
  active: false,
  done: true,
  progress: 1,
  elapsed: 0,
  roadY: [0, 0, 0, 0],
  roadVelY: [0, 0, 0, 0],
  bodyForceRoad: null,
  bodyForceOffset: null,
  bodyForceAtCg: false
};

/**
 * Deterministic evaluation of an active excitation at simTime.
 * Returns reusable scalar buffers (roadY, roadVelY) to avoid per-substep GC.
 */
function excitationEvaluate(excitation, simTime, context = {}) {
  const roadY = _excOut.roadY;
  const roadVelY = _excOut.roadVelY;
  roadY[0] = 0; roadY[1] = 0; roadY[2] = 0; roadY[3] = 0;
  roadVelY[0] = 0; roadVelY[1] = 0; roadVelY[2] = 0; roadVelY[3] = 0;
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
    const front = evalKerbPulse(elapsed, lead, width, ampM);
    const rear = evalKerbPulse(elapsed, lead + delayRear, width, ampM);
    const idxF = p.side === 'right' ? 1 : 0;
    const idxR = p.side === 'right' ? 3 : 2;
    roadY[idxF] = front.y;
    roadVelY[idxF] = front.dy;
    roadY[idxR] = rear.y;
    roadVelY[idxR] = rear.dy;
  } else if (kind === 'kerbSawtooth') {
    const v = Math.max(5, p.speedKph / 3.6);
    const delayRear = L / v;
    const burst = p.cycles / Math.max(p.freqHz, 1);
    const lead = 0.05;
    const front = evalSawtoothBurst(elapsed, lead, burst, p.freqHz, ampM);
    const rear = evalSawtoothBurst(elapsed, lead + delayRear, burst, p.freqHz, ampM);
    const idxF = p.side === 'right' ? 1 : 0;
    const idxR = p.side === 'right' ? 3 : 2;
    roadY[idxF] = front.y;
    roadVelY[idxF] = front.dy;
    roadY[idxR] = rear.y;
    roadVelY[idxR] = rear.dy;
  } else if (kind === 'heaveSweep') {
    const w = evalChirp(elapsed, p.sweepDuration, p.fStartHz, p.fEndHz, ampM);
    roadY[0] = w.y; roadY[1] = w.y; roadY[2] = w.y; roadY[3] = w.y;
    roadVelY[0] = w.dy; roadVelY[1] = w.dy; roadVelY[2] = w.dy; roadVelY[3] = w.dy;
  } else if (kind === 'rollWarp') {
    const w = evalChirp(elapsed, p.sweepDuration, p.fStartHz, p.fEndHz, ampM);
    // Left (+u) vs Right (-u) anti-phase excitation drives roll and ARB.
    roadY[0] = w.y; roadY[1] = -w.y; roadY[2] = w.y; roadY[3] = -w.y;
    roadVelY[0] = w.dy; roadVelY[1] = -w.dy; roadVelY[2] = w.dy; roadVelY[3] = -w.dy;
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
