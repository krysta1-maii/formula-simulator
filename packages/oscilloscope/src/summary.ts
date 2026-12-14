import {
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  type DepartureKind,
  type EpisodeTerminationKind,
} from '@fs01/protocol';
import {
  OSCILLOSCOPE_CHANNEL_GROUPS,
  type ForceUnit,
  type OscilloscopeChannelGroupId,
  type OscilloscopeSeries,
} from './series';

export interface FirstLockupInfo {
  readonly wheel: 'FL' | 'FR' | 'RL' | 'RR';
  readonly speedKph: number;
  readonly tRel: number;
  readonly sampleIndex: number;
}

export interface FirstDepartureInfo {
  readonly kind: Exclude<DepartureKind, 'none'>;
  readonly wheel: 'FL' | 'FR' | 'RL' | 'RR' | null;
  readonly speedKph: number;
  readonly tRel: number;
  readonly sampleIndex: number;
}

export type EndogenousTerminationTone = 'neutral' | 'ok' | 'warn' | 'danger';

export interface TerminationStatusDisplay {
  readonly kind: EpisodeTerminationKind;
  readonly labelZh: string;
  readonly detailZh: string;
  readonly labelEn: string;
  readonly tone: EndogenousTerminationTone;
  readonly converged: boolean;
}

export const TERMINATION_STATUS_CATALOG: Readonly<
  Record<EpisodeTerminationKind, TerminationStatusDisplay>
> = Object.freeze({
  steady_point: Object.freeze({
    kind: 'steady_point',
    labelZh: '稳态平衡',
    detailZh: '单点稳态平衡',
    labelEn: 'Steady Equilibrium',
    tone: 'neutral',
    converged: true,
  }),
  settled: Object.freeze({
    kind: 'settled',
    labelZh: '已收敛',
    detailZh: '准稳态自然收敛',
    labelEn: 'Settled',
    tone: 'ok',
    converged: true,
  }),
  stopped_and_settled: Object.freeze({
    kind: 'stopped_and_settled',
    labelZh: '已收敛',
    detailZh: '刹停已收敛',
    labelEn: 'Stopped & Settled',
    tone: 'ok',
    converged: true,
  }),
  departed_cutoff: Object.freeze({
    kind: 'departed_cutoff',
    labelZh: '失控终止',
    detailZh: '不可逆失控截断',
    labelEn: 'Departed Cutoff',
    tone: 'danger',
    converged: false,
  }),
  unsettled_tail_cap: Object.freeze({
    kind: 'unsettled_tail_cap',
    labelZh: '余振未收敛',
    detailZh: '触及最大衰减尾窗上限',
    labelEn: 'Unsettled Tail Cap',
    tone: 'warn',
    converged: false,
  }),
  global_time_cap: Object.freeze({
    kind: 'global_time_cap',
    labelZh: '余振未收敛',
    detailZh: '触及全局时长上限',
    labelEn: 'Global Time Cap',
    tone: 'warn',
    converged: false,
  }),
  diverged: Object.freeze({
    kind: 'diverged',
    labelZh: '数值发散',
    detailZh: '求解发散终止',
    labelEn: 'Numerical Divergence',
    tone: 'danger',
    converged: false,
  }),
});

export function getTerminationStatusDisplay(
  kind: EpisodeTerminationKind | null | undefined,
): TerminationStatusDisplay | null {
  if (!kind) return null;
  return TERMINATION_STATUS_CATALOG[kind] ?? null;
}

export function formatTerminationStatusBadge(
  kind: EpisodeTerminationKind | null | undefined,
  settlingTimeS?: number | null,
): string | null {
  const status = getTerminationStatusDisplay(kind);
  if (!status) return null;
  const hasSettling = settlingTimeS !== undefined && settlingTimeS !== null && Number.isFinite(settlingTimeS) && settlingTimeS >= 0;
  if ((kind === 'settled' || kind === 'stopped_and_settled') && hasSettling) {
    return `${status.labelZh} · t_settle ${settlingTimeS.toFixed(2)}s`;
  }
  return status.labelZh;
}

export interface SeriesSummaryOptions {
  readonly activeExcitationDurationS?: number | null;
  readonly totalDurationS?: number | null;
  readonly terminationKind?: EpisodeTerminationKind | null;
  readonly settlingTimeS?: number | null;
  readonly brakeStates?: readonly (readonly [trigger: boolean, active: boolean])[] | null;
  readonly authoritativeBrakingDistM?: number | null;
}

export interface SeriesSummary {
  readonly sampleCount: number;
  readonly durationSec: number;
  readonly activeExcitationDurationS: number | null;
  readonly decayTailDurationS: number;
  readonly settlingTimeS: number | null;
  readonly terminationKind: EpisodeTerminationKind | null;
  readonly terminationStatus: TerminationStatusDisplay | null;
  readonly terminationBadge: string | null;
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
  readonly brakingDistM: number | null;
  readonly brakingDistProxyM: number | null;
  readonly maxSpeedKph: number;
  readonly minSpeedKph: number;
  readonly peakLongG: number;
  readonly peakDecelG: number;
  readonly peakAccelG: number;
  readonly peakLatG: number;
  readonly firstLockup: FirstLockupInfo | null;
  readonly firstDeparture?: FirstDepartureInfo | null;
  readonly yawDelayMs: number;
  readonly steadyUndersteerDeg: number;
  readonly peakSteerCorrectionDeg: number;
  readonly peakLateralDriftM: number;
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
  readonly brakingDistM: number | null;
  readonly maxSpeedKph: number;
  readonly minSpeedKph: number;
  readonly peakLongG: number;
  readonly peakDecelG: number;
  readonly peakAccelG: number;
  readonly peakLatG: number;
  readonly yawDelayMs: number;
  readonly steadyUndersteerDeg: number;
  readonly peakSteerCorrectionDeg: number;
  readonly peakLateralDriftM: number;
  readonly durationSec: number;
  readonly settlingTimeS: number;
}

export interface CaliperTraceStats {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly unit: string;
  readonly min: number;
  readonly max: number;
  readonly mean: number;
  readonly startValue: number;
  readonly endValue: number;
  readonly deltaEndStart: number;
  readonly peakToPeak: number;
  readonly sampleCount: number;
}

export interface CaliperIntervalStats {
  readonly groupId: OscilloscopeChannelGroupId;
  readonly tStart: number;
  readonly tEnd: number;
  readonly durationSec: number;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly sampleCount: number;
  readonly cplvN: number;
  readonly minRideHeightMm: number;
  readonly minGapMm: number;
  readonly peakLoadN: number;
  readonly peakLongG: number;
  readonly peakLatG: number;
  readonly bottomMs: number;
  readonly liftMs: number;
  readonly lockMs: number;
  readonly traces: readonly CaliperTraceStats[];
}

const O = TELEMETRY_SAMPLE_V6_OFFSETS;

function finiteOrZero(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

function sampleBrakingState(
  storage: Float64Array,
  base: number,
  spd: number,
  axG: number,
  lockActive: boolean,
): readonly [trigger: boolean, active: boolean] {
  const l0 = Math.max(0, finiteOrZero(storage[base + O.loads + 0]!));
  const l1 = Math.max(0, finiteOrZero(storage[base + O.loads + 1]!));
  const l2 = Math.max(0, finiteOrZero(storage[base + O.loads + 2]!));
  const l3 = Math.max(0, finiteOrZero(storage[base + O.loads + 3]!));
  const sumLoads = l0 + l1 + l2 + l3;
  const frontLoads = l0 + l1;
  const fx0 = finiteOrZero(storage[base + O.tire_fx + 0]!);
  const fx1 = finiteOrZero(storage[base + O.tire_fx + 1]!);
  const fx2 = finiteOrZero(storage[base + O.tire_fx + 2]!);
  const fx3 = finiteOrZero(storage[base + O.tire_fx + 3]!);
  const sumFx = fx0 + fx1 + fx2 + fx3;
  const frontFx = fx0 + fx1;
  const absFxSum = Math.abs(fx0) + Math.abs(fx1) + Math.abs(fx2) + Math.abs(fx3);
  const downforceN = Math.max(0, finiteOrZero(storage[base + O.downforce_n]!));
  const dragN = Math.max(0, finiteOrZero(storage[base + O.drag_n]!));

  if (sumLoads > 1.0 && absFxSum > 1e-6) {
    const decelerating = axG < -0.05 && sumFx < 0;
    const triggerForce = lockActive
      || (decelerating && ((-sumFx > 0.04 * sumLoads + 160.0) || (-frontFx > 0.04 * frontLoads + 100.0)));
    const activeForce = lockActive
      || (decelerating && ((-sumFx > 0.03 * sumLoads + 120.0) || (-frontFx > 0.03 * frontLoads + 80.0)));
    return [spd > 5.0 && triggerForce, spd > 0.5 && activeForce];
  }
  if (sumLoads > 1.0 && dragN > 1e-6) {
    const staticWeight = Math.max(1000.0, sumLoads - downforceN);
    const coastDecelG = (dragN + 0.015 * sumLoads) / staticWeight;
    const netBrakeG = -axG - coastDecelG;
    return [
      spd > 5.0 && (lockActive || netBrakeG > 0.15),
      spd > 0.5 && (lockActive || netBrakeG > 0.08),
    ];
  }
  return [
    spd > 5.0 && (lockActive || axG < -0.25),
    spd > 0.5 && (lockActive || axG < -0.20),
  ];
}

export function computeSeriesSummary(
  series: OscilloscopeSeries,
  options?: SeriesSummaryOptions,
): SeriesSummary | null {
  const n = series.count;
  if (n === 0) return null;

  const storage = series.words;
  const capacity = series.capacity;
  const head = series.head;
  const stride = series.sampleStride;
  const firstBase = head * stride;
  const sampleDt = series.sampleDtSec;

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

  const brakeStates = options?.brakeStates ?? null;
  const hasRealBrakeState = brakeStates !== null && brakeStates.length > 0;
  let firstLockup: FirstLockupInfo | null = null;
  let firstDeparture: FirstDepartureInfo | null = null;
  let brakingActive = false;
  let brakingOccurred = false;
  let brakingDistAccumM = 0;
  let proxyBrakingActive = false;
  let proxyBrakingOccurred = false;
  let proxyBrakingDistAccumM = 0;
  let prevX = storage[firstBase + O.pos_x_m]!;
  let prevZ = storage[firstBase + O.pos_z_m]!;
  let peakSteerCorrectionDeg = 0;
  let peakLateralDriftM = 0;

  let steerStartT: number | null = null;
  let understeerSum = 0;
  let understeerCount = 0;

  for (let i = 0; i < n; i += 1) {
    const slot = head + i;
    const base = (slot >= capacity ? slot - capacity : slot) * stride;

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

    const departureKind = decodeTelemetrySampleDepartureKind(flags);

    const dh = Math.abs(finiteOrZero(storage[base + O.heave_mm]!) - heave0);
    if (dh > peakHeaveMm) peakHeaveMm = dh;
    const dp = Math.abs(finiteOrZero(storage[base + O.pitch_deg]!) - pitch0);
    if (dp > peakPitchDeg) peakPitchDeg = dp;
    const dr = Math.abs(finiteOrZero(storage[base + O.roll_deg]!) - roll0);
    if (dr > peakRollDeg) peakRollDeg = dr;

    const t = storage[base + O.t]!;
    const tRel = Number.isFinite(t) && t >= t0 ? t - t0 : i * sampleDt;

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

    if (firstDeparture === null && departureKind !== 'none') {
      firstDeparture = {
        kind: departureKind,
        wheel: lockWheel,
        speedKph: spd,
        tRel,
        sampleIndex: i,
      };
    }

    const posX = storage[base + O.pos_x_m]!;
    const posZ = storage[base + O.pos_z_m]!;
    const stepDistM =
      Number.isFinite(posX) && Number.isFinite(prevX) && Number.isFinite(posZ) && Number.isFinite(prevZ)
        ? Math.hypot(posX - prevX, posZ - prevZ)
        : (spd / 3.6) * sampleDt;
    if (hasRealBrakeState) {
      const stateEntry = i < brakeStates.length ? brakeStates[i] : undefined;
      const brakeTrigger = stateEntry ? Boolean(stateEntry[0]) : false;
      const brakeContinue = stateEntry ? Boolean(stateEntry[1]) : false;
      if (!brakingActive) {
        if (brakeTrigger) {
          brakingActive = true;
        }
      } else if (brakeContinue) {
        brakingOccurred = true;
        brakingDistAccumM += stepDistM;
      } else {
        brakingActive = false;
      }
    }
    const [proxyTrigger, proxyContinue] = sampleBrakingState(
      storage,
      base,
      spd,
      axG,
      lockWheel !== null,
    );
    if (!proxyBrakingActive) {
      if (proxyTrigger) {
        proxyBrakingActive = true;
      }
    } else if (proxyContinue) {
      proxyBrakingOccurred = true;
      proxyBrakingDistAccumM += stepDistM;
    } else {
      proxyBrakingActive = false;
    }
    prevX = posX;
    prevZ = posZ;

    if (stride > O.driver_passive_lateral_drift_m) {
      const absSteerCorr = Math.abs(finiteOrZero(storage[base + O.driver_steer_correction_deg]!));
      if (absSteerCorr > peakSteerCorrectionDeg) peakSteerCorrectionDeg = absSteerCorr;
      const absLatDrift = Math.abs(finiteOrZero(storage[base + O.driver_passive_lateral_drift_m]!));
      if (absLatDrift > peakLateralDriftM) peakLateralDriftM = absLatDrift;
    }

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
    const base = (slot >= capacity ? slot - capacity : slot) * stride;

    const d0 = finiteOrZero(storage[base + O.loads + 0]!) - meanLoad0;
    const d1 = finiteOrZero(storage[base + O.loads + 1]!) - meanLoad1;
    const d2 = finiteOrZero(storage[base + O.loads + 2]!) - meanLoad2;
    const d3 = finiteOrZero(storage[base + O.loads + 3]!) - meanLoad3;
    varSum += d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;

    if (!yawFound && steerStartT !== null) {
      const t = storage[base + O.t]!;
      const tRel = Number.isFinite(t) && t >= t0 ? t - t0 : i * sampleDt;
      if (tRel >= steerStartT && Math.abs(finiteOrZero(storage[base + O.yaw_rate_deg]!)) >= yawTarget) {
        yawDelayMs = Math.max(0, (tRel - steerStartT) * 1000);
        yawFound = true;
      }
    }
  }

  const cplvN = Math.sqrt(varSum / (4 * n));
  const safeMinRhF = Number.isFinite(minRhFrontMm) ? minRhFrontMm : 30;
  const safeMinRhR = Number.isFinite(minRhRearMm) ? minRhRearMm : 30;
  const totalDurationSec = options?.totalDurationS !== undefined
    && options.totalDurationS !== null
    && Number.isFinite(options.totalDurationS)
    && options.totalDurationS >= 0
    ? Math.max(options.totalDurationS, series.durationSec)
    : series.durationSec;
  const rawActiveExc = options?.activeExcitationDurationS !== undefined
    ? options.activeExcitationDurationS
    : series.activeExcitationDurationSec;
  const activeExcitationDurationS = rawActiveExc !== null
    && Number.isFinite(rawActiveExc)
    && rawActiveExc >= 0
    ? Math.min(rawActiveExc, totalDurationSec)
    : null;
  const decayTailDurationS = activeExcitationDurationS !== null
    && totalDurationSec > activeExcitationDurationS + 1e-6
    ? totalDurationSec - activeExcitationDurationS
    : 0;
  const terminationKind = options?.terminationKind !== undefined
    ? options.terminationKind
    : series.terminationKind;
  const rawSettling = options?.settlingTimeS !== undefined
    ? options.settlingTimeS
    : series.settlingTimeSec;
  const settlingTimeS = rawSettling !== null && Number.isFinite(rawSettling) && rawSettling >= 0
    ? rawSettling
    : null;
  const terminationStatus = getTerminationStatusDisplay(terminationKind);
  const terminationBadge = formatTerminationStatusBadge(terminationKind, settlingTimeS);

  const rawAuthoritativeBrakingDistM = options?.authoritativeBrakingDistM;
  const hasAuthoritativeBrakingDist = rawAuthoritativeBrakingDistM !== undefined
    && rawAuthoritativeBrakingDistM !== null;
  const authoritativeBrakingDistM = typeof rawAuthoritativeBrakingDistM === 'number'
    && Number.isFinite(rawAuthoritativeBrakingDistM)
    && rawAuthoritativeBrakingDistM > 0
    ? rawAuthoritativeBrakingDistM
    : null;
  const computedBrakingDistM = hasRealBrakeState && brakingOccurred && brakingDistAccumM > 0
    ? brakingDistAccumM
    : null;
  const brakingDistM = hasAuthoritativeBrakingDist ? authoritativeBrakingDistM : computedBrakingDistM;

  return {
    sampleCount: n,
    durationSec: totalDurationSec,
    activeExcitationDurationS,
    decayTailDurationS,
    settlingTimeS,
    terminationKind,
    terminationStatus,
    terminationBadge,
    cplvN,
    bottomMs: bottomCount * sampleDt * 1000,
    liftMs: liftCount * sampleDt * 1000,
    lockMs: lockCount * sampleDt * 1000,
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
    brakingDistProxyM: proxyBrakingOccurred && proxyBrakingDistAccumM > 0 ? proxyBrakingDistAccumM : null,
    maxSpeedKph,
    minSpeedKph: Number.isFinite(minSpeedKph) ? minSpeedKph : 0,
    peakLongG,
    peakDecelG,
    peakAccelG,
    peakLatG,
    firstLockup,
    firstDeparture,
    yawDelayMs,
    steadyUndersteerDeg: understeerCount > 0 ? understeerSum / understeerCount : 0,
    peakSteerCorrectionDeg,
    peakLateralDriftM,
  };
}

export function computeCaliperIntervalStats(
  series: OscilloscopeSeries,
  groupId: OscilloscopeChannelGroupId,
  t1: number,
  t2: number,
  options?: { units?: ForceUnit; aligned?: boolean },
): CaliperIntervalStats | null {
  const n = series.count;
  if (n === 0 || !Number.isFinite(t1) || !Number.isFinite(t2)) return null;

  const tStart = Math.min(t1, t2);
  const tEnd = Math.max(t1, t2);
  const aligned = options?.aligned ?? false;
  const units = options?.units ?? 'N';

  const startIdx = aligned
    ? series.findNearestIndexByAlignedTime(tStart)
    : series.findNearestIndexByRelTime(tStart);
  const endIdx = aligned
    ? series.findNearestIndexByAlignedTime(tEnd)
    : series.findNearestIndexByRelTime(tEnd);
  if (startIdx < 0 || endIdx < 0) return null;

  const lo = Math.min(startIdx, endIdx);
  const hi = Math.max(startIdx, endIdx);
  const count = hi - lo + 1;

  const storage = series.words;
  const capacity = series.capacity;
  const head = series.head;
  const stride = series.sampleStride;
  const sampleDt = series.sampleDtSec;

  let meanL0 = 0;
  let meanL1 = 0;
  let meanL2 = 0;
  let meanL3 = 0;
  let minGapMm = Number.POSITIVE_INFINITY;
  let minRhMm = Number.POSITIVE_INFINITY;
  let peakLoadN = 0;
  let peakLongG = 0;
  let peakLatG = 0;
  let bottomCount = 0;
  let liftCount = 0;
  let lockCount = 0;

  for (let i = lo; i <= hi; i += 1) {
    const slot = head + i;
    const base = (slot >= capacity ? slot - capacity : slot) * stride;
    const l0 = finiteOrZero(storage[base + O.loads + 0]!);
    const l1 = finiteOrZero(storage[base + O.loads + 1]!);
    const l2 = finiteOrZero(storage[base + O.loads + 2]!);
    const l3 = finiteOrZero(storage[base + O.loads + 3]!);
    meanL0 += l0;
    meanL1 += l1;
    meanL2 += l2;
    meanL3 += l3;
    if (l0 > peakLoadN) peakLoadN = l0;
    if (l1 > peakLoadN) peakLoadN = l1;
    if (l2 > peakLoadN) peakLoadN = l2;
    if (l3 > peakLoadN) peakLoadN = l3;

    for (let c = 0; c < 4; c += 1) {
      const gap = storage[base + O.rem_gap_mm + c]!;
      if (Number.isFinite(gap) && gap < minGapMm) minGapMm = gap;
    }
    const rhF = storage[base + O.rh_f_mm]!;
    const rhR = storage[base + O.rh_r_mm]!;
    if (Number.isFinite(rhF) && rhF < minRhMm) minRhMm = rhF;
    if (Number.isFinite(rhR) && rhR < minRhMm) minRhMm = rhR;

    const absAx = Math.abs(finiteOrZero(storage[base + O.accel_long_g]!));
    const absAy = Math.abs(finiteOrZero(storage[base + O.accel_lat_g]!));
    if (absAx > peakLongG) peakLongG = absAx;
    if (absAy > peakLatG) peakLatG = absAy;

    const flags = Math.trunc(finiteOrZero(storage[base + O.flags]!));
    if ((flags & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0) bottomCount += 1;
    if ((flags & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0) liftCount += 1;
    if (decodeTelemetrySampleLockWheel(flags) !== null) lockCount += 1;
  }

  meanL0 /= count;
  meanL1 /= count;
  meanL2 /= count;
  meanL3 /= count;

  let varSum = 0;
  for (let i = lo; i <= hi; i += 1) {
    const slot = head + i;
    const base = (slot >= capacity ? slot - capacity : slot) * stride;
    const d0 = finiteOrZero(storage[base + O.loads + 0]!) - meanL0;
    const d1 = finiteOrZero(storage[base + O.loads + 1]!) - meanL1;
    const d2 = finiteOrZero(storage[base + O.loads + 2]!) - meanL2;
    const d3 = finiteOrZero(storage[base + O.loads + 3]!) - meanL3;
    varSum += d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;
  }
  const cplvN = Math.sqrt(varSum / (4 * count));

  const group = OSCILLOSCOPE_CHANNEL_GROUPS[groupId];
  const traces: CaliperTraceStats[] = group.traces.map((trace) => {
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    let sum = 0;
    let valid = 0;
    let startValue = Number.NaN;
    let endValue = Number.NaN;

    for (let i = lo; i <= hi; i += 1) {
      const v = series.getTraceRawValueAt(trace, i, units);
      if (!Number.isFinite(v)) continue;
      if (valid === 0) startValue = v;
      endValue = v;
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
      valid += 1;
    }

    const safeMin = valid > 0 ? min : Number.NaN;
    const safeMax = valid > 0 ? max : Number.NaN;
    const safeMean = valid > 0 ? sum / valid : Number.NaN;
    return {
      key: trace.key,
      label: trace.label,
      color: trace.color,
      unit: trace.isForce ? units : trace.unit,
      min: safeMin,
      max: safeMax,
      mean: safeMean,
      startValue,
      endValue,
      deltaEndStart: valid > 0 ? endValue - startValue : Number.NaN,
      peakToPeak: valid > 0 ? safeMax - safeMin : Number.NaN,
      sampleCount: valid,
    };
  });

  const actualStartT = aligned ? series.getAlignedTimeAt(lo) : series.getRelativeTimeAt(lo);
  const actualEndT = aligned ? series.getAlignedTimeAt(hi) : series.getRelativeTimeAt(hi);

  return {
    groupId,
    tStart: actualStartT,
    tEnd: actualEndT,
    durationSec: Math.max(0, actualEndT - actualStartT),
    startIndex: lo,
    endIndex: hi,
    sampleCount: count,
    cplvN,
    minRideHeightMm: Number.isFinite(minRhMm) ? minRhMm : 0,
    minGapMm: Number.isFinite(minGapMm) ? minGapMm : 0,
    peakLoadN,
    peakLongG,
    peakLatG,
    bottomMs: bottomCount * sampleDt * 1000,
    liftMs: liftCount * sampleDt * 1000,
    lockMs: lockCount * sampleDt * 1000,
    traces,
  };
}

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
    brakingDistM: a.brakingDistM !== null && b.brakingDistM !== null ? b.brakingDistM - a.brakingDistM : null,
    maxSpeedKph: b.maxSpeedKph - a.maxSpeedKph,
    minSpeedKph: b.minSpeedKph - a.minSpeedKph,
    peakLongG: b.peakLongG - a.peakLongG,
    peakDecelG: b.peakDecelG - a.peakDecelG,
    peakAccelG: b.peakAccelG - a.peakAccelG,
    peakLatG: b.peakLatG - a.peakLatG,
    yawDelayMs: b.yawDelayMs - a.yawDelayMs,
    steadyUndersteerDeg: b.steadyUndersteerDeg - a.steadyUndersteerDeg,
    peakSteerCorrectionDeg: b.peakSteerCorrectionDeg - a.peakSteerCorrectionDeg,
    peakLateralDriftM: b.peakLateralDriftM - a.peakLateralDriftM,
    durationSec: b.durationSec - a.durationSec,
    settlingTimeS: a.settlingTimeS !== null && b.settlingTimeS !== null
      ? b.settlingTimeS - a.settlingTimeS
      : Number.NaN,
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
  'peakSteerCorrectionDeg',
  'peakLateralDriftM',
  'settlingTimeS',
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

export function isSummaryDeltaBetter(
  metric: keyof SeriesSummaryDelta,
  delta: number | null,
  epsilon = 1e-3,
): boolean | null {
  if (delta === null || !Number.isFinite(delta) || Math.abs(delta) < epsilon) return null;
  if (LOWER_IS_BETTER_METRICS.has(metric)) return delta < 0;
  if (HIGHER_IS_BETTER_METRICS.has(metric)) return delta > 0;
  return null;
}
