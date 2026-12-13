import {
  F1_2026_DEFAULT_MECHANISM,
  cloneAxleMechanismSpec,
  normalizeBoundaryCondition,
  type AeroDisturbanceChannelV1,
  type AxleMechanismSpecV1,
  type BoundaryConditionV1,
  type CurveKeyframeV1,
  type CurveSegmentV1,
  type DecoupledGripChannelV1,
  type DriverInputChannelV1,
  type ExcitationDomain,
  type ExcitationFunctionsV1,
  type ParameterRangeSpecV1,
  type PhysicsInputV1,
  type PiecewiseCurveV1,
  type RoadHeightChannelV1,
  type SetupV1,
  type Vec3Tuple,
  type VehicleSpecV1,
} from '@fs01/protocol';

export type NumericRangeTuple = readonly [number, number];

export type VehicleNumericKey = Exclude<
  keyof VehicleSpecV1,
  'frontSuspension' | 'rearSuspension'
>;

export type SetupNumericKey = Exclude<keyof SetupV1, 'tireCompound'>;

export type BoundaryNumericKey = Exclude<keyof BoundaryConditionV1, 'speedHold'>;

export const EXCITATION_ENVELOPE_LIMITS = Object.freeze({
  maxKeyframes: 64,
  minSpan: 0.1,
  maxDistanceSpanM: 2000,
  maxTimeSpanS: 60,
  maxDurationS: 60,
  maxDecayTailS: 5.0,
  minCycles: 0.5,
  maxCycles: 256,
  minFreq: 0,
  maxFreq: 100,
  roadMm: Object.freeze([-100, 100] as const),
  gripScale: Object.freeze([0.05, 2.0] as const),
  clScale: Object.freeze([0, 2.5] as const),
  copDeltaPct: Object.freeze([-25, 25] as const),
  steerDeg: Object.freeze([-18, 18] as const),
  throttle: Object.freeze([0, 1] as const),
  brake: Object.freeze([0, 1] as const),
} as const);

export type ExcitationCurveTargetRef =
  | { readonly dimension: 'road'; readonly corner: 0 | 1 | 2 | 3 }
  | { readonly dimension: 'grip'; readonly corner: 0 | 1 | 2 | 3 }
  | { readonly dimension: 'aero'; readonly channel: 'clScale' | 'copDeltaPct' }
  | { readonly dimension: 'driver'; readonly channel: 'steerDeg' | 'throttle' | 'brake' };

const EXCITATION_DISTANCE_SPAN_RANGE: NumericRangeTuple = Object.freeze([
  EXCITATION_ENVELOPE_LIMITS.minSpan,
  EXCITATION_ENVELOPE_LIMITS.maxDistanceSpanM,
] as const);

const EXCITATION_TIME_SPAN_RANGE: NumericRangeTuple = Object.freeze([
  EXCITATION_ENVELOPE_LIMITS.minSpan,
  EXCITATION_ENVELOPE_LIMITS.maxTimeSpanS,
] as const);

export function getExcitationSpanRange(domain: ExcitationDomain): NumericRangeTuple {
  return domain === 'distance_x' ? EXCITATION_DISTANCE_SPAN_RANGE : EXCITATION_TIME_SPAN_RANGE;
}

export function getExcitationSegmentAmplitudeRange(yRange: NumericRangeTuple): NumericRangeTuple {
  const maxAmplitude = Math.max(Math.abs(yRange[0]), Math.abs(yRange[1]));
  return [-maxAmplitude, maxAmplitude];
}

export function getExcitationTargetYRange(target: ExcitationCurveTargetRef): NumericRangeTuple {
  switch (target.dimension) {
    case 'road':
      return EXCITATION_ENVELOPE_LIMITS.roadMm;
    case 'grip':
      return EXCITATION_ENVELOPE_LIMITS.gripScale;
    case 'aero':
      return target.channel === 'clScale'
        ? EXCITATION_ENVELOPE_LIMITS.clScale
        : EXCITATION_ENVELOPE_LIMITS.copDeltaPct;
    case 'driver':
      if (target.channel === 'steerDeg') return EXCITATION_ENVELOPE_LIMITS.steerDeg;
      if (target.channel === 'throttle') return EXCITATION_ENVELOPE_LIMITS.throttle;
      return EXCITATION_ENVELOPE_LIMITS.brake;
  }
}

export function getExcitationTargetBaseline(target: ExcitationCurveTargetRef): number {
  if (target.dimension === 'grip') return 1.0;
  if (target.dimension === 'aero' && target.channel === 'clScale') return 1.0;
  return 0;
}

export function createNeutralExcitationCurve(
  target: ExcitationCurveTargetRef,
  span: number,
): PiecewiseCurveV1 {
  const s = Math.max(
    EXCITATION_ENVELOPE_LIMITS.minSpan,
    Number.isFinite(span) ? span : EXCITATION_ENVELOPE_LIMITS.minSpan,
  );
  const baseline = getExcitationTargetBaseline(target);
  return {
    keyframes: [
      { x: 0, y: baseline },
      { x: s, y: baseline },
    ],
    segments: [{ kind: 'smooth' }],
    clampOutside: true,
  };
}

export function createDefaultExcitationCurve(
  target: ExcitationCurveTargetRef,
  span: number,
): PiecewiseCurveV1 {
  const s = Math.max(
    EXCITATION_ENVELOPE_LIMITS.minSpan,
    Number.isFinite(span) ? span : EXCITATION_ENVELOPE_LIMITS.minSpan,
  );
  switch (target.dimension) {
    case 'road':
      return {
        keyframes: [
          { x: 0, y: 0 },
          { x: s * 0.2, y: 0 },
          { x: s * 0.4, y: 0 },
          { x: s, y: 0 },
        ],
        segments: [
          { kind: 'linear' },
          { kind: 'bump', amplitude: 25 },
          { kind: 'linear' },
        ],
        clampOutside: true,
      };
    case 'grip':
      return {
        keyframes: [
          { x: 0, y: 1.0 },
          { x: s * 0.25, y: 1.0 },
          { x: s * 0.35, y: 0.45 },
          { x: s * 0.75, y: 0.45 },
          { x: s * 0.85, y: 1.0 },
          { x: s, y: 1.0 },
        ],
        segments: [
          { kind: 'linear' },
          { kind: 'smooth' },
          { kind: 'linear' },
          { kind: 'smooth' },
          { kind: 'linear' },
        ],
        clampOutside: true,
      };
    case 'aero':
      if (target.channel === 'clScale') {
        return {
          keyframes: [
            { x: 0, y: 1.0 },
            { x: s * 0.2, y: 1.0 },
            { x: s * 0.3, y: 0.82 },
            { x: s * 0.7, y: 0.82 },
            { x: s * 0.8, y: 1.0 },
            { x: s, y: 1.0 },
          ],
          segments: [
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
          ],
          clampOutside: true,
        };
      }
      return createNeutralExcitationCurve(target, s);
    case 'driver':
      if (target.channel === 'steerDeg') {
        return {
          keyframes: [
            { x: 0, y: 0 },
            { x: s * 0.2, y: 0 },
            { x: s * 0.35, y: 4.5 },
            { x: s * 0.75, y: 4.5 },
            { x: s * 0.9, y: 0 },
            { x: s, y: 0 },
          ],
          segments: [
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
            { kind: 'smooth' },
            { kind: 'linear' },
          ],
          clampOutside: true,
        };
      }
      return createNeutralExcitationCurve(target, s);
  }
}

export const VEHICLE_NUMERIC_RANGES: Readonly<Record<VehicleNumericKey, NumericRangeTuple>> =
  Object.freeze({
    dryMass: Object.freeze([580, 1000] as const),
    inertiaScale: Object.freeze([0.8, 1.2] as const),
    wheelRadius: Object.freeze([0.31, 0.39] as const),
    tireWidthF: Object.freeze([0.24, 0.5] as const),
    tireWidthR: Object.freeze([0.24, 0.5] as const),
    maxDriveTorque: Object.freeze([2000, 6000] as const),
    maxBrakeTorque: Object.freeze([8000, 22000] as const),
    aeroRefClA: Object.freeze([1.0, 6.0] as const),
    aeroRefCdA: Object.freeze([0.4, 2.0] as const),
  });

export const SETUP_NUMERIC_RANGES: Readonly<Record<SetupNumericKey, NumericRangeTuple>> =
  Object.freeze({
    fuelMass: Object.freeze([0, 110] as const),
    frontWeightPct: Object.freeze([40, 55] as const),
    cgHeight: Object.freeze([0.15, 0.6] as const),
    cgLateral: Object.freeze([-0.12, 0.12] as const),
    torsionRateF: Object.freeze([500, 3600] as const),
    torsionRateR: Object.freeze([500, 3800] as const),
    damperRateF: Object.freeze([300, 10000] as const),
    damperRateR: Object.freeze([2000, 60000] as const),
    arbRateF: Object.freeze([0, 1000] as const),
    arbRateR: Object.freeze([0, 1200] as const),
    bumpStopGapF: Object.freeze([15, 55] as const),
    bumpStopGapR: Object.freeze([15, 55] as const),
    rodLengthDeltaMmF: Object.freeze([-12, 12] as const),
    rodLengthDeltaMmR: Object.freeze([-12, 12] as const),
    tieRodDeltaMmF: Object.freeze([-8, 8] as const),
    tieRodDeltaMmR: Object.freeze([-8, 8] as const),
    camberShimDegF: Object.freeze([-5, 2] as const),
    camberShimDegR: Object.freeze([-4, 2] as const),
    brakeBias: Object.freeze([48, 68] as const),
    aeroLevel: Object.freeze([0, 100] as const),
    aeroBalance: Object.freeze([38, 52] as const),
  });

export const BOUNDARY_NUMERIC_RANGES: Readonly<Record<BoundaryNumericKey, NumericRangeTuple>> =
  Object.freeze({
    speedKph: Object.freeze([0, 330] as const),
    targetLatG: Object.freeze([-5.5, 5.5] as const),
    slopeDeg: Object.freeze([-10, 10] as const),
    bankDeg: Object.freeze([-10, 10] as const),
    surfaceGrip: Object.freeze([0.2, 2.2] as const),
  });

export const PRODUCT_ENVELOPE_B = Object.freeze({
  vehicle: VEHICLE_NUMERIC_RANGES,
  setup: SETUP_NUMERIC_RANGES,
  boundary: BOUNDARY_NUMERIC_RANGES,
  excitation: EXCITATION_ENVELOPE_LIMITS,
} as const);

const VEHICLE_RANGE_KEYS = Object.keys(VEHICLE_NUMERIC_RANGES) as VehicleNumericKey[];
const SETUP_RANGE_KEYS = Object.keys(SETUP_NUMERIC_RANGES) as SetupNumericKey[];
const BOUNDARY_RANGE_KEYS = Object.keys(BOUNDARY_NUMERIC_RANGES) as BoundaryNumericKey[];

const pathEntries: Array<[string, NumericRangeTuple]> = [
  ...VEHICLE_RANGE_KEYS.map((k): [string, NumericRangeTuple] => [`vehicle.${k}`, VEHICLE_NUMERIC_RANGES[k]]),
  ...SETUP_RANGE_KEYS.map((k): [string, NumericRangeTuple] => [`setup.${k}`, SETUP_NUMERIC_RANGES[k]]),
  ...BOUNDARY_RANGE_KEYS.map((k): [string, NumericRangeTuple] => [`boundary.${k}`, BOUNDARY_NUMERIC_RANGES[k]]),
];

export const PRODUCT_ENVELOPE_PATH_RANGES: Readonly<Record<string, NumericRangeTuple>> =
  Object.freeze(Object.fromEntries(pathEntries));

function clampFinite(value: number, range: NumericRangeTuple): number {
  if (!Number.isFinite(value)) return value;
  if (value < range[0]) return range[0];
  if (value > range[1]) return range[1];
  return value === 0 ? 0 : value;
}

export function lockSuspensionGeometryToF12026(
  vehicle: Readonly<VehicleSpecV1>,
): VehicleSpecV1 {
  return {
    dryMass: vehicle.dryMass,
    inertiaScale: vehicle.inertiaScale,
    wheelRadius: vehicle.wheelRadius,
    tireWidthF: vehicle.tireWidthF,
    tireWidthR: vehicle.tireWidthR,
    maxDriveTorque: vehicle.maxDriveTorque,
    maxBrakeTorque: vehicle.maxBrakeTorque,
    aeroRefClA: vehicle.aeroRefClA,
    aeroRefCdA: vehicle.aeroRefCdA,
    frontSuspension: cloneAxleMechanismSpec(F1_2026_DEFAULT_MECHANISM.front),
    rearSuspension: cloneAxleMechanismSpec(F1_2026_DEFAULT_MECHANISM.rear),
  };
}

export function clonePiecewiseCurveValue(curve: Readonly<PiecewiseCurveV1>): PiecewiseCurveV1 {
  return {
    keyframes: curve.keyframes.map((kf): CurveKeyframeV1 => ({ x: kf.x, y: kf.y })),
    segments: curve.segments.map((seg): CurveSegmentV1 => ({
      kind: seg.kind,
      ...(seg.amplitude !== undefined ? { amplitude: seg.amplitude } : {}),
      ...(seg.cycles !== undefined ? { cycles: seg.cycles } : {}),
      ...(seg.freqStart !== undefined ? { freqStart: seg.freqStart } : {}),
      ...(seg.freqEnd !== undefined ? { freqEnd: seg.freqEnd } : {}),
    })),
    ...(curve.clampOutside !== undefined ? { clampOutside: curve.clampOutside } : {}),
  };
}

export function cloneExcitationFunctions(
  excitation: Readonly<ExcitationFunctionsV1> | null,
): ExcitationFunctionsV1 | null {
  if (excitation === null) return null;
  const cloneCorners = (
    corners: readonly [
      PiecewiseCurveV1 | null,
      PiecewiseCurveV1 | null,
      PiecewiseCurveV1 | null,
      PiecewiseCurveV1 | null,
    ],
  ): [
    PiecewiseCurveV1 | null,
    PiecewiseCurveV1 | null,
    PiecewiseCurveV1 | null,
    PiecewiseCurveV1 | null,
  ] => [
    corners[0] ? clonePiecewiseCurveValue(corners[0]) : null,
    corners[1] ? clonePiecewiseCurveValue(corners[1]) : null,
    corners[2] ? clonePiecewiseCurveValue(corners[2]) : null,
    corners[3] ? clonePiecewiseCurveValue(corners[3]) : null,
  ];
  return {
    domain: excitation.domain,
    span: excitation.span,
    road: excitation.road
      ? {
          ...(excitation.road.dispatchMode !== undefined
            ? { dispatchMode: excitation.road.dispatchMode }
            : {}),
          corners: cloneCorners(excitation.road.corners),
        }
      : null,
    grip: excitation.grip
      ? {
          ...(excitation.grip.dispatchMode !== undefined
            ? { dispatchMode: excitation.grip.dispatchMode }
            : {}),
          corners: cloneCorners(excitation.grip.corners),
        }
      : null,
    aero: excitation.aero
      ? {
          clScale: excitation.aero.clScale ? clonePiecewiseCurveValue(excitation.aero.clScale) : null,
          copDeltaPct: excitation.aero.copDeltaPct
            ? clonePiecewiseCurveValue(excitation.aero.copDeltaPct)
            : null,
        }
      : null,
    driver: excitation.driver
      ? {
          steerDeg: excitation.driver.steerDeg
            ? clonePiecewiseCurveValue(excitation.driver.steerDeg)
            : null,
          throttle: excitation.driver.throttle
            ? clonePiecewiseCurveValue(excitation.driver.throttle)
            : null,
          brake: excitation.driver.brake ? clonePiecewiseCurveValue(excitation.driver.brake) : null,
        }
      : null,
  };
}

export function cloneVehicleSpec(vehicle: Readonly<VehicleSpecV1>): VehicleSpecV1 {
  return {
    dryMass: vehicle.dryMass,
    inertiaScale: vehicle.inertiaScale,
    wheelRadius: vehicle.wheelRadius,
    tireWidthF: vehicle.tireWidthF,
    tireWidthR: vehicle.tireWidthR,
    maxDriveTorque: vehicle.maxDriveTorque,
    maxBrakeTorque: vehicle.maxBrakeTorque,
    aeroRefClA: vehicle.aeroRefClA,
    aeroRefCdA: vehicle.aeroRefCdA,
    frontSuspension: cloneAxleMechanismSpec(vehicle.frontSuspension),
    rearSuspension: cloneAxleMechanismSpec(vehicle.rearSuspension),
  };
}

export function clonePhysicsInput(input: Readonly<PhysicsInputV1>): PhysicsInputV1 {
  return {
    vehicle: cloneVehicleSpec(input.vehicle),
    setup: { ...input.setup },
    boundary: { ...input.boundary },
    excitation: cloneExcitationFunctions(input.excitation),
  };
}

function clampPiecewiseCurveToEnvelope(
  curve: Readonly<PiecewiseCurveV1>,
  span: number,
  yRange: NumericRangeTuple,
): PiecewiseCurveV1 {
  const ampRange = getExcitationSegmentAmplitudeRange(yRange);
  const rawKeyframes = curve.keyframes.slice(0, EXCITATION_ENVELOPE_LIMITS.maxKeyframes);
  let keyframes: CurveKeyframeV1[];
  if (rawKeyframes.length >= 2) {
    const firstX = rawKeyframes[0]!.x;
    const lastX = rawKeyframes[rawKeyframes.length - 1]!.x;
    const allFinite = rawKeyframes.every((kf) => Number.isFinite(kf.x));
    if (allFinite && lastX > firstX) {
      const shift = firstX < 0 ? -firstX : 0;
      const shiftedLast = lastX + shift;
      const scale = shiftedLast > span && shiftedLast > 0 ? span / shiftedLast : 1;
      keyframes = rawKeyframes.map((kf): CurveKeyframeV1 => {
        const mapped = Math.max(0, Math.min(span, (kf.x + shift) * scale));
        return {
          x: mapped === 0 ? 0 : mapped,
          y: clampFinite(kf.y, yRange),
        };
      });
      const minGap = Math.min(1e-9, span / Math.max(2, keyframes.length * 4));
      let strictlyIncreasing = true;
      for (let i = 1; i < keyframes.length; i += 1) {
        if (keyframes[i]!.x <= keyframes[i - 1]!.x) {
          strictlyIncreasing = false;
          break;
        }
      }
      if (!strictlyIncreasing) {
        const n = keyframes.length;
        for (let i = 1; i < n; i += 1) {
          const maxAllowed = span - (n - 1 - i) * minGap;
          if (keyframes[i]!.x <= keyframes[i - 1]!.x) {
            keyframes[i] = {
              x: Math.min(maxAllowed, keyframes[i - 1]!.x + minGap),
              y: keyframes[i]!.y,
            };
          }
        }
        let stillNonIncreasing = false;
        for (let i = 1; i < n; i += 1) {
          if (keyframes[i]!.x <= keyframes[i - 1]!.x) {
            stillNonIncreasing = true;
            break;
          }
        }
        if (stillNonIncreasing) {
          keyframes = keyframes.map((kf, idx): CurveKeyframeV1 => ({
            x: idx === 0 ? 0 : (span * idx) / (n - 1),
            y: kf.y,
          }));
        }
      }
    } else {
      keyframes = rawKeyframes.map((kf): CurveKeyframeV1 => ({
        x: kf.x === 0 ? 0 : kf.x,
        y: clampFinite(kf.y, yRange),
      }));
    }
  } else {
    keyframes = rawKeyframes.map((kf): CurveKeyframeV1 => {
      const clampedX = Number.isFinite(kf.x) ? Math.max(0, Math.min(span, kf.x)) : kf.x;
      return {
        x: clampedX === 0 ? 0 : clampedX,
        y: clampFinite(kf.y, yRange),
      };
    });
  }
  const segments = curve.segments
    .slice(0, Math.max(0, keyframes.length - 1))
    .map((seg): CurveSegmentV1 => ({
      kind: seg.kind,
      ...(seg.amplitude !== undefined ? { amplitude: clampFinite(seg.amplitude, ampRange) } : {}),
      ...(seg.cycles !== undefined
        ? {
            cycles: clampFinite(seg.cycles, [
              EXCITATION_ENVELOPE_LIMITS.minCycles,
              EXCITATION_ENVELOPE_LIMITS.maxCycles,
            ]),
          }
        : {}),
      ...(seg.freqStart !== undefined
        ? { freqStart: clampFinite(seg.freqStart, [EXCITATION_ENVELOPE_LIMITS.minFreq, EXCITATION_ENVELOPE_LIMITS.maxFreq]) }
        : {}),
      ...(seg.freqEnd !== undefined
        ? { freqEnd: clampFinite(seg.freqEnd, [EXCITATION_ENVELOPE_LIMITS.minFreq, EXCITATION_ENVELOPE_LIMITS.maxFreq]) }
        : {}),
    }));
  return {
    keyframes,
    segments,
    ...(curve.clampOutside !== undefined ? { clampOutside: curve.clampOutside } : {}),
  };
}

function clampExcitationToEnvelope(
  excitation: Readonly<ExcitationFunctionsV1> | null,
): ExcitationFunctionsV1 | null {
  if (excitation === null) return null;
  const maxSpan = excitation.domain === 'time_t'
    ? EXCITATION_ENVELOPE_LIMITS.maxTimeSpanS
    : EXCITATION_ENVELOPE_LIMITS.maxDistanceSpanM;
  const span = clampFinite(excitation.span, [EXCITATION_ENVELOPE_LIMITS.minSpan, maxSpan]);
  const road: RoadHeightChannelV1 | null = excitation.road
    ? {
        ...(excitation.road.dispatchMode !== undefined
          ? { dispatchMode: excitation.road.dispatchMode }
          : {}),
        corners: [
          excitation.road.corners[0]
            ? clampPiecewiseCurveToEnvelope(
                excitation.road.corners[0],
                span,
                EXCITATION_ENVELOPE_LIMITS.roadMm,
              )
            : null,
          excitation.road.corners[1]
            ? clampPiecewiseCurveToEnvelope(
                excitation.road.corners[1],
                span,
                EXCITATION_ENVELOPE_LIMITS.roadMm,
              )
            : null,
          excitation.road.corners[2]
            ? clampPiecewiseCurveToEnvelope(
                excitation.road.corners[2],
                span,
                EXCITATION_ENVELOPE_LIMITS.roadMm,
              )
            : null,
          excitation.road.corners[3]
            ? clampPiecewiseCurveToEnvelope(
                excitation.road.corners[3],
                span,
                EXCITATION_ENVELOPE_LIMITS.roadMm,
              )
            : null,
        ],
      }
    : null;
  const grip: DecoupledGripChannelV1 | null = excitation.grip
    ? {
        ...(excitation.grip.dispatchMode !== undefined
          ? { dispatchMode: excitation.grip.dispatchMode }
          : {}),
        corners: [
          excitation.grip.corners[0]
            ? clampPiecewiseCurveToEnvelope(
                excitation.grip.corners[0],
                span,
                EXCITATION_ENVELOPE_LIMITS.gripScale,
              )
            : null,
          excitation.grip.corners[1]
            ? clampPiecewiseCurveToEnvelope(
                excitation.grip.corners[1],
                span,
                EXCITATION_ENVELOPE_LIMITS.gripScale,
              )
            : null,
          excitation.grip.corners[2]
            ? clampPiecewiseCurveToEnvelope(
                excitation.grip.corners[2],
                span,
                EXCITATION_ENVELOPE_LIMITS.gripScale,
              )
            : null,
          excitation.grip.corners[3]
            ? clampPiecewiseCurveToEnvelope(
                excitation.grip.corners[3],
                span,
                EXCITATION_ENVELOPE_LIMITS.gripScale,
              )
            : null,
        ],
      }
    : null;
  const aero: AeroDisturbanceChannelV1 | null = excitation.aero
    ? {
        clScale: excitation.aero.clScale
          ? clampPiecewiseCurveToEnvelope(
              excitation.aero.clScale,
              span,
              EXCITATION_ENVELOPE_LIMITS.clScale,
            )
          : null,
        copDeltaPct: excitation.aero.copDeltaPct
          ? clampPiecewiseCurveToEnvelope(
              excitation.aero.copDeltaPct,
              span,
              EXCITATION_ENVELOPE_LIMITS.copDeltaPct,
            )
          : null,
      }
    : null;
  const driver: DriverInputChannelV1 | null = excitation.driver
    ? {
        steerDeg: excitation.driver.steerDeg
          ? clampPiecewiseCurveToEnvelope(
              excitation.driver.steerDeg,
              span,
              EXCITATION_ENVELOPE_LIMITS.steerDeg,
            )
          : null,
        throttle: excitation.driver.throttle
          ? clampPiecewiseCurveToEnvelope(
              excitation.driver.throttle,
              span,
              EXCITATION_ENVELOPE_LIMITS.throttle,
            )
          : null,
        brake: excitation.driver.brake
          ? clampPiecewiseCurveToEnvelope(
              excitation.driver.brake,
              span,
              EXCITATION_ENVELOPE_LIMITS.brake,
            )
          : null,
      }
    : null;

  return {
    domain: excitation.domain,
    span,
    road,
    grip,
    aero,
    driver,
  };
}

function rescalePiecewiseCurveDomainX(
  curve: Readonly<PiecewiseCurveV1>,
  prevSpan: number,
  nextSpan: number,
): PiecewiseCurveV1 {
  const cloned = clonePiecewiseCurveValue(curve);
  const kfs = cloned.keyframes;
  if (kfs.length === 0) return cloned;
  const lastX = kfs[kfs.length - 1]!.x;
  const effectivePrevSpan = Math.max(EXCITATION_ENVELOPE_LIMITS.minSpan, prevSpan, Number.isFinite(lastX) ? lastX : 0);
  const factor = nextSpan / effectivePrevSpan;
  const roundCoord = (v: number): number => {
    const scaled = Math.round(v * 1e6) / 1e6;
    const clamped = Math.max(0, Math.min(nextSpan, scaled));
    return clamped === 0 ? 0 : clamped;
  };
  let nextKeyframes = kfs.map((kf): CurveKeyframeV1 => ({
    x: Number.isFinite(kf.x) ? roundCoord(kf.x * factor) : kf.x,
    y: kf.y,
  }));
  if (nextKeyframes.length >= 2) {
    const minGap = Math.min(1e-6, nextSpan / Math.max(2, nextKeyframes.length * 4));
    let strictlyIncreasing = true;
    for (let i = 1; i < nextKeyframes.length; i += 1) {
      if (nextKeyframes[i]!.x <= nextKeyframes[i - 1]!.x) {
        strictlyIncreasing = false;
        break;
      }
    }
    if (!strictlyIncreasing) {
      const n = nextKeyframes.length;
      for (let i = 1; i < n; i += 1) {
        const maxAllowed = nextSpan - (n - 1 - i) * minGap;
        if (nextKeyframes[i]!.x <= nextKeyframes[i - 1]!.x) {
          nextKeyframes[i] = {
            x: Math.min(maxAllowed, nextKeyframes[i - 1]!.x + minGap),
            y: nextKeyframes[i]!.y,
          };
        }
      }
      let stillNonIncreasing = false;
      for (let i = 1; i < n; i += 1) {
        if (nextKeyframes[i]!.x <= nextKeyframes[i - 1]!.x) {
          stillNonIncreasing = true;
          break;
        }
      }
      if (stillNonIncreasing) {
        nextKeyframes = nextKeyframes.map((kf, idx): CurveKeyframeV1 => ({
          x: idx === 0 ? 0 : (nextSpan * idx) / (n - 1),
          y: kf.y,
        }));
      }
    }
  }
  return {
    ...cloned,
    keyframes: nextKeyframes,
  };
}

export function switchExcitationDomain(
  excitation: Readonly<ExcitationFunctionsV1>,
  nextDomain: ExcitationDomain,
  speedKph?: number,
): ExcitationFunctionsV1 {
  if (excitation.domain === nextDomain) {
    return cloneExcitationFunctions(excitation)!;
  }
  const prevRange = getExcitationSpanRange(excitation.domain);
  const nextRange = getExcitationSpanRange(nextDomain);
  const prevSpan = clampFinite(excitation.span, prevRange);
  const refSpeedMps =
    typeof speedKph === 'number' && Number.isFinite(speedKph) && speedKph > 0.5
      ? speedKph / 3.6
      : 40;
  const rawNextSpan = nextDomain === 'distance_x' ? prevSpan * refSpeedMps : prevSpan / refSpeedMps;
  const roundedNextSpan = Math.round(rawNextSpan * 100) / 100;
  const nextSpan = clampFinite(roundedNextSpan, nextRange);

  const mapCurve = (curve: Readonly<PiecewiseCurveV1> | null): PiecewiseCurveV1 | null =>
    curve ? rescalePiecewiseCurveDomainX(curve, prevSpan, nextSpan) : null;

  const mapCorners = (
    corners: readonly [
      PiecewiseCurveV1 | null,
      PiecewiseCurveV1 | null,
      PiecewiseCurveV1 | null,
      PiecewiseCurveV1 | null,
    ],
  ): [
    PiecewiseCurveV1 | null,
    PiecewiseCurveV1 | null,
    PiecewiseCurveV1 | null,
    PiecewiseCurveV1 | null,
  ] => [
    mapCurve(corners[0]),
    mapCurve(corners[1]),
    mapCurve(corners[2]),
    mapCurve(corners[3]),
  ];

  return {
    domain: nextDomain,
    span: nextSpan,
    road: excitation.road
      ? {
          ...(excitation.road.dispatchMode !== undefined
            ? { dispatchMode: excitation.road.dispatchMode }
            : {}),
          corners: mapCorners(excitation.road.corners),
        }
      : null,
    grip: excitation.grip
      ? {
          ...(excitation.grip.dispatchMode !== undefined
            ? { dispatchMode: excitation.grip.dispatchMode }
            : {}),
          corners: mapCorners(excitation.grip.corners),
        }
      : null,
    aero: excitation.aero
      ? {
          clScale: mapCurve(excitation.aero.clScale),
          copDeltaPct: mapCurve(excitation.aero.copDeltaPct),
        }
      : null,
    driver: excitation.driver
      ? {
          steerDeg: mapCurve(excitation.driver.steerDeg),
          throttle: mapCurve(excitation.driver.throttle),
          brake: mapCurve(excitation.driver.brake),
        }
      : null,
  };
}

function hasNonRoadExcitationCurves(excitation: Readonly<ExcitationFunctionsV1> | null): boolean {
  if (!excitation) return false;
  if (excitation.grip && excitation.grip.corners.some((c) => c !== null)) return true;
  if (excitation.aero && (excitation.aero.clScale !== null || excitation.aero.copDeltaPct !== null)) return true;
  if (
    excitation.driver
    && (excitation.driver.steerDeg !== null
      || excitation.driver.throttle !== null
      || excitation.driver.brake !== null)
  ) {
    return true;
  }
  return false;
}

export function applyRoadOnlyModalHammerPulse(
  existing: Readonly<ExcitationFunctionsV1> | null,
  axis: 'heave' | 'roll' | 'pitch' = 'heave',
  amplitudeMm = 20,
): ExcitationFunctionsV1 {
  const preserveProgramFrame = hasNonRoadExcitationCurves(existing);
  const base: ExcitationFunctionsV1 =
    preserveProgramFrame && existing
      ? cloneExcitationFunctions(existing)!
      : {
          domain: 'time_t',
          span: 0.6,
          road: null,
          grip: null,
          aero: null,
          driver: null,
        };

  const clampedAmp = clampFinite(
    amplitudeMm,
    getExcitationSegmentAmplitudeRange(EXCITATION_ENVELOPE_LIMITS.roadMm),
  );
  const safeSpan = clampFinite(base.span, getExcitationSpanRange(base.domain));
  let x0: number;
  let x1: number;
  if (base.domain === 'time_t' && safeSpan >= 0.2) {
    x0 = 0.05;
    x1 = 0.15;
  } else if (base.domain === 'distance_x' && safeSpan >= 2.0) {
    x0 = Math.min(safeSpan * 0.08, 2.0);
    x1 = Math.min(safeSpan * 0.95, x0 + Math.max(0.5, Math.min(safeSpan * 0.12, 4.0)));
  } else {
    x0 = safeSpan * 0.1;
    x1 = safeSpan * 0.35;
  }

  const pos: PiecewiseCurveV1 = {
    keyframes: [
      { x: x0, y: 0 },
      { x: x1, y: 0 },
    ],
    segments: [{ kind: 'bump', amplitude: clampedAmp }],
    clampOutside: false,
  };
  const neg: PiecewiseCurveV1 = {
    keyframes: [
      { x: x0, y: 0 },
      { x: x1, y: 0 },
    ],
    segments: [{ kind: 'bump', amplitude: -clampedAmp }],
    clampOutside: false,
  };

  if (axis === 'heave') {
    base.road = {
      dispatchMode: 'all',
      corners: [
        pos,
        clonePiecewiseCurveValue(pos),
        clonePiecewiseCurveValue(pos),
        clonePiecewiseCurveValue(pos),
      ],
    };
  } else if (axis === 'roll') {
    base.road = {
      dispatchMode: 'antiPhase',
      corners: [
        pos,
        neg,
        clonePiecewiseCurveValue(pos),
        clonePiecewiseCurveValue(neg),
      ],
    };
  } else {
    base.road = {
      dispatchMode: 'independent',
      corners: [
        pos,
        clonePiecewiseCurveValue(pos),
        neg,
        clonePiecewiseCurveValue(neg),
      ],
    };
  }

  return base;
}

export interface ProductEnvelopeClampOptions {
  readonly lockSuspensionGeometry?: boolean;
}

export function clampToProductEnvelope(
  input: Readonly<PhysicsInputV1>,
  options: ProductEnvelopeClampOptions = {},
): PhysicsInputV1 {
  const lockGeometry = options.lockSuspensionGeometry !== false;
  const baseVehicle = lockGeometry
    ? lockSuspensionGeometryToF12026(input.vehicle)
    : cloneVehicleSpec(input.vehicle);

  const vehicle: VehicleSpecV1 = {
    dryMass: clampFinite(baseVehicle.dryMass, VEHICLE_NUMERIC_RANGES.dryMass),
    inertiaScale: clampFinite(baseVehicle.inertiaScale, VEHICLE_NUMERIC_RANGES.inertiaScale),
    wheelRadius: clampFinite(baseVehicle.wheelRadius, VEHICLE_NUMERIC_RANGES.wheelRadius),
    tireWidthF: clampFinite(baseVehicle.tireWidthF, VEHICLE_NUMERIC_RANGES.tireWidthF),
    tireWidthR: clampFinite(baseVehicle.tireWidthR, VEHICLE_NUMERIC_RANGES.tireWidthR),
    maxDriveTorque: clampFinite(baseVehicle.maxDriveTorque, VEHICLE_NUMERIC_RANGES.maxDriveTorque),
    maxBrakeTorque: clampFinite(baseVehicle.maxBrakeTorque, VEHICLE_NUMERIC_RANGES.maxBrakeTorque),
    aeroRefClA: clampFinite(baseVehicle.aeroRefClA, VEHICLE_NUMERIC_RANGES.aeroRefClA),
    aeroRefCdA: clampFinite(baseVehicle.aeroRefCdA, VEHICLE_NUMERIC_RANGES.aeroRefCdA),
    frontSuspension: baseVehicle.frontSuspension,
    rearSuspension: baseVehicle.rearSuspension,
  };

  const setup: SetupV1 = {
    fuelMass: clampFinite(input.setup.fuelMass, SETUP_NUMERIC_RANGES.fuelMass),
    frontWeightPct: clampFinite(input.setup.frontWeightPct, SETUP_NUMERIC_RANGES.frontWeightPct),
    cgHeight: clampFinite(input.setup.cgHeight, SETUP_NUMERIC_RANGES.cgHeight),
    cgLateral: clampFinite(input.setup.cgLateral, SETUP_NUMERIC_RANGES.cgLateral),
    torsionRateF: clampFinite(input.setup.torsionRateF, SETUP_NUMERIC_RANGES.torsionRateF),
    torsionRateR: clampFinite(input.setup.torsionRateR, SETUP_NUMERIC_RANGES.torsionRateR),
    damperRateF: clampFinite(input.setup.damperRateF, SETUP_NUMERIC_RANGES.damperRateF),
    damperRateR: clampFinite(input.setup.damperRateR, SETUP_NUMERIC_RANGES.damperRateR),
    arbRateF: clampFinite(input.setup.arbRateF, SETUP_NUMERIC_RANGES.arbRateF),
    arbRateR: clampFinite(input.setup.arbRateR, SETUP_NUMERIC_RANGES.arbRateR),
    bumpStopGapF: clampFinite(input.setup.bumpStopGapF, SETUP_NUMERIC_RANGES.bumpStopGapF),
    bumpStopGapR: clampFinite(input.setup.bumpStopGapR, SETUP_NUMERIC_RANGES.bumpStopGapR),
    rodLengthDeltaMmF: clampFinite(
      input.setup.rodLengthDeltaMmF,
      SETUP_NUMERIC_RANGES.rodLengthDeltaMmF,
    ),
    rodLengthDeltaMmR: clampFinite(
      input.setup.rodLengthDeltaMmR,
      SETUP_NUMERIC_RANGES.rodLengthDeltaMmR,
    ),
    tieRodDeltaMmF: clampFinite(input.setup.tieRodDeltaMmF, SETUP_NUMERIC_RANGES.tieRodDeltaMmF),
    tieRodDeltaMmR: clampFinite(input.setup.tieRodDeltaMmR, SETUP_NUMERIC_RANGES.tieRodDeltaMmR),
    camberShimDegF: clampFinite(input.setup.camberShimDegF, SETUP_NUMERIC_RANGES.camberShimDegF),
    camberShimDegR: clampFinite(input.setup.camberShimDegR, SETUP_NUMERIC_RANGES.camberShimDegR),
    tireCompound: input.setup.tireCompound,
    brakeBias: clampFinite(input.setup.brakeBias, SETUP_NUMERIC_RANGES.brakeBias),
    aeroLevel: clampFinite(input.setup.aeroLevel, SETUP_NUMERIC_RANGES.aeroLevel),
    aeroBalance: clampFinite(input.setup.aeroBalance, SETUP_NUMERIC_RANGES.aeroBalance),
  };

  const clampedBoundary: BoundaryConditionV1 = {
    speedKph: clampFinite(input.boundary.speedKph, BOUNDARY_NUMERIC_RANGES.speedKph),
    targetLatG: clampFinite(input.boundary.targetLatG, BOUNDARY_NUMERIC_RANGES.targetLatG),
    slopeDeg: clampFinite(input.boundary.slopeDeg, BOUNDARY_NUMERIC_RANGES.slopeDeg),
    bankDeg: clampFinite(input.boundary.bankDeg, BOUNDARY_NUMERIC_RANGES.bankDeg),
    surfaceGrip: clampFinite(input.boundary.surfaceGrip, BOUNDARY_NUMERIC_RANGES.surfaceGrip),
    speedHold: input.boundary.speedHold,
  };

  const boundary = normalizeBoundaryCondition(clampedBoundary);
  const excitation = clampExcitationToEnvelope(input.excitation);

  return {
    vehicle,
    setup,
    boundary,
    excitation,
  };
}

export interface BuildFeasibilityRangesOptions {
  readonly includeVehicleScalars?: boolean;
  readonly paths?: readonly string[];
}

export function buildFeasibilityRanges(
  options: BuildFeasibilityRangesOptions = {},
): ParameterRangeSpecV1[] {
  if (options.paths && options.paths.length > 0) {
    const out: ParameterRangeSpecV1[] = [];
    for (const path of options.paths) {
      const range = PRODUCT_ENVELOPE_PATH_RANGES[path];
      if (range) {
        out.push({ path, min: range[0], max: range[1] });
      }
    }
    return out;
  }

  const out: ParameterRangeSpecV1[] = [];
  if (options.includeVehicleScalars !== false) {
    for (const key of VEHICLE_RANGE_KEYS) {
      const [min, max] = VEHICLE_NUMERIC_RANGES[key];
      out.push({ path: `vehicle.${key}`, min, max });
    }
  }
  for (const key of SETUP_RANGE_KEYS) {
    const [min, max] = SETUP_NUMERIC_RANGES[key];
    out.push({ path: `setup.${key}`, min, max });
  }
  return out;
}

function stablePlantJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stablePlantJson(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const v = rec[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stablePlantJson(v)}`);
  }
  return `{${parts.join(',')}}`;
}

export function computePlantStage1Key(
  vehicle: Readonly<VehicleSpecV1>,
  setup: Readonly<SetupV1>,
): string {
  return stablePlantJson({ vehicle, setup });
}

export function areNumbersNearlyEqual(a: number, b: number, eps = 1e-6): boolean {
  if (Object.is(a, b)) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= eps;
}

function areVec3Equal(a: Readonly<Vec3Tuple>, b: Readonly<Vec3Tuple>, eps: number): boolean {
  return (
    areNumbersNearlyEqual(a[0], b[0], eps)
    && areNumbersNearlyEqual(a[1], b[1], eps)
    && areNumbersNearlyEqual(a[2], b[2], eps)
  );
}

export function areAxleMechanismsEqual(
  a: Readonly<AxleMechanismSpecV1>,
  b: Readonly<AxleMechanismSpecV1>,
  eps = 1e-6,
): boolean {
  return (
    areVec3Equal(a.lowerFrontInner, b.lowerFrontInner, eps)
    && areVec3Equal(a.lowerRearInner, b.lowerRearInner, eps)
    && areVec3Equal(a.upperFrontInner, b.upperFrontInner, eps)
    && areVec3Equal(a.upperRearInner, b.upperRearInner, eps)
    && areVec3Equal(a.tieRodInner, b.tieRodInner, eps)
    && areNumbersNearlyEqual(a.lowerFrontLen, b.lowerFrontLen, eps)
    && areNumbersNearlyEqual(a.lowerRearLen, b.lowerRearLen, eps)
    && areNumbersNearlyEqual(a.upperFrontLen, b.upperFrontLen, eps)
    && areNumbersNearlyEqual(a.upperRearLen, b.upperRearLen, eps)
    && areNumbersNearlyEqual(a.tieRodLen, b.tieRodLen, eps)
    && areVec3Equal(a.lowerBallJoint, b.lowerBallJoint, eps)
    && areVec3Equal(a.upperBallJoint, b.upperBallJoint, eps)
    && areVec3Equal(a.tieRodBallJoint, b.tieRodBallJoint, eps)
    && areVec3Equal(a.rodOuterMount, b.rodOuterMount, eps)
    && areNumbersNearlyEqual(a.rodLength, b.rodLength, eps)
    && areNumbersNearlyEqual(a.cartridge.boxX, b.cartridge.boxX, eps)
    && areNumbersNearlyEqual(a.cartridge.boxY, b.cartridge.boxY, eps)
    && areNumbersNearlyEqual(a.cartridge.boxZ, b.cartridge.boxZ, eps)
    && a.cartridge.actuationMode === b.cartridge.actuationMode
  );
}

export function areVehicleSpecsEqual(
  a: Readonly<VehicleSpecV1>,
  b: Readonly<VehicleSpecV1>,
  eps = 1e-6,
): boolean {
  return (
    areNumbersNearlyEqual(a.dryMass, b.dryMass, eps)
    && areNumbersNearlyEqual(a.inertiaScale, b.inertiaScale, eps)
    && areNumbersNearlyEqual(a.wheelRadius, b.wheelRadius, eps)
    && areNumbersNearlyEqual(a.tireWidthF, b.tireWidthF, eps)
    && areNumbersNearlyEqual(a.tireWidthR, b.tireWidthR, eps)
    && areNumbersNearlyEqual(a.maxDriveTorque, b.maxDriveTorque, eps)
    && areNumbersNearlyEqual(a.maxBrakeTorque, b.maxBrakeTorque, eps)
    && areNumbersNearlyEqual(a.aeroRefClA, b.aeroRefClA, eps)
    && areNumbersNearlyEqual(a.aeroRefCdA, b.aeroRefCdA, eps)
    && areAxleMechanismsEqual(a.frontSuspension, b.frontSuspension, eps)
    && areAxleMechanismsEqual(a.rearSuspension, b.rearSuspension, eps)
  );
}

export function areSetupsEqual(
  a: Readonly<SetupV1>,
  b: Readonly<SetupV1>,
  eps = 1e-6,
): boolean {
  return (
    areNumbersNearlyEqual(a.fuelMass, b.fuelMass, eps)
    && areNumbersNearlyEqual(a.frontWeightPct, b.frontWeightPct, eps)
    && areNumbersNearlyEqual(a.cgHeight, b.cgHeight, eps)
    && areNumbersNearlyEqual(a.cgLateral, b.cgLateral, eps)
    && areNumbersNearlyEqual(a.torsionRateF, b.torsionRateF, eps)
    && areNumbersNearlyEqual(a.torsionRateR, b.torsionRateR, eps)
    && areNumbersNearlyEqual(a.damperRateF, b.damperRateF, eps)
    && areNumbersNearlyEqual(a.damperRateR, b.damperRateR, eps)
    && areNumbersNearlyEqual(a.arbRateF, b.arbRateF, eps)
    && areNumbersNearlyEqual(a.arbRateR, b.arbRateR, eps)
    && areNumbersNearlyEqual(a.bumpStopGapF, b.bumpStopGapF, eps)
    && areNumbersNearlyEqual(a.bumpStopGapR, b.bumpStopGapR, eps)
    && areNumbersNearlyEqual(a.rodLengthDeltaMmF, b.rodLengthDeltaMmF, eps)
    && areNumbersNearlyEqual(a.rodLengthDeltaMmR, b.rodLengthDeltaMmR, eps)
    && areNumbersNearlyEqual(a.tieRodDeltaMmF, b.tieRodDeltaMmF, eps)
    && areNumbersNearlyEqual(a.tieRodDeltaMmR, b.tieRodDeltaMmR, eps)
    && areNumbersNearlyEqual(a.camberShimDegF, b.camberShimDegF, eps)
    && areNumbersNearlyEqual(a.camberShimDegR, b.camberShimDegR, eps)
    && a.tireCompound === b.tireCompound
    && areNumbersNearlyEqual(a.brakeBias, b.brakeBias, eps)
    && areNumbersNearlyEqual(a.aeroLevel, b.aeroLevel, eps)
    && areNumbersNearlyEqual(a.aeroBalance, b.aeroBalance, eps)
  );
}

export function areBoundaryConditionsEqual(
  a: Readonly<BoundaryConditionV1>,
  b: Readonly<BoundaryConditionV1>,
  eps = 1e-6,
): boolean {
  return (
    areNumbersNearlyEqual(a.speedKph, b.speedKph, eps)
    && areNumbersNearlyEqual(a.targetLatG, b.targetLatG, eps)
    && areNumbersNearlyEqual(a.slopeDeg, b.slopeDeg, eps)
    && areNumbersNearlyEqual(a.bankDeg, b.bankDeg, eps)
    && areNumbersNearlyEqual(a.surfaceGrip, b.surfaceGrip, eps)
    && a.speedHold === b.speedHold
  );
}

function areOptionalNumbersEqual(
  a: number | undefined,
  b: number | undefined,
  eps: number,
): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return areNumbersNearlyEqual(a, b, eps);
}

export function arePiecewiseCurvesEqual(
  a: Readonly<PiecewiseCurveV1> | null,
  b: Readonly<PiecewiseCurveV1> | null,
  eps = 1e-6,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if ((a.clampOutside !== false) !== (b.clampOutside !== false)) return false;
  if (a.keyframes.length !== b.keyframes.length) return false;
  if (a.segments.length !== b.segments.length) return false;
  for (let i = 0; i < a.keyframes.length; i += 1) {
    if (
      !areNumbersNearlyEqual(a.keyframes[i]!.x, b.keyframes[i]!.x, eps)
      || !areNumbersNearlyEqual(a.keyframes[i]!.y, b.keyframes[i]!.y, eps)
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.segments.length; i += 1) {
    const sa = a.segments[i]!;
    const sb = b.segments[i]!;
    if (
      sa.kind !== sb.kind
      || !areOptionalNumbersEqual(sa.amplitude, sb.amplitude, eps)
      || !areOptionalNumbersEqual(sa.cycles, sb.cycles, eps)
      || !areOptionalNumbersEqual(sa.freqStart, sb.freqStart, eps)
      || !areOptionalNumbersEqual(sa.freqEnd, sb.freqEnd, eps)
    ) {
      return false;
    }
  }
  return true;
}

function areCornerChannelsEqual(
  a: Readonly<RoadHeightChannelV1 | DecoupledGripChannelV1> | null,
  b: Readonly<RoadHeightChannelV1 | DecoupledGripChannelV1> | null,
  eps: number,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if ((a.dispatchMode ?? 'independent') !== (b.dispatchMode ?? 'independent')) return false;
  for (let i = 0; i < 4; i += 1) {
    if (!arePiecewiseCurvesEqual(a.corners[i]!, b.corners[i]!, eps)) return false;
  }
  return true;
}

export function areExcitationFunctionsEqual(
  a: Readonly<ExcitationFunctionsV1> | null,
  b: Readonly<ExcitationFunctionsV1> | null,
  eps = 1e-6,
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.domain !== b.domain || !areNumbersNearlyEqual(a.span, b.span, eps)) return false;
  if (!areCornerChannelsEqual(a.road, b.road, eps)) return false;
  if (!areCornerChannelsEqual(a.grip, b.grip, eps)) return false;
  if ((a.aero === null) !== (b.aero === null)) return false;
  if (a.aero && b.aero) {
    if (
      !arePiecewiseCurvesEqual(a.aero.clScale, b.aero.clScale, eps)
      || !arePiecewiseCurvesEqual(a.aero.copDeltaPct, b.aero.copDeltaPct, eps)
    ) {
      return false;
    }
  }
  if ((a.driver === null) !== (b.driver === null)) return false;
  if (a.driver && b.driver) {
    if (
      !arePiecewiseCurvesEqual(a.driver.steerDeg, b.driver.steerDeg, eps)
      || !arePiecewiseCurvesEqual(a.driver.throttle, b.driver.throttle, eps)
      || !arePiecewiseCurvesEqual(a.driver.brake, b.driver.brake, eps)
    ) {
      return false;
    }
  }
  return true;
}

export interface SetupPresetComparable {
  readonly id: string;
  readonly vehicle: Readonly<VehicleSpecV1>;
  readonly setup: Readonly<SetupV1>;
}

export interface ExcitationPresetComparable {
  readonly id: string;
  readonly boundary: Readonly<BoundaryConditionV1>;
  readonly excitation: Readonly<ExcitationFunctionsV1> | null;
}

export function matchAlignedSetupPresetId(
  vehicle: Readonly<VehicleSpecV1>,
  setup: Readonly<SetupV1>,
  presets: readonly SetupPresetComparable[],
  eps = 1e-6,
): string | null {
  for (const preset of presets) {
    if (areVehicleSpecsEqual(vehicle, preset.vehicle, eps) && areSetupsEqual(setup, preset.setup, eps)) {
      return preset.id;
    }
  }
  return null;
}

export function matchAlignedExcitationPresetId(
  boundary: Readonly<BoundaryConditionV1>,
  excitation: Readonly<ExcitationFunctionsV1> | null,
  presets: readonly ExcitationPresetComparable[],
  eps = 1e-6,
): string | null {
  for (const preset of presets) {
    if (
      areBoundaryConditionsEqual(boundary, preset.boundary, eps)
      && areExcitationFunctionsEqual(excitation, preset.excitation, eps)
    ) {
      return preset.id;
    }
  }
  return null;
}
