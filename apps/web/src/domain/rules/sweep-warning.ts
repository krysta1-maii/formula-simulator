import type { BoundaryConditionV1 } from '@fs01/protocol';

export const SWEEP_FORWARD_SPEED_MIN_KPH = 10;

export interface SweepManeuverSpeedRequirement {
  readonly requiresForwardSpeed?: boolean;
}

export function needsSweepForwardSpeedWarning(
  maneuver: SweepManeuverSpeedRequirement | null | undefined,
  boundary: Pick<BoundaryConditionV1, 'speedKph'>,
): boolean {
  if (!maneuver?.requiresForwardSpeed) return false;
  return !Number.isFinite(boundary.speedKph) || boundary.speedKph < SWEEP_FORWARD_SPEED_MIN_KPH;
}
