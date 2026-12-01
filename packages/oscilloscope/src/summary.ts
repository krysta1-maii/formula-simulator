import {
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_OFFSETS,
  decodeTelemetrySampleLockWheel,
} from '@fs01/protocol';
import {
  OSCILLOSCOPE_SAMPLE_DT,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  type OscilloscopeSeries,
} from './series';

export interface FirstLockupInfo {
  readonly wheel: 'FL' | 'FR' | 'RL' | 'RR';
  readonly speedKph: number;
  readonly tRel: number;
  readonly sampleIndex: number;
}

export interface SeriesSummary {
  readonly sampleCount: number;
  readonly durationSec: number;
  readonly cplvN: number;
  readonly bottomMs: number;
  readonly liftMs: number;
  readonly lockMs: number;
  readonly minGapMm: number;
  readonly minRhFrontMm: number;
  readonly minRhRearMm: number;
  readonly minRideHeightMm: number;
  readonly peakHeaveMm: number;
  readonly peakPitchDeg: number;
  readonly peakRollDeg: number;
  readonly peakLoadN: number;
  readonly maxBumpN: number;
  readonly brakingDistM: number;
  readonly maxSpeedKph: number;
  readonly minSpeedKph: number;
  readonly peakLongG: number;
  readonly peakDecelG: number;
  readonly peakAccelG: number;
  readonly peakLatG: number;
  readonly firstLockup: FirstLockupInfo | null;
  readonly yawDelayMs: number;
  readonly steadyUndersteerDeg: number;
}

export interface SeriesSummaryDelta {
  readonly cplvN: number;
  readonly bottomMs: number;
  readonly liftMs: number;
  readonly lockMs: number;
  readonly minGapMm: number;
  readonly minRhFrontMm: number;
  readonly minRhRearMm: number;
  readonly minRideHeightMm: number;
  readonly peakHeaveMm: number;
  readonly peakPitchDeg: number;
  readonly peakRollDeg: number;
  readonly peakLoadN: number;
  readonly maxBumpN: number;
  readonly brakingDistM: number;
  readonly maxSpeedKph: number;
  readonly minSpeedKph: number;
  readonly peakLongG: number;
  readonly peakDecelG: number;
  readonly peakAccelG: number;
  readonly peakLatG: number;
  readonly yawDelayMs: number;
  readonly steadyUndersteerDeg: number;
  readonly durationSec: number;
}

const O = TELEMETRY_SAMPLE_OFFSETS;

function finiteOrZero(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

/**
 * Computes engineering maneuver KPIs directly over the packed `Float64Array`
 * ring without per-sample JS object allocations.
 * Preserves exact formulas from `src/js/32-oscilloscope.js` (`oscComputeSummary`)
 * and `crates/fs01-wasm/src/telemetry.rs` (`compute_maneuver_summary`).
 */
export function computeSeriesSummary(series: OscilloscopeSeries): SeriesSummary | null {
  const n = series.count;
  if (n === 0) return null;

  const storage = series.words;
  const capacity = series.capacity;
  const head = series.head;
  const firstBase = head * OSCILLOSCOPE_SAMPLE_STRIDE;

  const t0 = finiteOrZero(storage[firstBase + O.t]!);
  const heave0 = finiteOrZero(storage[firstBase + O.heave_mm]!);
  const pitch0 = finiteOrZero(storage[firstBase + O.pitch_deg]!);
  const roll0 = finiteOrZero(storage[firstBase + O.roll_deg]!);

  let meanLoad0 = 0;
  let meanLoad1 = 0;
  let meanLoad2 = 0;
  let meanLoad3 = 0;

  let minGapMm = Number.POSITIVE_INFINITY;
  let minRhFrontMm = Number.POSITIVE_INFINITY;
  let minRhRearMm = Number.POSITIVE_INFINITY;
  let peakLoadN = 0;
  let maxBumpN = 0;

  let bottomCount = 0;
  let liftCount = 0;
  let lockCount = 0;

  let peakHeaveMm = 0;
  let peakPitchDeg = 0;
  let peakRollDeg = 0;

  let maxSpeedKph = 0;
  let minSpeedKph = Number.POSITIVE_INFINITY;
  let peakLongG = 0;
  let peakDecelG = 0;
  let peakAccelG = 0;
  let peakLatG = 0;
  let maxYawRateDeg = 0;

  let firstLockup: FirstLockupInfo | null = null;
  let brakeStartIdx = -1;
  let brakingDistM = 0;
  let prevX = storage[firstBase + O.pos_x_m]!;
  let prevZ = storage[firstBase + O.pos_z_m]!;

  let steerStartT: number | null = null;
  let understeerSum = 0;
  let understeerCount = 0;

  for (let i = 0; i < n; i += 1) {
    const slot = head + i;
    const base = (slot >= capacity ? slot - capacity : slot) * OSCILLOSCOPE_SAMPLE_STRIDE;

    const l0 = finiteOrZero(storage[base + O.loads + 0]!);
    const l1 = finiteOrZero(storage[base + O.loads + 1]!);
    const l2 = finiteOrZero(storage[base + O.loads + 2]!);
    const l3 = finiteOrZero(storage[base + O.loads + 3]!);
    meanLoad0 += l0;
    meanLoad1 += l1;
    meanLoad2 += l2;
    meanLoad3 += l3;
    if (l0 > peakLoadN) peakLoadN = l0;
    if (l1 > peakLoadN) peakLoadN = l1;
    if (l2 > peakLoadN) peakLoadN = l2;
    if (l3 > peakLoadN) peakLoadN = l3;

    for (let c = 0; c < 4; c += 1) {
      const gap = storage[base + O.rem_gap_mm + c]!;
      if (Number.isFinite(gap) && gap < minGapMm) minGapMm = gap;
      const bump = storage[base + O.bump_f + c]!;
      if (Number.isFinite(bump) && bump > maxBumpN) maxBumpN = bump;
    }

    const rhF = storage[base + O.rh_f_mm]!;
    const rhR = storage[base + O.rh_r_mm]!;
    if (Number.isFinite(rhF) && rhF < minRhFrontMm) minRhFrontMm = rhF;
    if (Number.isFinite(rhR) && rhR < minRhRearMm) minRhRearMm = rhR;

    const flags = Math.trunc(finiteOrZero(storage[base + O.flags]!));
    if ((flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0) bottomCount += 1;
    if ((flags & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0) liftCount += 1;

    const lockWheel = decodeTelemetrySampleLockWheel(flags);
    if (lockWheel !== null) {
      lockCount += 1;
    }

    const dh = Math.abs(finiteOrZero(storage[base + O.heave_mm]!) - heave0);
    if (dh > peakHeaveMm) peakHeaveMm = dh;
    const dp = Math.abs(finiteOrZero(storage[base + O.pitch_deg]!) - pitch0);
    if (dp > peakPitchDeg) peakPitchDeg = dp;
    const dr = Math.abs(finiteOrZero(storage[base + O.roll_deg]!) - roll0);
    if (dr > peakRollDeg) peakRollDeg = dr;

    const t = storage[base + O.t]!;
    const tRel = Number.isFinite(t) && t >= t0 ? t - t0 : i * OSCILLOSCOPE_SAMPLE_DT;

    const spd = finiteOrZero(storage[base + O.speed_kph]!);
    if (spd > maxSpeedKph) maxSpeedKph = spd;
    if (spd < minSpeedKph) minSpeedKph = spd;

    const axG = finiteOrZero(storage[base + O.accel_long_g]!);
    const ayG = finiteOrZero(storage[base + O.accel_lat_g]!);
    const yr = Math.abs(finiteOrZero(storage[base + O.yaw_rate_deg]!));

    const absAx = Math.abs(axG);
    if (absAx > peakLongG) peakLongG = absAx;
    if (-axG > peakDecelG) peakDecelG = -axG;
    if (axG > peakAccelG) peakAccelG = axG;
    const absAy = Math.abs(ayG);
    if (absAy > peakLatG) peakLatG = absAy;
    if (yr > maxYawRateDeg) maxYawRateDeg = yr;

    if (firstLockup === null && lockWheel !== null) {
      firstLockup = {
        wheel: lockWheel,
        speedKph: spd,
        tRel,
        sampleIndex: i,
      };
    }

    const posX = storage[base + O.pos_x_m]!;
    const posZ = storage[base + O.pos_z_m]!;
    if (brakeStartIdx < 0 && axG < -0.25 && spd > 5) {
      brakeStartIdx = i;
    }
    if (brakeStartIdx >= 0 && i > brakeStartIdx && spd > 0.5) {
      if (Number.isFinite(posX) && Number.isFinite(prevX) && Number.isFinite(posZ) && Number.isFinite(prevZ)) {
        brakingDistM += Math.hypot(posX - prevX, posZ - prevZ);
      } else {
        brakingDistM += (spd / 3.6) * OSCILLOSCOPE_SAMPLE_DT;
      }
    }
    prevX = posX;
    prevZ = posZ;

    const steerDeg = storage[base + O.steer_deg]!;
    if (steerStartT === null && Number.isFinite(steerDeg) && Math.abs(steerDeg) > 0.5) {
      steerStartT = tRel;
    }
    const understeer = storage[base + O.understeer_deg]!;
    if (absAy > 0.35 && Number.isFinite(understeer)) {
      understeerSum += understeer;
      understeerCount += 1;
    }
  }

  meanLoad0 /= n;
  meanLoad1 /= n;
  meanLoad2 /= n;
  meanLoad3 /= n;

  let varSum = 0;
  let yawDelayMs = 0;
  let yawFound = false;
  const yawTarget = steerStartT !== null && maxYawRateDeg > 5 ? maxYawRateDeg * 0.5 : Number.POSITIVE_INFINITY;

  for (let i = 0; i < n; i += 1) {
    const slot = head + i;
    const base = (slot >= capacity ? slot - capacity : slot) * OSCILLOSCOPE_SAMPLE_STRIDE;

    const d0 = finiteOrZero(storage[base + O.loads + 0]!) - meanLoad0;
    const d1 = finiteOrZero(storage[base + O.loads + 1]!) - meanLoad1;
    const d2 = finiteOrZero(storage[base + O.loads + 2]!) - meanLoad2;
    const d3 = finiteOrZero(storage[base + O.loads + 3]!) - meanLoad3;
    varSum += d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;

    if (!yawFound && steerStartT !== null) {
      const t = storage[base + O.t]!;
      const tRel = Number.isFinite(t) && t >= t0 ? t - t0 : i * OSCILLOSCOPE_SAMPLE_DT;
      if (tRel >= steerStartT && Math.abs(finiteOrZero(storage[base + O.yaw_rate_deg]!)) >= yawTarget) {
        yawDelayMs = Math.max(0, (tRel - steerStartT) * 1000);
        yawFound = true;
      }
    }
  }

  const cplvN = Math.sqrt(varSum / (4 * n));
  const safeMinRhF = Number.isFinite(minRhFrontMm) ? minRhFrontMm : 30;
  const safeMinRhR = Number.isFinite(minRhRearMm) ? minRhRearMm : 30;

  return {
    sampleCount: n,
    durationSec: series.durationSec,
    cplvN,
    bottomMs: bottomCount * OSCILLOSCOPE_SAMPLE_DT * 1000,
    liftMs: liftCount * OSCILLOSCOPE_SAMPLE_DT * 1000,
    lockMs: lockCount * OSCILLOSCOPE_SAMPLE_DT * 1000,
    minGapMm: Number.isFinite(minGapMm) ? minGapMm : 50,
    minRhFrontMm: safeMinRhF,
    minRhRearMm: safeMinRhR,
    minRideHeightMm: Math.min(safeMinRhF, safeMinRhR),
    peakHeaveMm,
    peakPitchDeg,
    peakRollDeg,
    peakLoadN,
    maxBumpN,
    brakingDistM,
    maxSpeedKph,
    minSpeedKph: Number.isFinite(minSpeedKph) ? minSpeedKph : 0,
    peakLongG,
    peakDecelG,
    peakAccelG,
    peakLatG,
    firstLockup,
    yawDelayMs,
    steadyUndersteerDeg: understeerCount > 0 ? understeerSum / understeerCount : 0,
  };
}

/** Computes signed delta `B - A` across all KPI metrics for A/B comparison. */
export function computeSummaryDelta(a: SeriesSummary, b: SeriesSummary): SeriesSummaryDelta {
  return {
    cplvN: b.cplvN - a.cplvN,
    bottomMs: b.bottomMs - a.bottomMs,
    liftMs: b.liftMs - a.liftMs,
    lockMs: b.lockMs - a.lockMs,
    minGapMm: b.minGapMm - a.minGapMm,
    minRhFrontMm: b.minRhFrontMm - a.minRhFrontMm,
    minRhRearMm: b.minRhRearMm - a.minRhRearMm,
    minRideHeightMm: b.minRideHeightMm - a.minRideHeightMm,
    peakHeaveMm: b.peakHeaveMm - a.peakHeaveMm,
    peakPitchDeg: b.peakPitchDeg - a.peakPitchDeg,
    peakRollDeg: b.peakRollDeg - a.peakRollDeg,
    peakLoadN: b.peakLoadN - a.peakLoadN,
    maxBumpN: b.maxBumpN - a.maxBumpN,
    brakingDistM: b.brakingDistM - a.brakingDistM,
    maxSpeedKph: b.maxSpeedKph - a.maxSpeedKph,
    minSpeedKph: b.minSpeedKph - a.minSpeedKph,
    peakLongG: b.peakLongG - a.peakLongG,
    peakDecelG: b.peakDecelG - a.peakDecelG,
    peakAccelG: b.peakAccelG - a.peakAccelG,
    peakLatG: b.peakLatG - a.peakLatG,
    yawDelayMs: b.yawDelayMs - a.yawDelayMs,
    steadyUndersteerDeg: b.steadyUndersteerDeg - a.steadyUndersteerDeg,
    durationSec: b.durationSec - a.durationSec,
  };
}

const LOWER_IS_BETTER_METRICS: ReadonlySet<keyof SeriesSummaryDelta> = new Set([
  'cplvN',
  'bottomMs',
  'liftMs',
  'lockMs',
  'peakHeaveMm',
  'peakPitchDeg',
  'peakRollDeg',
  'maxBumpN',
  'brakingDistM',
  'yawDelayMs',
]);

const HIGHER_IS_BETTER_METRICS: ReadonlySet<keyof SeriesSummaryDelta> = new Set([
  'minGapMm',
  'minRhFrontMm',
  'minRhRearMm',
  'minRideHeightMm',
  'peakDecelG',
  'peakAccelG',
  'peakLatG',
  'maxSpeedKph',
]);

/**
 * Returns `true` if `delta` (`B - A`) represents an engineering improvement,
 * `false` if worse, or `null` if neutral/below threshold.
 */
export function isSummaryDeltaBetter(
  metric: keyof SeriesSummaryDelta,
  delta: number,
  epsilon = 1e-3,
): boolean | null {
  if (!Number.isFinite(delta) || Math.abs(delta) < epsilon) return null;
  if (LOWER_IS_BETTER_METRICS.has(metric)) return delta < 0;
  if (HIGHER_IS_BETTER_METRICS.has(metric)) return delta > 0;
  return null;
}
