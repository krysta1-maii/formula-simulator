import type { PhysicsInputV1 } from './schema';

export interface ConstraintViolationV1 {
  id: string;
  margin: number;
  unit: string;
  message: string;
  involvedPaths: string[];
}

export interface ParameterFeasibilitySliceV1 {
  path: string;
  intervals: [number, number][];
  bestApproachValue: number;
  minViolationMargin: number;
}

export interface FeasibilityReportV1 {
  feasible: boolean;
  violations: ConstraintViolationV1[];
  slices: ParameterFeasibilitySliceV1[];
}

export interface ParameterRangeSpecV1 {
  path: string;
  min: number;
  max: number;
}

export interface FeasibilityEvalRequest {
  input: PhysicsInputV1;
  parameterRanges: ParameterRangeSpecV1[];
}

export function createFeasibleReport(
  slices: ParameterFeasibilitySliceV1[] = [],
): FeasibilityReportV1 {
  return {
    feasible: true,
    violations: [],
    slices,
  };
}

export function isParameterValueInSlice(
  slice: Readonly<ParameterFeasibilitySliceV1>,
  value: number,
  tolerance = 1e-9,
): boolean {
  if (!Number.isFinite(value)) return false;
  for (const [lo, hi] of slice.intervals) {
    if (value >= lo - tolerance && value <= hi + tolerance) return true;
  }
  return false;
}
