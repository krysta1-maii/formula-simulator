export {
  GRAVITY,
  fmtCompact,
  fmtSigned,
  formatLoad,
  formatSigned,
  formatSignedLoad,
} from '../../domain/format';

export type SummaryDeltaMetric =
  | 'cplvN'
  | 'bottomMs'
  | 'liftMs'
  | 'lockMs'
  | 'minGapMm'
  | 'minRhFrontMm'
  | 'minRhRearMm'
  | 'minRideHeightMm'
  | 'peakHeaveMm'
  | 'peakPitchDeg'
  | 'peakRollDeg'
  | 'peakLoadN'
  | 'maxBumpN'
  | 'brakingDistM'
  | 'maxSpeedKph'
  | 'minSpeedKph'
  | 'peakLongG'
  | 'peakDecelG'
  | 'peakAccelG'
  | 'peakLatG'
  | 'yawDelayMs'
  | 'steadyUndersteerDeg'
  | 'durationSec'
  | 'settlingTimeS';

const LOWER_IS_BETTER_METRICS: ReadonlySet<SummaryDeltaMetric> = new Set([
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
  'settlingTimeS',
]);

const HIGHER_IS_BETTER_METRICS: ReadonlySet<SummaryDeltaMetric> = new Set([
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
  metric: SummaryDeltaMetric,
  delta: number,
  epsilon = 1e-3,
): boolean | null {
  if (!Number.isFinite(delta) || Math.abs(delta) < epsilon) return null;
  if (LOWER_IS_BETTER_METRICS.has(metric)) return delta < 0;
  if (HIGHER_IS_BETTER_METRICS.has(metric)) return delta > 0;
  return null;
}

export function deltaClass(
  metric: SummaryDeltaMetric,
  deltaVal: number | undefined | null,
): string {
  if (deltaVal === undefined || deltaVal === null || !Number.isFinite(deltaVal)) {
    return 'osc-kpi-delta';
  }
  const better = isSummaryDeltaBetter(metric, deltaVal);
  if (better === true) return 'osc-kpi-delta is-better';
  if (better === false) return 'osc-kpi-delta is-worse';
  return 'osc-kpi-delta';
}
