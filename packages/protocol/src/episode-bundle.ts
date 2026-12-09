import type {
  ManeuverSummaryV1,
  ReplayCompression,
  ReplayExportFormat,
  Sha256Hex,
  StaticFeatures,
  StepHz,
  TrimResult,
} from './backend';
import { ProtocolException } from './errors';
import type { ExcitationFunctionsV1 } from './excitation';
import {
  F64_BYTES,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
} from './frame-layout';
import { FS01_REPLAY_MAGIC_BYTES } from './messages';
import {
  ACTUATION_MODES,
  INBOARD_CARTRIDGE_TEMPLATES,
  TIRE_COMPOUNDS,
  applyQuatToVec3,
  deriveAxleAssemblyPose,
  solveNominalRockerAngle,
  type ActuationMode,
  type BoundaryConditionV1,
  type PhysicsInputV1,
  type QuatTuple,
  type SetupV1,
  type TireCompound,
  type Vec3Tuple,
  type VehicleSpecV1,
} from './schema';
import { validatePhysicsInput } from './validation';

export const EPISODE_BUNDLE_MAGIC = 'FS02' as const;
export const EPISODE_BUNDLE_MAGIC_BYTES = Object.freeze([0x46, 0x53, 0x30, 0x32] as const);
export const EPISODE_BUNDLE_MAGIC_U32 = 0x32305346 as const;
export const EPISODE_BUNDLE_VERSION = 2 as const;
export const EPISODE_BUNDLE_HEADER_BYTES = 48 as const;
export const EPISODE_BUNDLE_ALIGNMENT_BYTES = F64_BYTES;
export const EPISODE_BUNDLE_MAX_TRACKS = 4 as const;
export const EPISODE_BUNDLE_MAX_SAMPLES = 6001 as const;
export const EPISODE_BUNDLE_SAMPLE_HZ = 100 as const;

export const EPISODE_BUNDLE_FLAG_DYNAMIC = 1 as const;
export const EPISODE_BUNDLE_FLAG_IMPORTED_FILE = 2 as const;
export const EPISODE_BUNDLE_FLAGS_MASK = 0x3 as const;

export const FS01_REPLAY_FORMAT_MAJOR = 2 as const;
export const FS01_REPLAY_FORMAT_MINOR = 0 as const;
export const FS01_REPLAY_CONTRACT_ID = 'fs01.contracts.v0.11' as const;
export const FS01_REPLAY_HEADER_PREFIX_BYTES = 16 as const;

export type EpisodeMode = 'steady_trim' | 'dynamic';
export type EpisodeSourceKind = 'live-experiment' | 'imported-file';
export type EpisodeStatus = 'ready' | 'solving' | 'infeasible' | 'partial_diverged' | 'error';

export type EpisodeTerminationKind =
  | 'steady_point'
  | 'settled'
  | 'stopped_and_settled'
  | 'departed_cutoff'
  | 'unsettled_tail_cap'
  | 'global_time_cap'
  | 'diverged';

export type CornerKey = 'FL' | 'FR' | 'RL' | 'RR';

export const EPISODE_MODES = Object.freeze([
  'steady_trim',
  'dynamic',
] as const satisfies readonly EpisodeMode[]);

export const EPISODE_SOURCE_KINDS = Object.freeze([
  'live-experiment',
  'imported-file',
] as const satisfies readonly EpisodeSourceKind[]);

export const EPISODE_STATUSES = Object.freeze([
  'ready',
  'solving',
  'infeasible',
  'partial_diverged',
  'error',
] as const satisfies readonly EpisodeStatus[]);

export const EPISODE_TERMINATION_KINDS = Object.freeze([
  'steady_point',
  'settled',
  'stopped_and_settled',
  'departed_cutoff',
  'unsettled_tail_cap',
  'global_time_cap',
  'diverged',
] as const satisfies readonly EpisodeTerminationKind[]);

export const CORNER_KEYS = Object.freeze([
  'FL',
  'FR',
  'RL',
  'RR',
] as const satisfies readonly CornerKey[]);

export interface CompiledChassisDimsV1 {
  wheelbase: number;
  trackFront: number;
  trackRear: number;
  frontAxleX: number;
  rearAxleX: number;
  wheelRadius: number;
  tireWidthF: number;
  tireWidthR: number;
}

export interface CompiledCornerHardpointsV1 {
  key: CornerKey;
  front: boolean;
  zSign: -1 | 1;
  lowerFrontInner: Vec3Tuple;
  lowerRearInner: Vec3Tuple;
  upperFrontInner: Vec3Tuple;
  upperRearInner: Vec3Tuple;
  tieRodInner: Vec3Tuple;
  rockerPivot: Vec3Tuple;
  damperInner: Vec3Tuple;
  diffInner: Vec3Tuple;
  lowerBallJoint: Vec3Tuple;
  upperBallJoint: Vec3Tuple;
  tieRodBallJoint: Vec3Tuple;
  rodOuterMount: Vec3Tuple;
  driveOuterMount: Vec3Tuple;
  rockerPushArm: Vec3Tuple;
  rockerDamperArm: Vec3Tuple;
  rockerArbArm: Vec3Tuple;
  rockerBaseAngleRad: number;
  rockerGainRadPerM: number;
  restHubCenter: Vec3Tuple;
  staticCamberRad: number;
  staticToeRad: number;
  rodLength: number;
  tieRodLength: number;
}

export interface CompiledInboardCartridgeV1 {
  axle: 'front' | 'rear';
  actuationMode: ActuationMode;
  boxCenter: Vec3Tuple;
  boxHalfWidthZ: number;
  arbBarCenter: Vec3Tuple;
  arbArmZ: number;
  arbArmLength: number;
  arbPlanarLinkLength: number;
  arbLinkZSpan: number;
  damperMidpointLeft: Vec3Tuple;
  damperMidpointRight: Vec3Tuple;
}

export interface TrackSetupRenderSnapshot {
  fuelMass: number;
  frontWeightPct: number;
  cgHeight: number;
  cgLateral: number;
  arbRateF: number;
  arbRateR: number;
  tireCompound: TireCompound;
  aeroLevel: number;
  aeroBalance: number;
}

export interface TrackGeometrySnapshot {
  dims: CompiledChassisDimsV1;
  corners: [
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
  ];
  cartridges: [CompiledInboardCartridgeV1, CompiledInboardCartridgeV1];
  setup: TrackSetupRenderSnapshot;
  slopeDeg: number;
  bankDeg: number;
  inputSnapshot?: PhysicsInputV1 | null;
}

export interface EpisodeTrackSpec {
  id: string;
  label: string;
  vehicle: VehicleSpecV1;
  setup: SetupV1;
}

export interface EpisodeTrackMetaV2 {
  id: string;
  label: string;
  sampleCount: number;
  frameWordOffset: number;
  telemetryWordOffset: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  activeExcitationDurationS: number;
  totalDurationS: number;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
}

export interface EpisodeBundleMetaV2 {
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  tracks: EpisodeTrackMetaV2[];
}

export interface EpisodeTrackDataV2 {
  id: string;
  label: string;
  sampleCount: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  activeExcitationDurationS: number;
  totalDurationS: number;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  framesF64: Float64Array;
  telemetryF64: Float64Array;
}

export interface EpisodeBundleV2 {
  version: 2;
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  frameStride: 174;
  telemetryStride: 84;
  buffer: ArrayBufferLike;
  byteOffset: number;
  byteLength: number;
  tracks: EpisodeTrackDataV2[];
}

export interface EpisodeTrackEncodeInput {
  id: string;
  label: string;
  sampleCount: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  activeExcitationDurationS: number;
  totalDurationS: number;
  truncatedDistanceM?: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  framesF64: Float64Array;
  telemetryF64: Float64Array;
}

export interface EpisodeBundleEncodeInput {
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz?: 100;
  tracks: readonly EpisodeTrackEncodeInput[];
}

export interface EpisodeSolveRequest {
  episodeEpoch: number;
  tracks: EpisodeTrackSpec[];
  boundary: BoundaryConditionV1;
  excitation: ExcitationFunctionsV1 | null;
  stepHz: StepHz;
  seed: number;
  chunkSamples?: number;
}

export interface EpisodeProgressChunk {
  episodeEpoch: number;
  trackIndex: number;
  trackId: string;
  startSampleIndex: number;
  chunkSampleCount: number;
  solvedSampleCount: number;
  totalSampleCount: number;
  progress: number;
  framesBuffer?: ArrayBuffer | null;
  telemetryBuffer?: ArrayBuffer | null;
}

export interface EpisodeSolveComplete {
  episodeEpoch: number;
  status: 'ready' | 'partial_diverged';
  bundleBuffer: ArrayBuffer;
  solveDurationMs?: number;
}

export interface EpisodeCancelRequest {
  episodeEpoch: number;
}

export interface EpisodeCancelAck {
  episodeEpoch: number;
  cancelled: boolean;
}

export interface EpisodeDecodeReplayRequest {
  episodeEpoch: number;
  data: ArrayBuffer;
  fileName?: string | null;
}

export interface EpisodeExportReplayRequest {
  input: PhysicsInputV1;
  stepHz: StepHz;
  seed: number;
  format: ReplayExportFormat;
  compression: ReplayCompression;
  appVersion?: string;
  createdAt?: string;
}

export interface ReplayHeaderV2 {
  formatMajor: 2;
  formatMinor: 0;
  contract: typeof FS01_REPLAY_CONTRACT_ID;
  appVersion: string;
  createdAt: string;
  stepHz: StepHz;
  sampleHz: 100;
  seed: number;
  input: PhysicsInputV1;
  inputHash: Sha256Hex;
  terminationKind: EpisodeTerminationKind;
  activeExcitationDurationS: number;
  totalDurationS: number;
  settlingTimeS: number | null;
  sampleCount: number;
  thermalModel: 'brake-disc-v1';
  initialTrim: TrimResult | null;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
}

export interface DecodedReplayContainerV2 {
  header: ReplayHeaderV2;
  bundle: EpisodeBundleV2;
}

const ARB_REST_ANGLE_RAD = Math.PI + 0.15;
const DEG_TO_RAD = Math.PI / 180;

export function compileTrackGeometrySnapshot(
  input: Readonly<PhysicsInputV1>,
  options?: { includeInputSnapshot?: boolean },
): TrackGeometrySnapshot {
  const frontPose = deriveAxleAssemblyPose(
    input.vehicle.frontSuspension,
    input.vehicle.wheelRadius,
    input.setup.tieRodDeltaMmF,
    input.setup.camberShimDegF,
  );
  const rearPose = deriveAxleAssemblyPose(
    input.vehicle.rearSuspension,
    input.vehicle.wheelRadius,
    input.setup.tieRodDeltaMmR,
    input.setup.camberShimDegR,
  );
  if (!frontPose || !rearPose) {
    throw new ProtocolException(
      'E_INFEASIBLE',
      'Suspension mechanism cannot assemble at specified wheelRadius',
    );
  }

  const wheelbase = frontPose.hubCenter[0] - rearPose.hubCenter[0];
  const trackFront = frontPose.hubCenter[2] * 2;
  const trackRear = rearPose.hubCenter[2] * 2;
  if (wheelbase <= 0 || trackFront <= 0 || trackRear <= 0) {
    throw new ProtocolException(
      'E_INFEASIBLE',
      'Assembled suspension produces non-positive wheelbase or track',
    );
  }

  const dims: CompiledChassisDimsV1 = {
    wheelbase,
    trackFront,
    trackRear,
    frontAxleX: frontPose.hubCenter[0],
    rearAxleX: rearPose.hubCenter[0],
    wheelRadius: input.vehicle.wheelRadius,
    tireWidthF: input.vehicle.tireWidthF,
    tireWidthR: input.vehicle.tireWidthR,
  };

  const buildCorner = (key: CornerKey, front: boolean, zSign: -1 | 1): CompiledCornerHardpointsV1 => {
    const axleSpec = front ? input.vehicle.frontSuspension : input.vehicle.rearSuspension;
    const pose = front ? frontPose : rearPose;
    const tmpl = INBOARD_CARTRIDGE_TEMPLATES[front ? 'front' : 'rear'][axleSpec.cartridge.actuationMode];
    const boxX = axleSpec.cartridge.boxX;
    const boxY = axleSpec.cartridge.boxY;
    const boxZ = axleSpec.cartridge.boxZ;
    const rodDeltaM = (front ? input.setup.rodLengthDeltaMmF : input.setup.rodLengthDeltaMmR) * 0.001;
    const tieDeltaM = (front ? input.setup.tieRodDeltaMmF : input.setup.tieRodDeltaMmR) * 0.001;

    const rodLength = axleSpec.rodLength + rodDeltaM;
    const tieRodLength = axleSpec.tieRodLen + tieDeltaM;
    if (!Number.isFinite(rodLength) || rodLength <= 0 || !Number.isFinite(tieRodLength) || tieRodLength <= 0) {
      throw new ProtocolException(
        'E_INFEASIBLE',
        'Turnbuckle adjustment produces non-positive rodLength or tieRodLength',
      );
    }

    const restCenter: Vec3Tuple = [pose.hubCenter[0], pose.hubCenter[1], zSign * pose.hubCenter[2]];
    const q = pose.uprightQuat;
    const restQuat: QuatTuple = zSign < 0 ? [q[0], -q[1], -q[2], q[3]] : q;
    const localPush: Vec3Tuple = [
      axleSpec.rodOuterMount[0],
      axleSpec.rodOuterMount[1],
      zSign * axleSpec.rodOuterMount[2],
    ];
    const rotatedPush = applyQuatToVec3(localPush, restQuat);
    const p0Body: Vec3Tuple = [
      rotatedPush[0] + restCenter[0],
      rotatedPush[1] + restCenter[1],
      rotatedPush[2] + restCenter[2],
    ];
    const rockerPivot: Vec3Tuple = [boxX, boxY, zSign * boxZ];
    const rockerBaseAngleRad = solveNominalRockerAngle(
      rockerPivot,
      tmpl.pushArm,
      p0Body,
      axleSpec.rodLength,
    );
    if (rockerBaseAngleRad === null) {
      throw new ProtocolException(
        'E_INFEASIBLE',
        'Rocker cannot assemble for specified rodLength and cartridge position',
      );
    }

    return {
      key,
      front,
      zSign,
      lowerFrontInner: [axleSpec.lowerFrontInner[0], axleSpec.lowerFrontInner[1], zSign * axleSpec.lowerFrontInner[2]],
      lowerRearInner: [axleSpec.lowerRearInner[0], axleSpec.lowerRearInner[1], zSign * axleSpec.lowerRearInner[2]],
      upperFrontInner: [axleSpec.upperFrontInner[0], axleSpec.upperFrontInner[1], zSign * axleSpec.upperFrontInner[2]],
      upperRearInner: [axleSpec.upperRearInner[0], axleSpec.upperRearInner[1], zSign * axleSpec.upperRearInner[2]],
      tieRodInner: [axleSpec.tieRodInner[0], axleSpec.tieRodInner[1], zSign * axleSpec.tieRodInner[2]],
      rockerPivot,
      damperInner: [
        boxX + tmpl.damperInnerOffset[0],
        boxY + tmpl.damperInnerOffset[1],
        zSign * (boxZ + tmpl.damperInnerOffset[2]),
      ],
      diffInner: [pose.hubCenter[0] + 0.06, 0.275, zSign * 0.098],
      lowerBallJoint: [axleSpec.lowerBallJoint[0], axleSpec.lowerBallJoint[1], zSign * axleSpec.lowerBallJoint[2]],
      upperBallJoint: [axleSpec.upperBallJoint[0], axleSpec.upperBallJoint[1], zSign * axleSpec.upperBallJoint[2]],
      tieRodBallJoint: [axleSpec.tieRodBallJoint[0], axleSpec.tieRodBallJoint[1], zSign * axleSpec.tieRodBallJoint[2]],
      rodOuterMount: [axleSpec.rodOuterMount[0], axleSpec.rodOuterMount[1], zSign * axleSpec.rodOuterMount[2]],
      driveOuterMount: [0, 0, -zSign * 0.06],
      rockerPushArm: [tmpl.pushArm[0], tmpl.pushArm[1], tmpl.pushArm[2]],
      rockerDamperArm: [tmpl.damperArm[0], tmpl.damperArm[1], tmpl.damperArm[2]],
      rockerArbArm: [tmpl.arbArm[0], tmpl.arbArm[1], tmpl.arbArm[2]],
      rockerBaseAngleRad,
      rockerGainRadPerM: tmpl.nominalRockerGainRadPerM,
      restHubCenter: restCenter,
      staticCamberRad: zSign * pose.staticCamberDeg * DEG_TO_RAD,
      staticToeRad: zSign * pose.staticToeDeg * DEG_TO_RAD,
      rodLength,
      tieRodLength,
    };
  };

  const corners: [
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
    CompiledCornerHardpointsV1,
  ] = [
    buildCorner('FL', true, -1),
    buildCorner('FR', true, 1),
    buildCorner('RL', false, -1),
    buildCorner('RR', false, 1),
  ];

  const buildCartridge = (axle: 'front' | 'rear'): CompiledInboardCartridgeV1 => {
    const isFront = axle === 'front';
    const axleSpec = isFront ? input.vehicle.frontSuspension : input.vehicle.rearSuspension;
    const tmpl = INBOARD_CARTRIDGE_TEMPLATES[axle][axleSpec.cartridge.actuationMode];
    const leftCorner = isFront ? corners[0] : corners[2];
    const rightCorner = isFront ? corners[1] : corners[3];
    const boxX = axleSpec.cartridge.boxX;
    const boxY = axleSpec.cartridge.boxY;
    const boxZ = axleSpec.cartridge.boxZ;
    const arbBarX = boxX + tmpl.arbBarOffsetXY[0];
    const arbBarY = boxY + tmpl.arbBarOffsetXY[1];
    const arbArmZ = Math.min(boxZ, Math.max(0.035, boxZ - tmpl.arbArmInset));
    const arbLinkZSpan = boxZ - arbArmZ;
    const sBase = Math.sin(leftCorner.rockerBaseAngleRad);
    const cBase = Math.cos(leftCorner.rockerBaseAngleRad);
    const rockerArbTipX = boxX + tmpl.arbArm[0] * cBase - tmpl.arbArm[1] * sBase;
    const rockerArbTipY = boxY + tmpl.arbArm[0] * sBase + tmpl.arbArm[1] * cBase;
    const bladeTipX = arbBarX + Math.cos(ARB_REST_ANGLE_RAD) * tmpl.arbArmLength;
    const bladeTipY = arbBarY + Math.sin(ARB_REST_ANGLE_RAD) * tmpl.arbArmLength;
    const arbPlanarLinkLength = Math.hypot(rockerArbTipX - bladeTipX, rockerArbTipY - bladeTipY);

    const mid = (c: CompiledCornerHardpointsV1): Vec3Tuple => {
      const sb = Math.sin(c.rockerBaseAngleRad);
      const cb = Math.cos(c.rockerBaseAngleRad);
      const damX = c.rockerDamperArm[0] * cb - c.rockerDamperArm[1] * sb;
      const damY = c.rockerDamperArm[0] * sb + c.rockerDamperArm[1] * cb;
      return [
        0.5 * (c.damperInner[0] + c.rockerPivot[0] + damX),
        0.5 * (c.damperInner[1] + c.rockerPivot[1] + damY),
        0.5 * (c.damperInner[2] + c.rockerPivot[2] + c.rockerDamperArm[2]),
      ];
    };

    return {
      axle,
      actuationMode: axleSpec.cartridge.actuationMode,
      boxCenter: [boxX, boxY, 0],
      boxHalfWidthZ: boxZ,
      arbBarCenter: [arbBarX, arbBarY, 0],
      arbArmZ,
      arbArmLength: tmpl.arbArmLength,
      arbPlanarLinkLength,
      arbLinkZSpan,
      damperMidpointLeft: mid(leftCorner),
      damperMidpointRight: mid(rightCorner),
    };
  };

  const snapshot: TrackGeometrySnapshot = {
    dims,
    corners,
    cartridges: [buildCartridge('front'), buildCartridge('rear')],
    setup: {
      fuelMass: input.setup.fuelMass,
      frontWeightPct: input.setup.frontWeightPct,
      cgHeight: input.setup.cgHeight,
      cgLateral: input.setup.cgLateral,
      arbRateF: input.setup.arbRateF,
      arbRateR: input.setup.arbRateR,
      tireCompound: input.setup.tireCompound,
      aeroLevel: input.setup.aeroLevel,
      aeroBalance: input.setup.aeroBalance,
    },
    slopeDeg: input.boundary.slopeDeg,
    bankDeg: input.boundary.bankDeg,
  };

  if (options?.includeInputSnapshot) {
    snapshot.inputSnapshot = structuredClone(input) as PhysicsInputV1;
  }

  return snapshot;
}

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const VALID_TIRE_COMPOUNDS = new Set<string>(TIRE_COMPOUNDS);
const VALID_ACTUATION_MODES = new Set<string>(ACTUATION_MODES);
const VALID_TERMINATION_KINDS = new Set<string>(EPISODE_TERMINATION_KINDS);

function alignUp8(byteLength: number): number {
  return Math.ceil(byteLength / EPISODE_BUNDLE_ALIGNMENT_BYTES) * EPISODE_BUNDLE_ALIGNMENT_BYTES;
}

function isDetachedBuffer(buffer: ArrayBufferLike): boolean {
  return 'detached' in buffer && Boolean((buffer as ArrayBuffer & { detached?: boolean }).detached);
}

function assertRecord(
  value: unknown,
  path: string,
  code: 'E_BAD_MESSAGE' | 'E_REPLAY_INCOMPATIBLE' = 'E_BAD_MESSAGE',
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProtocolException(code, `Invalid ${path}: object required`, {
      details: { path },
    });
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      throw new ProtocolException(code, `Invalid ${path}: forbidden key ${key}`, {
        details: { path },
      });
    }
  }
  return value as Record<string, unknown>;
}

function assertFinite(value: unknown, path: string, min?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: finite number required`, {
      details: { path },
    });
  }
  if (min !== undefined && value < min) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: value must be >= ${min}`, {
      details: { path },
    });
  }
  return value;
}

function assertPositiveFinite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: positive finite number required`, {
      details: { path },
    });
  }
  return value;
}

function assertVec3(value: unknown, path: string): Vec3Tuple {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: 3-element numeric tuple required`, {
      details: { path },
    });
  }
  assertFinite(value[0], `${path}[0]`);
  assertFinite(value[1], `${path}[1]`);
  assertFinite(value[2], `${path}[2]`);
  return value as Vec3Tuple;
}

function assertSafeNonNegInt(value: unknown, path: string, max?: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid ${path}: non-negative safe integer required`,
      { details: { path } },
    );
  }
  if (max !== undefined && value > max) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid ${path}: integer ${value} exceeds maximum ${max}`,
      { details: { path } },
    );
  }
  return value;
}

function assertStepHz(value: unknown, path: string): StepHz {
  if (value !== 500 && value !== 1000 && value !== 2000) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: expected 500, 1000, or 2000`, {
      details: { path },
    });
  }
  return value;
}

function assertTerminationKind(value: unknown, path: string): EpisodeTerminationKind {
  if (typeof value !== 'string' || !VALID_TERMINATION_KINDS.has(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: unknown EpisodeTerminationKind`, {
      details: { path },
    });
  }
  return value as EpisodeTerminationKind;
}

export function assertTrackGeometrySnapshotStruct(value: unknown, path: string): TrackGeometrySnapshot {
  const rec = assertRecord(value, path);
  const dims = assertRecord(rec.dims, `${path}.dims`);
  assertPositiveFinite(dims.wheelbase, `${path}.dims.wheelbase`);
  assertPositiveFinite(dims.trackFront, `${path}.dims.trackFront`);
  assertPositiveFinite(dims.trackRear, `${path}.dims.trackRear`);
  assertFinite(dims.frontAxleX, `${path}.dims.frontAxleX`);
  assertFinite(dims.rearAxleX, `${path}.dims.rearAxleX`);
  assertPositiveFinite(dims.wheelRadius, `${path}.dims.wheelRadius`);
  assertPositiveFinite(dims.tireWidthF, `${path}.dims.tireWidthF`);
  assertPositiveFinite(dims.tireWidthR, `${path}.dims.tireWidthR`);

  if (!Array.isArray(rec.corners) || rec.corners.length !== 4) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.corners: exact 4-corner tuple required`, {
      details: { path: `${path}.corners` },
    });
  }
  for (let i = 0; i < 4; i += 1) {
    const cPath = `${path}.corners[${i}]`;
    const c = assertRecord(rec.corners[i], cPath);
    if (c.key !== CORNER_KEYS[i]) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${cPath}.key: expected ${CORNER_KEYS[i]}`, {
        details: { path: `${cPath}.key` },
      });
    }
    if (typeof c.front !== 'boolean') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${cPath}.front: boolean required`, {
        details: { path: `${cPath}.front` },
      });
    }
    if (c.zSign !== -1 && c.zSign !== 1) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${cPath}.zSign: -1 or 1 required`, {
        details: { path: `${cPath}.zSign` },
      });
    }
    for (const vecField of [
      'lowerFrontInner',
      'lowerRearInner',
      'upperFrontInner',
      'upperRearInner',
      'tieRodInner',
      'rockerPivot',
      'damperInner',
      'diffInner',
      'lowerBallJoint',
      'upperBallJoint',
      'tieRodBallJoint',
      'rodOuterMount',
      'driveOuterMount',
      'rockerPushArm',
      'rockerDamperArm',
      'rockerArbArm',
      'restHubCenter',
    ] as const) {
      assertVec3(c[vecField], `${cPath}.${vecField}`);
    }
    assertFinite(c.rockerBaseAngleRad, `${cPath}.rockerBaseAngleRad`);
    assertFinite(c.rockerGainRadPerM, `${cPath}.rockerGainRadPerM`);
    assertFinite(c.staticCamberRad, `${cPath}.staticCamberRad`);
    assertFinite(c.staticToeRad, `${cPath}.staticToeRad`);
    assertPositiveFinite(c.rodLength, `${cPath}.rodLength`);
    assertPositiveFinite(c.tieRodLength, `${cPath}.tieRodLength`);
  }

  if (!Array.isArray(rec.cartridges) || rec.cartridges.length !== 2) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.cartridges: exact [front, rear] tuple required`, {
      details: { path: `${path}.cartridges` },
    });
  }
  const expectedAxles = ['front', 'rear'] as const;
  for (let i = 0; i < 2; i += 1) {
    const kPath = `${path}.cartridges[${i}]`;
    const k = assertRecord(rec.cartridges[i], kPath);
    if (k.axle !== expectedAxles[i]) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${kPath}.axle: expected ${expectedAxles[i]}`, {
        details: { path: `${kPath}.axle` },
      });
    }
    if (typeof k.actuationMode !== 'string' || !VALID_ACTUATION_MODES.has(k.actuationMode)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${kPath}.actuationMode`, {
        details: { path: `${kPath}.actuationMode` },
      });
    }
    assertVec3(k.boxCenter, `${kPath}.boxCenter`);
    assertFinite(k.boxHalfWidthZ, `${kPath}.boxHalfWidthZ`, 0);
    assertVec3(k.arbBarCenter, `${kPath}.arbBarCenter`);
    assertFinite(k.arbArmZ, `${kPath}.arbArmZ`, 0);
    assertPositiveFinite(k.arbArmLength, `${kPath}.arbArmLength`);
    assertPositiveFinite(k.arbPlanarLinkLength, `${kPath}.arbPlanarLinkLength`);
    assertFinite(k.arbLinkZSpan, `${kPath}.arbLinkZSpan`, 0);
    assertVec3(k.damperMidpointLeft, `${kPath}.damperMidpointLeft`);
    assertVec3(k.damperMidpointRight, `${kPath}.damperMidpointRight`);
  }

  const setup = assertRecord(rec.setup, `${path}.setup`);
  assertFinite(setup.fuelMass, `${path}.setup.fuelMass`, 0);
  assertFinite(setup.frontWeightPct, `${path}.setup.frontWeightPct`);
  assertFinite(setup.cgHeight, `${path}.setup.cgHeight`);
  assertFinite(setup.cgLateral, `${path}.setup.cgLateral`);
  assertFinite(setup.arbRateF, `${path}.setup.arbRateF`, 0);
  assertFinite(setup.arbRateR, `${path}.setup.arbRateR`, 0);
  if (typeof setup.tireCompound !== 'string' || !VALID_TIRE_COMPOUNDS.has(setup.tireCompound)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.setup.tireCompound`, {
      details: { path: `${path}.setup.tireCompound` },
    });
  }
  assertFinite(setup.aeroLevel, `${path}.setup.aeroLevel`);
  assertFinite(setup.aeroBalance, `${path}.setup.aeroBalance`);

  assertFinite(rec.slopeDeg, `${path}.slopeDeg`);
  assertFinite(rec.bankDeg, `${path}.bankDeg`);

  if (rec.inputSnapshot !== undefined && rec.inputSnapshot !== null) {
    const snap = assertRecord(rec.inputSnapshot, `${path}.inputSnapshot`);
    assertRecord(snap.vehicle, `${path}.inputSnapshot.vehicle`);
    assertRecord(snap.setup, `${path}.inputSnapshot.setup`);
    assertRecord(snap.boundary, `${path}.inputSnapshot.boundary`);
    if (snap.excitation !== null && snap.excitation !== undefined) {
      assertRecord(snap.excitation, `${path}.inputSnapshot.excitation`);
    }
  }
  return value as TrackGeometrySnapshot;
}

function writeF64SliceLittleEndian(
  buffer: ArrayBuffer,
  byteOffset: number,
  source: Float64Array,
): void {
  if (source.length === 0) return;
  if (IS_LITTLE_ENDIAN) {
    new Float64Array(buffer, byteOffset, source.length).set(source);
    return;
  }
  const dv = new DataView(buffer, byteOffset, source.length * F64_BYTES);
  for (let i = 0; i < source.length; i += 1) {
    dv.setFloat64(i * F64_BYTES, source[i]!, true);
  }
}

export function encodeEpisodeBundle(input: EpisodeBundleEncodeInput): ArrayBuffer {
  if (typeof input !== 'object' || input === null) {
    throw new ProtocolException('E_BAD_MESSAGE', 'EpisodeBundleEncodeInput object required');
  }
  const episodeEpoch = assertSafeNonNegInt(input.episodeEpoch, 'episodeBundle.episodeEpoch');
  if (input.mode !== 'steady_trim' && input.mode !== 'dynamic') {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid episodeBundle.mode: ${String(input.mode)}`);
  }
  if (input.sourceKind !== 'live-experiment' && input.sourceKind !== 'imported-file') {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid episodeBundle.sourceKind: ${String(input.sourceKind)}`,
    );
  }
  const stepHz = assertStepHz(input.stepHz, 'episodeBundle.stepHz');
  const sampleHz = input.sampleHz ?? EPISODE_BUNDLE_SAMPLE_HZ;
  if (sampleHz !== EPISODE_BUNDLE_SAMPLE_HZ) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid episodeBundle.sampleHz: expected ${EPISODE_BUNDLE_SAMPLE_HZ}, got ${String(sampleHz)}`,
    );
  }
  if (!Array.isArray(input.tracks) || input.tracks.length < 1 || input.tracks.length > EPISODE_BUNDLE_MAX_TRACKS) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `episodeBundle.tracks must contain between 1 and ${EPISODE_BUNDLE_MAX_TRACKS} tracks`,
    );
  }

  let cursorWords = 0;
  let totalFrameWords = 0;
  let totalTelemetryWords = 0;
  const seenTrackIds = new Set<string>();
  const trackMetas: EpisodeTrackMetaV2[] = [];

  for (let i = 0; i < input.tracks.length; i += 1) {
    const track = input.tracks[i];
    const trackPath = `episodeBundle.tracks[${i}]`;
    if (!track || typeof track !== 'object') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}: object required`);
    }
    if (typeof track.id !== 'string' || track.id.length === 0) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.id: non-empty string required`);
    }
    if (seenTrackIds.has(track.id)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Duplicate ${trackPath}.id: "${track.id}"`);
    }
    seenTrackIds.add(track.id);
    if (typeof track.label !== 'string') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.label: string required`);
    }
    const sampleCount = assertSafeNonNegInt(
      track.sampleCount,
      `${trackPath}.sampleCount`,
      EPISODE_BUNDLE_MAX_SAMPLES,
    );
    const terminationKind = assertTerminationKind(track.terminationKind, `${trackPath}.terminationKind`);
    const settlingTimeS = track.settlingTimeS === null
      ? null
      : assertFinite(track.settlingTimeS, `${trackPath}.settlingTimeS`, 0);
    if (track.failureReason !== null && typeof track.failureReason !== 'string') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.failureReason: string or null required`);
    }
    if (sampleCount === 0 && track.failureReason === null) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid ${trackPath}.sampleCount: 0 samples requires non-null failureReason`,
      );
    }
    if (input.mode === 'steady_trim' && track.failureReason === null && sampleCount !== 1) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid ${trackPath}.sampleCount: steady_trim requires sampleCount === 1, got ${sampleCount}`,
      );
    }
    if (input.mode === 'steady_trim' && track.failureReason === null && terminationKind !== 'steady_point') {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid ${trackPath}.terminationKind: steady_trim requires steady_point, got ${terminationKind}`,
      );
    }
    const activeExcitationDurationS = assertFinite(
      track.activeExcitationDurationS,
      `${trackPath}.activeExcitationDurationS`,
      0,
    );
    const totalDurationS = assertFinite(track.totalDurationS, `${trackPath}.totalDurationS`, 0);
    const truncatedDistanceM = track.truncatedDistanceM ?? null;
    if (truncatedDistanceM !== null) {
      assertFinite(truncatedDistanceM, `${trackPath}.truncatedDistanceM`, 0);
    }
    if (track.divergedAtSample !== null) {
      assertSafeNonNegInt(track.divergedAtSample, `${trackPath}.divergedAtSample`, sampleCount);
    }
    assertTrackGeometrySnapshotStruct(track.geometrySnapshot, `${trackPath}.geometrySnapshot`);
    if (track.staticFeatures !== null) {
      assertRecord(track.staticFeatures, `${trackPath}.staticFeatures`);
    }
    if (track.summary !== null) {
      assertRecord(track.summary, `${trackPath}.summary`);
    }
    if (!(track.framesF64 instanceof Float64Array)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.framesF64: Float64Array required`);
    }
    if (isDetachedBuffer(track.framesF64.buffer)) {
      throw new ProtocolException('E_BUFFER_DETACHED', `${trackPath}.framesF64 buffer is detached`);
    }
    if (!(track.telemetryF64 instanceof Float64Array)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.telemetryF64: Float64Array required`);
    }
    if (isDetachedBuffer(track.telemetryF64.buffer)) {
      throw new ProtocolException('E_BUFFER_DETACHED', `${trackPath}.telemetryF64 buffer is detached`);
    }
    const expectedFrameWords = sampleCount * FRAME_PAIR_WORD_COUNT;
    const expectedTelemetryWords = sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    if (track.framesF64.length !== expectedFrameWords) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `${trackPath}.framesF64 length mismatch: expected ${expectedFrameWords}, got ${track.framesF64.length}`,
      );
    }
    if (track.telemetryF64.length !== expectedTelemetryWords) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `${trackPath}.telemetryF64 length mismatch: expected ${expectedTelemetryWords}, got ${track.telemetryF64.length}`,
      );
    }

    const frameWordOffset = cursorWords;
    cursorWords += expectedFrameWords;
    const telemetryWordOffset = cursorWords;
    cursorWords += expectedTelemetryWords;
    totalFrameWords += expectedFrameWords;
    totalTelemetryWords += expectedTelemetryWords;

    trackMetas.push({
      id: track.id,
      label: track.label,
      sampleCount,
      frameWordOffset,
      telemetryWordOffset,
      terminationKind,
      settlingTimeS,
      activeExcitationDurationS,
      totalDurationS,
      truncatedDistanceM,
      divergedAtSample: track.divergedAtSample,
      failureReason: track.failureReason,
      geometrySnapshot: track.geometrySnapshot,
      staticFeatures: track.staticFeatures,
      summary: track.summary,
    });
  }

  const meta: EpisodeBundleMetaV2 = {
    episodeEpoch,
    mode: input.mode,
    sourceKind: input.sourceKind,
    stepHz,
    sampleHz: EPISODE_BUNDLE_SAMPLE_HZ,
    tracks: trackMetas,
  };

  const metaBytes = UTF8_ENCODER.encode(JSON.stringify(meta));
  const headerAndMeta = EPISODE_BUNDLE_HEADER_BYTES + metaBytes.byteLength;
  const payloadByteOffset = alignUp8(headerAndMeta);
  const totalBytes = payloadByteOffset + (totalFrameWords + totalTelemetryWords) * F64_BYTES;

  if (
    metaBytes.byteLength > 0xffffffff
    || payloadByteOffset > 0xffffffff
    || totalFrameWords > 0xffffffff
    || totalTelemetryWords > 0xffffffff
    || !Number.isSafeInteger(totalBytes)
  ) {
    throw new ProtocolException('E_BAD_MESSAGE', 'EpisodeBundle binary container exceeds u32 header limits');
  }

  const buffer = new ArrayBuffer(totalBytes);
  const header = new DataView(buffer, 0, EPISODE_BUNDLE_HEADER_BYTES);
  const flags =
    (input.mode === 'dynamic' ? EPISODE_BUNDLE_FLAG_DYNAMIC : 0)
    | (input.sourceKind === 'imported-file' ? EPISODE_BUNDLE_FLAG_IMPORTED_FILE : 0);

  header.setUint32(0, EPISODE_BUNDLE_MAGIC_U32, true);
  header.setUint32(4, EPISODE_BUNDLE_VERSION, true);
  header.setUint32(8, input.tracks.length, true);
  header.setUint32(12, FRAME_PAIR_WORD_COUNT, true);
  header.setUint32(16, TELEMETRY_SAMPLE_V6_WORD_COUNT, true);
  header.setUint32(20, EPISODE_BUNDLE_SAMPLE_HZ, true);
  header.setUint32(24, stepHz, true);
  header.setUint32(28, flags, true);
  header.setUint32(32, metaBytes.byteLength, true);
  header.setUint32(36, payloadByteOffset, true);
  header.setUint32(40, totalFrameWords, true);
  header.setUint32(44, totalTelemetryWords, true);

  new Uint8Array(buffer, EPISODE_BUNDLE_HEADER_BYTES, metaBytes.byteLength).set(metaBytes);

  for (let i = 0; i < input.tracks.length; i += 1) {
    const track = input.tracks[i]!;
    const trackMeta = trackMetas[i]!;
    writeF64SliceLittleEndian(
      buffer,
      payloadByteOffset + trackMeta.frameWordOffset * F64_BYTES,
      track.framesF64,
    );
    writeF64SliceLittleEndian(
      buffer,
      payloadByteOffset + trackMeta.telemetryWordOffset * F64_BYTES,
      track.telemetryF64,
    );
  }

  return buffer;
}

export function decodeEpisodeBundle(input: ArrayBuffer | Uint8Array): EpisodeBundleV2 {
  let buffer: ArrayBufferLike;
  let baseOffset: number;
  let byteLength: number;

  if (input instanceof ArrayBuffer) {
    if (isDetachedBuffer(input)) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'EpisodeBundle ArrayBuffer is detached');
    }
    buffer = input;
    baseOffset = 0;
    byteLength = input.byteLength;
  } else if (input instanceof Uint8Array) {
    if (isDetachedBuffer(input.buffer)) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'EpisodeBundle Uint8Array backing buffer is detached');
    }
    if (input.byteOffset % EPISODE_BUNDLE_ALIGNMENT_BYTES !== 0) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `EpisodeBundle Uint8Array byteOffset (${input.byteOffset}) must be 8-byte aligned for zero-copy Float64Array views`,
      );
    }
    buffer = input.buffer;
    baseOffset = input.byteOffset;
    byteLength = input.byteLength;
  } else {
    throw new ProtocolException('E_BAD_MESSAGE', 'EpisodeBundle input must be an ArrayBuffer or Uint8Array');
  }

  if (byteLength < EPISODE_BUNDLE_HEADER_BYTES) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle payload truncated: ${byteLength} B < ${EPISODE_BUNDLE_HEADER_BYTES} B header`,
    );
  }

  const header = new DataView(buffer, baseOffset, EPISODE_BUNDLE_HEADER_BYTES);
  const magic = header.getUint32(0, true);
  if (magic !== EPISODE_BUNDLE_MAGIC_U32) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid EpisodeBundle magic: expected 0x${EPISODE_BUNDLE_MAGIC_U32.toString(16)} ("FS02"), got 0x${magic.toString(16)}`,
    );
  }
  const version = header.getUint32(4, true);
  if (version !== EPISODE_BUNDLE_VERSION) {
    throw new ProtocolException(
      'E_PROTOCOL_VERSION',
      `Unsupported EpisodeBundle version: expected ${EPISODE_BUNDLE_VERSION}, got ${version}`,
    );
  }
  const trackCount = header.getUint32(8, true);
  const frameStride = header.getUint32(12, true);
  const telemetryStride = header.getUint32(16, true);
  const sampleHz = header.getUint32(20, true);
  const stepHzRaw = header.getUint32(24, true);
  const flags = header.getUint32(28, true);
  const metaJsonByteLength = header.getUint32(32, true);
  const payloadByteOffset = header.getUint32(36, true);
  const totalFrameWords = header.getUint32(40, true);
  const totalTelemetryWords = header.getUint32(44, true);

  if (trackCount < 1 || trackCount > EPISODE_BUNDLE_MAX_TRACKS) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid EpisodeBundle trackCount: expected 1..${EPISODE_BUNDLE_MAX_TRACKS}, got ${trackCount}`,
    );
  }
  if (frameStride !== FRAME_PAIR_WORD_COUNT) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid EpisodeBundle frameStride: expected ${FRAME_PAIR_WORD_COUNT}, got ${frameStride}`,
    );
  }
  if (telemetryStride !== TELEMETRY_SAMPLE_V6_WORD_COUNT) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid EpisodeBundle telemetryStride: expected ${TELEMETRY_SAMPLE_V6_WORD_COUNT}, got ${telemetryStride}`,
    );
  }
  if (sampleHz !== EPISODE_BUNDLE_SAMPLE_HZ) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid EpisodeBundle sampleHz: expected ${EPISODE_BUNDLE_SAMPLE_HZ}, got ${sampleHz}`,
    );
  }
  const stepHz = assertStepHz(stepHzRaw, 'episodeBundle.header.stepHz');
  if ((flags & ~EPISODE_BUNDLE_FLAGS_MASK) !== 0) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid EpisodeBundle header flags: non-zero reserved bits (0x${flags.toString(16)})`,
    );
  }
  if (metaJsonByteLength === 0) {
    throw new ProtocolException('E_BAD_MESSAGE', 'EpisodeBundle metaJsonByteLength must be > 0');
  }
  const headerAndMeta = EPISODE_BUNDLE_HEADER_BYTES + metaJsonByteLength;
  if (headerAndMeta > byteLength) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle metadata exceeds payload bounds (${headerAndMeta} > ${byteLength})`,
    );
  }
  const expectedPayloadOffset = alignUp8(headerAndMeta);
  if (
    payloadByteOffset % EPISODE_BUNDLE_ALIGNMENT_BYTES !== 0
    || payloadByteOffset !== expectedPayloadOffset
    || payloadByteOffset > byteLength
  ) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid EpisodeBundle payloadByteOffset: expected 8-byte-aligned ${expectedPayloadOffset}, got ${payloadByteOffset}`,
    );
  }

  const allBytes = new Uint8Array(buffer, baseOffset, byteLength);
  for (let p = headerAndMeta; p < payloadByteOffset; p += 1) {
    if (allBytes[p] !== 0) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `EpisodeBundle alignment padding byte at offset ${p} must be 0x00`,
      );
    }
  }

  const expectedTotalBytes = payloadByteOffset + (totalFrameWords + totalTelemetryWords) * F64_BYTES;
  if (!Number.isSafeInteger(expectedTotalBytes) || byteLength !== expectedTotalBytes) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle byteLength mismatch: expected ${expectedTotalBytes}, got ${byteLength}`,
    );
  }

  const headerMode: EpisodeMode = (flags & EPISODE_BUNDLE_FLAG_DYNAMIC) !== 0 ? 'dynamic' : 'steady_trim';
  const headerSourceKind: EpisodeSourceKind =
    (flags & EPISODE_BUNDLE_FLAG_IMPORTED_FILE) !== 0 ? 'imported-file' : 'live-experiment';

  let metaRaw: unknown;
  try {
    const metaJson = UTF8_DECODER.decode(
      allBytes.subarray(EPISODE_BUNDLE_HEADER_BYTES, headerAndMeta),
    );
    metaRaw = JSON.parse(metaJson);
  } catch (error) {
    throw new ProtocolException('E_BAD_MESSAGE', 'EpisodeBundle metadata UTF-8/JSON decode failed', {
      cause: error,
    });
  }

  const metaRec = assertRecord(metaRaw, 'episodeBundle.meta');
  const episodeEpoch = assertSafeNonNegInt(metaRec.episodeEpoch, 'episodeBundle.meta.episodeEpoch');
  if (metaRec.mode !== headerMode) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle mode mismatch between header (${headerMode}) and metadata (${String(metaRec.mode)})`,
    );
  }
  if (metaRec.sourceKind !== headerSourceKind) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle sourceKind mismatch between header (${headerSourceKind}) and metadata (${String(metaRec.sourceKind)})`,
    );
  }
  if (metaRec.stepHz !== stepHz) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle stepHz mismatch between header (${stepHz}) and metadata (${String(metaRec.stepHz)})`,
    );
  }
  if (metaRec.sampleHz !== EPISODE_BUNDLE_SAMPLE_HZ) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle metadata sampleHz must be ${EPISODE_BUNDLE_SAMPLE_HZ}`,
    );
  }
  if (!Array.isArray(metaRec.tracks) || metaRec.tracks.length !== trackCount) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle track metadata count mismatch: expected ${trackCount}`,
    );
  }

  let cursorWords = 0;
  let sumFrameWords = 0;
  let sumTelemetryWords = 0;
  const seenTrackIds = new Set<string>();
  const tracks: EpisodeTrackDataV2[] = [];

  for (let i = 0; i < trackCount; i += 1) {
    const trackPath = `episodeBundle.meta.tracks[${i}]`;
    const tr = assertRecord(metaRec.tracks[i], trackPath);
    if (typeof tr.id !== 'string' || tr.id.length === 0) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.id: non-empty string required`);
    }
    if (seenTrackIds.has(tr.id)) {
      throw new ProtocolException('E_BAD_MESSAGE', `Duplicate ${trackPath}.id: "${tr.id}"`);
    }
    seenTrackIds.add(tr.id);
    if (typeof tr.label !== 'string') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.label: string required`);
    }
    const sampleCount = assertSafeNonNegInt(
      tr.sampleCount,
      `${trackPath}.sampleCount`,
      EPISODE_BUNDLE_MAX_SAMPLES,
    );
    const terminationKind = assertTerminationKind(tr.terminationKind, `${trackPath}.terminationKind`);
    const settlingTimeS = tr.settlingTimeS === null
      ? null
      : assertFinite(tr.settlingTimeS, `${trackPath}.settlingTimeS`, 0);
    const failureReason = tr.failureReason === null
      ? null
      : (typeof tr.failureReason === 'string'
        ? tr.failureReason
        : (() => {
            throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.failureReason`);
          })());
    if (sampleCount === 0 && failureReason === null) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid ${trackPath}.sampleCount: 0 samples requires non-null failureReason`,
      );
    }
    if (headerMode === 'steady_trim' && failureReason === null && sampleCount !== 1) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid ${trackPath}.sampleCount: steady_trim requires sampleCount === 1`,
      );
    }
    if (headerMode === 'steady_trim' && failureReason === null && terminationKind !== 'steady_point') {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid ${trackPath}.terminationKind: steady_trim requires steady_point`,
      );
    }

    const frameWordOffset = assertSafeNonNegInt(tr.frameWordOffset, `${trackPath}.frameWordOffset`);
    const telemetryWordOffset = assertSafeNonNegInt(
      tr.telemetryWordOffset,
      `${trackPath}.telemetryWordOffset`,
    );
    const frameWordLen = sampleCount * FRAME_PAIR_WORD_COUNT;
    const telemetryWordLen = sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT;

    if (frameWordOffset !== cursorWords) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Non-canonical ${trackPath}.frameWordOffset: expected ${cursorWords}, got ${frameWordOffset}`,
      );
    }
    if (telemetryWordOffset !== cursorWords + frameWordLen) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Non-canonical ${trackPath}.telemetryWordOffset: expected ${cursorWords + frameWordLen}, got ${telemetryWordOffset}`,
      );
    }

    const activeExcitationDurationS = assertFinite(
      tr.activeExcitationDurationS,
      `${trackPath}.activeExcitationDurationS`,
      0,
    );
    const totalDurationS = assertFinite(tr.totalDurationS, `${trackPath}.totalDurationS`, 0);
    const truncatedDistanceM = tr.truncatedDistanceM === undefined || tr.truncatedDistanceM === null
      ? null
      : assertFinite(tr.truncatedDistanceM, `${trackPath}.truncatedDistanceM`, 0);
    const divergedAtSample = tr.divergedAtSample === null
      ? null
      : assertSafeNonNegInt(tr.divergedAtSample, `${trackPath}.divergedAtSample`, sampleCount);
    const geometrySnapshot = assertTrackGeometrySnapshotStruct(
      tr.geometrySnapshot,
      `${trackPath}.geometrySnapshot`,
    );
    const staticFeatures = tr.staticFeatures === null
      ? null
      : (assertRecord(tr.staticFeatures, `${trackPath}.staticFeatures`) as unknown as StaticFeatures);
    const summary = tr.summary === null
      ? null
      : (assertRecord(tr.summary, `${trackPath}.summary`) as unknown as ManeuverSummaryV1);

    const frameByteOffset = baseOffset + payloadByteOffset + frameWordOffset * F64_BYTES;
    const telemetryByteOffset = baseOffset + payloadByteOffset + telemetryWordOffset * F64_BYTES;

    let framesF64: Float64Array;
    let telemetryF64: Float64Array;
    if (IS_LITTLE_ENDIAN) {
      framesF64 = new Float64Array(buffer, frameByteOffset, frameWordLen);
      telemetryF64 = new Float64Array(buffer, telemetryByteOffset, telemetryWordLen);
    } else {
      framesF64 = new Float64Array(frameWordLen);
      const fdv = new DataView(buffer, frameByteOffset, frameWordLen * F64_BYTES);
      for (let w = 0; w < frameWordLen; w += 1) framesF64[w] = fdv.getFloat64(w * F64_BYTES, true);
      telemetryF64 = new Float64Array(telemetryWordLen);
      const tdv = new DataView(buffer, telemetryByteOffset, telemetryWordLen * F64_BYTES);
      for (let w = 0; w < telemetryWordLen; w += 1) telemetryF64[w] = tdv.getFloat64(w * F64_BYTES, true);
    }

    cursorWords += frameWordLen + telemetryWordLen;
    sumFrameWords += frameWordLen;
    sumTelemetryWords += telemetryWordLen;

    tracks.push({
      id: tr.id,
      label: tr.label,
      sampleCount,
      terminationKind,
      settlingTimeS,
      activeExcitationDurationS,
      totalDurationS,
      truncatedDistanceM,
      divergedAtSample,
      failureReason,
      geometrySnapshot,
      staticFeatures,
      summary,
      framesF64,
      telemetryF64,
    });
  }

  if (sumFrameWords !== totalFrameWords || sumTelemetryWords !== totalTelemetryWords) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `EpisodeBundle word count mismatch: header (${totalFrameWords}/${totalTelemetryWords}) vs tracks (${sumFrameWords}/${sumTelemetryWords})`,
    );
  }

  return {
    version: EPISODE_BUNDLE_VERSION,
    episodeEpoch,
    mode: headerMode,
    sourceKind: headerSourceKind,
    stepHz,
    sampleHz: EPISODE_BUNDLE_SAMPLE_HZ,
    frameStride: FRAME_PAIR_WORD_COUNT as 174,
    telemetryStride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
    buffer,
    byteOffset: baseOffset,
    byteLength,
    tracks,
  };
}

export function encodeReplayContainer(
  header: ReplayHeaderV2,
  bundleBuffer: ArrayBuffer,
): ArrayBuffer {
  if (isDetachedBuffer(bundleBuffer)) {
    throw new ProtocolException('E_BUFFER_DETACHED', 'Replay bundleBuffer is detached');
  }
  const bundle = decodeEpisodeBundle(bundleBuffer);
  if (bundle.tracks.length !== 1) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container requires exactly 1 track');
  }
  const track = bundle.tracks[0]!;
  if (
    header.formatMajor !== FS01_REPLAY_FORMAT_MAJOR
    || header.formatMinor !== FS01_REPLAY_FORMAT_MINOR
    || header.contract !== FS01_REPLAY_CONTRACT_ID
  ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Invalid ReplayHeaderV2 format metadata');
  }
  if (
    header.stepHz !== bundle.stepHz
    || header.sampleHz !== bundle.sampleHz
    || header.sampleCount !== track.sampleCount
    || header.terminationKind !== track.terminationKind
    || header.activeExcitationDurationS !== track.activeExcitationDurationS
    || header.totalDurationS !== track.totalDurationS
    || header.settlingTimeS !== track.settlingTimeS
  ) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      'ReplayHeaderV2 metadata does not match embedded FS02 bundle',
    );
  }

  const headerBytes = UTF8_ENCODER.encode(JSON.stringify(header));
  const prefixAndHeader = FS01_REPLAY_HEADER_PREFIX_BYTES + headerBytes.byteLength;
  const payloadByteOffset = alignUp8(prefixAndHeader);
  const totalBytes = payloadByteOffset + bundleBuffer.byteLength;
  const out = new ArrayBuffer(totalBytes);
  const outBytes = new Uint8Array(out);
  outBytes.set(FS01_REPLAY_MAGIC_BYTES, 0);
  const dv = new DataView(out, 0, FS01_REPLAY_HEADER_PREFIX_BYTES);
  dv.setUint32(8, headerBytes.byteLength, true);
  dv.setUint32(12, payloadByteOffset, true);
  outBytes.set(headerBytes, FS01_REPLAY_HEADER_PREFIX_BYTES);
  outBytes.set(new Uint8Array(bundleBuffer), payloadByteOffset);
  return out;
}

export function decodeReplayContainer(input: ArrayBuffer | Uint8Array): DecodedReplayContainerV2 {
  let buffer: ArrayBufferLike;
  let baseOffset: number;
  let byteLength: number;

  if (input instanceof ArrayBuffer) {
    if (isDetachedBuffer(input)) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'Replay container ArrayBuffer is detached');
    }
    buffer = input;
    baseOffset = 0;
    byteLength = input.byteLength;
  } else if (input instanceof Uint8Array) {
    if (isDetachedBuffer(input.buffer)) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'Replay container Uint8Array backing buffer is detached');
    }
    if (input.byteOffset % EPISODE_BUNDLE_ALIGNMENT_BYTES !== 0) {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        'Replay container Uint8Array byteOffset must be 8-byte aligned',
      );
    }
    buffer = input.buffer;
    baseOffset = input.byteOffset;
    byteLength = input.byteLength;
  } else {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container must be ArrayBuffer or Uint8Array');
  }

  if (byteLength < FS01_REPLAY_HEADER_PREFIX_BYTES) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container truncated');
  }

  const allBytes = new Uint8Array(buffer, baseOffset, byteLength);
  for (let i = 0; i < FS01_REPLAY_MAGIC_BYTES.length; i += 1) {
    if (allBytes[i] !== FS01_REPLAY_MAGIC_BYTES[i]) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Invalid replay magic; expected FS01RPL6');
    }
  }

  const dv = new DataView(buffer, baseOffset, FS01_REPLAY_HEADER_PREFIX_BYTES);
  const headerJsonByteLength = dv.getUint32(8, true);
  const payloadByteOffset = dv.getUint32(12, true);
  if (headerJsonByteLength === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay headerJsonByteLength must be > 0');
  }
  const prefixAndHeader = FS01_REPLAY_HEADER_PREFIX_BYTES + headerJsonByteLength;
  const expectedPayloadOffset = alignUp8(prefixAndHeader);
  if (
    prefixAndHeader > byteLength
    || payloadByteOffset !== expectedPayloadOffset
    || payloadByteOffset >= byteLength
  ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Invalid replay payloadByteOffset');
  }

  for (let p = prefixAndHeader; p < payloadByteOffset; p += 1) {
    if (allBytes[p] !== 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header padding bytes must be 0x00');
    }
  }

  let headerRaw: unknown;
  try {
    const headerJson = UTF8_DECODER.decode(
      allBytes.subarray(FS01_REPLAY_HEADER_PREFIX_BYTES, prefixAndHeader),
    );
    headerRaw = JSON.parse(headerJson);
  } catch (error) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header UTF-8/JSON decode failed', {
      cause: error,
    });
  }

  const rec = assertRecord(headerRaw, 'replayHeader', 'E_REPLAY_INCOMPATIBLE');
  if (rec.formatMajor !== FS01_REPLAY_FORMAT_MAJOR || rec.formatMinor !== FS01_REPLAY_FORMAT_MINOR) {
    throw new ProtocolException('E_PROTOCOL_VERSION', 'Unsupported replay format version');
  }
  if (rec.contract !== FS01_REPLAY_CONTRACT_ID) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Incompatible replay contract identifier');
  }
  if (typeof rec.appVersion !== 'string' || rec.appVersion.length === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header appVersion required');
  }
  if (typeof rec.createdAt !== 'string' || rec.createdAt.length === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header createdAt required');
  }
  const stepHz = assertStepHz(rec.stepHz, 'replayHeader.stepHz');
  if (rec.sampleHz !== EPISODE_BUNDLE_SAMPLE_HZ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header sampleHz must be 100');
  }
  assertSafeNonNegInt(rec.seed, 'replayHeader.seed');
  validatePhysicsInput(rec.input, 'replayHeader.input', 'E_REPLAY_INCOMPATIBLE');
  if (typeof rec.inputHash !== 'string' || !/^[0-9a-f]{64}$/.test(rec.inputHash)) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header inputHash must be SHA-256 hex');
  }
  const terminationKind = assertTerminationKind(rec.terminationKind, 'replayHeader.terminationKind');
  const activeExcitationDurationS = assertFinite(
    rec.activeExcitationDurationS,
    'replayHeader.activeExcitationDurationS',
    0,
  );
  const totalDurationS = assertFinite(rec.totalDurationS, 'replayHeader.totalDurationS', 0);
  const settlingTimeS = rec.settlingTimeS === null
    ? null
    : assertFinite(rec.settlingTimeS, 'replayHeader.settlingTimeS', 0);
  const sampleCount = assertSafeNonNegInt(rec.sampleCount, 'replayHeader.sampleCount', EPISODE_BUNDLE_MAX_SAMPLES);
  if (rec.thermalModel !== 'brake-disc-v1') {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Unsupported replay thermalModel');
  }
  for (const nullableRecField of ['initialTrim', 'staticFeatures', 'summary'] as const) {
    if (!Object.prototype.hasOwnProperty.call(rec, nullableRecField)) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', `Replay header missing ${nullableRecField}`);
    }
    const fieldVal = rec[nullableRecField];
    if (fieldVal !== null) {
      assertRecord(fieldVal, `replayHeader.${nullableRecField}`, 'E_REPLAY_INCOMPATIBLE');
    }
  }

  const bundleSlice = new Uint8Array(buffer, baseOffset + payloadByteOffset, byteLength - payloadByteOffset);
  const bundle = decodeEpisodeBundle(bundleSlice);
  if (bundle.tracks.length !== 1) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container must embed a single-track FS02 bundle');
  }
  const track = bundle.tracks[0]!;
  if (
    bundle.stepHz !== stepHz
    || track.sampleCount !== sampleCount
    || track.terminationKind !== terminationKind
    || track.activeExcitationDurationS !== activeExcitationDurationS
    || track.totalDurationS !== totalDurationS
    || track.settlingTimeS !== settlingTimeS
  ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header and embedded FS02 track disagree');
  }

  return {
    header: rec as unknown as ReplayHeaderV2,
    bundle,
  };
}
