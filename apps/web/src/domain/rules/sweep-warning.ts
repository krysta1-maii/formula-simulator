import type { ConditionV3 } from '@fs01/protocol';

export const SWEEP_FORWARD_SPEED_MIN_KPH = 10;

export interface SweepManeuverSpeedRequirement {
  readonly requiresForwardSpeed?: boolean;
}

export function needsSweepForwardSpeedWarning(
  maneuver: SweepManeuverSpeedRequirement | null | undefined,
  condition: Pick<ConditionV3, 'venue' | 'speedKph'>,
): boolean {
  if (!maneuver?.requiresForwardSpeed) return false;
  return condition.venue === 'rig' || condition.speedKph < SWEEP_FORWARD_SPEED_MIN_KPH;
}
