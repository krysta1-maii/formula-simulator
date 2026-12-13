import type {
  NumericSetupPath,
  SweepAxis,
  SweepCellOutcome,
  SweepCellOutcomeCode,
  SweepMetric,
} from './backend';
import { ProtocolException } from './errors';
import { findForbiddenOwnKey } from './prototype-guard';

export const SWEEP_MIN_AXIS_COUNT = 2 as const;
export const SWEEP_MAX_AXIS_COUNT = 64 as const;

export const SWEEP_CELL_OUTCOMES: readonly SweepCellOutcome[] = Object.freeze([
  'settled',
  'stopped_and_settled',
  'unsettled_tail_cap',
  'global_time_cap',
  'departed_cutoff',
  'trim_unreachable',
  'plant_infeasible',
  'numerics_diverged',
] as const);

const SWEEP_CELL_OUTCOME_TO_CODE: Readonly<Record<SweepCellOutcome, SweepCellOutcomeCode>> = Object.freeze({
  settled: 0,
  stopped_and_settled: 1,
  unsettled_tail_cap: 2,
  global_time_cap: 3,
  departed_cutoff: 4,
  trim_unreachable: 5,
  plant_infeasible: 6,
  numerics_diverged: 7,
});

export function sweepCellOutcomeFromCode(code: number): SweepCellOutcome | null {
  if (!Number.isInteger(code) || code < 0 || code >= SWEEP_CELL_OUTCOMES.length) {
    return null;
  }
  return SWEEP_CELL_OUTCOMES[code] ?? null;
}

export function sweepCellOutcomeToCode(outcome: SweepCellOutcome): SweepCellOutcomeCode {
  return SWEEP_CELL_OUTCOME_TO_CODE[outcome];
}

export function isSettledSweepCellOutcome(
  outcome: SweepCellOutcome | number | null | undefined,
): boolean {
  if (typeof outcome === 'number') {
    return outcome === 0 || outcome === 1;
  }
  return outcome === 'settled' || outcome === 'stopped_and_settled';
}

export type SweepMetricValues = Partial<Record<SweepMetric, number | null>>;

export interface SweepMetricDef {
  readonly id: SweepMetric;
  readonly label: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly precision: number;
  readonly lowerIsBetter: boolean | null;
  readonly extract: (metrics: SweepMetricValues) => number;
}

export const SWEEP_METRIC_IDS: readonly SweepMetric[] = Object.freeze([
  'cplvN',
  'minGapMm',
  'minRideHeightMm',
  'bottomMs',
  'liftMs',
  'brakeDistM',
  'peakDecelG',
  'peakLatG',
  'trimLatGAbs',
  'yawDelayMs',
  'steadyUndersteerDeg',
  'settlingTimeS',
  'peakSteerCorrectionDeg',
  'peakLateralDriftM',
] as const);

function makeSweepMetricDef(spec: {
  id: SweepMetric;
  label: string;
  shortLabel: string;
  unit: string;
  precision: number;
  lowerIsBetter: boolean | null;
}): SweepMetricDef {
  const key = spec.id;
  return Object.freeze({
    ...spec,
    extract: (metrics: SweepMetricValues): number => {
      const v = metrics[key];
      return typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;
    },
  });
}

export const SWEEP_METRIC_CATALOG: Readonly<Record<SweepMetric, SweepMetricDef>> = Object.freeze({
  cplvN: makeSweepMetricDef({
    id: 'cplvN',
    label: 'CPLV 轮载波动',
    shortLabel: 'CPLV',
    unit: 'N',
    precision: 1,
    lowerIsBetter: true,
  }),
  minGapMm: makeSweepMetricDef({
    id: 'minGapMm',
    label: '最小行程余量',
    shortLabel: 'Min Gap',
    unit: 'mm',
    precision: 1,
    lowerIsBetter: false,
  }),
  minRideHeightMm: makeSweepMetricDef({
    id: 'minRideHeightMm',
    label: '最低离地间隙',
    shortLabel: 'Min RH',
    unit: 'mm',
    precision: 1,
    lowerIsBetter: false,
  }),
  bottomMs: makeSweepMetricDef({
    id: 'bottomMs',
    label: '触底时长',
    shortLabel: 'Bottom',
    unit: 'ms',
    precision: 0,
    lowerIsBetter: true,
  }),
  liftMs: makeSweepMetricDef({
    id: 'liftMs',
    label: '悬空卸载时长',
    shortLabel: 'Lift',
    unit: 'ms',
    precision: 0,
    lowerIsBetter: true,
  }),
  brakeDistM: makeSweepMetricDef({
    id: 'brakeDistM',
    label: '制动距离',
    shortLabel: 'Brake Dist',
    unit: 'm',
    precision: 2,
    lowerIsBetter: true,
  }),
  peakDecelG: makeSweepMetricDef({
    id: 'peakDecelG',
    label: '峰值减速度',
    shortLabel: 'Peak Decel',
    unit: 'G',
    precision: 2,
    lowerIsBetter: false,
  }),
  peakLatG: makeSweepMetricDef({
    id: 'peakLatG',
    label: '峰值侧向 G',
    shortLabel: 'Peak Lat G',
    unit: 'G',
    precision: 2,
    lowerIsBetter: false,
  }),
  trimLatGAbs: makeSweepMetricDef({
    id: 'trimLatGAbs',
    label: '配平侧向 G 幅值',
    shortLabel: 'Trim Lat G',
    unit: 'G',
    precision: 2,
    lowerIsBetter: false,
  }),
  yawDelayMs: makeSweepMetricDef({
    id: 'yawDelayMs',
    label: '横摆响应延迟',
    shortLabel: 'Yaw Delay',
    unit: 'ms',
    precision: 1,
    lowerIsBetter: true,
  }),
  steadyUndersteerDeg: makeSweepMetricDef({
    id: 'steadyUndersteerDeg',
    label: '稳态不足转向 Δα',
    shortLabel: 'Understeer',
    unit: '°',
    precision: 2,
    lowerIsBetter: null,
  }),
  settlingTimeS: makeSweepMetricDef({
    id: 'settlingTimeS',
    label: '稳态收敛耗时',
    shortLabel: 'Settle',
    unit: 's',
    precision: 2,
    lowerIsBetter: true,
  }),
  peakSteerCorrectionDeg: makeSweepMetricDef({
    id: 'peakSteerCorrectionDeg',
    label: '峰值救车修正舵角',
    shortLabel: 'Peak Δδ',
    unit: '°',
    precision: 2,
    lowerIsBetter: true,
  }),
  peakLateralDriftM: makeSweepMetricDef({
    id: 'peakLateralDriftM',
    label: '峰值横向漂移',
    shortLabel: 'Lat Drift',
    unit: 'm',
    precision: 2,
    lowerIsBetter: true,
  }),
});

export const NUMERIC_SETUP_PATHS = Object.freeze([
  'setup.fuelMass',
  'setup.frontWeightPct',
  'setup.cgHeight',
  'setup.cgLateral',
  'setup.torsionRateF',
  'setup.torsionRateR',
  'setup.damperRateF',
  'setup.damperRateR',
  'setup.arbRateF',
  'setup.arbRateR',
  'setup.bumpStopGapF',
  'setup.bumpStopGapR',
  'setup.rodLengthDeltaMmF',
  'setup.rodLengthDeltaMmR',
  'setup.tieRodDeltaMmF',
  'setup.tieRodDeltaMmR',
  'setup.camberShimDegF',
  'setup.camberShimDegR',
  'setup.brakeBias',
  'setup.aeroLevel',
  'setup.aeroBalance',
] as const satisfies readonly NumericSetupPath[]);

const NUMERIC_SETUP_PATH_SET: ReadonlySet<string> = new Set(NUMERIC_SETUP_PATHS);

export function isNumericSetupPath(value: unknown): value is NumericSetupPath {
  return typeof value === 'string' && NUMERIC_SETUP_PATH_SET.has(value);
}

function invalid(path: string, expected: string): never {
  throw new ProtocolException('E_SWEEP_INVALID', `Invalid ${path}: ${expected}`, {
    details: { path },
  });
}

export function resolveSweepAxisValues(axis: SweepAxis): number[] {
  if (typeof axis !== 'object' || axis === null || Array.isArray(axis)) {
    invalid('sweep.axis', 'object required');
  }
  const forbiddenKey = findForbiddenOwnKey(axis);
  if (forbiddenKey !== null) {
    invalid('sweep.axis', `forbidden key ${forbiddenKey}`);
  }
  if (!isNumericSetupPath(axis.path)) {
    invalid('sweep.axis.path', 'numeric SetupV1 path required');
  }
  if (
    !Number.isSafeInteger(axis.count)
    || axis.count < SWEEP_MIN_AXIS_COUNT
    || axis.count > SWEEP_MAX_AXIS_COUNT
  ) {
    invalid(
      'sweep.axis.count',
      `safe integer in [${SWEEP_MIN_AXIS_COUNT},${SWEEP_MAX_AXIS_COUNT}] required`,
    );
  }
  if (typeof axis.start !== 'number' || !Number.isFinite(axis.start)) {
    invalid('sweep.axis.start', 'finite number required');
  }
  if (typeof axis.end !== 'number' || !Number.isFinite(axis.end)) {
    invalid('sweep.axis.end', 'finite number required');
  }
  const denominator = axis.count - 1;
  const values = Array.from({ length: axis.count }, (_, index) =>
    axis.start + (axis.end - axis.start) * index / denominator);
  values[0] = axis.start;
  values[axis.count - 1] = axis.end;
  return values;
}
