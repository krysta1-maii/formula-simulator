import type { ExcitationFunctionsV1 } from './excitation';

export type Vec3Tuple = [number, number, number];
export type TireCompound = 'C1' | 'C3' | 'C5' | 'Inter';
export type ActuationMode = 'pushrod' | 'pullrod';
export type LoadUnit = 'N' | 'kg';
export type RenderBackend = 'auto' | 'webgpu' | 'webgl2';
export type QualityPreset = 'ultra' | 'balanced' | 'performance';
export type ContactBranch = 'HOLD' | 'SLIP' | 'TIRE_DYNAMIC';
export type TireStatus = 'GRIP' | 'LIFT' | 'LOCK' | 'SPIN' | 'SLIDE';
export type MotionClassification = 'static' | 'cruise' | 'corner';
export type DriverRegulatorModeV1 = 'open_loop_hold' | 'f1_benchmark' | 'custom';

export const TIRE_COMPOUNDS = Object.freeze([
  'C1',
  'C3',
  'C5',
  'Inter',
] as const satisfies readonly TireCompound[]);

export const ACTUATION_MODES = Object.freeze([
  'pushrod',
  'pullrod',
] as const satisfies readonly ActuationMode[]);

export const LOAD_UNITS = Object.freeze([
  'N',
  'kg',
] as const satisfies readonly LoadUnit[]);

export const RENDER_BACKENDS = Object.freeze([
  'auto',
  'webgpu',
  'webgl2',
] as const satisfies readonly RenderBackend[]);

export const QUALITY_PRESETS = Object.freeze([
  'ultra',
  'balanced',
  'performance',
] as const satisfies readonly QualityPreset[]);

export const MOTION_CLASSIFICATIONS = Object.freeze([
  'static',
  'cruise',
  'corner',
] as const satisfies readonly MotionClassification[]);

export const DRIVER_REGULATOR_MODES = Object.freeze([
  'open_loop_hold',
  'f1_benchmark',
  'custom',
] as const satisfies readonly DriverRegulatorModeV1[]);

export interface DriverRegulatorParamsV1 {
  readonly previewTimeS: number;
  readonly yawDampingRatio: number;
  readonly actuatorLagS: number;
  readonly maxSteerRateDegS: number;
  readonly speedTimeConstantS: number;
}

export interface DriverSpecV1 {
  readonly mode: DriverRegulatorModeV1;
  readonly params: DriverRegulatorParamsV1;
}

export interface InboardCartridgeSpecV1 {
  boxX: number;
  boxY: number;
  boxZ: number;
  actuationMode: ActuationMode;
}

export interface AxleMechanismSpecV1 {
  lowerFrontInner: Vec3Tuple;
  lowerRearInner: Vec3Tuple;
  upperFrontInner: Vec3Tuple;
  upperRearInner: Vec3Tuple;
  tieRodInner: Vec3Tuple;
  lowerFrontLen: number;
  lowerRearLen: number;
  upperFrontLen: number;
  upperRearLen: number;
  tieRodLen: number;
  lowerBallJoint: Vec3Tuple;
  upperBallJoint: Vec3Tuple;
  tieRodBallJoint: Vec3Tuple;
  rodOuterMount: Vec3Tuple;
  rodLength: number;
  cartridge: InboardCartridgeSpecV1;
}

export interface SuspensionMechanismSpecV1 {
  front: AxleMechanismSpecV1;
  rear: AxleMechanismSpecV1;
}

export interface InboardCartridgeTemplateV1 {
  readonly damperInnerOffset: readonly [number, number, number];
  readonly pushArm: readonly [number, number, number];
  readonly damperArm: readonly [number, number, number];
  readonly arbArm: readonly [number, number, number];
  readonly arbBarOffsetXY: readonly [number, number];
  readonly arbArmLength: number;
  readonly arbArmInset: number;
  readonly nominalRockerGainRadPerM: number;
}

export const INBOARD_CARTRIDGE_TEMPLATES: Readonly<
  Record<'front' | 'rear', Readonly<Record<ActuationMode, Readonly<InboardCartridgeTemplateV1>>>>
> = Object.freeze({
  front: Object.freeze({
    pushrod: Object.freeze({
      damperInnerOffset: Object.freeze([-0.385, -0.12, -0.024] as const),
      pushArm: Object.freeze([-0.016, -0.023, 0] as const),
      damperArm: Object.freeze([0, -0.125, 0] as const),
      arbArm: Object.freeze([-0.034, 0.02, 0] as const),
      arbBarOffsetXY: Object.freeze([0.09, -0.016] as const),
      arbArmLength: 0.105,
      arbArmInset: 0.036,
      nominalRockerGainRadPerM: 9.696061088773147,
    }),
    pullrod: Object.freeze({
      damperInnerOffset: Object.freeze([-0.36, -0.11, -0.024] as const),
      pushArm: Object.freeze([-0.025, 0.013, 0] as const),
      damperArm: Object.freeze([-0.034, -0.115, 0] as const),
      arbArm: Object.freeze([-0.034, -0.02, 0] as const),
      arbBarOffsetXY: Object.freeze([0.09, 0.016] as const),
      arbArmLength: 0.105,
      arbArmInset: 0.036,
      nominalRockerGainRadPerM: 9.630034051598227,
    }),
  }),
  rear: Object.freeze({
    pullrod: Object.freeze({
      damperInnerOffset: Object.freeze([0.28, 0.14, -0.03] as const),
      pushArm: Object.freeze([-0.0268, -0.0085, 0] as const),
      damperArm: Object.freeze([-0.09, 0.026, 0] as const),
      arbArm: Object.freeze([0.036, 0.018, 0] as const),
      arbBarOffsetXY: Object.freeze([0.185, 0.006] as const),
      arbArmLength: 0.135,
      arbArmInset: 0.022,
      nominalRockerGainRadPerM: 9.762066502439653,
    }),
    pushrod: Object.freeze({
      damperInnerOffset: Object.freeze([0.28, -0.12, -0.03] as const),
      pushArm: Object.freeze([-0.029, 0.021, 0] as const),
      damperArm: Object.freeze([0.052, 0.047, 0] as const),
      arbArm: Object.freeze([0.036, -0.018, 0] as const),
      arbBarOffsetXY: Object.freeze([0.185, -0.006] as const),
      arbArmLength: 0.135,
      arbArmInset: 0.022,
      nominalRockerGainRadPerM: 7.831397168646962,
    }),
  }),
});

export const F1_2026_DEFAULT_MECHANISM: Readonly<SuspensionMechanismSpecV1> = Object.freeze({
  front: Object.freeze({
    lowerFrontInner: Object.freeze([1.94, 0.266, 0.106]) as unknown as Vec3Tuple,
    lowerRearInner: Object.freeze([1.4, 0.274, 0.132]) as unknown as Vec3Tuple,
    upperFrontInner: Object.freeze([1.8, 0.386, 0.12]) as unknown as Vec3Tuple,
    upperRearInner: Object.freeze([1.38, 0.362, 0.156]) as unknown as Vec3Tuple,
    tieRodInner: Object.freeze([1.58, 0.318, 0.092]) as unknown as Vec3Tuple,
    lowerFrontLen: 0.6473586544933043,
    lowerRearLen: 0.6630299921402709,
    upperFrontLen: 0.6089947890918287,
    upperRearLen: 0.651448065378478,
    tieRodLen: 0.6039932203920942,
    lowerBallJoint: Object.freeze([0.015, -0.215, -0.105]) as unknown as Vec3Tuple,
    upperBallJoint: Object.freeze([-0.01, 0.215, -0.105]) as unknown as Vec3Tuple,
    tieRodBallJoint: Object.freeze([-0.102, -0.0105, -0.105]) as unknown as Vec3Tuple,
    rodOuterMount: Object.freeze([0.02, -0.175, -0.097]) as unknown as Vec3Tuple,
    rodLength: 0.7073368431719602,
    cartridge: Object.freeze({
      boxX: 1.425,
      boxY: 0.425,
      boxZ: 0.112,
      actuationMode: 'pushrod' as const,
    }),
  }),
  rear: Object.freeze({
    lowerFrontInner: Object.freeze([-1.44, 0.18, 0.104]) as unknown as Vec3Tuple,
    lowerRearInner: Object.freeze([-1.715, 0.205, 0.088]) as unknown as Vec3Tuple,
    upperFrontInner: Object.freeze([-1.5, 0.348, 0.102]) as unknown as Vec3Tuple,
    upperRearInner: Object.freeze([-1.88, 0.362, 0.084]) as unknown as Vec3Tuple,
    tieRodInner: Object.freeze([-1.64, 0.262, 0.102]) as unknown as Vec3Tuple,
    lowerFrontLen: 0.6026250774950054,
    lowerRearLen: 0.5696960811922475,
    upperFrontLen: 0.6243077033461504,
    upperRearLen: 0.623318574451641,
    tieRodLen: 0.5502705686955,
    lowerBallJoint: Object.freeze([0.015, -0.215, -0.105]) as unknown as Vec3Tuple,
    upperBallJoint: Object.freeze([-0.01, 0.215, -0.105]) as unknown as Vec3Tuple,
    tieRodBallJoint: Object.freeze([0.065, -0.0505, -0.105]) as unknown as Vec3Tuple,
    rodOuterMount: Object.freeze([0, 0.212, -0.08]) as unknown as Vec3Tuple,
    rodLength: 0.7287553114439199,
    cartridge: Object.freeze({
      boxX: -1.46,
      boxY: 0.22,
      boxZ: 0.072,
      actuationMode: 'pullrod' as const,
    }),
  }),
});

export interface VehicleSpecV1 {
  dryMass: number;
  inertiaScale: number;
  wheelRadius: number;
  tireWidthF: number;
  tireWidthR: number;
  maxDriveTorque: number;
  maxBrakeTorque: number;
  aeroRefClA: number;
  aeroRefCdA: number;
  frontSuspension: AxleMechanismSpecV1;
  rearSuspension: AxleMechanismSpecV1;
}

export interface SetupV1 {
  fuelMass: number;
  frontWeightPct: number;
  cgHeight: number;
  cgLateral: number;
  torsionRateF: number;
  torsionRateR: number;
  damperRateF: number;
  damperRateR: number;
  arbRateF: number;
  arbRateR: number;
  bumpStopGapF: number;
  bumpStopGapR: number;
  rodLengthDeltaMmF: number;
  rodLengthDeltaMmR: number;
  tieRodDeltaMmF: number;
  tieRodDeltaMmR: number;
  camberShimDegF: number;
  camberShimDegR: number;
  tireCompound: TireCompound;
  brakeBias: number;
  aeroLevel: number;
  aeroBalance: number;
}

export interface BoundaryConditionV1 {
  speedKph: number;
  targetLatG: number;
  slopeDeg: number;
  bankDeg: number;
  surfaceGrip: number;
  speedHold: boolean;
}

export interface PhysicsInputV1 {
  vehicle: VehicleSpecV1;
  setup: SetupV1;
  boundary: BoundaryConditionV1;
  excitation: ExcitationFunctionsV1 | null;
  driver?: DriverSpecV1;
}

export const INBOARD_CARTRIDGE_SPEC_V1_FIELDS = [
  'boxX',
  'boxY',
  'boxZ',
  'actuationMode',
] as const;

export const AXLE_MECHANISM_SPEC_V1_FIELDS = [
  'lowerFrontInner',
  'lowerRearInner',
  'upperFrontInner',
  'upperRearInner',
  'tieRodInner',
  'lowerFrontLen',
  'lowerRearLen',
  'upperFrontLen',
  'upperRearLen',
  'tieRodLen',
  'lowerBallJoint',
  'upperBallJoint',
  'tieRodBallJoint',
  'rodOuterMount',
  'rodLength',
  'cartridge',
] as const;

export const VEHICLE_SPEC_V1_FIELDS = [
  'dryMass',
  'inertiaScale',
  'wheelRadius',
  'tireWidthF',
  'tireWidthR',
  'maxDriveTorque',
  'maxBrakeTorque',
  'aeroRefClA',
  'aeroRefCdA',
  'frontSuspension',
  'rearSuspension',
] as const;

export const SETUP_V1_FIELDS = [
  'fuelMass',
  'frontWeightPct',
  'cgHeight',
  'cgLateral',
  'torsionRateF',
  'torsionRateR',
  'damperRateF',
  'damperRateR',
  'arbRateF',
  'arbRateR',
  'bumpStopGapF',
  'bumpStopGapR',
  'rodLengthDeltaMmF',
  'rodLengthDeltaMmR',
  'tieRodDeltaMmF',
  'tieRodDeltaMmR',
  'camberShimDegF',
  'camberShimDegR',
  'tireCompound',
  'brakeBias',
  'aeroLevel',
  'aeroBalance',
] as const;

export const BOUNDARY_CONDITION_V1_FIELDS = [
  'speedKph',
  'targetLatG',
  'slopeDeg',
  'bankDeg',
  'surfaceGrip',
  'speedHold',
] as const;

export const DRIVER_REGULATOR_PARAMS_V1_FIELDS = [
  'previewTimeS',
  'yawDampingRatio',
  'actuatorLagS',
  'maxSteerRateDegS',
  'speedTimeConstantS',
] as const;

export const DRIVER_SPEC_V1_FIELDS = [
  'mode',
  'params',
] as const;

export const PHYSICS_INPUT_V1_FIELDS = [
  'vehicle',
  'setup',
  'boundary',
  'excitation',
  'driver',
] as const;

export function cloneAxleMechanismSpec(spec: Readonly<AxleMechanismSpecV1>): AxleMechanismSpecV1 {
  return {
    lowerFrontInner: [spec.lowerFrontInner[0], spec.lowerFrontInner[1], spec.lowerFrontInner[2]],
    lowerRearInner: [spec.lowerRearInner[0], spec.lowerRearInner[1], spec.lowerRearInner[2]],
    upperFrontInner: [spec.upperFrontInner[0], spec.upperFrontInner[1], spec.upperFrontInner[2]],
    upperRearInner: [spec.upperRearInner[0], spec.upperRearInner[1], spec.upperRearInner[2]],
    tieRodInner: [spec.tieRodInner[0], spec.tieRodInner[1], spec.tieRodInner[2]],
    lowerFrontLen: spec.lowerFrontLen,
    lowerRearLen: spec.lowerRearLen,
    upperFrontLen: spec.upperFrontLen,
    upperRearLen: spec.upperRearLen,
    tieRodLen: spec.tieRodLen,
    lowerBallJoint: [spec.lowerBallJoint[0], spec.lowerBallJoint[1], spec.lowerBallJoint[2]],
    upperBallJoint: [spec.upperBallJoint[0], spec.upperBallJoint[1], spec.upperBallJoint[2]],
    tieRodBallJoint: [spec.tieRodBallJoint[0], spec.tieRodBallJoint[1], spec.tieRodBallJoint[2]],
    rodOuterMount: [spec.rodOuterMount[0], spec.rodOuterMount[1], spec.rodOuterMount[2]],
    rodLength: spec.rodLength,
    cartridge: {
      boxX: spec.cartridge.boxX,
      boxY: spec.cartridge.boxY,
      boxZ: spec.cartridge.boxZ,
      actuationMode: spec.cartridge.actuationMode,
    },
  };
}

export const DEFAULT_VEHICLE_SPEC_V1: Readonly<VehicleSpecV1> = Object.freeze({
  dryMass: 798,
  inertiaScale: 1,
  wheelRadius: 0.355,
  tireWidthF: 0.28,
  tireWidthR: 0.375,
  maxDriveTorque: 4200,
  maxBrakeTorque: 14000,
  aeroRefClA: 3.6,
  aeroRefCdA: 1.1,
  frontSuspension: F1_2026_DEFAULT_MECHANISM.front,
  rearSuspension: F1_2026_DEFAULT_MECHANISM.rear,
});

export const DEFAULT_SETUP_V1: Readonly<SetupV1> = Object.freeze({
  fuelMass: 0,
  frontWeightPct: 45.5,
  cgHeight: 0.3,
  cgLateral: 0,
  torsionRateF: 1453.9448099993863,
  torsionRateR: 1732.251503009199,
  damperRateF: 2412.1709361161275,
  damperRateR: 17963.410389863555,
  arbRateF: 446.7438641913031,
  arbRateR: 566.6439660800547,
  bumpStopGapF: 50,
  bumpStopGapR: 55,
  rodLengthDeltaMmF: 0,
  rodLengthDeltaMmR: 0,
  tieRodDeltaMmF: 0,
  tieRodDeltaMmR: 0,
  camberShimDegF: 0,
  camberShimDegR: 0,
  tireCompound: 'C3',
  brakeBias: 56,
  aeroLevel: 65,
  aeroBalance: 44,
});

export const DEFAULT_BOUNDARY_CONDITION_V1: Readonly<BoundaryConditionV1> = Object.freeze({
  speedKph: 0,
  targetLatG: 0,
  slopeDeg: 0,
  bankDeg: 0,
  surfaceGrip: 1.75,
  speedHold: false,
});

export const DRIVER_REGULATOR_PARAM_RANGES = Object.freeze({
  previewTimeS: Object.freeze([0.05, 1.50] as const),
  yawDampingRatio: Object.freeze([0.20, 2.50] as const),
  actuatorLagS: Object.freeze([0.005, 0.300] as const),
  maxSteerRateDegS: Object.freeze([120, 1800] as const),
  speedTimeConstantS: Object.freeze([0.15, 4.00] as const),
});

export const DEFAULT_F1_BENCHMARK_DRIVER_PARAMS: Readonly<DriverRegulatorParamsV1> = Object.freeze({
  previewTimeS: 0.25,
  yawDampingRatio: 0.85,
  actuatorLagS: 0.025,
  maxSteerRateDegS: 800,
  speedTimeConstantS: 0.60,
});

export const DEFAULT_DRIVER_SPEC_V1: Readonly<DriverSpecV1> = Object.freeze({
  mode: 'open_loop_hold',
  params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
});

export function createDefaultVehicleSpecV1(): VehicleSpecV1 {
  return {
    dryMass: DEFAULT_VEHICLE_SPEC_V1.dryMass,
    inertiaScale: DEFAULT_VEHICLE_SPEC_V1.inertiaScale,
    wheelRadius: DEFAULT_VEHICLE_SPEC_V1.wheelRadius,
    tireWidthF: DEFAULT_VEHICLE_SPEC_V1.tireWidthF,
    tireWidthR: DEFAULT_VEHICLE_SPEC_V1.tireWidthR,
    maxDriveTorque: DEFAULT_VEHICLE_SPEC_V1.maxDriveTorque,
    maxBrakeTorque: DEFAULT_VEHICLE_SPEC_V1.maxBrakeTorque,
    aeroRefClA: DEFAULT_VEHICLE_SPEC_V1.aeroRefClA,
    aeroRefCdA: DEFAULT_VEHICLE_SPEC_V1.aeroRefCdA,
    frontSuspension: cloneAxleMechanismSpec(F1_2026_DEFAULT_MECHANISM.front),
    rearSuspension: cloneAxleMechanismSpec(F1_2026_DEFAULT_MECHANISM.rear),
  };
}

export function createDefaultSetupV1(): SetupV1 {
  return { ...DEFAULT_SETUP_V1 };
}

export function createDefaultBoundaryConditionV1(): BoundaryConditionV1 {
  return { ...DEFAULT_BOUNDARY_CONDITION_V1 };
}

export function createDefaultDriverSpecV1(): DriverSpecV1 {
  return {
    mode: DEFAULT_DRIVER_SPEC_V1.mode,
    params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS },
  };
}

export function normalizeDriverSpec(driver: Readonly<DriverSpecV1>): DriverSpecV1 {
  if (driver.mode !== 'custom') {
    return {
      mode: driver.mode,
      params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS },
    };
  }
  return {
    mode: 'custom',
    params: {
      previewTimeS: driver.params.previewTimeS,
      yawDampingRatio: driver.params.yawDampingRatio,
      actuatorLagS: driver.params.actuatorLagS,
      maxSteerRateDegS: driver.params.maxSteerRateDegS,
      speedTimeConstantS: driver.params.speedTimeConstantS,
    },
  };
}

export function createDefaultPhysicsInputV1(): PhysicsInputV1 {
  return {
    vehicle: createDefaultVehicleSpecV1(),
    setup: createDefaultSetupV1(),
    boundary: createDefaultBoundaryConditionV1(),
    excitation: null,
    driver: createDefaultDriverSpecV1(),
  };
}

export const STATIC_SPEED_KPH_EPS = 1e-9;
export const STRAIGHT_LINE_LAT_G_EPS = 1e-4;

export function normalizeBoundaryCondition(condition: Readonly<BoundaryConditionV1>): BoundaryConditionV1 {
  if (condition.speedKph >= 0 && condition.speedKph <= STATIC_SPEED_KPH_EPS) {
    return {
      speedKph: 0,
      targetLatG: 0,
      slopeDeg: condition.slopeDeg,
      bankDeg: condition.bankDeg,
      surfaceGrip: condition.surfaceGrip,
      speedHold: false,
    };
  }
  return {
    speedKph: condition.speedKph,
    targetLatG: condition.targetLatG,
    slopeDeg: condition.slopeDeg,
    bankDeg: condition.bankDeg,
    surfaceGrip: condition.surfaceGrip,
    speedHold: condition.speedHold,
  };
}

export function classifyBoundaryCondition(condition: Readonly<BoundaryConditionV1>): MotionClassification {
  if (!Number.isFinite(condition.speedKph) || condition.speedKph <= STATIC_SPEED_KPH_EPS) return 'static';
  if (!Number.isFinite(condition.targetLatG) || Math.abs(condition.targetLatG) <= STRAIGHT_LINE_LAT_G_EPS) return 'cruise';
  return 'corner';
}

export type QuatTuple = readonly [number, number, number, number];

export interface DerivedAxleAssemblyPose {
  readonly hubCenter: Vec3Tuple;
  readonly wheelAxis: Vec3Tuple;
  readonly lowerBallJointChassis: Vec3Tuple;
  readonly upperBallJointChassis: Vec3Tuple;
  readonly tieRodBallJointChassis: Vec3Tuple;
  readonly rodOuterMountChassis: Vec3Tuple;
  readonly uprightQuat: QuatTuple;
  readonly staticCamberDeg: number;
  readonly staticToeDeg: number;
}

export interface DerivedVehicleDimensions {
  readonly wheelbase: number;
  readonly trackFront: number;
  readonly trackRear: number;
  readonly frontAxleX: number;
  readonly rearAxleX: number;
  readonly frontHubCenter: Vec3Tuple;
  readonly rearHubCenter: Vec3Tuple;
}

function vSub(a: readonly [number, number, number], b: readonly [number, number, number]): Vec3Tuple {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function vAdd(a: readonly [number, number, number], b: readonly [number, number, number]): Vec3Tuple {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
}

function vScale(a: readonly [number, number, number], s: number): Vec3Tuple {
  return [a[0] * s, a[1] * s, a[2] * s];
}

function vDot(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function vCross(a: readonly [number, number, number], b: readonly [number, number, number]): Vec3Tuple {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function vLen(a: readonly [number, number, number]): number {
  return Math.hypot(a[0], a[1], a[2]);
}

function vNorm(a: readonly [number, number, number]): Vec3Tuple | null {
  const length = vLen(a);
  if (!Number.isFinite(length) || length < 1e-12) return null;
  return [a[0] / length, a[1] / length, a[2] / length];
}

interface WishboneCircle {
  center: Vec3Tuple;
  radius: number;
  e1: Vec3Tuple;
  e2: Vec3Tuple;
}

function buildWishboneCircle(
  frontInner: readonly [number, number, number],
  rearInner: readonly [number, number, number],
  frontLen: number,
  rearLen: number,
): WishboneCircle | null {
  if (!Number.isFinite(frontLen) || !Number.isFinite(rearLen) || frontLen <= 0 || rearLen <= 0) {
    return null;
  }
  const diff = vSub(frontInner, rearInner);
  const d = vLen(diff);
  if (!Number.isFinite(d) || d < 1e-9) return null;
  const axis = vScale(diff, 1 / d);
  const s = (d * d + rearLen * rearLen - frontLen * frontLen) / (2 * d);
  const rSq = rearLen * rearLen - s * s;
  if (!Number.isFinite(rSq) || rSq <= 1e-12) return null;
  const center = vAdd(rearInner, vScale(axis, s));
  const ref: Vec3Tuple = Math.abs(axis[2]) < 0.9 ? [0, 0, 1] : [0, 1, 0];
  const e1 = vNorm(vSub(ref, vScale(axis, vDot(ref, axis))));
  if (!e1) return null;
  const e2 = vCross(axis, e1);
  return { center, radius: Math.sqrt(rSq), e1, e2 };
}

function pointOnWishboneCircle(circle: WishboneCircle, angle: number): Vec3Tuple {
  const c = Math.cos(angle) * circle.radius;
  const s = Math.sin(angle) * circle.radius;
  return [
    circle.center[0] + circle.e1[0] * c + circle.e2[0] * s,
    circle.center[1] + circle.e1[1] * c + circle.e2[1] * s,
    circle.center[2] + circle.e1[2] * c + circle.e2[2] * s,
  ];
}

function solveLinear3x3(m: number[][], rhs: [number, number, number]): [number, number, number] | null {
  const a: [number, number, number, number][] = [
    [m[0]![0]!, m[0]![1]!, m[0]![2]!, rhs[0]],
    [m[1]![0]!, m[1]![1]!, m[1]![2]!, rhs[1]],
    [m[2]![0]!, m[2]![1]!, m[2]![2]!, rhs[2]],
  ];
  for (let col = 0; col < 3; col += 1) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col]![col]!);
    for (let row = col + 1; row < 3; row += 1) {
      const candidate = Math.abs(a[row]![col]!);
      if (candidate > pivotAbs) {
        pivotAbs = candidate;
        pivotRow = row;
      }
    }
    if (!Number.isFinite(pivotAbs) || pivotAbs < 1e-12) return null;
    if (pivotRow !== col) {
      const tmp = a[col]!;
      a[col] = a[pivotRow]!;
      a[pivotRow] = tmp;
    }
    const diag = a[col]![col]!;
    for (let row = 0; row < 3; row += 1) {
      if (row === col) continue;
      const factor = a[row]![col]! / diag;
      for (let k = col; k < 4; k += 1) {
        a[row]![k] = a[row]![k]! - factor * a[col]![k]!;
      }
    }
  }
  const x0 = a[0]![3]! / a[0]![0]!;
  const x1 = a[1]![3]! / a[1]![1]!;
  const x2 = a[2]![3]! / a[2]![2]!;
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) return null;
  return [x0, x1, x2];
}

function quatFromRotationMatrix(m: readonly [readonly [number, number, number], readonly [number, number, number], readonly [number, number, number]]): QuatTuple {
  const trace = m[0][0] + m[1][1] + m[2][2];
  let w: number;
  let x: number;
  let y: number;
  let z: number;
  if (trace > 0) {
    const s = 2 * Math.sqrt(trace + 1);
    w = 0.25 * s;
    x = (m[2][1] - m[1][2]) / s;
    y = (m[0][2] - m[2][0]) / s;
    z = (m[1][0] - m[0][1]) / s;
  } else if (m[0][0] > m[1][1] && m[0][0] > m[2][2]) {
    const s = 2 * Math.sqrt(1 + m[0][0] - m[1][1] - m[2][2]);
    w = (m[2][1] - m[1][2]) / s;
    x = 0.25 * s;
    y = (m[0][1] + m[1][0]) / s;
    z = (m[0][2] + m[2][0]) / s;
  } else if (m[1][1] > m[2][2]) {
    const s = 2 * Math.sqrt(1 + m[1][1] - m[0][0] - m[2][2]);
    w = (m[0][2] - m[2][0]) / s;
    x = (m[0][1] + m[1][0]) / s;
    y = 0.25 * s;
    z = (m[1][2] + m[2][1]) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m[2][2] - m[0][0] - m[1][1]);
    w = (m[1][0] - m[0][1]) / s;
    x = (m[0][2] + m[2][0]) / s;
    y = (m[1][2] + m[2][1]) / s;
    z = 0.25 * s;
  }
  const len = Math.hypot(w, x, y, z);
  if (!Number.isFinite(len) || len < 1e-12) {
    return [1, 0, 0, 0];
  }
  if (w < 0) {
    return [-w / len, -x / len, -y / len, -z / len];
  }
  return [w / len, x / len, y / len, z / len];
}

function quatFromAxisAngle(axis: Vec3Tuple, angleRad: number): QuatTuple {
  const half = 0.5 * angleRad;
  const s = Math.sin(half);
  const c = Math.cos(half);
  return [c, axis[0] * s, axis[1] * s, axis[2] * s];
}

function quatMultiply(a: QuatTuple, b: QuatTuple): QuatTuple {
  return [
    a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
    a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
    a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
    a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
  ];
}

export function applyQuatToVec3(v: readonly [number, number, number], q: QuatTuple): Vec3Tuple {
  const [w, qx, qy, qz] = q;
  const tx = 2 * (qy * v[2] - qz * v[1]);
  const ty = 2 * (qz * v[0] - qx * v[2]);
  const tz = 2 * (qx * v[1] - qy * v[0]);
  return [
    v[0] + w * tx + (qy * tz - qz * ty),
    v[1] + w * ty + (qz * tx - qx * tz),
    v[2] + w * tz + (qx * ty - qy * tx),
  ];
}

function unwrapAngleNear(angle: number, reference: number): number {
  let diff = angle - reference;
  while (diff > Math.PI) {
    diff -= 2 * Math.PI;
  }
  while (diff <= -Math.PI) {
    diff += 2 * Math.PI;
  }
  return reference + diff;
}

function wrappedAngleDiff(a: number, b: number): number {
  let diff = a - b;
  while (diff > Math.PI) {
    diff -= 2 * Math.PI;
  }
  while (diff <= -Math.PI) {
    diff += 2 * Math.PI;
  }
  return Math.abs(diff);
}

export function solveNominalRockerAngle(
  pivot: readonly [number, number, number],
  pushArm: readonly [number, number, number],
  pushPoint: readonly [number, number, number],
  rodLength: number,
): number | null {
  if (!Number.isFinite(rodLength) || rodLength <= 0) {
    return null;
  }
  const rho = Math.hypot(pushArm[0], pushArm[1]);
  const phi = Math.atan2(pushArm[1], pushArm[0]);
  const ux = pushPoint[0] - pivot[0];
  const uy = pushPoint[1] - pivot[1];
  const uz = pushPoint[2] - (pivot[2] + pushArm[2]);
  const a = Math.hypot(ux, uy);
  const d2 = rodLength * rodLength - uz * uz;
  if (!Number.isFinite(a) || !Number.isFinite(rho) || a < 1e-12 || rho < 1e-12 || d2 < 0) {
    return null;
  }
  const c = (rho * rho + a * a - d2) / (2 * rho * a);
  if (!Number.isFinite(c) || Math.abs(c) > 1 + 1e-9) {
    return null;
  }
  const alpha = Math.atan2(uy, ux);
  const base = alpha - phi;
  const psi = Math.acos(Math.max(-1, Math.min(1, c)));
  const c0 = base + psi;
  const c1 = base - psi;
  const angle = wrappedAngleDiff(c0, 0) <= wrappedAngleDiff(c1, 0)
    ? unwrapAngleNear(c0, 0)
    : unwrapAngleNear(c1, 0);
  if (!Number.isFinite(angle)) {
    return null;
  }
  return Math.abs(angle) < 1e-12 ? 0 : angle;
}

export function deriveAxleAssemblyPose(
  axle: Readonly<AxleMechanismSpecV1>,
  wheelRadius: number,
  tieRodDeltaMm = 0,
  camberShimDeg = 0,
): DerivedAxleAssemblyPose | null {
  if (!Number.isFinite(wheelRadius) || wheelRadius <= 0) return null;
  const tieLenEff = axle.tieRodLen + (Number.isFinite(tieRodDeltaMm) ? tieRodDeltaMm : 0) * 0.001;
  if (!Number.isFinite(tieLenEff) || tieLenEff <= 0) return null;

  const circleL = buildWishboneCircle(
    axle.lowerFrontInner,
    axle.lowerRearInner,
    axle.lowerFrontLen,
    axle.lowerRearLen,
  );
  const circleU = buildWishboneCircle(
    axle.upperFrontInner,
    axle.upperRearInner,
    axle.upperFrontLen,
    axle.upperRearLen,
  );
  if (!circleL || !circleU) return null;

  const kingpinLocal = vSub(axle.upperBallJoint, axle.lowerBallJoint);
  const kingpinLen = vLen(kingpinLocal);
  const u1 = vNorm(kingpinLocal);
  if (!u1 || kingpinLen < 1e-9) return null;

  const tieRelLocal = vSub(axle.tieRodBallJoint, axle.lowerBallJoint);
  const tieProj1 = vDot(tieRelLocal, u1);
  const tiePerpLocal = vSub(tieRelLocal, vScale(u1, tieProj1));
  const tiePerpLen = vLen(tiePerpLocal);
  const u2 = vNorm(tiePerpLocal);
  if (!u2 || tiePerpLen < 1e-9) return null;
  const u3 = vCross(u1, u2);

  const hubRelLocal = vScale(axle.lowerBallJoint, -1);
  const hubC0 = vDot(hubRelLocal, u1);
  const hubC1 = vDot(hubRelLocal, u2);
  const hubC2 = vDot(hubRelLocal, u3);

  const pRelLocal = vSub(axle.rodOuterMount, axle.lowerBallJoint);
  const pC0 = vDot(pRelLocal, u1);
  const pC1 = vDot(pRelLocal, u2);
  const pC2 = vDot(pRelLocal, u3);

  const degToRad = Math.PI / 180;
  const radToDeg = 180 / Math.PI;
  const shimRad = Number.isFinite(camberShimDeg) ? camberShimDeg * degToRad : 0;
  const aLoc: Vec3Tuple = [0, -Math.sin(shimRad), Math.cos(shimRad)];
  const aC0 = vDot(aLoc, u1);
  const aC1 = vDot(aLoc, u2);
  const aC2 = vDot(aLoc, u3);

  const evaluate = (thL: number, thU: number, phi: number) => {
    const bl = pointOnWishboneCircle(circleL, thL);
    const bu = pointOnWishboneCircle(circleU, thU);
    const diff = vSub(bu, bl);
    const segLen = vLen(diff);
    const e1 = vNorm(diff);
    if (!e1) return null;
    const ref: Vec3Tuple = Math.abs(e1[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1];
    const refPerp = vNorm(vSub(ref, vScale(e1, vDot(ref, e1))));
    if (!refPerp) return null;
    const ref2 = vCross(e1, refPerp);
    const cPhi = Math.cos(phi);
    const sPhi = Math.sin(phi);
    const e2: Vec3Tuple = [
      refPerp[0] * cPhi + ref2[0] * sPhi,
      refPerp[1] * cPhi + ref2[1] * sPhi,
      refPerp[2] * cPhi + ref2[2] * sPhi,
    ];
    const e3 = vCross(e1, e2);
    const bt: Vec3Tuple = [
      bl[0] + e1[0] * tieProj1 + e2[0] * tiePerpLen,
      bl[1] + e1[1] * tieProj1 + e2[1] * tiePerpLen,
      bl[2] + e1[2] * tieProj1 + e2[2] * tiePerpLen,
    ];
    const hub: Vec3Tuple = [
      bl[0] + e1[0] * hubC0 + e2[0] * hubC1 + e3[0] * hubC2,
      bl[1] + e1[1] * hubC0 + e2[1] * hubC1 + e3[1] * hubC2,
      bl[2] + e1[2] * hubC0 + e2[2] * hubC1 + e3[2] * hubC2,
    ];
    const wheelAxisY = e1[1] * aC0 + e2[1] * aC1 + e3[1] * aC2;
    const cosGamma0 = Math.sqrt(Math.max(0, 1 - wheelAxisY * wheelAxisY));
    const f0 = segLen - kingpinLen;
    const f1 = vLen(vSub(bt, axle.tieRodInner)) - tieLenEff;
    const f2 = hub[1] - wheelRadius * cosGamma0;
    return { f: [f0, f1, f2] as [number, number, number], hub, bl, bu, bt, e1, e2, e3 };
  };

  const initialPhis = [0, Math.PI, Math.PI / 2, -Math.PI / 2];
  const eps = 1e-7;
  for (const phi0 of initialPhis) {
    let thL = 0;
    let thU = 0;
    let phi = phi0;
    let failed = false;
    for (let iter = 0; iter < 36; iter += 1) {
      const cur = evaluate(thL, thU, phi);
      if (!cur) {
        failed = true;
        break;
      }
      const err = Math.hypot(cur.f[0], cur.f[1], cur.f[2]);
      if (err < 1e-14) break;
      const eL = evaluate(thL + eps, thU, phi);
      const eU = evaluate(thL, thU + eps, phi);
      const eP = evaluate(thL, thU, phi + eps);
      if (!eL || !eU || !eP) {
        failed = true;
        break;
      }
      const jac = [
        [(eL.f[0] - cur.f[0]) / eps, (eU.f[0] - cur.f[0]) / eps, (eP.f[0] - cur.f[0]) / eps],
        [(eL.f[1] - cur.f[1]) / eps, (eU.f[1] - cur.f[1]) / eps, (eP.f[1] - cur.f[1]) / eps],
        [(eL.f[2] - cur.f[2]) / eps, (eU.f[2] - cur.f[2]) / eps, (eP.f[2] - cur.f[2]) / eps],
      ];
      const step = solveLinear3x3(jac, [-cur.f[0], -cur.f[1], -cur.f[2]]);
      if (!step) {
        failed = true;
        break;
      }
      const maxStep = Math.max(Math.abs(step[0]), Math.abs(step[1]), Math.abs(step[2]));
      const damp = maxStep > 0.5 ? 0.5 / maxStep : 1;
      thL += step[0] * damp;
      thU += step[1] * damp;
      phi += step[2] * damp;
    }
    if (failed) continue;
    const sol = evaluate(thL, thU, phi);
    if (!sol) continue;
    const { e1, e2, e3 } = sol;
    const rMat = [
      [
        e1[0] * u1[0] + e2[0] * u2[0] + e3[0] * u3[0],
        e1[0] * u1[1] + e2[0] * u2[1] + e3[0] * u3[1],
        e1[0] * u1[2] + e2[0] * u2[2] + e3[0] * u3[2],
      ],
      [
        e1[1] * u1[0] + e2[1] * u2[0] + e3[1] * u3[0],
        e1[1] * u1[1] + e2[1] * u2[1] + e3[1] * u3[1],
        e1[1] * u1[2] + e2[1] * u2[2] + e3[1] * u3[2],
      ],
      [
        e1[2] * u1[0] + e2[2] * u2[0] + e3[2] * u3[0],
        e1[2] * u1[1] + e2[2] * u2[1] + e3[2] * u3[1],
        e1[2] * u1[2] + e2[2] * u2[2] + e3[2] * u3[2],
      ],
    ] as const;
    const baseQuat = quatFromRotationMatrix(rMat);
    const wheelQuat = Number.isFinite(camberShimDeg) && camberShimDeg !== 0
      ? quatMultiply(baseQuat, quatFromAxisAngle([1, 0, 0], camberShimDeg * degToRad))
      : baseQuat;
    const baseWheelAxis = applyQuatToVec3([0, 0, 1], baseQuat);
    const wheelAxis = applyQuatToVec3([0, 0, 1], wheelQuat);
    if (
      Math.hypot(sol.f[0], sol.f[1], sol.f[2]) < 1e-9
      && baseWheelAxis[2] > 0.5
      && wheelAxis[2] > 0.5
      && sol.hub[2] > circleL.center[2]
    ) {
      const rodOuterMountChassis: Vec3Tuple = [
        sol.bl[0] + e1[0] * pC0 + e2[0] * pC1 + e3[0] * pC2,
        sol.bl[1] + e1[1] * pC0 + e2[1] * pC1 + e3[1] * pC2,
        sol.bl[2] + e1[2] * pC0 + e2[2] * pC1 + e3[2] * pC2,
      ];
      const clampedY = Math.max(-1, Math.min(1, wheelAxis[1]));
      return {
        hubCenter: sol.hub,
        wheelAxis,
        lowerBallJointChassis: sol.bl,
        upperBallJointChassis: sol.bu,
        tieRodBallJointChassis: sol.bt,
        rodOuterMountChassis,
        uprightQuat: baseQuat,
        staticCamberDeg: -Math.asin(clampedY) * radToDeg,
        staticToeDeg: Math.atan2(wheelAxis[0], wheelAxis[2]) * radToDeg,
      };
    }
  }
  return null;
}

export function deriveVehicleDimensions(spec: Readonly<VehicleSpecV1>): DerivedVehicleDimensions | null {
  const front = deriveAxleAssemblyPose(spec.frontSuspension, spec.wheelRadius);
  const rear = deriveAxleAssemblyPose(spec.rearSuspension, spec.wheelRadius);
  if (!front || !rear) return null;
  const wheelbase = front.hubCenter[0] - rear.hubCenter[0];
  const trackFront = front.hubCenter[2] * 2;
  const trackRear = rear.hubCenter[2] * 2;
  if (
    !Number.isFinite(wheelbase)
    || !Number.isFinite(trackFront)
    || !Number.isFinite(trackRear)
    || wheelbase <= 0
    || trackFront <= 0
    || trackRear <= 0
  ) {
    return null;
  }
  return {
    wheelbase,
    trackFront,
    trackRear,
    frontAxleX: front.hubCenter[0],
    rearAxleX: rear.hubCenter[0],
    frontHubCenter: front.hubCenter,
    rearHubCenter: rear.hubCenter,
  };
}

export function deriveWheelbase(spec: Readonly<VehicleSpecV1>): number | null {
  return deriveVehicleDimensions(spec)?.wheelbase ?? null;
}
