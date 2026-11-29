import type { NumericSetupPath, ResolvedSweepAxis, SweepAxis } from './backend';
import { ProtocolException } from './errors';

export const SETUP_NUMERIC_RANGES = {
  'setup.fuelMass': [0, 110],
  'setup.frontWeightPct': [40, 55],
  'setup.cgHeight': [0.15, 0.60],
  'setup.cgLateral': [-0.12, 0.12],
  'setup.wheelRateF': [50, 320],
  'setup.wheelRateR': [50, 320],
  'setup.dampingF': [0.05, 1.20],
  'setup.dampingR': [0.05, 1.20],
  'setup.arbFront': [0, 100],
  'setup.arbRear': [0, 100],
  'setup.rideHeightF': [15, 60],
  'setup.rideHeightR': [20, 80],
  'setup.bumpStopGapF': [15, 55],
  'setup.bumpStopGapR': [15, 55],
  'setup.brakeBias': [48, 68],
  'setup.aeroLevel': [0, 100],
  'setup.aeroBalance': [38, 52],
} as const satisfies Readonly<Record<NumericSetupPath, readonly [number, number]>>;

function invalid(path: string, expected: string): never {
  throw new ProtocolException('E_SWEEP_INVALID', `Invalid ${path}: ${expected}`, {
    details: { path },
  });
}

/** Matches sweep.rs: intermediate formula first, then exact endpoint assignment. */
export function resolveSweepAxisValues(axis: SweepAxis): number[] {
  if (typeof axis !== 'object' || axis === null) invalid('sweep.axis', 'object required');
  const range = Object.prototype.hasOwnProperty.call(SETUP_NUMERIC_RANGES, axis.path)
    ? SETUP_NUMERIC_RANGES[axis.path] : undefined;
  if (!range) invalid('sweep.axis.path', 'numeric setup path required');
  if (!Number.isSafeInteger(axis.count) || axis.count < 16 || axis.count > 48) {
    invalid('sweep.axis.count', 'safe integer in [16,48] required');
  }
  if (typeof axis.start !== 'number' || !Number.isFinite(axis.start)
      || axis.start < range[0] || axis.start > range[1]) {
    invalid('sweep.axis.start', `finite number in [${range[0]},${range[1]}] required`);
  }
  if (typeof axis.end !== 'number' || !Number.isFinite(axis.end)
      || axis.end < range[0] || axis.end > range[1]) {
    invalid('sweep.axis.end', `finite number in [${range[0]},${range[1]}] required`);
  }
  const denominator = axis.count - 1;
  const values = Array.from({ length: axis.count }, (_, index) =>
    axis.start + (axis.end - axis.start) * index / denominator);
  values[0] = axis.start;
  values[axis.count - 1] = axis.end;
  return values;
}

export const sweepAxisValues = resolveSweepAxisValues;

export function resolveSweepAxis(axis: SweepAxis): ResolvedSweepAxis {
  return { ...axis, values: resolveSweepAxisValues(axis) };
}
