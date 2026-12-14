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
const CORNER_ANGLE_LAT_G_EPS = 1e-9;

export function resolveMotionPresetPatch(
  classification: MotionClassification,
  current: Pick<BoundaryConditionV1, 'speedKph' | 'targetLatG'>,
): Partial<BoundaryConditionV1> {
  if (classification === 'cruise') {
    const speedKph = current.speedKph < CRUISE_MIN_SPEED_KPH
      ? CRUISE_DEFAULT_SPEED_KPH
      : current.speedKph;
    return { speedKph, targetLatG: 0, bankDeg: 0 };
  }
  if (classification === 'corner') {
    const speedKph = current.speedKph < CORNER_MIN_SPEED_KPH
      ? CORNER_DEFAULT_SPEED_KPH
      : current.speedKph;
    const targetLatG = Math.abs(current.targetLatG) < CORNER_MIN_LAT_G
      ? CORNER_DEFAULT_LAT_G
      : current.targetLatG;
    return { speedKph, targetLatG, slopeDeg: 0, bankDeg: 0 };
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
  const hasCornerLatG = Number.isFinite(current.targetLatG)
    && Math.abs(current.targetLatG) > CORNER_ANGLE_LAT_G_EPS;
  if (hasCornerLatG) {
    return {
      speedKph,
      targetLatG: current.targetLatG,
      speedHold: current.speedHold,
      slopeDeg: 0,
      bankDeg: 0,
    };
  }
  return {
    speedKph,
    targetLatG: current.targetLatG,
    speedHold: current.speedHold,
    bankDeg: 0,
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
  if (Math.abs(targetLatG) > CORNER_ANGLE_LAT_G_EPS) {
    return {
      targetLatG,
      speedKph: nextSpeed,
      slopeDeg: 0,
      bankDeg: 0,
    };
  }
  return {
    targetLatG,
    speedKph: nextSpeed,
    bankDeg: 0,
  };
}

export { classifyBoundaryCondition, normalizeBoundaryCondition };
