export const EFFECTIVE_ZERO_SPEED_KPH = 0.1;

export function isEffectivelyZeroSpeedKph(speedKph: number): boolean {
  return !Number.isFinite(speedKph) || speedKph <= EFFECTIVE_ZERO_SPEED_KPH;
}
