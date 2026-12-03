import type { ConditionV3, Regime, Venue } from '@fs01/protocol';

export const CRUISE_MIN_SPEED_KPH = 20;
export const CRUISE_DEFAULT_SPEED_KPH = 240;
export const CORNER_MIN_SPEED_KPH = 40;
export const CORNER_DEFAULT_SPEED_KPH = 180;
export const CORNER_MIN_LAT_G = 0.2;
export const CORNER_DEFAULT_LAT_G = 1.6;
export const TARGET_LAT_G_ACTIVE_EPS = 0.05;

export function resolveVenueSwitchPatch(venue: Venue): Partial<ConditionV3> {
  if (venue === 'rig') {
    return { venue: 'rig', regime: 'static', speedKph: 0, speedHold: false };
  }
  return { venue: 'provingGround', slope: 0, bank: 0 };
}

export function resolveRegimeSwitchPatch(
  regime: Regime,
  current: Pick<ConditionV3, 'speedKph' | 'targetLatG'>,
): Partial<ConditionV3> {
  if (regime === 'cruise') {
    const speedKph = current.speedKph < CRUISE_MIN_SPEED_KPH ? CRUISE_DEFAULT_SPEED_KPH : current.speedKph;
    return { venue: 'provingGround', regime: 'cruise', speedKph, targetLatG: 0 };
  }
  if (regime === 'corner') {
    const speedKph = current.speedKph < CORNER_MIN_SPEED_KPH ? CORNER_DEFAULT_SPEED_KPH : current.speedKph;
    const targetLatG = Math.abs(current.targetLatG) < CORNER_MIN_LAT_G ? CORNER_DEFAULT_LAT_G : current.targetLatG;
    return { venue: 'provingGround', regime: 'corner', speedKph, targetLatG };
  }
  return { regime: 'static', speedKph: 0, targetLatG: 0, speedHold: false };
}

export function resolveSpeedInputPatch(
  speedKph: number,
  current: Pick<ConditionV3, 'venue' | 'regime'>,
): Partial<ConditionV3> {
  const nextRegime: Regime =
    speedKph > 0 ? (current.regime === 'corner' ? 'corner' : 'cruise') : 'static';
  const nextVenue: Venue = speedKph > 0 ? 'provingGround' : current.venue;
  return {
    speedKph,
    regime: nextRegime,
    venue: nextVenue,
    ...(speedKph <= 0 ? { speedHold: false } : {}),
  };
}

export function resolveTargetLatGInputPatch(
  targetLatG: number,
  current: Pick<ConditionV3, 'venue' | 'speedKph'>,
): Partial<ConditionV3> {
  const active = Math.abs(targetLatG) > TARGET_LAT_G_ACTIVE_EPS;
  const nextSpeed = active && current.speedKph < CORNER_MIN_SPEED_KPH ? CORNER_DEFAULT_SPEED_KPH : current.speedKph;
  const nextRegime: Regime = active ? 'corner' : nextSpeed > 0 ? 'cruise' : 'static';
  const nextVenue: Venue = active ? 'provingGround' : current.venue;
  return {
    targetLatG,
    speedKph: nextSpeed,
    regime: nextRegime,
    venue: nextVenue,
  };
}
