import type {
  BackendReady,
  ProtocolError,
  ProtocolErrorCode,
  ReplayExportResult,
  RevisionToken,
  SelfTestReport,
  StaticFeatures,
  SweepAxis,
  SweepCancelAck,
  SweepCellEvent,
  SweepMetric,
  SweepProgressEvent,
  SweepRequest,
  SweepResult,
  TransportInit,
  TrimResult,
} from './backend';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_PROJECTION_MODES,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
} from './camera';
import { DEPARTURE_KINDS, type DepartureDiagnosisV1 } from './departure';
import type {
  EpisodeCancelAck,
  EpisodeCancelRequest,
  EpisodeDecodeReplayRequest,
  EpisodeExportReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveComplete,
  EpisodeSolveRequest,
  ReplayHeaderV2,
  TrackGeometrySnapshot,
} from './episode-bundle';
import {
  EPISODE_BUNDLE_MAX_SAMPLES,
  EPISODE_BUNDLE_MAX_TRACKS,
  EPISODE_TERMINATION_KINDS,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  assertTrackGeometrySnapshotFields,
} from './episode-bundle-constants';
import { PROTOCOL_ERROR_CODES, ProtocolException } from './errors';
import {
  CURVE_SEGMENT_KINDS,
  EXCITATION_DOMAINS,
  EXCITATION_FUNCTIONS_V1_FIELDS,
  MAX_CURVE_KEYFRAMES,
  MAX_SEGMENT_CYCLES,
  MAX_SEGMENT_FREQ,
  WHEEL_DISPATCH_MODES,
  type ExcitationFunctionsV1,
  type PiecewiseCurveV1,
} from './excitation';
import type {
  ConstraintViolationV1,
  FeasibilityEvalRequest,
  FeasibilityReportV1,
  ParameterFeasibilitySliceV1,
} from './feasibility';
import {
  CORE_FRAME_BYTE_LENGTH,
  F64_BYTES,
  FRAME_EXTENSION_BYTE_LENGTH,
  FRAME_PAIR_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V5_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V5_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  type TelemetrySampleStride,
} from './frame-layout';
import {
  ANTI_ALIASING_MODES,
  FPS_CAP_MODES,
  GEOMETRY_TIERS,
  GRAPHICS_PRESET_TIERS,
  GRAPHICS_SETTINGS_FIELDS,
  GRAPHICS_SETTINGS_RANGES,
  GTAO_TIERS,
  SHADOW_RESOLUTIONS,
  type GraphicsSettingsV1,
} from './graphics';
import {
  PROTOCOL_VERSION,
  WORKER_PROTOCOL,
  type TelemetrySamplesPayload,
  type WorkerEnvelope,
  type WorkerInitPayload,
} from './messages';
import {
  DISPLAY_PREFERENCES_FIELDS,
  PLAYBACK_MODES,
  SCENE_OVERLAY_FIELDS,
  isPlaybackRate,
  type DisplayPreferencesV1,
  type PlaybackRate,
  type PlaybackStateV1,
  type SceneOverlaysV1,
} from './playback';
import {
  ACTUATION_MODES,
  AXLE_MECHANISM_SPEC_V1_FIELDS,
  BOUNDARY_CONDITION_V1_FIELDS,
  INBOARD_CARTRIDGE_SPEC_V1_FIELDS,
  LOAD_UNITS,
  MOTION_CLASSIFICATIONS,
  PHYSICS_INPUT_V1_FIELDS,
  SETUP_V1_FIELDS,
  TIRE_COMPOUNDS,
  VEHICLE_SPEC_V1_FIELDS,
  type AxleMechanismSpecV1,
  type BoundaryConditionV1,
  type InboardCartridgeSpecV1,
  type PhysicsInputV1,
  type SetupV1,
  type Vec3Tuple,
  type VehicleSpecV1,
} from './schema';
import { assertSharedFrameBuffer, isSharedArrayBuffer, SHARED_CONTROL, SHARED_FRAME_BYTE_LENGTH } from './shared';
import { resolveSweepAxisValues } from './sweep';

const SHA256 = /^[0-9a-f]{64}$/;
const SWEEP_METRICS = new Set<SweepMetric>([
  'cplvN',
  'minGapMm',
  'minRideHeightMm',
  'bottomMs',
  'liftMs',
  'brakeDistM',
  'peakDecelG',
  'peakLatG',
  'maxLatG',
  'yawDelayMs',
  'steadyUndersteerDeg',
  'settlingTimeS',
]);
const INBOARD_CARTRIDGE_KEYS = new Set<string>(INBOARD_CARTRIDGE_SPEC_V1_FIELDS);
const AXLE_MECHANISM_KEYS = new Set<string>(AXLE_MECHANISM_SPEC_V1_FIELDS);
const VEHICLE_SPEC_KEYS = new Set<string>(VEHICLE_SPEC_V1_FIELDS);
const SETUP_KEYS = new Set<string>(SETUP_V1_FIELDS);
const BOUNDARY_CONDITION_KEYS = new Set<string>(BOUNDARY_CONDITION_V1_FIELDS);
const PHYSICS_INPUT_KEYS = new Set<string>(PHYSICS_INPUT_V1_FIELDS);
const CURVE_KEYFRAME_KEYS = new Set(['x', 'y']);
const CURVE_SEGMENT_KEYS = new Set(['kind', 'amplitude', 'cycles', 'freqStart', 'freqEnd']);
const PIECEWISE_CURVE_KEYS = new Set(['keyframes', 'segments', 'clampOutside']);
const EXCITATION_FUNCTIONS_KEYS = new Set<string>(EXCITATION_FUNCTIONS_V1_FIELDS);
const CORNER_CHANNEL_KEYS = new Set(['dispatchMode', 'corners']);
const AERO_CHANNEL_KEYS = new Set(['clScale', 'copDeltaPct']);
const DRIVER_CHANNEL_KEYS = new Set(['steerDeg', 'throttle', 'brake']);
const DEPARTURE_DIAGNOSIS_KEYS = new Set([
  'kind', 'triggerTimeS', 'triggerDistanceM', 'wheel', 'reason', 'detail',
]);
const GRAPHICS_SETTINGS_KEY_SET = new Set<string>(GRAPHICS_SETTINGS_FIELDS);
const SCENE_OVERLAY_KEY_SET = new Set<string>(SCENE_OVERLAY_FIELDS);
const DISPLAY_PREF_KEY_SET = new Set<string>(DISPLAY_PREFERENCES_FIELDS);

function fail(code: ProtocolErrorCode, path: string, expected: string): never {
  throw new ProtocolException(code, `Invalid ${path}: ${expected}`, { details: { path } });
}

function object(
  value: unknown,
  path: string,
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(code, path, 'object required');
  }
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      fail(code, path, `forbidden key ${key}`);
    }
  }
  return value as Record<string, unknown>;
}

function required(
  record: Record<string, unknown>,
  fields: readonly string[],
  path: string,
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): void {
  for (const key of fields) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) {
      fail(code, path, `missing ${key}`);
    }
  }
}

function finite(
  value: unknown,
  path: string,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(code, path, 'finite number required');
  }
  return value;
}

function finiteInRange(
  value: unknown,
  path: string,
  min: number,
  max: number,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): number {
  const n = finite(value, path, code);
  if (n < min || n > max) {
    fail(code, path, `number in [${min}, ${max}] required`);
  }
  return n;
}

function finiteMin(
  value: unknown,
  path: string,
  min: number,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): number {
  const n = finite(value, path, code);
  if (n < min) {
    fail(code, path, `finite number >= ${min} required`);
  }
  return n;
}

function positiveFinite(
  value: unknown,
  path: string,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): number {
  const n = finite(value, path, code);
  if (n <= 0) {
    fail(code, path, 'strictly positive finite number required');
  }
  return n;
}

function sampleNumber(value: unknown, path: string, allowNaN: boolean): number {
  if (
    typeof value !== 'number'
    || (!Number.isFinite(value) && !(allowNaN && Number.isNaN(value)))
  ) {
    fail('E_BAD_MESSAGE', path, allowNaN ? 'finite number or NaN required' : 'finite number required');
  }
  return value;
}

function integer(
  value: unknown,
  path: string,
  minimum = 0,
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    fail(code, path, `safe integer >= ${minimum} required`);
  }
  return value as number;
}

function boolean(
  value: unknown,
  path: string,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): boolean {
  if (typeof value !== 'boolean') fail(code, path, 'boolean required');
  return value;
}

function string(
  value: unknown,
  path: string,
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): string {
  if (typeof value !== 'string' || value.length === 0) {
    fail(code, path, 'non-empty string required');
  }
  return value;
}

function enumeration<T extends string>(
  value: unknown,
  values: readonly T[],
  path: string,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): T {
  if (typeof value !== 'string' || !values.includes(value as T)) {
    fail(code, path, 'unknown enum');
  }
  return value as T;
}

function hash(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    fail('E_BAD_MESSAGE', path, 'SHA-256 hex required');
  }
  return value;
}

function vec3Tuple(
  value: unknown,
  path: string,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): Vec3Tuple {
  if (!Array.isArray(value) || value.length !== 3) {
    fail(code, path, '3-element numeric tuple required');
  }
  finite(value[0], `${path}[0]`, code);
  finite(value[1], `${path}[1]`, code);
  finite(value[2], `${path}[2]`, code);
  return value as Vec3Tuple;
}

function numbers(value: unknown, path: string, length?: number): number[] {
  if (!Array.isArray(value) || (length !== undefined && value.length !== length)) {
    fail('E_BAD_MESSAGE', path, length === undefined ? 'number array required' : `${length} numbers required`);
  }
  for (const [index, item] of value.entries()) {
    finite(item, `${path}[${index}]`, 'E_BAD_MESSAGE');
  }
  return value as number[];
}

function noUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
}

export function validateInboardCartridgeSpec(
  value: unknown,
  path = 'cartridge',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): InboardCartridgeSpecV1 {
  const record = object(value, path, code);
  noUnknownKeys(record, INBOARD_CARTRIDGE_KEYS, path, code);
  required(record, INBOARD_CARTRIDGE_SPEC_V1_FIELDS, path, code);
  finite(record.boxX, `${path}.boxX`, code);
  finite(record.boxY, `${path}.boxY`, code);
  finiteMin(record.boxZ, `${path}.boxZ`, 0, code);
  enumeration(record.actuationMode, ACTUATION_MODES, `${path}.actuationMode`, code);
  return value as InboardCartridgeSpecV1;
}

export function validateAxleMechanismSpec(
  value: unknown,
  path = 'axleMechanism',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): AxleMechanismSpecV1 {
  const record = object(value, path, code);
  noUnknownKeys(record, AXLE_MECHANISM_KEYS, path, code);
  required(record, AXLE_MECHANISM_SPEC_V1_FIELDS, path, code);
  vec3Tuple(record.lowerFrontInner, `${path}.lowerFrontInner`, code);
  vec3Tuple(record.lowerRearInner, `${path}.lowerRearInner`, code);
  vec3Tuple(record.upperFrontInner, `${path}.upperFrontInner`, code);
  vec3Tuple(record.upperRearInner, `${path}.upperRearInner`, code);
  vec3Tuple(record.tieRodInner, `${path}.tieRodInner`, code);
  positiveFinite(record.lowerFrontLen, `${path}.lowerFrontLen`, code);
  positiveFinite(record.lowerRearLen, `${path}.lowerRearLen`, code);
  positiveFinite(record.upperFrontLen, `${path}.upperFrontLen`, code);
  positiveFinite(record.upperRearLen, `${path}.upperRearLen`, code);
  positiveFinite(record.tieRodLen, `${path}.tieRodLen`, code);
  vec3Tuple(record.lowerBallJoint, `${path}.lowerBallJoint`, code);
  vec3Tuple(record.upperBallJoint, `${path}.upperBallJoint`, code);
  vec3Tuple(record.tieRodBallJoint, `${path}.tieRodBallJoint`, code);
  vec3Tuple(record.rodOuterMount, `${path}.rodOuterMount`, code);
  positiveFinite(record.rodLength, `${path}.rodLength`, code);
  validateInboardCartridgeSpec(record.cartridge, `${path}.cartridge`, code);
  return value as AxleMechanismSpecV1;
}

export function validateVehicleSpec(
  value: unknown,
  path = 'vehicle',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): VehicleSpecV1 {
  const record = object(value, path, code);
  noUnknownKeys(record, VEHICLE_SPEC_KEYS, path, code);
  required(record, VEHICLE_SPEC_V1_FIELDS, path, code);
  positiveFinite(record.dryMass, `${path}.dryMass`, code);
  positiveFinite(record.inertiaScale, `${path}.inertiaScale`, code);
  positiveFinite(record.wheelRadius, `${path}.wheelRadius`, code);
  positiveFinite(record.tireWidthF, `${path}.tireWidthF`, code);
  positiveFinite(record.tireWidthR, `${path}.tireWidthR`, code);
  finiteMin(record.maxDriveTorque, `${path}.maxDriveTorque`, 0, code);
  finiteMin(record.maxBrakeTorque, `${path}.maxBrakeTorque`, 0, code);
  finiteMin(record.aeroRefClA, `${path}.aeroRefClA`, 0, code);
  finiteMin(record.aeroRefCdA, `${path}.aeroRefCdA`, 0, code);
  validateAxleMechanismSpec(record.frontSuspension, `${path}.frontSuspension`, code);
  validateAxleMechanismSpec(record.rearSuspension, `${path}.rearSuspension`, code);
  return value as VehicleSpecV1;
}

export function validateSetup(
  value: unknown,
  path = 'setup',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): SetupV1 {
  const record = object(value, path, code);
  noUnknownKeys(record, SETUP_KEYS, path, code);
  required(record, SETUP_V1_FIELDS, path, code);
  finiteMin(record.fuelMass, `${path}.fuelMass`, 0, code);
  finite(record.frontWeightPct, `${path}.frontWeightPct`, code);
  finite(record.cgHeight, `${path}.cgHeight`, code);
  finite(record.cgLateral, `${path}.cgLateral`, code);
  finiteMin(record.torsionRateF, `${path}.torsionRateF`, 0, code);
  finiteMin(record.torsionRateR, `${path}.torsionRateR`, 0, code);
  finiteMin(record.damperRateF, `${path}.damperRateF`, 0, code);
  finiteMin(record.damperRateR, `${path}.damperRateR`, 0, code);
  finiteMin(record.arbRateF, `${path}.arbRateF`, 0, code);
  finiteMin(record.arbRateR, `${path}.arbRateR`, 0, code);
  finiteMin(record.bumpStopGapF, `${path}.bumpStopGapF`, 0, code);
  finiteMin(record.bumpStopGapR, `${path}.bumpStopGapR`, 0, code);
  finite(record.rodLengthDeltaMmF, `${path}.rodLengthDeltaMmF`, code);
  finite(record.rodLengthDeltaMmR, `${path}.rodLengthDeltaMmR`, code);
  finite(record.tieRodDeltaMmF, `${path}.tieRodDeltaMmF`, code);
  finite(record.tieRodDeltaMmR, `${path}.tieRodDeltaMmR`, code);
  finite(record.camberShimDegF, `${path}.camberShimDegF`, code);
  finite(record.camberShimDegR, `${path}.camberShimDegR`, code);
  enumeration(record.tireCompound, TIRE_COMPOUNDS, `${path}.tireCompound`, code);
  finite(record.brakeBias, `${path}.brakeBias`, code);
  finite(record.aeroLevel, `${path}.aeroLevel`, code);
  finite(record.aeroBalance, `${path}.aeroBalance`, code);
  return value as SetupV1;
}

export function validateBoundaryCondition(
  value: unknown,
  path = 'boundary',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): BoundaryConditionV1 {
  const record = object(value, path, code);
  noUnknownKeys(record, BOUNDARY_CONDITION_KEYS, path, code);
  required(record, BOUNDARY_CONDITION_V1_FIELDS, path, code);
  finiteMin(record.speedKph, `${path}.speedKph`, 0, code);
  finite(record.targetLatG, `${path}.targetLatG`, code);
  finite(record.slopeDeg, `${path}.slopeDeg`, code);
  finite(record.bankDeg, `${path}.bankDeg`, code);
  finiteMin(record.surfaceGrip, `${path}.surfaceGrip`, 0, code);
  boolean(record.speedHold, `${path}.speedHold`, code);
  return value as BoundaryConditionV1;
}

export function validatePiecewiseCurve(
  value: unknown,
  path = 'curve',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): PiecewiseCurveV1 {
  const record = object(value, path, code);
  for (const key of Object.keys(record)) {
    if (!PIECEWISE_CURVE_KEYS.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(record, ['keyframes', 'segments'], path, code);
  if (record.clampOutside !== undefined) {
    boolean(record.clampOutside, `${path}.clampOutside`, code);
  }
  if (!Array.isArray(record.keyframes) || record.keyframes.length < 2 || record.keyframes.length > MAX_CURVE_KEYFRAMES) {
    fail(code, `${path}.keyframes`, `array of [2, ${MAX_CURVE_KEYFRAMES}] keyframes required`);
  }
  let prevX = Number.NEGATIVE_INFINITY;
  for (const [index, kfVal] of record.keyframes.entries()) {
    const kfPath = `${path}.keyframes[${index}]`;
    const kf = object(kfVal, kfPath, code);
    noUnknownKeys(kf, CURVE_KEYFRAME_KEYS, kfPath, code);
    required(kf, ['x', 'y'], kfPath, code);
    const x = finite(kf.x, `${kfPath}.x`, code);
    if (x <= prevX) {
      fail(code, `${kfPath}.x`, 'strictly increasing coordinates required');
    }
    prevX = x;
    finite(kf.y, `${kfPath}.y`, code);
  }
  if (!Array.isArray(record.segments) || record.segments.length !== record.keyframes.length - 1) {
    fail(code, `${path}.segments`, `${record.keyframes.length - 1} segments required`);
  }
  for (const [index, segVal] of record.segments.entries()) {
    const seg = object(segVal, `${path}.segments[${index}]`, code);
    for (const key of Object.keys(seg)) {
      if (!CURVE_SEGMENT_KEYS.has(key)) {
        fail(code, `${path}.segments[${index}].${key}`, 'unknown field');
      }
    }
    required(seg, ['kind'], `${path}.segments[${index}]`, code);
    enumeration(seg.kind, CURVE_SEGMENT_KINDS, `${path}.segments[${index}].kind`, code);
    if (seg.amplitude !== undefined) {
      finite(seg.amplitude, `${path}.segments[${index}].amplitude`, code);
    }
    if (seg.cycles !== undefined) {
      const c = positiveFinite(seg.cycles, `${path}.segments[${index}].cycles`, code);
      if (c > MAX_SEGMENT_CYCLES) {
        fail(code, `${path}.segments[${index}].cycles`, `number in (0, ${MAX_SEGMENT_CYCLES}] required`);
      }
    }
    if (seg.freqStart !== undefined) {
      finiteInRange(seg.freqStart, `${path}.segments[${index}].freqStart`, 0, MAX_SEGMENT_FREQ, code);
    }
    if (seg.freqEnd !== undefined) {
      finiteInRange(seg.freqEnd, `${path}.segments[${index}].freqEnd`, 0, MAX_SEGMENT_FREQ, code);
    }
  }
  return value as PiecewiseCurveV1;
}

function validateCornerCurveChannel(
  value: unknown,
  path: string,
  code: ProtocolErrorCode,
): void {
  const channel = object(value, path, code);
  for (const key of Object.keys(channel)) {
    if (!CORNER_CHANNEL_KEYS.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(channel, ['corners'], path, code);
  if (channel.dispatchMode !== undefined) {
    enumeration(channel.dispatchMode, WHEEL_DISPATCH_MODES, `${path}.dispatchMode`, code);
  }
  if (!Array.isArray(channel.corners) || channel.corners.length !== 4) {
    fail(code, `${path}.corners`, 'exact 4-corner tuple [FL, FR, RL, RR] required');
  }
  for (const [index, corner] of channel.corners.entries()) {
    if (corner !== null) {
      validatePiecewiseCurve(corner, `${path}.corners[${index}]`, code);
    }
  }
}

export function validateExcitationFunctions(
  value: unknown,
  path = 'excitation',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): ExcitationFunctionsV1 {
  const record = object(value, path, code);
  for (const key of Object.keys(record)) {
    if (!EXCITATION_FUNCTIONS_KEYS.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(record, EXCITATION_FUNCTIONS_V1_FIELDS, path, code);
  enumeration(record.domain, EXCITATION_DOMAINS, `${path}.domain`, code);
  positiveFinite(record.span, `${path}.span`, code);

  if (record.road !== null) {
    validateCornerCurveChannel(record.road, `${path}.road`, code);
  }
  if (record.grip !== null) {
    validateCornerCurveChannel(record.grip, `${path}.grip`, code);
  }
  if (record.aero !== null) {
    const aero = object(record.aero, `${path}.aero`, code);
    for (const key of Object.keys(aero)) {
      if (!AERO_CHANNEL_KEYS.has(key)) fail(code, `${path}.aero.${key}`, 'unknown field');
    }
    required(aero, ['clScale', 'copDeltaPct'], `${path}.aero`, code);
    if (aero.clScale !== null) {
      validatePiecewiseCurve(aero.clScale, `${path}.aero.clScale`, code);
    }
    if (aero.copDeltaPct !== null) {
      validatePiecewiseCurve(aero.copDeltaPct, `${path}.aero.copDeltaPct`, code);
    }
  }
  if (record.driver !== null) {
    const driver = object(record.driver, `${path}.driver`, code);
    for (const key of Object.keys(driver)) {
      if (!DRIVER_CHANNEL_KEYS.has(key)) fail(code, `${path}.driver.${key}`, 'unknown field');
    }
    required(driver, ['steerDeg', 'throttle', 'brake'], `${path}.driver`, code);
    if (driver.steerDeg !== null) {
      validatePiecewiseCurve(driver.steerDeg, `${path}.driver.steerDeg`, code);
    }
    if (driver.throttle !== null) {
      validatePiecewiseCurve(driver.throttle, `${path}.driver.throttle`, code);
    }
    if (driver.brake !== null) {
      validatePiecewiseCurve(driver.brake, `${path}.driver.brake`, code);
    }
  }
  return value as ExcitationFunctionsV1;
}

export function validatePhysicsInput(
  value: unknown,
  path = 'input',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): PhysicsInputV1 {
  const record = object(value, path, code);
  noUnknownKeys(record, PHYSICS_INPUT_KEYS, path, code);
  required(record, PHYSICS_INPUT_V1_FIELDS, path, code);
  validateVehicleSpec(record.vehicle, `${path}.vehicle`, code);
  validateSetup(record.setup, `${path}.setup`, code);
  validateBoundaryCondition(record.boundary, `${path}.boundary`, code);
  if (record.excitation !== null) {
    validateExcitationFunctions(record.excitation, `${path}.excitation`, code);
  }
  return value as PhysicsInputV1;
}

export function validateConstraintViolation(
  value: unknown,
  path = 'violation',
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): ConstraintViolationV1 {
  const record = object(value, path, code);
  required(record, ['id', 'margin', 'unit', 'message', 'involvedPaths'], path, code);
  string(record.id, `${path}.id`, code);
  finite(record.margin, `${path}.margin`, code);
  if (typeof record.unit !== 'string') fail(code, `${path}.unit`, 'string required');
  if (typeof record.message !== 'string') fail(code, `${path}.message`, 'string required');
  if (!Array.isArray(record.involvedPaths)) {
    fail(code, `${path}.involvedPaths`, 'string array required');
  }
  for (const [index, p] of record.involvedPaths.entries()) {
    string(p, `${path}.involvedPaths[${index}]`, code);
  }
  return value as ConstraintViolationV1;
}

export function validateParameterFeasibilitySlice(
  value: unknown,
  path = 'slice',
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): ParameterFeasibilitySliceV1 {
  const record = object(value, path, code);
  required(record, ['path', 'intervals', 'bestApproachValue', 'minViolationMargin'], path, code);
  string(record.path, `${path}.path`, code);
  if (!Array.isArray(record.intervals)) {
    fail(code, `${path}.intervals`, 'array of [lo, hi] intervals required');
  }
  let prevHi = Number.NEGATIVE_INFINITY;
  for (const [index, entry] of record.intervals.entries()) {
    if (!Array.isArray(entry) || entry.length !== 2) {
      fail(code, `${path}.intervals[${index}]`, '[lo, hi] pair required');
    }
    const lo = finite(entry[0], `${path}.intervals[${index}][0]`, code);
    const hi = finite(entry[1], `${path}.intervals[${index}][1]`, code);
    if (lo > hi) {
      fail(code, `${path}.intervals[${index}]`, 'interval lower bound must be <= upper bound');
    }
    if (lo < prevHi) {
      fail(code, `${path}.intervals[${index}]`, 'intervals must be sorted and non-overlapping');
    }
    prevHi = hi;
  }
  finite(record.bestApproachValue, `${path}.bestApproachValue`, code);
  finite(record.minViolationMargin, `${path}.minViolationMargin`, code);
  return value as ParameterFeasibilitySliceV1;
}

export function validateFeasibilityReport(
  value: unknown,
  path = 'feasibilityReport',
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): FeasibilityReportV1 {
  const record = object(value, path, code);
  required(record, ['feasible', 'violations', 'slices'], path, code);
  const feasible = boolean(record.feasible, `${path}.feasible`, code);
  if (!Array.isArray(record.violations)) {
    fail(code, `${path}.violations`, 'array required');
  }
  for (const [index, item] of record.violations.entries()) {
    validateConstraintViolation(item, `${path}.violations[${index}]`, code);
  }
  if (feasible && record.violations.length > 0) {
    fail(code, `${path}.violations`, 'feasible report must have zero violations');
  }
  if (!feasible && record.violations.length === 0) {
    fail(code, `${path}.violations`, 'infeasible report requires at least one violation');
  }
  if (!Array.isArray(record.slices)) {
    fail(code, `${path}.slices`, 'array required');
  }
  for (const [index, item] of record.slices.entries()) {
    validateParameterFeasibilitySlice(item, `${path}.slices[${index}]`, code);
  }
  return value as FeasibilityReportV1;
}

export function validateFeasibilityEvalRequest(
  value: unknown,
  path = 'feasibilityEvalRequest',
): FeasibilityEvalRequest {
  const record = object(value, path, 'E_BAD_CONFIG');
  required(record, ['input', 'parameterRanges'], path, 'E_BAD_CONFIG');
  validatePhysicsInput(record.input, `${path}.input`, 'E_BAD_CONFIG');
  if (!Array.isArray(record.parameterRanges)) {
    fail('E_BAD_CONFIG', `${path}.parameterRanges`, 'array required');
  }
  for (const [index, entry] of record.parameterRanges.entries()) {
    const rPath = `${path}.parameterRanges[${index}]`;
    const r = object(entry, rPath, 'E_BAD_CONFIG');
    required(r, ['path', 'min', 'max'], rPath, 'E_BAD_CONFIG');
    string(r.path, `${rPath}.path`, 'E_BAD_CONFIG');
    const min = finite(r.min, `${rPath}.min`, 'E_BAD_CONFIG');
    const max = finite(r.max, `${rPath}.max`, 'E_BAD_CONFIG');
    if (min > max) fail('E_BAD_CONFIG', rPath, 'min must be <= max');
  }
  return value as FeasibilityEvalRequest;
}

export function validateCameraAnchorId(
  value: unknown,
  path = 'cameraAnchorId',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): CameraAnchorId {
  return enumeration(value, CAMERA_ANCHOR_IDS, path, code);
}

export function validateCameraPose(
  value: unknown,
  path = 'cameraPose',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): CameraPoseV1 {
  const record = object(value, path, code);
  required(record, ['theta', 'phi', 'zoom', 'target', 'projection'], path, code);
  finite(record.theta, `${path}.theta`, code);
  const phi = finite(record.phi, `${path}.phi`, code);
  if (phi <= 0 || phi >= Math.PI) {
    fail(code, `${path}.phi`, 'polar angle strictly within (0, pi) required');
  }
  positiveFinite(record.zoom, `${path}.zoom`, code);
  vec3Tuple(record.target, `${path}.target`, code);
  enumeration(record.projection, CAMERA_PROJECTION_MODES, `${path}.projection`, code);
  return value as CameraPoseV1;
}

export function validateCameraPoseSnapshot(
  value: unknown,
  path = 'cameraPoseSnapshot',
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): CameraPoseSnapshotV1 {
  const record = object(value, path, code);
  required(record, ['current', 'goal', 'position', 'transitioning', 'dragging', 'poseRevision'], path, code);
  validateCameraPose(record.current, `${path}.current`, code);
  validateCameraPose(record.goal, `${path}.goal`, code);
  vec3Tuple(record.position, `${path}.position`, code);
  boolean(record.transitioning, `${path}.transitioning`, code);
  boolean(record.dragging, `${path}.dragging`, code);
  integer(record.poseRevision, `${path}.poseRevision`, 0, code);
  return value as CameraPoseSnapshotV1;
}

export function validatePlaybackRate(
  value: unknown,
  path = 'playbackRate',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): PlaybackRate {
  if (!isPlaybackRate(value)) {
    fail(code, path, 'one of 0.1, 0.25, 0.5, 1, 2 required');
  }
  return value;
}

export function validatePlaybackState(
  value: unknown,
  path = 'playbackState',
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): PlaybackStateV1 {
  const record = object(value, path, code);
  required(
    record,
    [
      'mode',
      'cursorTimeS',
      'cursorSampleIndex',
      'durationS',
      'activeExcitationDurationS',
      'loop',
      'rate',
      'focusTrackId',
      'suspended',
    ],
    path,
    code,
  );
  enumeration(record.mode, PLAYBACK_MODES, `${path}.mode`, code);
  finiteMin(record.cursorTimeS, `${path}.cursorTimeS`, 0, code);
  integer(record.cursorSampleIndex, `${path}.cursorSampleIndex`, 0, code);
  finiteMin(record.durationS, `${path}.durationS`, 0, code);
  finiteMin(record.activeExcitationDurationS, `${path}.activeExcitationDurationS`, 0, code);
  boolean(record.loop, `${path}.loop`, code);
  validatePlaybackRate(record.rate, `${path}.rate`, code);
  if (record.focusTrackId !== null) {
    string(record.focusTrackId, `${path}.focusTrackId`, code);
  }
  boolean(record.suspended, `${path}.suspended`, code);
  return value as PlaybackStateV1;
}

export function validateSceneOverlays(
  value: unknown,
  path = 'sceneOverlays',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): SceneOverlaysV1 {
  const record = object(value, path, code);
  for (const key of Object.keys(record)) {
    if (!SCENE_OVERLAY_KEY_SET.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(record, SCENE_OVERLAY_FIELDS, path, code);
  for (const key of SCENE_OVERLAY_FIELDS) {
    boolean(record[key], `${path}.${key}`, code);
  }
  return value as SceneOverlaysV1;
}

export function validateDisplayPreferences(
  value: unknown,
  path = 'displayPreferences',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): DisplayPreferencesV1 {
  const record = object(value, path, code);
  for (const key of Object.keys(record)) {
    if (!DISPLAY_PREF_KEY_SET.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(record, DISPLAY_PREFERENCES_FIELDS, path, code);
  boolean(record.showBrakeGlow, `${path}.showBrakeGlow`, code);
  boolean(record.showSparks, `${path}.showSparks`, code);
  boolean(record.showTireMarks, `${path}.showTireMarks`, code);
  enumeration(record.units, LOAD_UNITS, `${path}.units`, code);
  validateGraphicsSettings(record.graphics, `${path}.graphics`, code);
  return value as DisplayPreferencesV1;
}

export function validateDepartureDiagnosis(
  value: unknown,
  path = 'departure',
  code: ProtocolErrorCode = 'E_BAD_MESSAGE',
): DepartureDiagnosisV1 {
  const record = object(value, path, code);
  for (const key of Object.keys(record)) {
    if (!DEPARTURE_DIAGNOSIS_KEYS.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(record, ['kind', 'triggerTimeS', 'triggerDistanceM', 'wheel', 'reason', 'detail'], path, code);
  const kind = enumeration(record.kind, DEPARTURE_KINDS, `${path}.kind`, code);
  if (record.triggerTimeS !== null) {
    finiteMin(record.triggerTimeS, `${path}.triggerTimeS`, 0, code);
  }
  if (record.triggerDistanceM !== null) {
    finite(record.triggerDistanceM, `${path}.triggerDistanceM`, code);
  }
  if (record.wheel !== null) {
    enumeration(record.wheel, ['FL', 'FR', 'RL', 'RR'], `${path}.wheel`, code);
  }
  if (typeof record.reason !== 'string') fail(code, `${path}.reason`, 'string required');
  if (kind !== 'none' && record.reason.length === 0) {
    fail(code, `${path}.reason`, 'non-empty reason required when departure kind !== none');
  }
  if (record.detail !== null && typeof record.detail !== 'string') {
    fail(code, `${path}.detail`, 'string or null required');
  }
  return value as DepartureDiagnosisV1;
}

export function validateGraphicsSettings(
  value: unknown,
  path = 'graphics',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): GraphicsSettingsV1 {
  const record = object(value, path, code);
  for (const key of Object.keys(record)) {
    if (!GRAPHICS_SETTINGS_KEY_SET.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(record, GRAPHICS_SETTINGS_FIELDS, path, code);
  enumeration(record.preset, GRAPHICS_PRESET_TIERS, `${path}.preset`, code);
  finiteInRange(
    record.renderScalePct,
    `${path}.renderScalePct`,
    GRAPHICS_SETTINGS_RANGES.renderScalePct[0],
    GRAPHICS_SETTINGS_RANGES.renderScalePct[1],
    code,
  );
  enumeration(record.antiAliasing, ANTI_ALIASING_MODES, `${path}.antiAliasing`, code);
  enumeration(record.geometryTier, GEOMETRY_TIERS, `${path}.geometryTier`, code);
  if (
    typeof record.shadowResolution !== 'number'
    || !(SHADOW_RESOLUTIONS as readonly number[]).includes(record.shadowResolution)
  ) {
    fail(code, `${path}.shadowResolution`, 'one of 1024, 2048, 4096, 8192 required');
  }
  enumeration(record.gtaoTier, GTAO_TIERS, `${path}.gtaoTier`, code);
  finiteInRange(
    record.bloomIntensity,
    `${path}.bloomIntensity`,
    GRAPHICS_SETTINGS_RANGES.bloomIntensity[0],
    GRAPHICS_SETTINGS_RANGES.bloomIntensity[1],
    code,
  );
  enumeration(record.fpsCap, FPS_CAP_MODES, `${path}.fpsCap`, code);
  return value as GraphicsSettingsV1;
}

export function validateRevisionToken(value: unknown, path = 'revisions'): RevisionToken {
  const record = object(value, path);
  required(record, ['geometryRevision', 'setupRevision'], path);
  integer(record.geometryRevision, `${path}.geometryRevision`);
  integer(record.setupRevision, `${path}.setupRevision`);
  return value as RevisionToken;
}

export function validateTransportInit(value: unknown, expectedEpoch?: number): TransportInit {
  const record = object(value, 'transport');
  if (record.mode === 'shared') {
    const buffer = assertSharedFrameBuffer(record.buffer);
    const epoch = Atomics.load(new BigInt64Array(buffer, 0, 8), SHARED_CONTROL.EPOCH);
    if (expectedEpoch !== undefined && epoch !== BigInt(expectedEpoch)) {
      fail('E_BAD_MESSAGE', 'transport.buffer', 'epoch mismatch');
    }
    return value as TransportInit;
  }
  if (record.mode === 'transferable') {
    if (!Array.isArray(record.core) || record.core.length !== 2) {
      fail('E_BAD_MESSAGE', 'transport.core', 'two ArrayBuffers required');
    }
    if (!Array.isArray(record.extension) || record.extension.length !== 2) {
      fail('E_BAD_MESSAGE', 'transport.extension', 'two ArrayBuffers required');
    }
    for (const [index, buffer] of record.core.entries()) {
      if (!(buffer instanceof ArrayBuffer)) fail('E_BAD_MESSAGE', `transport.core[${index}]`, 'ArrayBuffer required');
      if (buffer.byteLength !== CORE_FRAME_BYTE_LENGTH) {
        fail('E_BUFFER_DETACHED', `transport.core[${index}]`, `${CORE_FRAME_BYTE_LENGTH} bytes required`);
      }
    }
    for (const [index, buffer] of record.extension.entries()) {
      if (!(buffer instanceof ArrayBuffer)) {
        fail('E_BAD_MESSAGE', `transport.extension[${index}]`, 'ArrayBuffer required');
      }
      if (buffer.byteLength !== FRAME_EXTENSION_BYTE_LENGTH) {
        fail('E_BUFFER_DETACHED', `transport.extension[${index}]`, `${FRAME_EXTENSION_BYTE_LENGTH} bytes required`);
      }
    }
    if (record.core[0] === record.core[1] || record.extension[0] === record.extension[1]) {
      fail('E_BAD_MESSAGE', 'transport', 'distinct buffer pairs required');
    }
    return value as TransportInit;
  }
  fail('E_BAD_MESSAGE', 'transport.mode', 'shared or transferable required');
}

export function validatePhysicsInit(value: unknown): WorkerInitPayload {
  const record = object(value, 'init');
  required(record, ['protocolVersion', 'sessionId', 'epoch', 'stepHz', 'seed'], 'init');
  if (record.protocolVersion !== PROTOCOL_VERSION) {
    fail('E_PROTOCOL_VERSION', 'init.protocolVersion', `${PROTOCOL_VERSION} required`);
  }
  string(record.sessionId, 'init.sessionId');
  const epoch = integer(record.epoch, 'init.epoch', 1);
  if (record.stepHz !== 500 && record.stepHz !== 1000 && record.stepHz !== 2000) {
    fail('E_BAD_CONFIG', 'init.stepHz', '500, 1000, or 2000 required');
  }
  integer(record.seed, 'init.seed', 0, 'E_BAD_CONFIG');
  if (record.transport !== undefined) {
    validateTransportInit(record.transport, epoch);
  }
  return value as WorkerInitPayload;
}

export function validateWorkerEnvelope(value: unknown): WorkerEnvelope {
  const record = object(value, 'message');
  required(record, ['protocol', 'sessionId', 'seq', 'requestId', 'epoch'], 'message');
  if (record.protocol !== WORKER_PROTOCOL) {
    fail('E_PROTOCOL_VERSION', 'message.protocol', `${WORKER_PROTOCOL} required`);
  }
  string(record.sessionId, 'message.sessionId');
  integer(record.seq, 'message.seq', 1);
  if (record.requestId !== null) string(record.requestId, 'message.requestId');
  integer(record.epoch, 'message.epoch', 1);
  return value as WorkerEnvelope;
}

export function validateBackendReady(
  value: unknown,
  expected?: { sessionId?: string; epoch?: number },
): BackendReady {
  const record = object(value, 'ready');
  required(record, ['protocolVersion', 'sessionId', 'epoch', 'backend', 'capabilities'], 'ready');
  if (record.protocolVersion !== PROTOCOL_VERSION) {
    fail('E_PROTOCOL_VERSION', 'ready.protocolVersion', `${PROTOCOL_VERSION} required`);
  }
  const sessionId = string(record.sessionId, 'ready.sessionId');
  const epoch = integer(record.epoch, 'ready.epoch', 1);
  if (expected?.sessionId !== undefined && sessionId !== expected.sessionId) {
    fail('E_BAD_MESSAGE', 'ready.sessionId', 'session mismatch');
  }
  if (expected?.epoch !== undefined && epoch !== expected.epoch) {
    fail('E_BAD_MESSAGE', 'ready.epoch', 'epoch mismatch');
  }
  enumeration(record.backend, ['wasm-worker', 'tauri-hybrid'], 'ready.backend', 'E_BAD_MESSAGE');
  const cap = object(record.capabilities, 'ready.capabilities');
  required(
    cap,
    ['sharedTransport', 'transferableTransport', 'nativeSweep', 'workerPoolSweep', 'maxSweepWorkers'],
    'ready.capabilities',
  );
  for (const key of ['sharedTransport', 'transferableTransport', 'nativeSweep', 'workerPoolSweep']) {
    boolean(cap[key], `ready.capabilities.${key}`, 'E_BAD_MESSAGE');
  }
  integer(cap.maxSweepWorkers, 'ready.capabilities.maxSweepWorkers', 0);
  return value as BackendReady;
}

export function validateStaticFeatures(value: unknown, path = 'staticFeatures'): StaticFeatures {
  const record = object(value, path);
  required(
    record,
    [
      'frontWeightPct',
      'frontRollStiffnessPct',
      'aeroBalancePct',
      'aeroLevel',
      'aeroClA',
      'aeroCdA',
      'downforceAt300N',
      'dragAt300N',
      'frequencies',
      'heaveDampingRatio',
      'dampingRatio',
      'wheelRateNPerMm',
      'motionRatio',
      'rideHeightStaticMm',
      'bumpStopGapMm',
      'staticCamberDeg',
      'staticToeDeg',
      'levelLoads',
      'suspKinematicsSweep',
    ],
    path,
  );
  for (const key of [
    'frontWeightPct',
    'frontRollStiffnessPct',
    'aeroBalancePct',
    'aeroLevel',
    'aeroClA',
    'aeroCdA',
    'downforceAt300N',
    'dragAt300N',
    'heaveDampingRatio',
  ]) {
    finite(record[key], `${path}.${key}`, 'E_BAD_MESSAGE');
  }
  const freq = object(record.frequencies, `${path}.frequencies`);
  for (const key of ['heave', 'roll', 'pitch']) {
    finite(freq[key], `${path}.frequencies.${key}`, 'E_BAD_MESSAGE');
  }
  for (const pairKey of [
    'dampingRatio',
    'wheelRateNPerMm',
    'motionRatio',
    'rideHeightStaticMm',
    'bumpStopGapMm',
    'staticCamberDeg',
    'staticToeDeg',
  ]) {
    const pair = object(record[pairKey], `${path}.${pairKey}`);
    finite(pair.front, `${path}.${pairKey}.front`, 'E_BAD_MESSAGE');
    finite(pair.rear, `${path}.${pairKey}.rear`, 'E_BAD_MESSAGE');
  }
  numbers(record.levelLoads, `${path}.levelLoads`, 4);
  const sweep = object(record.suspKinematicsSweep, `${path}.suspKinematicsSweep`);
  for (const axle of ['front', 'rear']) {
    if (!Array.isArray(sweep[axle]) || (sweep[axle] as unknown[]).length === 0) {
      fail('E_BAD_MESSAGE', `${path}.suspKinematicsSweep.${axle}`, 'non-empty kinematics point array required');
    }
    for (const [idx, pointVal] of (sweep[axle] as unknown[]).entries()) {
      const pointPath = `${path}.suspKinematicsSweep.${axle}[${idx}]`;
      const point = object(pointVal, pointPath);
      required(point, ['bumpMm', 'motionRatio', 'camberDeltaDeg', 'bumpSteerDeg', 'ok'], pointPath);
      finite(point.bumpMm, `${pointPath}.bumpMm`, 'E_BAD_MESSAGE');
      if (point.motionRatio !== null) finite(point.motionRatio, `${pointPath}.motionRatio`, 'E_BAD_MESSAGE');
      finite(point.camberDeltaDeg, `${pointPath}.camberDeltaDeg`, 'E_BAD_MESSAGE');
      finite(point.bumpSteerDeg, `${pointPath}.bumpSteerDeg`, 'E_BAD_MESSAGE');
      boolean(point.ok, `${pointPath}.ok`, 'E_BAD_MESSAGE');
    }
  }
  return value as StaticFeatures;
}

export function validateTrimResult(value: unknown, path = 'trim'): TrimResult {
  const record = object(value, path);
  required(
    record,
    [
      'classification',
      'feasible',
      'reason',
      'limitAxle',
      'limitLabel',
      'speedKph',
      'targetLatG',
      'achievedLatG',
      'maxLatG',
      'cornerRadiusM',
      'u0',
      'x0',
      'aero',
      'rideHeightMm',
      'bottomed',
      'residual',
      'iterations',
    ],
    path,
  );
  enumeration(record.classification, MOTION_CLASSIFICATIONS, `${path}.classification`, 'E_BAD_MESSAGE');
  boolean(record.feasible, `${path}.feasible`, 'E_BAD_MESSAGE');
  if (record.reason !== null) {
    enumeration(
      record.reason,
      ['power', 'traction', 'grip', 'steer', 'lift', 'speed', 'unsupported', 'residual'],
      `${path}.reason`,
      'E_BAD_MESSAGE',
    );
  }
  if (record.limitAxle !== null) {
    enumeration(record.limitAxle, ['front', 'rear'], `${path}.limitAxle`, 'E_BAD_MESSAGE');
  }
  if (typeof record.limitLabel !== 'string') fail('E_BAD_MESSAGE', `${path}.limitLabel`, 'string required');
  for (const key of ['speedKph', 'targetLatG', 'achievedLatG', 'maxLatG', 'cornerRadiusM', 'residual']) {
    finite(record[key], `${path}.${key}`, 'E_BAD_MESSAGE');
  }
  boolean(record.bottomed, `${path}.bottomed`, 'E_BAD_MESSAGE');
  integer(record.iterations, `${path}.iterations`, 0);
  const u0 = object(record.u0, `${path}.u0`);
  for (const key of ['steerDeg', 'throttle', 'brake', 'rackShift']) {
    finite(u0[key], `${path}.u0.${key}`, 'E_BAD_MESSAGE');
  }
  const x0 = object(record.x0, `${path}.x0`);
  for (const key of ['heave', 'pitch', 'roll', 'betaRad', 'betaDeg', 'yawRate']) {
    finite(x0[key], `${path}.x0.${key}`, 'E_BAD_MESSAGE');
  }
  numbers(x0.wheelOmega, `${path}.x0.wheelOmega`, 4);
  numbers(x0.kappa, `${path}.x0.kappa`, 4);
  numbers(x0.sigmaY, `${path}.x0.sigmaY`, 4);
  const aero = object(record.aero, `${path}.aero`);
  for (const key of ['downforceN', 'dragN', 'downforceFrontEqN', 'downforceRearEqN', 'xCoP']) {
    finite(aero[key], `${path}.aero.${key}`, 'E_BAD_MESSAGE');
  }
  const rh = object(record.rideHeightMm, `${path}.rideHeightMm`);
  finite(rh.front, `${path}.rideHeightMm.front`, 'E_BAD_MESSAGE');
  finite(rh.rear, `${path}.rideHeightMm.rear`, 'E_BAD_MESSAGE');
  return value as TrimResult;
}

export function validateProtocolError(value: unknown): ProtocolError {
  const record = object(value, 'error');
  required(record, ['code', 'sessionId', 'requestId', 'fatal', 'message', 'details'], 'error');
  enumeration(record.code, PROTOCOL_ERROR_CODES, 'error.code', 'E_BAD_MESSAGE');
  if (record.sessionId !== null) string(record.sessionId, 'error.sessionId');
  if (record.requestId !== null) string(record.requestId, 'error.requestId');
  boolean(record.fatal, 'error.fatal', 'E_BAD_MESSAGE');
  string(record.message, 'error.message');
  if (record.details !== null) object(record.details, 'error.details');
  return value as ProtocolError;
}

export function validateReplayExportResult(value: unknown): ReplayExportResult {
  const record = object(value, 'replayExportResult');
  required(
    record,
    ['format', 'compression', 'mimeType', 'suggestedFileName', 'byteLength', 'sampleCount', 'inputHash', 'data'],
    'replayExportResult',
  );
  const format = enumeration(record.format, ['fs01replay', 'csv'], 'replayExportResult.format', 'E_BAD_MESSAGE');
  const compression = enumeration(
    record.compression,
    ['none', 'gzip'],
    'replayExportResult.compression',
    'E_BAD_MESSAGE',
  );
  if (format === 'csv' && compression !== 'none') {
    fail('E_BAD_MESSAGE', 'replayExportResult.compression', 'csv export cannot use gzip compression');
  }
  string(record.mimeType, 'replayExportResult.mimeType');
  string(record.suggestedFileName, 'replayExportResult.suggestedFileName');
  const byteLength = integer(record.byteLength, 'replayExportResult.byteLength', 0);
  integer(record.sampleCount, 'replayExportResult.sampleCount', 0);
  hash(record.inputHash, 'replayExportResult.inputHash');
  if (!(record.data instanceof ArrayBuffer)) {
    fail('E_BAD_MESSAGE', 'replayExportResult.data', 'ArrayBuffer required');
  }
  if ('detached' in record.data && (record.data as ArrayBuffer & { detached?: boolean }).detached) {
    fail('E_BUFFER_DETACHED', 'replayExportResult.data', 'buffer is detached');
  }
  if (record.data.byteLength !== byteLength) {
    fail('E_BAD_MESSAGE', 'replayExportResult.byteLength', 'byteLength does not match data.byteLength');
  }
  return value as ReplayExportResult;
}

export function validateSelfTestReport(value: unknown): SelfTestReport {
  const record = object(value, 'selfTestReport');
  required(
    record,
    ['inputHash', 'total', 'passed', 'allPass', 'staticCount', 'dynamicCount', 'durationMs', 'tests'],
    'selfTestReport',
  );
  hash(record.inputHash, 'selfTestReport.inputHash');
  const total = integer(record.total, 'selfTestReport.total', 1);
  const passed = integer(record.passed, 'selfTestReport.passed', 0);
  if (passed > total) fail('E_BAD_MESSAGE', 'selfTestReport.passed', 'cannot exceed total');
  const allPass = boolean(record.allPass, 'selfTestReport.allPass', 'E_BAD_MESSAGE');
  if (allPass !== (passed === total)) {
    fail('E_BAD_MESSAGE', 'selfTestReport.allPass', 'inconsistent with passed count');
  }
  const staticCount = integer(record.staticCount, 'selfTestReport.staticCount', 0);
  const dynamicCount = integer(record.dynamicCount, 'selfTestReport.dynamicCount', 0);
  if (staticCount + dynamicCount !== total) {
    fail('E_BAD_MESSAGE', 'selfTestReport.total', 'staticCount + dynamicCount must equal total');
  }
  finiteMin(record.durationMs, 'selfTestReport.durationMs', 0, 'E_BAD_MESSAGE');
  if (!Array.isArray(record.tests) || record.tests.length !== total) {
    fail('E_BAD_MESSAGE', 'selfTestReport.tests', `${total} test items required`);
  }
  let passCount = 0;
  for (const [index, itemVal] of record.tests.entries()) {
    const itemPath = `selfTestReport.tests[${index}]`;
    const item = object(itemVal, itemPath);
    required(item, ['id', 'group', 'name', 'ok'], itemPath);
    string(item.id, `${itemPath}.id`);
    enumeration(item.group, ['static', 'dynamic'], `${itemPath}.group`, 'E_BAD_MESSAGE');
    string(item.name, `${itemPath}.name`);
    if (boolean(item.ok, `${itemPath}.ok`, 'E_BAD_MESSAGE')) passCount += 1;
  }
  if (passCount !== passed) {
    fail('E_BAD_MESSAGE', 'selfTestReport.passed', 'mismatch with item ok count');
  }
  return value as SelfTestReport;
}

export function validateTelemetrySamplesPayload(
  value: unknown,
  expectedStride?: TelemetrySampleStride,
): TelemetrySamplesPayload {
  const record = object(value, 'telemetrySamples');
  required(record, ['experimentConfigHash', 'segment', 'sampleCount', 'reset', 'words'], 'telemetrySamples');
  hash(record.experimentConfigHash, 'telemetrySamples.experimentConfigHash');
  integer(record.segment, 'telemetrySamples.segment', 0);
  const sampleCount = integer(record.sampleCount, 'telemetrySamples.sampleCount', 0);
  const reset = boolean(record.reset, 'telemetrySamples.reset', 'E_BAD_MESSAGE');
  if (!(record.words instanceof ArrayBuffer)) {
    fail('E_BAD_MESSAGE', 'telemetrySamples.words', 'ArrayBuffer required');
  }
  if ('detached' in record.words && (record.words as ArrayBuffer & { detached?: boolean }).detached) {
    fail('E_BUFFER_DETACHED', 'telemetrySamples.words', 'buffer is detached');
  }
  if (sampleCount === 0) {
    if (!reset) {
      fail('E_BAD_MESSAGE', 'telemetrySamples.sampleCount', 'empty non-reset batch is invalid');
    }
    if (record.words.byteLength !== 0) {
      fail('E_BAD_MESSAGE', 'telemetrySamples.words', 'expected 0 bytes for sampleCount 0');
    }
    return value as TelemetrySamplesPayload;
  }
  const bytesPerSample = record.words.byteLength / sampleCount;
  if (expectedStride !== undefined) {
    const expectedBytes = expectedStride * F64_BYTES;
    if (record.words.byteLength !== sampleCount * expectedBytes) {
      fail('E_BAD_MESSAGE', 'telemetrySamples.words', `${sampleCount * expectedBytes} bytes required`);
    }
  } else if (
    bytesPerSample !== TELEMETRY_SAMPLE_V6_BYTE_LENGTH
    && bytesPerSample !== TELEMETRY_SAMPLE_V5_BYTE_LENGTH
  ) {
    fail(
      'E_BAD_MESSAGE',
      'telemetrySamples.words',
      `sample stride must be ${TELEMETRY_SAMPLE_V5_WORD_COUNT} or ${TELEMETRY_SAMPLE_V6_WORD_COUNT} f64 words`,
    );
  }
  return value as TelemetrySamplesPayload;
}

export function validateSweepRequest(value: unknown): SweepRequest {
  const record = object(value, 'sweepRequest', 'E_SWEEP_INVALID');
  required(record, ['runId', 'base', 'axes', 'metrics', 'stepHz', 'seed'], 'sweepRequest', 'E_SWEEP_INVALID');
  string(record.runId, 'sweepRequest.runId', 'E_SWEEP_INVALID');
  validatePhysicsInput(record.base, 'sweepRequest.base', 'E_SWEEP_INVALID');
  if (!Array.isArray(record.axes) || record.axes.length !== 2) {
    fail('E_SWEEP_INVALID', 'sweepRequest.axes', '2 sweep axes required');
  }
  resolveSweepAxisValues(record.axes[0] as SweepAxis);
  resolveSweepAxisValues(record.axes[1] as SweepAxis);
  if ((record.axes[0] as SweepAxis).path === (record.axes[1] as SweepAxis).path) {
    fail('E_SWEEP_INVALID', 'sweepRequest.axes', 'axes must sweep distinct setup paths');
  }
  if (!Array.isArray(record.metrics) || record.metrics.length < 1) {
    fail('E_SWEEP_INVALID', 'sweepRequest.metrics', 'non-empty metrics array required');
  }
  for (const [index, metric] of record.metrics.entries()) {
    if (typeof metric !== 'string' || !SWEEP_METRICS.has(metric as SweepMetric)) {
      fail('E_SWEEP_INVALID', `sweepRequest.metrics[${index}]`, 'unknown sweep metric');
    }
  }
  if (record.stepHz !== 500 && record.stepHz !== 1000 && record.stepHz !== 2000) {
    fail('E_SWEEP_INVALID', 'sweepRequest.stepHz', '500, 1000, or 2000 required');
  }
  integer(record.seed, 'sweepRequest.seed', 0, 'E_SWEEP_INVALID');
  return value as SweepRequest;
}

export function validateSweepProgress(value: unknown): SweepProgressEvent {
  const record = object(value, 'sweepProgress');
  required(record, ['runId', 'completedCount', 'total', 'lastCellIndex'], 'sweepProgress');
  string(record.runId, 'sweepProgress.runId');
  const completedCount = integer(record.completedCount, 'sweepProgress.completedCount');
  const total = integer(record.total, 'sweepProgress.total', 1);
  if (completedCount > total) fail('E_BAD_MESSAGE', 'sweepProgress.completedCount', 'exceeds total');
  if (record.lastCellIndex !== null) {
    const cell = integer(record.lastCellIndex, 'sweepProgress.lastCellIndex');
    if (cell >= total) fail('E_BAD_MESSAGE', 'sweepProgress.lastCellIndex', 'out of bounds');
  }
  return value as SweepProgressEvent;
}

export function validateSweepCell(value: unknown): SweepCellEvent {
  const record = object(value, 'sweepCell');
  required(record, ['runId', 'cellIndex', 'metrics', 'status'], 'sweepCell');
  string(record.runId, 'sweepCell.runId');
  integer(record.cellIndex, 'sweepCell.cellIndex');
  const status = integer(record.status, 'sweepCell.status');
  if (status > 5) fail('E_BAD_MESSAGE', 'sweepCell.status', '0..5 required');
  if (!Array.isArray(record.metrics)) fail('E_BAD_MESSAGE', 'sweepCell.metrics', 'number array required');
  for (const [index, item] of record.metrics.entries()) {
    sampleNumber(item, `sweepCell.metrics[${index}]`, status !== 0);
  }
  return value as SweepCellEvent;
}

export function validateSweepCancelAck(value: unknown): SweepCancelAck {
  const record = object(value, 'sweepCancelAck');
  required(record, ['runId', 'cancelled'], 'sweepCancelAck');
  string(record.runId, 'sweepCancelAck.runId');
  boolean(record.cancelled, 'sweepCancelAck.cancelled', 'E_BAD_MESSAGE');
  return value as SweepCancelAck;
}

export function validateSweepResult(value: unknown): SweepResult {
  const record = object(value, 'sweepResult');
  required(
    record,
    [
      'runId',
      'status',
      'axes',
      'metrics',
      'cellStatus',
      'cellTrim',
      'inputHash',
      'sweepRequestHash',
      'stepHz',
      'seed',
      'completedCount',
      'error',
    ],
    'sweepResult',
  );
  string(record.runId, 'sweepResult.runId');
  const status = enumeration(
    record.status,
    ['completed', 'cancelled', 'failed'],
    'sweepResult.status',
    'E_BAD_MESSAGE',
  );
  if (!Array.isArray(record.axes) || record.axes.length !== 2) {
    fail('E_BAD_MESSAGE', 'sweepResult.axes', '2 resolved axes required');
  }
  const counts = record.axes.map((axis, index) => {
    const axisRecord = object(axis, `sweepResult.axes[${index}]`);
    const expectedValues = resolveSweepAxisValues(axisRecord as unknown as SweepAxis);
    const values = numbers(axisRecord.values, `sweepResult.axes[${index}].values`, expectedValues.length);
    for (const [valueIndex, expectedValue] of expectedValues.entries()) {
      if (values[valueIndex] !== expectedValue) {
        fail('E_BAD_MESSAGE', `sweepResult.axes[${index}].values[${valueIndex}]`, 'axis grid mismatch');
      }
    }
    return expectedValues.length;
  });
  const cells = counts[0]! * counts[1]!;
  if (!(record.cellStatus instanceof Uint16Array) || record.cellStatus.length !== cells) {
    fail('E_BAD_MESSAGE', 'sweepResult.cellStatus', `Uint16Array(${cells}) required`);
  }
  for (let index = 0; index < cells; index += 1) {
    const cellStatus = record.cellStatus[index]!;
    if (cellStatus > 5) fail('E_BAD_MESSAGE', `sweepResult.cellStatus[${index}]`, '0..5 required');
    if (status === 'completed' && cellStatus === 3) {
      fail('E_BAD_MESSAGE', `sweepResult.cellStatus[${index}]`, 'cancelled cell in completed sweep');
    }
  }
  if (!Array.isArray(record.metrics) || record.metrics.length < 1) {
    fail('E_BAD_MESSAGE', 'sweepResult.metrics', 'metric series required');
  }
  for (const [seriesIndex, item] of record.metrics.entries()) {
    const series = object(item, `sweepResult.metrics[${seriesIndex}]`);
    if (typeof series.metric !== 'string' || !SWEEP_METRICS.has(series.metric as SweepMetric)) {
      fail('E_BAD_MESSAGE', `sweepResult.metrics[${seriesIndex}].metric`, 'unknown sweep metric');
    }
    if (!(series.values instanceof Float64Array) || series.values.length !== cells) {
      fail('E_BAD_MESSAGE', `sweepResult.metrics[${seriesIndex}].values`, `Float64Array(${cells}) required`);
    }
    for (let index = 0; index < cells; index += 1) {
      sampleNumber(
        series.values[index],
        `sweepResult.metrics[${seriesIndex}].values[${index}]`,
        record.cellStatus[index]! !== 0,
      );
    }
  }
  if (!Array.isArray(record.cellTrim) || record.cellTrim.length !== cells) {
    fail('E_BAD_MESSAGE', 'sweepResult.cellTrim', `${cells} trim cells required`);
  }
  for (const [index, item] of record.cellTrim.entries()) {
    const trim = object(item, `sweepResult.cellTrim[${index}]`);
    required(trim, ['achievedLatG', 'maxLatG', 'limitAxle'], `sweepResult.cellTrim[${index}]`);
    const allowNaN = record.cellStatus[index]! !== 0;
    sampleNumber(trim.achievedLatG, `sweepResult.cellTrim[${index}].achievedLatG`, allowNaN);
    sampleNumber(trim.maxLatG, `sweepResult.cellTrim[${index}].maxLatG`, allowNaN);
    if (trim.limitAxle !== null) {
      enumeration(trim.limitAxle, ['front', 'rear'], `sweepResult.cellTrim[${index}].limitAxle`, 'E_BAD_MESSAGE');
    }
  }
  hash(record.inputHash, 'sweepResult.inputHash');
  hash(record.sweepRequestHash, 'sweepResult.sweepRequestHash');
  if (record.stepHz !== 500 && record.stepHz !== 1000 && record.stepHz !== 2000) {
    fail('E_BAD_MESSAGE', 'sweepResult.stepHz', '500, 1000, or 2000 required');
  }
  integer(record.seed, 'sweepResult.seed');
  const completedCount = integer(record.completedCount, 'sweepResult.completedCount');
  if (completedCount > cells) fail('E_BAD_MESSAGE', 'sweepResult.completedCount', 'exceeds grid size');
  if (status === 'completed' && completedCount !== cells) {
    fail('E_BAD_MESSAGE', 'sweepResult.completedCount', 'must equal grid size');
  }
  if (status === 'failed') {
    if (record.error === null) fail('E_BAD_MESSAGE', 'sweepResult.error', 'error required on failure');
    validateProtocolError(record.error);
  } else if (record.error !== null) {
    fail('E_BAD_MESSAGE', 'sweepResult.error', 'error must be null unless failed');
  }
  return value as SweepResult;
}

export function validateTrackGeometrySnapshot(
  value: unknown,
  path = 'geometrySnapshot',
): TrackGeometrySnapshot {
  assertTrackGeometrySnapshotFields(value, path);
  return value as TrackGeometrySnapshot;
}

export function validateEpisodeSolveRequest(
  value: unknown,
  path = 'episodeSolveRequest',
): EpisodeSolveRequest {
  const record = object(value, path, 'E_BAD_CONFIG');
  required(record, ['episodeEpoch', 'tracks', 'boundary', 'excitation', 'stepHz', 'seed'], path, 'E_BAD_CONFIG');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0, 'E_BAD_CONFIG');
  if (
    !Array.isArray(record.tracks)
    || record.tracks.length < 1
    || record.tracks.length > EPISODE_BUNDLE_MAX_TRACKS
  ) {
    fail('E_BAD_CONFIG', `${path}.tracks`, `1..${EPISODE_BUNDLE_MAX_TRACKS} track specs required`);
  }
  const seenIds = new Set<string>();
  for (let i = 0; i < record.tracks.length; i += 1) {
    const tPath = `${path}.tracks[${i}]`;
    const tr = object(record.tracks[i], tPath, 'E_BAD_CONFIG');
    required(tr, ['id', 'label', 'vehicle', 'setup'], tPath, 'E_BAD_CONFIG');
    const id = string(tr.id, `${tPath}.id`, 'E_BAD_CONFIG');
    if (seenIds.has(id)) fail('E_BAD_CONFIG', `${tPath}.id`, `duplicate track id ${id}`);
    seenIds.add(id);
    if (typeof tr.label !== 'string') fail('E_BAD_CONFIG', `${tPath}.label`, 'string required');
    validateVehicleSpec(tr.vehicle, `${tPath}.vehicle`, 'E_BAD_CONFIG');
    validateSetup(tr.setup, `${tPath}.setup`, 'E_BAD_CONFIG');
  }
  validateBoundaryCondition(record.boundary, `${path}.boundary`, 'E_BAD_CONFIG');
  if (record.excitation !== null) {
    validateExcitationFunctions(record.excitation, `${path}.excitation`, 'E_BAD_CONFIG');
  }
  if (record.stepHz !== 500 && record.stepHz !== 1000 && record.stepHz !== 2000) {
    fail('E_BAD_CONFIG', `${path}.stepHz`, '500, 1000, or 2000 required');
  }
  integer(record.seed, `${path}.seed`, 0, 'E_BAD_CONFIG');
  if (record.chunkSamples !== undefined) {
    const chunk = integer(record.chunkSamples, `${path}.chunkSamples`, 1, 'E_BAD_CONFIG');
    if (chunk > EPISODE_BUNDLE_MAX_SAMPLES) {
      fail('E_BAD_CONFIG', `${path}.chunkSamples`, `must be <= ${EPISODE_BUNDLE_MAX_SAMPLES}`);
    }
  }
  return value as EpisodeSolveRequest;
}

export function validateEpisodeProgressChunk(
  value: unknown,
  path = 'episodeProgress',
): EpisodeProgressChunk {
  const record = object(value, path, 'E_BAD_MESSAGE');
  required(
    record,
    [
      'episodeEpoch',
      'trackIndex',
      'trackId',
      'startSampleIndex',
      'chunkSampleCount',
      'solvedSampleCount',
      'totalSampleCount',
      'progress',
    ],
    path,
    'E_BAD_MESSAGE',
  );
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0, 'E_BAD_MESSAGE');
  const trackIndex = integer(record.trackIndex, `${path}.trackIndex`, 0, 'E_BAD_MESSAGE');
  if (trackIndex >= EPISODE_BUNDLE_MAX_TRACKS) {
    fail('E_BAD_MESSAGE', `${path}.trackIndex`, `must be < ${EPISODE_BUNDLE_MAX_TRACKS}`);
  }
  string(record.trackId, `${path}.trackId`, 'E_BAD_MESSAGE');
  const startSampleIndex = integer(record.startSampleIndex, `${path}.startSampleIndex`, 0, 'E_BAD_MESSAGE');
  const chunkSampleCount = integer(record.chunkSampleCount, `${path}.chunkSampleCount`, 0, 'E_BAD_MESSAGE');
  const solvedSampleCount = integer(record.solvedSampleCount, `${path}.solvedSampleCount`, 0, 'E_BAD_MESSAGE');
  const totalSampleCount = integer(record.totalSampleCount, `${path}.totalSampleCount`, 1, 'E_BAD_MESSAGE');
  if (totalSampleCount > EPISODE_BUNDLE_MAX_SAMPLES) {
    fail('E_BAD_MESSAGE', `${path}.totalSampleCount`, `must be <= ${EPISODE_BUNDLE_MAX_SAMPLES}`);
  }
  if (solvedSampleCount > totalSampleCount || startSampleIndex + chunkSampleCount > totalSampleCount) {
    fail('E_BAD_MESSAGE', `${path}.solvedSampleCount`, 'exceeds totalSampleCount');
  }
  finiteInRange(record.progress, `${path}.progress`, 0, 1, 'E_BAD_MESSAGE');
  if (record.framesBuffer !== undefined && record.framesBuffer !== null) {
    if (!(record.framesBuffer instanceof ArrayBuffer)) {
      fail('E_BAD_MESSAGE', `${path}.framesBuffer`, 'ArrayBuffer required');
    }
    if ('detached' in record.framesBuffer && (record.framesBuffer as ArrayBuffer & { detached?: boolean }).detached) {
      fail('E_BUFFER_DETACHED', `${path}.framesBuffer`, 'buffer is detached');
    }
    if (record.framesBuffer.byteLength !== chunkSampleCount * FRAME_PAIR_BYTE_LENGTH) {
      fail('E_BAD_MESSAGE', `${path}.framesBuffer`, 'byteLength mismatch');
    }
  }
  if (record.telemetryBuffer !== undefined && record.telemetryBuffer !== null) {
    if (!(record.telemetryBuffer instanceof ArrayBuffer)) {
      fail('E_BAD_MESSAGE', `${path}.telemetryBuffer`, 'ArrayBuffer required');
    }
    if (
      'detached' in record.telemetryBuffer
      && (record.telemetryBuffer as ArrayBuffer & { detached?: boolean }).detached
    ) {
      fail('E_BUFFER_DETACHED', `${path}.telemetryBuffer`, 'buffer is detached');
    }
    if (record.telemetryBuffer.byteLength !== chunkSampleCount * TELEMETRY_SAMPLE_V6_BYTE_LENGTH) {
      fail('E_BAD_MESSAGE', `${path}.telemetryBuffer`, 'byteLength mismatch');
    }
  }
  return value as EpisodeProgressChunk;
}

export function validateEpisodeSolveComplete(
  value: unknown,
  path = 'episodeComplete',
): EpisodeSolveComplete {
  const record = object(value, path, 'E_BAD_MESSAGE');
  required(record, ['episodeEpoch', 'status', 'bundleBuffer'], path, 'E_BAD_MESSAGE');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0, 'E_BAD_MESSAGE');
  enumeration(record.status, ['ready', 'partial_diverged'], `${path}.status`, 'E_BAD_MESSAGE');
  if (!(record.bundleBuffer instanceof ArrayBuffer)) {
    fail('E_BAD_MESSAGE', `${path}.bundleBuffer`, 'ArrayBuffer required');
  }
  if ('detached' in record.bundleBuffer && (record.bundleBuffer as ArrayBuffer & { detached?: boolean }).detached) {
    fail('E_BUFFER_DETACHED', `${path}.bundleBuffer`, 'buffer is detached');
  }
  if (record.solveDurationMs !== undefined) {
    finiteMin(record.solveDurationMs, `${path}.solveDurationMs`, 0, 'E_BAD_MESSAGE');
  }
  return value as EpisodeSolveComplete;
}

export function validateEpisodeCancelRequest(
  value: unknown,
  path = 'episodeCancel',
): EpisodeCancelRequest {
  const record = object(value, path, 'E_BAD_MESSAGE');
  required(record, ['episodeEpoch'], path, 'E_BAD_MESSAGE');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0, 'E_BAD_MESSAGE');
  return value as EpisodeCancelRequest;
}

export function validateEpisodeCancelAck(
  value: unknown,
  path = 'episodeCancelAck',
): EpisodeCancelAck {
  const record = object(value, path, 'E_BAD_MESSAGE');
  required(record, ['episodeEpoch', 'cancelled'], path, 'E_BAD_MESSAGE');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0, 'E_BAD_MESSAGE');
  boolean(record.cancelled, `${path}.cancelled`, 'E_BAD_MESSAGE');
  return value as EpisodeCancelAck;
}

export function validateEpisodeDecodeReplayRequest(
  value: unknown,
  path = 'episodeDecodeReplay',
): EpisodeDecodeReplayRequest {
  const record = object(value, path, 'E_BAD_MESSAGE');
  required(record, ['episodeEpoch', 'data'], path, 'E_BAD_MESSAGE');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0, 'E_BAD_MESSAGE');
  if (!(record.data instanceof ArrayBuffer)) {
    fail('E_BAD_MESSAGE', `${path}.data`, 'ArrayBuffer required');
  }
  if ('detached' in record.data && (record.data as ArrayBuffer & { detached?: boolean }).detached) {
    fail('E_BUFFER_DETACHED', `${path}.data`, 'buffer is detached');
  }
  if (record.fileName !== undefined && record.fileName !== null && typeof record.fileName !== 'string') {
    fail('E_BAD_MESSAGE', `${path}.fileName`, 'string or null required');
  }
  return value as EpisodeDecodeReplayRequest;
}

export function validateEpisodeExportReplayRequest(
  value: unknown,
  path = 'episodeExportReplay',
): EpisodeExportReplayRequest {
  const record = object(value, path, 'E_BAD_CONFIG');
  required(record, ['input', 'stepHz', 'seed', 'format', 'compression'], path, 'E_BAD_CONFIG');
  validatePhysicsInput(record.input, `${path}.input`, 'E_BAD_CONFIG');
  if (record.stepHz !== 500 && record.stepHz !== 1000 && record.stepHz !== 2000) {
    fail('E_BAD_CONFIG', `${path}.stepHz`, '500, 1000, or 2000 required');
  }
  integer(record.seed, `${path}.seed`, 0, 'E_BAD_CONFIG');
  const format = enumeration(record.format, ['fs01replay', 'csv'], `${path}.format`, 'E_BAD_CONFIG');
  const compression = enumeration(record.compression, ['none', 'gzip'], `${path}.compression`, 'E_BAD_CONFIG');
  if (format === 'csv' && compression !== 'none') {
    fail('E_BAD_CONFIG', `${path}.compression`, 'csv export requires compression none');
  }
  if (record.appVersion !== undefined) {
    string(record.appVersion, `${path}.appVersion`, 'E_BAD_CONFIG');
  }
  if (record.createdAt !== undefined) {
    string(record.createdAt, `${path}.createdAt`, 'E_BAD_CONFIG');
  }
  return value as EpisodeExportReplayRequest;
}

export function validateReplayHeader(
  value: unknown,
  path = 'replayHeader',
): ReplayHeaderV2 {
  const record = object(value, path, 'E_REPLAY_INCOMPATIBLE');
  required(
    record,
    [
      'formatMajor',
      'formatMinor',
      'contract',
      'appVersion',
      'createdAt',
      'stepHz',
      'sampleHz',
      'seed',
      'input',
      'inputHash',
      'terminationKind',
      'activeExcitationDurationS',
      'totalDurationS',
      'settlingTimeS',
      'sampleCount',
      'thermalModel',
      'initialTrim',
      'staticFeatures',
      'summary',
    ],
    path,
    'E_REPLAY_INCOMPATIBLE',
  );
  if (record.formatMajor !== FS01_REPLAY_FORMAT_MAJOR || record.formatMinor !== FS01_REPLAY_FORMAT_MINOR) {
    fail('E_PROTOCOL_VERSION', `${path}.formatMajor`, '2.0 required');
  }
  if (record.contract !== FS01_REPLAY_CONTRACT_ID) {
    fail('E_REPLAY_INCOMPATIBLE', `${path}.contract`, `${FS01_REPLAY_CONTRACT_ID} required`);
  }
  string(record.appVersion, `${path}.appVersion`, 'E_REPLAY_INCOMPATIBLE');
  string(record.createdAt, `${path}.createdAt`, 'E_REPLAY_INCOMPATIBLE');
  if (record.stepHz !== 500 && record.stepHz !== 1000 && record.stepHz !== 2000) {
    fail('E_REPLAY_INCOMPATIBLE', `${path}.stepHz`, '500, 1000, or 2000 required');
  }
  if (record.sampleHz !== 100) fail('E_REPLAY_INCOMPATIBLE', `${path}.sampleHz`, '100 required');
  integer(record.seed, `${path}.seed`, 0, 'E_REPLAY_INCOMPATIBLE');
  validatePhysicsInput(record.input, `${path}.input`, 'E_REPLAY_INCOMPATIBLE');
  hash(record.inputHash, `${path}.inputHash`);
  enumeration(record.terminationKind, EPISODE_TERMINATION_KINDS, `${path}.terminationKind`, 'E_REPLAY_INCOMPATIBLE');
  finiteMin(record.activeExcitationDurationS, `${path}.activeExcitationDurationS`, 0, 'E_REPLAY_INCOMPATIBLE');
  finiteMin(record.totalDurationS, `${path}.totalDurationS`, 0, 'E_REPLAY_INCOMPATIBLE');
  if (record.settlingTimeS !== null) {
    finiteMin(record.settlingTimeS, `${path}.settlingTimeS`, 0, 'E_REPLAY_INCOMPATIBLE');
  }
  const sampleCount = integer(record.sampleCount, `${path}.sampleCount`, 0, 'E_REPLAY_INCOMPATIBLE');
  if (sampleCount > EPISODE_BUNDLE_MAX_SAMPLES) {
    fail('E_REPLAY_INCOMPATIBLE', `${path}.sampleCount`, `must be <= ${EPISODE_BUNDLE_MAX_SAMPLES}`);
  }
  if (record.thermalModel !== 'brake-disc-v1') {
    fail('E_REPLAY_INCOMPATIBLE', `${path}.thermalModel`, 'brake-disc-v1 required');
  }
  if (record.initialTrim !== null) {
    validateTrimResult(record.initialTrim, `${path}.initialTrim`);
  }
  if (record.staticFeatures !== null) {
    validateStaticFeatures(record.staticFeatures, `${path}.staticFeatures`);
  }
  if (record.summary !== null) {
    object(record.summary, `${path}.summary`, 'E_REPLAY_INCOMPATIBLE');
  }
  return value as ReplayHeaderV2;
}

export function isSharedTransportAvailable(
  crossOriginIsolated: boolean = globalThis.crossOriginIsolated === true,
): boolean {
  if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined'
      || typeof Atomics === 'undefined' || typeof BigInt64Array === 'undefined') return false;
  try {
    const buffer = new SharedArrayBuffer(SHARED_FRAME_BYTE_LENGTH);
    if (!isSharedArrayBuffer(buffer)) return false;
    Atomics.load(new BigInt64Array(buffer, 0, 8), 0);
    return true;
  } catch {
    return false;
  }
}
