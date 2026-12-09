export type CurveSegmentKind = 'smooth' | 'linear' | 'bump' | 'sawtooth' | 'chirp';
export type ExcitationDomain = 'distance_x' | 'time_t';
export type WheelDispatchMode = 'all' | 'left' | 'right' | 'antiPhase' | 'independent';

export interface CurveKeyframeV1 {
  x: number;
  y: number;
}

export interface CurveSegmentV1 {
  kind: CurveSegmentKind;
  amplitude?: number;
  cycles?: number;
  freqStart?: number;
  freqEnd?: number;
}

export interface PiecewiseCurveV1 {
  keyframes: CurveKeyframeV1[];
  segments: CurveSegmentV1[];
  clampOutside?: boolean;
}

export interface RoadHeightChannelV1 {
  dispatchMode?: WheelDispatchMode;
  corners: [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
}

export interface DecoupledGripChannelV1 {
  dispatchMode?: WheelDispatchMode;
  corners: [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
}

export interface AeroDisturbanceChannelV1 {
  clScale: PiecewiseCurveV1 | null;
  copDeltaPct: PiecewiseCurveV1 | null;
}

export interface DriverInputChannelV1 {
  steerDeg: PiecewiseCurveV1 | null;
  throttle: PiecewiseCurveV1 | null;
  brake: PiecewiseCurveV1 | null;
}

export interface ExcitationFunctionsV1 {
  domain: ExcitationDomain;
  span: number;
  road: RoadHeightChannelV1 | null;
  grip: DecoupledGripChannelV1 | null;
  aero: AeroDisturbanceChannelV1 | null;
  driver: DriverInputChannelV1 | null;
}

export const MAX_CURVE_KEYFRAMES = 64 as const;
export const MAX_SEGMENT_CYCLES = 256 as const;
export const MAX_SEGMENT_FREQ = 100 as const;

export const EXCITATION_FUNCTIONS_V1_FIELDS = [
  'domain',
  'span',
  'road',
  'grip',
  'aero',
  'driver',
] as const;

export const CURVE_SEGMENT_KINDS = Object.freeze([
  'smooth',
  'linear',
  'bump',
  'sawtooth',
  'chirp',
] as const satisfies readonly CurveSegmentKind[]);

export const EXCITATION_DOMAINS = Object.freeze([
  'distance_x',
  'time_t',
] as const satisfies readonly ExcitationDomain[]);

export const WHEEL_DISPATCH_MODES = Object.freeze([
  'all',
  'left',
  'right',
  'antiPhase',
  'independent',
] as const satisfies readonly WheelDispatchMode[]);

export function createLinearPiecewiseCurve(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  kind: CurveSegmentKind = 'linear',
): PiecewiseCurveV1 {
  return {
    keyframes: [
      { x: startX, y: startY },
      { x: endX, y: endY },
    ],
    segments: [{ kind }],
    clampOutside: true,
  };
}

export function createEmptyExcitationFunctions(
  domain: ExcitationDomain = 'time_t',
  span = domain === 'distance_x' ? 100 : 4,
): ExcitationFunctionsV1 {
  return {
    domain,
    span,
    road: null,
    grip: null,
    aero: null,
    driver: null,
  };
}

export function hasActiveExcitation(
  excitation: ExcitationFunctionsV1 | null | undefined,
): boolean {
  if (excitation == null) return false;
  if (excitation.road != null && Array.isArray(excitation.road.corners)) {
    for (let i = 0; i < excitation.road.corners.length; i += 1) {
      if (excitation.road.corners[i] != null) return true;
    }
  }
  if (excitation.grip != null && Array.isArray(excitation.grip.corners)) {
    for (let i = 0; i < excitation.grip.corners.length; i += 1) {
      if (excitation.grip.corners[i] != null) return true;
    }
  }
  if (excitation.aero != null && (excitation.aero.clScale != null || excitation.aero.copDeltaPct != null)) {
    return true;
  }
  if (
    excitation.driver != null
    && (excitation.driver.steerDeg != null
      || excitation.driver.throttle != null
      || excitation.driver.brake != null)
  ) {
    return true;
  }
  return false;
}
