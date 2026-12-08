import type { NumericSetupPath, ResolvedSweepAxis, SweepAxis } from './backend';
import { ProtocolException } from './errors';

export const SWEEP_MIN_AXIS_COUNT = 2 as const;
export const SWEEP_MAX_AXIS_COUNT = 64 as const;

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
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(axis, key)) {
      invalid('sweep.axis', `forbidden key ${key}`);
    }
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

export const sweepAxisValues = resolveSweepAxisValues;

export function resolveSweepAxis(axis: SweepAxis): ResolvedSweepAxis {
  return { ...axis, values: resolveSweepAxisValues(axis) };
}
