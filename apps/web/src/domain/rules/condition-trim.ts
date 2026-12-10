import {
  classifyBoundaryCondition,
  normalizeBoundaryCondition,
  type BoundaryConditionV1,
  type MotionClassification,
} from '@fs01/protocol';
import { isEffectivelyZeroSpeedKph } from './zero-speed';

export const CRUISE_MIN_SPEED_KPH = 20;
export const CRUISE_DEFAULT_SPEED_KPH = 240;
export const CORNER_MIN_SPEED_KPH = 40;
export const CORNER_DEFAULT_SPEED_KPH = 180;
export const CORNER_MIN_LAT_G = 0.2;
export const CORNER_DEFAULT_LAT_G = 1.6;
export const TARGET_LAT_G_ACTIVE_EPS = 0.05;

export function resolveMotionPresetPatch(
  classification: MotionClassification,
  current: Pick<BoundaryConditionV1, 'speedKph' | 'targetLatG'>,
): Partial<BoundaryConditionV1> {
  if (classification === 'cruise') {
    const speedKph = current.speedKph < CRUISE_MIN_SPEED_KPH
      ? CRUISE_DEFAULT_SPEED_KPH
      : current.speedKph;
    return { speedKph, targetLatG: 0 };
  }
  if (classification === 'corner') {
    const speedKph = current.speedKph < CORNER_MIN_SPEED_KPH
      ? CORNER_DEFAULT_SPEED_KPH
      : current.speedKph;
    const targetLatG = Math.abs(current.targetLatG) < CORNER_MIN_LAT_G
      ? CORNER_DEFAULT_LAT_G
      : current.targetLatG;
    return { speedKph, targetLatG };
  }
  return { speedKph: 0, targetLatG: 0, speedHold: false };
}

export function resolveSpeedInputPatch(
  speedKph: number,
  current: Pick<BoundaryConditionV1, 'targetLatG' | 'speedHold'>,
): Partial<BoundaryConditionV1> {
  if (isEffectivelyZeroSpeedKph(speedKph)) {
    return {
      speedKph: 0,
      targetLatG: 0,
      speedHold: false,
    };
  }
  return {
    speedKph,
    targetLatG: current.targetLatG,
    speedHold: current.speedHold,
  };
}

export function resolveTargetLatGInputPatch(
  targetLatG: number,
  current: Pick<BoundaryConditionV1, 'speedKph'>,
): Partial<BoundaryConditionV1> {
  if (!Number.isFinite(targetLatG)) {
    return {};
  }
  const curSpeed = Number.isFinite(current.speedKph) ? current.speedKph : 0;
  const active = Math.abs(targetLatG) > TARGET_LAT_G_ACTIVE_EPS;
  const nextSpeed = active && curSpeed < CORNER_MIN_SPEED_KPH
    ? CORNER_DEFAULT_SPEED_KPH
    : curSpeed;
  if (isEffectivelyZeroSpeedKph(nextSpeed)) {
    return {
      speedKph: 0,
      targetLatG: 0,
      speedHold: false,
    };
  }
  return {
    targetLatG,
    speedKph: nextSpeed,
  };
}

export { classifyBoundaryCondition, normalizeBoundaryCondition };
