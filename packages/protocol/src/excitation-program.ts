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

export interface ExcitationProgramV1 {
  version: 1;
  domain: ExcitationDomain;
  startTime: number | null;
  span: number;
  tailDurationS: number;
  road: RoadHeightChannelV1 | null;
  grip: DecoupledGripChannelV1 | null;
  aero: AeroDisturbanceChannelV1 | null;
  driver: DriverInputChannelV1 | null;
}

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

export const EXCITATION_PROGRAM_LIMITS = Object.freeze({
  maxKeyframes: 64,
  minSpan: 0.05,
  maxSpan: 10000,
  maxTailDurationS: 30,
  maxCycles: 256,
  maxFreq: 100,
  roadMm: Object.freeze([-100, 100] as const),
  gripScale: Object.freeze([0.05, 2.0] as const),
  clScale: Object.freeze([0, 2.5] as const),
  copDeltaPct: Object.freeze([-25, 25] as const),
  steerDeg: Object.freeze([-18, 18] as const),
  throttle: Object.freeze([0, 1] as const),
  brake: Object.freeze([0, 1] as const),
} as const);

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

export function createEmptyExcitationProgram(
  domain: ExcitationDomain = 'time_t',
  span = domain === 'distance_x' ? 100 : 4,
): ExcitationProgramV1 {
  return {
    version: 1,
    domain,
    startTime: null,
    span,
    tailDurationS: 0.6,
    road: null,
    grip: null,
    aero: null,
    driver: null,
  };
}

/**
 * Returns `true` iff `program` defines at least one active (non-null) leaf curve
 * across any of the four boundary excitation dimensions (`road`, `grip`, `aero`, `driver`).
 * Empty channel wrappers whose leaf curves are all `null` return `false`.
 */
export function hasActiveExcitation(
  program: ExcitationProgramV1 | null | undefined,
): boolean {
  if (program == null) return false;
  if (program.road != null && Array.isArray(program.road.corners)) {
    for (let i = 0; i < program.road.corners.length; i += 1) {
      if (program.road.corners[i] != null) return true;
    }
  }
  if (program.grip != null && Array.isArray(program.grip.corners)) {
    for (let i = 0; i < program.grip.corners.length; i += 1) {
      if (program.grip.corners[i] != null) return true;
    }
  }
  if (program.aero != null && (program.aero.clScale != null || program.aero.copDeltaPct != null)) {
    return true;
  }
  if (
    program.driver != null
    && (program.driver.steerDeg != null
      || program.driver.throttle != null
      || program.driver.brake != null)
  ) {
    return true;
  }
  return false;
}
