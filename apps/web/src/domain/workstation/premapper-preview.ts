import {
  EXCITATION_PROGRAM_LIMITS,
  type ConditionV3,
  type CurveSegmentKind,
  type CurveSegmentV1,
  type DecoupledGripChannelV1,
  type ExcitationDomain,
  type ExcitationProgramV1,
  type PiecewiseCurveV1,
  type SetupV3,
  type SpecV3,
  type TireCompound,
  type WheelDispatchMode,
} from '@fs01/protocol';

const GRAVITY = 9.80665;
const DEG = Math.PI / 180;
const AERO_RHO = 1.225;
const AERO_BASE_DRAG_SHARE = 0.55;
const AERO_WING_DRAG_SHARE = 0.45;
const TIRE_N_REF = 2000;
const TIRE_WIDTH_REF = 0.305;
const TIRE_MIN_LOAD_RATIO = 0.15;
const DRIVELINE_ROLL_RESIST = 0.012;
const DRIVELINE_POWER_KNEE_RAD = 150.0;
const PREMAPPER_DT = 1 / 500;
const TABLE_STRIDE = 5;
const PREMAPPER_MAX_DURATION_S = 60;

interface CompoundParams {
  readonly gripScale: number;
  readonly kLoad: number;
}

const COMPOUND_PARAMS: Readonly<Record<TireCompound, CompoundParams>> = Object.freeze({
  C1: Object.freeze({ gripScale: 0.88, kLoad: 0.11 }),
  C3: Object.freeze({ gripScale: 1.00, kLoad: 0.13 }),
  C5: Object.freeze({ gripScale: 1.14, kLoad: 0.15 }),
  Inter: Object.freeze({ gripScale: 0.78, kLoad: 0.09 }),
});

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export interface CurveEvaluation {
  readonly y: number;
  readonly dy: number;
}

function taperWindow(tau: number, total: number, ramp: number): CurveEvaluation {
  if (tau <= 0 || tau >= total || total <= 1e-12) {
    return { y: 0, dy: 0 };
  }
  const r = Math.min(ramp, total * 0.45);
  if (r <= 1e-9) {
    return { y: 1, dy: 0 };
  }
  if (tau < r) {
    const a = (Math.PI * tau) / r;
    return {
      y: 0.5 * (1 - Math.cos(a)),
      dy: ((0.5 * Math.PI) / r) * Math.sin(a),
    };
  }
  if (tau > total - r) {
    const u = total - tau;
    const a = (Math.PI * u) / r;
    return {
      y: 0.5 * (1 - Math.cos(a)),
      dy: -((0.5 * Math.PI) / r) * Math.sin(a),
    };
  }
  return { y: 1, dy: 0 };
}

/**
 * Pure TypeScript replica of `crates/fs01-physics/src/curve.rs::evaluate_segment`
 * for instant UI curve rendering and `x -> t` preview estimation.
 */
export function evaluateCurveSegment(
  x: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  segment: CurveSegmentV1,
): CurveEvaluation {
  const span = x1 - x0;
  if (!Number.isFinite(span) || span <= 1e-12) {
    return { y: y1, dy: 0 };
  }
  const tau = clamp(x - x0, 0, span);
  const u = tau / span;
  const deltaY = y1 - y0;

  switch (segment.kind) {
    case 'linear':
      return { y: y0 + deltaY * u, dy: deltaY / span };

    case 'smooth': {
      const s = u * u * (3 - 2 * u);
      const dsDu = 6 * u * (1 - u);
      return { y: y0 + deltaY * s, dy: (deltaY * dsDu) / span };
    }

    case 'bump': {
      const s = u * u * (3 - 2 * u);
      const dsDu = 6 * u * (1 - u);
      const amp = Number.isFinite(segment.amplitude) ? segment.amplitude! : 0;
      const phase = 2 * Math.PI * u;
      const bumpY = 0.5 * amp * (1 - Math.cos(phase));
      const bumpDy = ((amp * Math.PI) / span) * Math.sin(phase);
      return {
        y: y0 + deltaY * s + bumpY,
        dy: (deltaY * dsDu) / span + bumpDy,
      };
    }

    case 'sawtooth': {
      const s = u * u * (3 - 2 * u);
      const dsDu = 6 * u * (1 - u);
      const baseY = y0 + deltaY * s;
      const baseDy = (deltaY * dsDu) / span;
      const amp = Number.isFinite(segment.amplitude) ? segment.amplitude! : 0;
      if (amp === 0 || tau <= 0 || tau >= span) {
        return { y: baseY, dy: baseDy };
      }
      const cycles = clamp(
        Number.isFinite(segment.cycles) ? segment.cycles! : 4,
        0.5,
        EXCITATION_PROGRAM_LIMITS.maxCycles,
      );
      const freq = cycles / span;
      const ramp = Math.min(0.5 / Math.max(freq, 0.5 / span), span * 0.25);
      const env = taperWindow(tau, span, ramp);
      const omega = 2 * Math.PI * freq;
      const theta = omega * tau;
      const norm = 1 / 1.12;
      const raw = 0.5 * (1 - Math.cos(theta) + 0.24 * Math.sin(2 * theta)) * norm;
      const dRaw = 0.5 * (omega * Math.sin(theta) + 0.48 * omega * Math.cos(2 * theta)) * norm;
      return {
        y: baseY + amp * env.y * raw,
        dy: baseDy + amp * (env.dy * raw + env.y * dRaw),
      };
    }

    case 'chirp': {
      const s = u * u * (3 - 2 * u);
      const dsDu = 6 * u * (1 - u);
      const baseY = y0 + deltaY * s;
      const baseDy = (deltaY * dsDu) / span;
      const amp = Number.isFinite(segment.amplitude) ? segment.amplitude! : 0;
      if (amp === 0 || tau <= 0 || tau >= span) {
        return { y: baseY, dy: baseDy };
      }
      const f0 = clamp(
        Number.isFinite(segment.freqStart) ? segment.freqStart! : 1,
        0,
        EXCITATION_PROGRAM_LIMITS.maxFreq,
      );
      const f1 = clamp(
        Number.isFinite(segment.freqEnd) ? segment.freqEnd! : 8,
        0,
        EXCITATION_PROGRAM_LIMITS.maxFreq,
      );
      const ramp = Math.min(0.2, span * 0.15);
      const env = taperWindow(tau, span, ramp);
      const k = (f1 - f0) / span;
      const instF = f0 + k * tau;
      const phase = 2 * Math.PI * (f0 * tau + 0.5 * k * tau * tau);
      const dPhase = 2 * Math.PI * instF;
      return {
        y: baseY + amp * env.y * Math.sin(phase),
        dy: baseDy + amp * (env.dy * Math.sin(phase) + env.y * dPhase * Math.cos(phase)),
      };
    }
  }
}

export function evaluatePiecewiseCurve(
  curve: PiecewiseCurveV1,
  x: number,
  yRange?: readonly [number, number],
): CurveEvaluation {
  const kfs = curve.keyframes;
  const clampY = (ev: CurveEvaluation): CurveEvaluation => {
    if (!yRange) return ev;
    if (ev.y <= yRange[0]) return { y: yRange[0], dy: 0 };
    if (ev.y >= yRange[1]) return { y: yRange[1], dy: 0 };
    return ev;
  };
  if (!Number.isFinite(x) || kfs.length === 0) {
    return clampY({ y: 0, dy: 0 });
  }
  const clampOutside = curve.clampOutside !== false;
  const first = kfs[0]!;
  if (kfs.length === 1 || curve.segments.length === 0) {
    return clampY({ y: clampOutside ? first.y : 0, dy: 0 });
  }
  if (x < first.x) {
    return clampY({ y: clampOutside ? first.y : 0, dy: 0 });
  }
  const lastIdx = kfs.length - 1;
  const last = kfs[lastIdx]!;
  if (x > last.x) {
    return clampY({ y: clampOutside ? last.y : 0, dy: 0 });
  }
  if (x === last.x) {
    return clampY({ y: last.y, dy: 0 });
  }
  let lo = 0;
  let hi = lastIdx - 1;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (kfs[mid]!.x <= x) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const a = kfs[lo]!;
  const b = kfs[lo + 1]!;
  const seg = curve.segments[lo] ?? { kind: 'linear' as const };
  return clampY(evaluateCurveSegment(x, a.x, a.y, b.x, b.y, seg));
}

export function clonePiecewiseCurve(curve: PiecewiseCurveV1): PiecewiseCurveV1 {
  return {
    keyframes: curve.keyframes.map((k) => ({ x: k.x, y: k.y })),
    segments: curve.segments.map((s) => ({ ...s })),
    ...(curve.clampOutside !== undefined ? { clampOutside: curve.clampOutside } : {}),
  };
}

export function isCornerEditableForDispatch(
  corner: 0 | 1 | 2 | 3,
  dispatchMode: WheelDispatchMode,
): boolean {
  if (dispatchMode === 'left') return corner === 0 || corner === 2;
  if (dispatchMode === 'right') return corner === 1 || corner === 3;
  return true;
}

export function resolveEditableCornerForDispatch(
  corner: 0 | 1 | 2 | 3,
  dispatchMode: WheelDispatchMode,
): 0 | 1 | 2 | 3 {
  if (dispatchMode === 'left') {
    return corner === 1 ? 0 : corner === 3 ? 2 : corner;
  }
  if (dispatchMode === 'right') {
    return corner === 0 ? 1 : corner === 2 ? 3 : corner;
  }
  return corner;
}

export function invertPiecewiseCurve(
  curve: PiecewiseCurveV1,
  baselineY = 0,
  yRange?: readonly [number, number],
): PiecewiseCurveV1 {
  return {
    keyframes: curve.keyframes.map((k) => {
      const inverted = baselineY - (k.y - baselineY);
      return {
        x: k.x,
        y: yRange ? clamp(inverted, yRange[0], yRange[1]) : inverted,
      };
    }),
    segments: curve.segments.map((s) => ({
      ...s,
      ...(s.amplitude !== undefined ? { amplitude: -s.amplitude } : {}),
    })),
    ...(curve.clampOutside !== undefined ? { clampOutside: curve.clampOutside } : {}),
  };
}

export function applyWheelDispatch(
  baseCurve: PiecewiseCurveV1 | null,
  dispatchMode: WheelDispatchMode,
  antiPhaseBaselineY = 0,
  yRange?: readonly [number, number],
): [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null] {
  if (!baseCurve) {
    return [null, null, null, null];
  }
  switch (dispatchMode) {
    case 'all':
      return [
        clonePiecewiseCurve(baseCurve),
        clonePiecewiseCurve(baseCurve),
        clonePiecewiseCurve(baseCurve),
        clonePiecewiseCurve(baseCurve),
      ];
    case 'left':
      return [
        clonePiecewiseCurve(baseCurve),
        null,
        clonePiecewiseCurve(baseCurve),
        null,
      ];
    case 'right':
      return [
        null,
        clonePiecewiseCurve(baseCurve),
        null,
        clonePiecewiseCurve(baseCurve),
      ];
    case 'antiPhase': {
      const inv = invertPiecewiseCurve(baseCurve, antiPhaseBaselineY, yRange);
      return [
        clonePiecewiseCurve(baseCurve),
        clonePiecewiseCurve(inv),
        clonePiecewiseCurve(baseCurve),
        clonePiecewiseCurve(inv),
      ];
    }
    case 'independent':
      return [
        clonePiecewiseCurve(baseCurve),
        null,
        null,
        null,
      ];
  }
}

export interface CurveEditLimits {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly minGapX?: number;
}

/** Inserts a new keyframe into a fan-curve while keeping `keyframes` strictly increasing. */
export function addCurveKeyframe(
  curve: PiecewiseCurveV1,
  x: number,
  y: number,
  limits: CurveEditLimits,
): PiecewiseCurveV1 {
  if (curve.keyframes.length >= EXCITATION_PROGRAM_LIMITS.maxKeyframes) {
    return clonePiecewiseCurve(curve);
  }
  const minGap = limits.minGapX ?? Math.max(1e-3, (limits.maxX - limits.minX) * 0.005);
  const clampedX = clamp(x, limits.minX, limits.maxX);
  const clampedY = clamp(y, limits.minY, limits.maxY);

  const next = clonePiecewiseCurve(curve);
  const kfs = next.keyframes;
  const segs = next.segments;

  let insertIdx = kfs.findIndex((k) => k.x > clampedX);
  if (insertIdx === -1) insertIdx = kfs.length;

  // Reject if colliding with an existing keyframe within minGap.
  const prev = insertIdx > 0 ? kfs[insertIdx - 1] : undefined;
  const after = insertIdx < kfs.length ? kfs[insertIdx] : undefined;
  if ((prev && clampedX - prev.x < minGap) || (after && after.x - clampedX < minGap)) {
    return next;
  }

  kfs.splice(insertIdx, 0, { x: clampedX, y: clampedY });
  if (kfs.length >= 2) {
    if (insertIdx === 0) {
      segs.unshift({ kind: segs[0]?.kind ?? 'smooth' });
    } else if (insertIdx === kfs.length - 1) {
      segs.push({ kind: segs[segs.length - 1]?.kind ?? 'smooth' });
    } else {
      const splitSeg = segs[insertIdx - 1] ?? { kind: 'smooth' as const };
      segs.splice(insertIdx, 0, { ...splitSeg });
    }
  }
  return next;
}

/** Moves keyframe `index` without crossing adjacent keyframes; clamps within `limits`. */
export function moveCurveKeyframe(
  curve: PiecewiseCurveV1,
  index: number,
  nextX: number,
  nextY: number,
  limits: CurveEditLimits,
): PiecewiseCurveV1 {
  const next = clonePiecewiseCurve(curve);
  if (index < 0 || index >= next.keyframes.length) return next;
  const minGap = limits.minGapX ?? Math.max(1e-3, (limits.maxX - limits.minX) * 0.005);
  const loX = index > 0 ? next.keyframes[index - 1]!.x + minGap : limits.minX;
  const hiX = index < next.keyframes.length - 1 ? next.keyframes[index + 1]!.x - minGap : limits.maxX;
  const clampedX = loX <= hiX ? clamp(nextX, loX, hiX) : next.keyframes[index]!.x;
  const clampedY = clamp(nextY, limits.minY, limits.maxY);
  next.keyframes[index] = { x: clampedX, y: clampedY };
  return next;
}

/** Deletes an interior keyframe (endpoints 0 and n-1 are preserved so n >= 2). */
export function deleteCurveKeyframe(curve: PiecewiseCurveV1, index: number): PiecewiseCurveV1 {
  const next = clonePiecewiseCurve(curve);
  if (next.keyframes.length <= 2 || index <= 0 || index >= next.keyframes.length - 1) {
    return next;
  }
  next.keyframes.splice(index, 1);
  next.segments.splice(index, 1);
  return next;
}

/** Switches waveform kind (`smooth`/`linear`/`bump`/`sawtooth`/`chirp`) or parameters on segment `segmentIndex`. */
export function updateCurveSegment(
  curve: PiecewiseCurveV1,
  segmentIndex: number,
  patch: Partial<CurveSegmentV1>,
): PiecewiseCurveV1 {
  const next = clonePiecewiseCurve(curve);
  if (segmentIndex < 0 || segmentIndex >= next.segments.length) return next;
  const current = next.segments[segmentIndex]!;
  const kind: CurveSegmentKind = patch.kind ?? current.kind;
  const updated: CurveSegmentV1 = {
    ...current,
    ...patch,
    kind,
  };
  if (kind === 'bump' && updated.amplitude === undefined) {
    updated.amplitude = 25;
  } else if (kind === 'sawtooth') {
    if (updated.amplitude === undefined) updated.amplitude = 18;
    if (updated.cycles === undefined) updated.cycles = 5;
  } else if (kind === 'chirp') {
    if (updated.amplitude === undefined) updated.amplitude = 12;
    if (updated.freqStart === undefined) updated.freqStart = 1;
    if (updated.freqEnd === undefined) updated.freqEnd = 15;
  }
  next.segments[segmentIndex] = updated;
  return next;
}

export function sampleCurveForCanvas(
  curve: PiecewiseCurveV1,
  span: number,
  sampleCount = 128,
  yRange?: readonly [number, number],
): readonly { x: number; y: number }[] {
  const count = Math.max(2, Math.floor(sampleCount));
  const out: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < count; i += 1) {
    const x = (span * i) / (count - 1);
    const ev = evaluatePiecewiseCurve(curve, x, yRange);
    out.push({ x, y: ev.y });
  }
  return out;
}

function tirePeakForce(
  normalN: number,
  surfaceGrip: number,
  compound: TireCompound,
  tireWidth: number,
): number {
  if (!Number.isFinite(normalN) || normalN <= 0) return 0;
  const spec = COMPOUND_PARAMS[compound] ?? COMPOUND_PARAMS.C3;
  const muBase = Number.isFinite(surfaceGrip) ? Math.max(0.05, surfaceGrip) : 1.4;
  const widthRatio = Number.isFinite(tireWidth) && tireWidth > 0.1
    ? clamp(tireWidth / TIRE_WIDTH_REF, 0.70, 1.65)
    : 1.0;
  const nRef = TIRE_N_REF * widthRatio;
  const nRatio = Math.max(normalN, TIRE_MIN_LOAD_RATIO * nRef) / nRef;
  const muEff = clamp(muBase * spec.gripScale * Math.pow(nRatio, -spec.kLoad), 0.15, 2.80);
  return normalN * muEff;
}

function evalGripAtX(
  grip: DecoupledGripChannelV1 | null,
  xFront: number,
  wheelbase: number,
): [number, number, number, number] {
  const scales: [number, number, number, number] = [1, 1, 1, 1];
  if (!grip) return scales;
  const xRear = xFront - wheelbase;
  for (let i = 0; i < 4; i += 1) {
    const curve = grip.corners[i];
    if (!curve) continue;
    const coord = i < 2 ? xFront : xRear;
    if (coord < 0) continue;
    scales[i] = evaluatePiecewiseCurve(curve, coord, EXCITATION_PROGRAM_LIMITS.gripScale).y;
  }
  return scales;
}

export type DistanceMapTermination =
  | 'reached_target'
  | 'truncated_by_stop'
  | 'truncated_by_time_limit';

/**
 * Shared effective initial longitudinal speed rule in km/h matching Rust
 * `premapper::effective_initial_speed_kph` (SIM-01).
 * Returns `0` whenever `condition.regime === 'static'` or `!Number.isFinite(speedKph) || speedKph <= 0.1`.
 */
export function effectiveInitialSpeedKph(
  condition: Pick<ConditionV3, 'regime' | 'speedKph'>,
): number {
  if (
    condition.regime === 'static'
    || !Number.isFinite(condition.speedKph)
    || condition.speedKph <= 0.1
  ) {
    return 0;
  }
  return condition.speedKph;
}

/**
 * Shared cruise `speedHold` enablement rule matching Rust `premapper::effective_speed_hold` (SIM-01).
 */
export function effectiveSpeedHold(
  condition: Pick<ConditionV3, 'regime' | 'speedKph' | 'speedHold'>,
): boolean {
  return Boolean(condition.speedHold) && effectiveInitialSpeedKph(condition) > 0.1;
}

export interface PremapperPreviewSample {
  readonly t: number;
  readonly x: number;
  readonly speedKph: number;
}

export interface ExcitationPreviewEstimate {
  readonly domain: ExcitationDomain;
  readonly span: number;
  readonly targetDistanceM: number;
  readonly tailDurationS: number;
  readonly effectiveTailDurationS: number;
  readonly activeDurationS: number;
  readonly totalDurationS: number;
  readonly reachedDistanceM: number;
  readonly coveredSpanM: number;
  readonly uncoveredSpanStartM: number | null;
  readonly termination: DistanceMapTermination;
  readonly truncatedByStop: boolean;
  readonly truncatedByTimeLimit: boolean;
  readonly stopDistanceM: number | null;
  readonly stopTimeS: number | null;
  readonly startSpeedKph: number;
  readonly endSpeedKph: number;
  readonly rearDelayAtStartS: number | null;
  readonly samples: readonly PremapperPreviewSample[];
  sampleAtTime(t: number): { readonly x: number; readonly v: number };
  timeAtDistance(x: number): number | null;
}

/**
 * Pure TypeScript `x -> t` premapper preview matching `crates/fs01-physics/src/premapper.rs`.
 * Provides instant UI duration, stop/time-limit truncation, and coordinate-ruler estimation without round-tripping WASM.
 */
export function estimateExcitationPreview(
  program: ExcitationProgramV1,
  condition: ConditionV3,
  spec: SpecV3,
  setup: SetupV3,
): ExcitationPreviewEstimate {
  const span = clamp(
    Number.isFinite(program.span) ? program.span : (program.domain === 'distance_x' ? 100 : 4),
    EXCITATION_PROGRAM_LIMITS.minSpan,
    EXCITATION_PROGRAM_LIMITS.maxSpan,
  );
  const tailDurationS = clamp(
    Number.isFinite(program.tailDurationS) ? program.tailDurationS : 0.6,
    0,
    EXCITATION_PROGRAM_LIMITS.maxTailDurationS,
  );
  const v0Kph = effectiveInitialSpeedKph(condition);
  const v0 = v0Kph / 3.6;
  const speedHoldEnabled = effectiveSpeedHold(condition);
  const wheelbase = clamp(Number.isFinite(spec.wheelbase) ? spec.wheelbase : 3.4, 2.5, 4.2);

  if (program.domain === 'time_t') {
    const activeDurationS = Math.min(span, PREMAPPER_MAX_DURATION_S);
    const totalDurationS = Math.min(activeDurationS + tailDurationS, PREMAPPER_MAX_DURATION_S);
    const effectiveTailDurationS = Math.max(0, totalDurationS - activeDurationS);
    const truncatedByTimeLimit = span > PREMAPPER_MAX_DURATION_S;
    const reachedDistanceM = v0 * activeDurationS;
    const sampleCount = 32;
    const samples: PremapperPreviewSample[] = [];
    for (let i = 0; i <= sampleCount; i += 1) {
      const t = (activeDurationS * i) / sampleCount;
      samples.push({ t, x: v0 * t, speedKph: v0Kph });
    }
    return {
      domain: 'time_t',
      span,
      targetDistanceM: reachedDistanceM,
      tailDurationS,
      effectiveTailDurationS,
      activeDurationS,
      totalDurationS,
      reachedDistanceM,
      coveredSpanM: reachedDistanceM,
      uncoveredSpanStartM: null,
      termination: truncatedByTimeLimit ? 'truncated_by_time_limit' : 'reached_target',
      truncatedByStop: false,
      truncatedByTimeLimit,
      stopDistanceM: null,
      stopTimeS: null,
      startSpeedKph: v0Kph,
      endSpeedKph: v0Kph,
      rearDelayAtStartS: v0 > 0.1 ? wheelbase / v0 : null,
      samples,
      sampleAtTime(queryT: number): { readonly x: number; readonly v: number } {
        if (!Number.isFinite(queryT) || queryT <= 0) {
          return { x: 0, v: v0 };
        }
        if (queryT >= activeDurationS) {
          return { x: reachedDistanceM, v: 0 };
        }
        return { x: v0 * queryT, v: v0 };
      },
      timeAtDistance(x: number): number | null {
        if (!Number.isFinite(x) || x < 0) return null;
        if (x === 0) return 0;
        if (v0 <= 1e-6 || x > reachedDistanceM) return null;
        return clamp(x / v0, 0, activeDurationS);
      },
    };
  }

  // Distance-domain 1D grip-clamped forward integration matching premapper.rs
  const dryMass = clamp(Number.isFinite(spec.dryMass) ? spec.dryMass : 798, 450, 1200);
  const fuelMass = clamp(Number.isFinite(setup.fuelMass) ? setup.fuelMass : 0, 0, 110);
  const mass = dryMass + fuelMass;
  const wheelRadius = Number.isFinite(spec.wheelRadius) && spec.wheelRadius > 0.05 ? spec.wheelRadius : 0.355;
  const tireWidthF = Number.isFinite(spec.tireWidthF) && spec.tireWidthF > 0.1 ? spec.tireWidthF : 0.28;
  const tireWidthR = Number.isFinite(spec.tireWidthR) && spec.tireWidthR > 0.1 ? spec.tireWidthR : 0.375;
  const frontWeightShare = clamp(Number.isFinite(setup.frontWeightPct) ? setup.frontWeightPct : 45.5, 40, 55) / 100;
  const rearWeightShare = 1 - frontWeightShare;
  const maxDriveTorque = Math.max(0, Number.isFinite(spec.maxDriveTorque) ? spec.maxDriveTorque : 4200);
  const maxBrakeTorque = Math.max(0, Number.isFinite(spec.maxBrakeTorque) ? spec.maxBrakeTorque : 14000);
  const frontBrakeShare = clamp(Number.isFinite(setup.brakeBias) ? setup.brakeBias : 56, 48, 68) / 100;
  const rearBrakeShare = 1 - frontBrakeShare;

  const refClA = clamp(Number.isFinite(spec.aeroRefClA) ? spec.aeroRefClA : 3.6, 1, 6);
  const refCdA = clamp(Number.isFinite(spec.aeroRefCdA) ? spec.aeroRefCdA : 1.1, 0.4, 2);
  const wing = clamp(Number.isFinite(setup.aeroLevel) ? setup.aeroLevel : 65, 0, 100) / 100;
  const clA = refClA * wing;
  const cdA = refCdA * (AERO_BASE_DRAG_SHARE + AERO_WING_DRAG_SHARE * wing);
  const aeroBalancePct = clamp(Number.isFinite(setup.aeroBalance) ? setup.aeroBalance : 44, 38, 52);

  const slopeRad = (Number.isFinite(condition.slope) ? condition.slope : 0) * DEG;
  const surfaceGrip = Math.max(0.05, Number.isFinite(condition.surfaceGrip) ? condition.surfaceGrip : 1.4);
  const sinSlope = Math.sin(slopeRad);
  const cosSlope = Math.cos(slopeRad);
  const fGravX = -mass * GRAVITY * sinSlope;
  const staticNormalTotal = Math.max(0, mass * GRAVITY * cosSlope);

  const times: number[] = [0];
  const positions: number[] = [0];
  const velocities: number[] = [v0];

  const extendForRearAxle = Boolean(program.road || program.grip);
  const targetDistance = extendForRearAxle ? span + wheelbase : span;

  let t = 0;
  let x = 0;
  let v = v0;
  let reachedTarget = false;
  let truncatedByStop = false;
  const maxSteps = Math.round(PREMAPPER_MAX_DURATION_S / PREMAPPER_DT);

  for (let step = 1; step <= maxSteps; step += 1) {
    const throttleCmd = program.driver?.throttle
      ? evaluatePiecewiseCurve(program.driver.throttle, x, EXCITATION_PROGRAM_LIMITS.throttle).y
      : 0;
    const brakeCmd = program.driver?.brake
      ? evaluatePiecewiseCurve(program.driver.brake, x, EXCITATION_PROGRAM_LIMITS.brake).y
      : 0;
    const gripScales = evalGripAtX(program.grip, x, wheelbase);
    const clScale = program.aero?.clScale
      ? evaluatePiecewiseCurve(program.aero.clScale, x, EXCITATION_PROGRAM_LIMITS.clScale).y
      : 1;
    const copDeltaPct = program.aero?.copDeltaPct
      ? evaluatePiecewiseCurve(program.aero.copDeltaPct, x, EXCITATION_PROGRAM_LIMITS.copDeltaPct).y
      : 0;

    const qBar = 0.5 * AERO_RHO * v * v;
    const downforce = qBar * clA * clScale;
    const drag = qBar * cdA;
    const aeroFrontShare = clamp((aeroBalancePct + copDeltaPct) / 100, 0.15, 0.85);
    const aeroRearShare = 1 - aeroFrontShare;

    const nFrontEach = Math.max(0, 0.5 * (staticNormalTotal * frontWeightShare + downforce * aeroFrontShare));
    const nRearEach = Math.max(0, 0.5 * (staticNormalTotal * rearWeightShare + downforce * aeroRearShare));

    const peakFl = tirePeakForce(nFrontEach, surfaceGrip * gripScales[0], setup.tireCompound, tireWidthF);
    const peakFr = tirePeakForce(nFrontEach, surfaceGrip * gripScales[1], setup.tireCompound, tireWidthF);
    const peakRl = tirePeakForce(nRearEach, surfaceGrip * gripScales[2], setup.tireCompound, tireWidthR);
    const peakRr = tirePeakForce(nRearEach, surfaceGrip * gripScales[3], setup.tireCompound, tireWidthR);
    const fPeakRear = peakRl + peakRr;

    const fRoll = v > 0.05 ? DRIVELINE_ROLL_RESIST * (staticNormalTotal + downforce) : 0;
    const omegaEst = v / wheelRadius;
    const powerFactor = omegaEst > DRIVELINE_POWER_KNEE_RAD ? DRIVELINE_POWER_KNEE_RAD / omegaEst : 1;
    const maxDriveForce = (maxDriveTorque * powerFactor) / wheelRadius;

    let throttleEff = throttleCmd;
    if (speedHoldEnabled && brakeCmd <= 1e-3 && v0 > 1.0 && maxDriveForce > 1.0) {
      const fTrim = Math.max(0, drag + fRoll - fGravX);
      const fCorr = mass * 2.0 * (v0 - v);
      const throttleHold = clamp((fTrim + fCorr) / maxDriveForce, 0, 1);
      throttleEff = Math.max(throttleEff, throttleHold);
    }

    const fDrive = Math.min(throttleEff * maxDriveForce, fPeakRear);
    const fBrakeReq = (brakeCmd * maxBrakeTorque) / wheelRadius;
    const fReqF = fBrakeReq * frontBrakeShare;
    const fReqR = fBrakeReq * rearBrakeShare;
    const fBrakeF = Math.min(0.5 * fReqF, peakFl) + Math.min(0.5 * fReqF, peakFr);
    const fBrakeR = Math.min(0.5 * fReqR, peakRl) + Math.min(0.5 * fReqR, peakRr);
    const fBrake = fBrakeF + fBrakeR;

    const fNet = fDrive + fGravX - drag - fBrake - fRoll;
    const accel = fNet / mass;

    if (v <= 1e-4 && accel <= 1e-4) {
      truncatedByStop = true;
      break;
    }

    const vNext = v + accel * PREMAPPER_DT;
    if (vNext <= 0) {
      const dtStop = accel < -1e-9 ? clamp(-v / accel, 0, PREMAPPER_DT) : PREMAPPER_DT;
      x += 0.5 * v * dtStop;
      t += dtStop;
      v = 0;
      truncatedByStop = true;
      if (times[times.length - 1]! < t - 1e-12) {
        times.push(t);
        positions.push(x);
        velocities.push(0);
      }
      break;
    }

    const dx = 0.5 * (v + vNext) * PREMAPPER_DT;
    if (x + dx >= targetDistance) {
      const rem = Math.max(0, targetDistance - x);
      const vAvg = 0.5 * (v + vNext);
      const dtRem = vAvg > 1e-9 ? clamp(rem / vAvg, 0, PREMAPPER_DT) : PREMAPPER_DT;
      t += dtRem;
      x = targetDistance;
      v = Math.max(0, v + accel * dtRem);
      reachedTarget = true;
      times.push(t);
      positions.push(x);
      velocities.push(v);
      break;
    }

    x += dx;
    v = vNext;
    t += PREMAPPER_DT;

    if (step % TABLE_STRIDE === 0) {
      times.push(t);
      positions.push(x);
      velocities.push(v);
    }
  }

  if (times[times.length - 1]! < t - 1e-12) {
    times.push(t);
    positions.push(x);
    velocities.push(v);
  }

  const truncatedByTimeLimit = !reachedTarget && !truncatedByStop;
  const termination: DistanceMapTermination = reachedTarget
    ? 'reached_target'
    : (truncatedByStop ? 'truncated_by_stop' : 'truncated_by_time_limit');
  const activeDurationS = Math.min(t, PREMAPPER_MAX_DURATION_S);
  const totalDurationS = Math.min(activeDurationS + tailDurationS, PREMAPPER_MAX_DURATION_S);
  const effectiveTailDurationS = Math.max(0, totalDurationS - activeDurationS);
  const coveredSpanM = Math.min(span, x);
  const uncoveredSpanStartM = termination === 'reached_target' ? null : x;

  const samples: PremapperPreviewSample[] = times.map((ti, idx) => ({
    t: ti,
    x: positions[idx]!,
    speedKph: velocities[idx]! * 3.6,
  }));

  return {
    domain: 'distance_x',
    span,
    targetDistanceM: targetDistance,
    tailDurationS,
    effectiveTailDurationS,
    activeDurationS,
    totalDurationS,
    reachedDistanceM: x,
    coveredSpanM,
    uncoveredSpanStartM,
    termination,
    truncatedByStop,
    truncatedByTimeLimit,
    stopDistanceM: truncatedByStop ? x : null,
    stopTimeS: truncatedByStop ? t : null,
    startSpeedKph: v0Kph,
    endSpeedKph: v * 3.6,
    rearDelayAtStartS: v0 > 0.1 ? wheelbase / v0 : null,
    samples,
    sampleAtTime(queryT: number): { readonly x: number; readonly v: number } {
      if (times.length === 0 || !Number.isFinite(queryT) || queryT <= 0) {
        return { x: 0, v: velocities[0] ?? 0 };
      }
      const last = times.length - 1;
      if (queryT >= times[last]!) {
        return { x: positions[last]!, v: 0 };
      }
      let lo = 0;
      let hi = last;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid]! <= queryT) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const t0 = times[lo]!;
      const t1 = times[lo + 1]!;
      const spanT = t1 - t0;
      if (spanT <= 1e-12) {
        return { x: positions[lo]!, v: velocities[lo]! };
      }
      const alpha = clamp((queryT - t0) / spanT, 0, 1);
      return {
        x: positions[lo]! + (positions[lo + 1]! - positions[lo]!) * alpha,
        v: velocities[lo]! + (velocities[lo + 1]! - velocities[lo]!) * alpha,
      };
    },
    timeAtDistance(targetX: number): number | null {
      if (!Number.isFinite(targetX) || positions.length === 0) return null;
      if (targetX <= 0) return 0;
      const last = positions.length - 1;
      if (targetX > positions[last]!) {
        return null;
      }
      let lo = 0;
      let hi = last;
      while (lo + 1 < hi) {
        const mid = (lo + hi) >> 1;
        if (positions[mid]! <= targetX) {
          lo = mid;
        } else {
          hi = mid;
        }
      }
      const x0 = positions[lo]!;
      const x1 = positions[lo + 1]!;
      const spanX = x1 - x0;
      if (spanX <= 1e-12) return times[lo]!;
      const alpha = clamp((targetX - x0) / spanX, 0, 1);
      return times[lo]! + (times[lo + 1]! - times[lo]!) * alpha;
    },
  };
}
