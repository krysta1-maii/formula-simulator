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

export const CONTACT_BRANCHES = Object.freeze([
  'HOLD',
  'SLIP',
  'TIRE_DYNAMIC',
] as const satisfies readonly ContactBranch[]);

export const TIRE_STATUSES = Object.freeze([
  'GRIP',
  'LIFT',
  'LOCK',
  'SPIN',
  'SLIDE',
] as const satisfies readonly TireStatus[]);

export const MOTION_CLASSIFICATIONS = Object.freeze([
  'static',
  'cruise',
  'corner',
] as const satisfies readonly MotionClassification[]);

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
      damperInnerOffset: Object.freeze([-0.36, 0.11, -0.024] as const),
      pushArm: Object.freeze([-0.016, 0.023, 0] as const),
      damperArm: Object.freeze([0, 0.12, 0] as const),
      arbArm: Object.freeze([-0.034, -0.02, 0] as const),
      arbBarOffsetXY: Object.freeze([0.09, 0.016] as const),
      arbArmLength: 0.105,
      arbArmInset: 0.036,
      nominalRockerGainRadPerM: 9.696061088773147,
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
      pushArm: Object.freeze([-0.0268, 0.0085, 0] as const),
      damperArm: Object.freeze([-0.09, -0.026, 0] as const),
      arbArm: Object.freeze([0.036, -0.018, 0] as const),
      arbBarOffsetXY: Object.freeze([0.185, -0.006] as const),
      arbArmLength: 0.135,
      arbArmInset: 0.022,
      nominalRockerGainRadPerM: 9.762066502439653,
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

export const PHYSICS_INPUT_V1_FIELDS = [
  'vehicle',
  'setup',
  'boundary',
  'excitation',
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
  surfaceGrip: 1.4,
  speedHold: false,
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

export function createDefaultPhysicsInputV1(): PhysicsInputV1 {
  return {
    vehicle: createDefaultVehicleSpecV1(),
    setup: createDefaultSetupV1(),
    boundary: createDefaultBoundaryConditionV1(),
    excitation: null,
  };
}

export function normalizeBoundaryCondition(condition: Readonly<BoundaryConditionV1>): BoundaryConditionV1 {
  if (condition.speedKph === 0) {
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
  if (condition.speedKph <= 1e-9) return 'static';
  if (Math.abs(condition.targetLatG) <= 1e-6) return 'cruise';
  return 'corner';
}

export interface DerivedAxleAssemblyPose {
  readonly hubCenter: Vec3Tuple;
  readonly wheelAxis: Vec3Tuple;
  readonly lowerBallJointChassis: Vec3Tuple;
  readonly upperBallJointChassis: Vec3Tuple;
  readonly tieRodBallJointChassis: Vec3Tuple;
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

export function deriveAxleAssemblyPose(
  axle: Readonly<AxleMechanismSpecV1>,
  wheelRadius: number,
): DerivedAxleAssemblyPose | null {
  if (!Number.isFinite(wheelRadius) || wheelRadius <= 0) return null;
  if (!Number.isFinite(axle.tieRodLen) || axle.tieRodLen <= 0) return null;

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

  const spinLocal: Vec3Tuple = [0, 0, 1];
  const axC0 = vDot(spinLocal, u1);
  const axC1 = vDot(spinLocal, u2);
  const axC2 = vDot(spinLocal, u3);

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
    const wheelAxis: Vec3Tuple = [
      e1[0] * axC0 + e2[0] * axC1 + e3[0] * axC2,
      e1[1] * axC0 + e2[1] * axC1 + e3[1] * axC2,
      e1[2] * axC0 + e2[2] * axC1 + e3[2] * axC2,
    ];
    const f0 = segLen - kingpinLen;
    const f1 = vLen(vSub(bt, axle.tieRodInner)) - axle.tieRodLen;
    const f2 = hub[1] - wheelRadius;
    return { f: [f0, f1, f2] as [number, number, number], hub, wheelAxis, bl, bu, bt };
  };

  const initialPhis = [0, Math.PI, Math.PI / 2, -Math.PI / 2];
  const eps = 1e-7;
  for (const phi0 of initialPhis) {
    let thL = 0;
    let thU = 0;
    let phi = phi0;
    let failed = false;
    for (let iter = 0; iter < 32; iter += 1) {
      const cur = evaluate(thL, thU, phi);
      if (!cur) {
        failed = true;
        break;
      }
      const err = Math.hypot(cur.f[0], cur.f[1], cur.f[2]);
      if (err < 1e-13) break;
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
    if (
      Math.hypot(sol.f[0], sol.f[1], sol.f[2]) < 1e-9
      && sol.wheelAxis[2] > 0.5
      && sol.hub[2] > circleL.center[2]
    ) {
      const radToDeg = 180 / Math.PI;
      const clampedY = Math.max(-1, Math.min(1, sol.wheelAxis[1]));
      return {
        hubCenter: sol.hub,
        wheelAxis: sol.wheelAxis,
        lowerBallJointChassis: sol.bl,
        upperBallJointChassis: sol.bu,
        tieRodBallJointChassis: sol.bt,
        staticCamberDeg: -Math.asin(clampedY) * radToDeg,
        staticToeDeg: Math.atan2(sol.wheelAxis[0], sol.wheelAxis[2]) * radToDeg,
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

export function deriveTrackFront(spec: Readonly<VehicleSpecV1>): number | null {
  return deriveVehicleDimensions(spec)?.trackFront ?? null;
}

export function deriveTrackRear(spec: Readonly<VehicleSpecV1>): number | null {
  return deriveVehicleDimensions(spec)?.trackRear ?? null;
}
