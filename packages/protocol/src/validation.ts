import type { DepartureDiagnosisV1 } from './departure';
import { DEPARTURE_KINDS } from './departure';
import type { ExcitationProgramV1, PiecewiseCurveV1 } from './excitation-program';
import {
  CURVE_SEGMENT_KINDS,
  EXCITATION_DOMAINS,
  EXCITATION_PROGRAM_LIMITS,
  WHEEL_DISPATCH_MODES,
} from './excitation-program';
import type {
  EpisodeCancelRequest,
  EpisodeExportReplayRequest,
  EpisodeProgressChunk,
  EpisodeSolveComplete,
  EpisodeSolveRequest,
  TrackGeometrySnapshot,
  ViewportObserverState,
} from './episode-bundle';
import {
  EPISODE_BUNDLE_MAX_SAMPLES,
  EPISODE_BUNDLE_MAX_TRACKS,
  VIEWPORT_CAMERA_PRESETS,
  VIEWPORT_CAMERA_PROJECTIONS,
} from './episode-bundle';
import type { GraphicsSettingsV1 } from './graphics';
import {
  ANTI_ALIASING_MODES,
  FPS_CAP_MODES,
  GEOMETRY_TIERS,
  GRAPHICS_PRESET_TIERS,
  GRAPHICS_SETTINGS_FIELDS,
  GRAPHICS_SETTINGS_RANGES,
  GTAO_TIERS,
  SHADOW_RESOLUTIONS,
} from './graphics';
import type {
  BackendReady, CommandAck, ConfigAck, ConfigWarning, ExportReplayOptions, FramePairSnapshot,
  InputAck, OpenReplayRequest, ProtocolError, ProtocolErrorCode, ReplayExportResult,
  ReplaySeriesData, ReplaySessionInfo, RevisionToken, SelfTestExpected, SelfTestReport,
  StaticFeatures, SweepCellApplyRequest, SweepCellEvent, SweepProgressEvent, SweepRequestV1,
  SweepResultV1, TelemetrySnapshotV1, TransportInit, TrimResponse,
} from './backend';
import type {
  ConditionV3, ExcitationKind, InputPatch, InputV3, RigConfigV3, SetupV3, SpecV3, ViewV3,
} from './schema';
import {
  CONDITION_V3_FIELDS, INPUT_V3_FIELDS, INPUT_V3_REQUIRED_FIELDS, RIG_CONFIG_V3_FIELDS,
  SETUP_V3_FIELDS, SPEC_V3_FIELDS, VIEW_V3_FIELDS,
} from './schema';
import {
  CORE_FRAME_BYTE_LENGTH, F64_BYTES, FRAME_EXTENSION_BYTE_LENGTH,
  FRAME_PAIR_BYTE_LENGTH,
  TELEMETRY_SAMPLE_V5_BYTE_LENGTH, TELEMETRY_SAMPLE_V5_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_BYTE_LENGTH, TELEMETRY_SAMPLE_V6_WORD_COUNT,
  type TelemetrySampleStride,
} from './frame-layout';
import { readFrameHeader } from './frame-io';
import { ProtocolException, PROTOCOL_ERROR_CODES } from './errors';
import {
  WORKER_PROTOCOL,
  type ReplayClosedPayload,
  type TelemetrySamplesPayload,
  type WorkerEnvelope,
  type WorkerInitPayload,
} from './messages';
import { assertSharedFrameBuffer, isSharedArrayBuffer, SHARED_CONTROL, SHARED_FRAME_BYTE_LENGTH } from './shared';
import { resolveSweepAxisValues, SETUP_NUMERIC_RANGES } from './sweep';
import type { SweepAxis } from './backend';

export const PLAYBACK_RATE_MIN = 0.05;
export const PLAYBACK_RATE_MAX = 2.0;

const SHA256 = /^[0-9a-f]{64}$/;
const BACKEND_COMMANDS = new Set([
  'configure', 'input', 'play', 'pause', 'resume', 'stepForward', 'stepBackward',
  'reset', 'resetDynamics', 'stopExcitation', 'setPlaybackRate', 'trim', 'snapshot',
  'replayOpen', 'replaySeek', 'replayClose', 'replayExport', 'replaySeries',
  'selfTests', 'sweepApply', 'dispose',
]);
const EXCITATION_KINDS = new Set<ExcitationKind>([
  'kerbStrike', 'kerbSawtooth', 'heaveSweep', 'rollWarp', 'impulseHeave',
  'impulseRoll', 'impulsePitch', 'launch', 'heavyBrake', 'trailBrake', 'stepSteer',
  'chicaneFlick', 'exitPower', 'aeroHeavyBrake', 'aeroHighSpeedKerb',
  'aeroSlowSteer', 'aeroFastSteer',
]);
const SWEEP_METRICS = new Set([
  'cplvN', 'minGapMm', 'minRideHeightMm', 'bottomMs', 'liftMs', 'brakeDistM',
  'peakDecelG', 'peakLatG', 'maxLatG', 'yawDelayMs', 'steadyUndersteerDeg',
]);
const SETUP_RANGES: Record<string, readonly [number, number]> = Object.fromEntries(
  Object.entries(SETUP_NUMERIC_RANGES).map(([path, range]) => [path.slice('setup.'.length), range]),
);
const SPEC_RANGES: Record<string, readonly [number, number]> = {
  wheelbase: [3.20, 3.90], trackFront: [1.45, 1.75], trackRear: [1.40, 1.72],
  wheelRadius: [0.31, 0.39], tireWidthF: [0.24, 0.50], tireWidthR: [0.24, 0.50],
  dryMass: [580, 1000], inertiaScale: [0.80, 1.20], maxDriveTorque: [2000, 6000],
  maxBrakeTorque: [8000, 22000], aeroRefClA: [1, 6], aeroRefCdA: [0.4, 2],
};
const CONDITION_RANGES: Record<string, readonly [number, number]> = {
  slope: [-10, 10], bank: [-10, 10], surfaceGrip: [0.20, 1.80],
  speedKph: [0, 330], targetLatG: [-4.5, 4.5], turnRadiusM: [0, 2000],
};
const INPUT_RANGES: Record<string, readonly [number, number]> = {
  steerDeg: [-18, 18], throttle: [0, 1], brake: [0, 1],
};
const PARAM_RANGES: Record<string, readonly [number, number]> = {
  amplitudeMm: [0, 45], speedKph: [0, 340], pulseLengthM: [0.6, 8],
  freqHz: [1, 20], cycles: [1, 16], fStartHz: [0.5, 15], fEndHz: [0.5, 15],
  sweepDuration: [0.2, Number.MAX_SAFE_INTEGER], scale: [0.2, 2.5],
  steerDeg: [-18, 18], throttlePeak: [0, 1], brakePeak: [0, 1],
};
const EXCITATION_SPEC_KEYS = new Set([
  'kind', 'startTime', 'duration', 'loop', 'loopMode', 'cycleCount', 'params',
]);
const EXCITATION_PARAM_INPUT_KEYS = new Set([
  ...Object.keys(PARAM_RANGES), 'side', 'speedHold',
]);

function fail(code: ProtocolErrorCode, path: string, expected: string): never {
  throw new ProtocolException(code, `Invalid ${path}: ${expected}`, { details: { path } });
}

function object(value: unknown, path: string, code: ProtocolErrorCode = 'E_BAD_MESSAGE'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(code, path, 'object required');
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) fail(code, path, `forbidden key ${key}`);
  }
  return value as Record<string, unknown>;
}

function required(record: Record<string, unknown>, fields: readonly string[], path: string,
  code: ProtocolErrorCode = 'E_BAD_MESSAGE'): void {
  for (const key of fields) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) fail(code, path, `missing ${key}`);
  }
}

function finite(value: unknown, path: string, range?: readonly [number, number],
  code: ProtocolErrorCode = 'E_BAD_CONFIG'): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(code, path, 'finite number required');
  if (range && (value < range[0] || value > range[1])) {
    fail(code, path, `number in [${range[0]}, ${range[1]}] required`);
  }
  return value;
}

function sampleNumber(value: unknown, path: string, allowNaN: boolean): number {
  if (typeof value !== 'number'
      || (!Number.isFinite(value) && !(allowNaN && Number.isNaN(value)))) {
    fail('E_BAD_MESSAGE', path, allowNaN ? 'finite number or NaN required' : 'finite number required');
  }
  return value;
}

function integer(value: unknown, path: string, minimum = 0,
  code: ProtocolErrorCode = 'E_BAD_MESSAGE'): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    fail(code, path, `safe integer >= ${minimum} required`);
  }
  return value as number;
}

function boolean(value: unknown, path: string, code: ProtocolErrorCode = 'E_BAD_CONFIG'): boolean {
  if (typeof value !== 'boolean') fail(code, path, 'boolean required');
  return value;
}

function string(value: unknown, path: string, code: ProtocolErrorCode = 'E_BAD_MESSAGE'): string {
  if (typeof value !== 'string' || value.length === 0) fail(code, path, 'non-empty string required');
  return value;
}

function enumeration<T extends string>(value: unknown, values: readonly T[], path: string,
  code: ProtocolErrorCode = 'E_BAD_CONFIG'): T {
  if (typeof value !== 'string' || !values.includes(value as T)) fail(code, path, 'unknown enum');
  return value as T;
}

function hash(value: unknown, path: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) fail('E_BAD_MESSAGE', path, 'SHA-256 hex required');
  return value;
}

function numbers(value: unknown, path: string, length?: number): number[] {
  if (!Array.isArray(value) || (length !== undefined && value.length !== length)) {
    fail('E_BAD_MESSAGE', path, length === undefined ? 'number array required' : `${length} numbers required`);
  }
  for (const [index, item] of value.entries()) finite(item, `${path}[${index}]`, undefined, 'E_BAD_MESSAGE');
  return value as number[];
}

function validateNumbers(record: Record<string, unknown>, ranges: Record<string, readonly [number, number]>,
  path: string): void {
  for (const [key, range] of Object.entries(ranges)) finite(record[key], `${path}.${key}`, range);
}

export function validateSpec(value: unknown): SpecV3 {
  const record = object(value, 'spec', 'E_BAD_CONFIG');
  required(record, SPEC_V3_FIELDS, 'spec', 'E_BAD_CONFIG');
  enumeration(record.chassisPreset, ['modern', 'lightweight', 'custom'], 'spec.chassisPreset');
  validateNumbers(record, SPEC_RANGES, 'spec');
  return value as SpecV3;
}

export function validateSetup(value: unknown): SetupV3 {
  const record = object(value, 'setup', 'E_BAD_CONFIG');
  required(record, SETUP_V3_FIELDS, 'setup', 'E_BAD_CONFIG');
  validateNumbers(record, SETUP_RANGES, 'setup');
  enumeration(record.tireCompound, ['C1', 'C3', 'C5', 'Inter'], 'setup.tireCompound');
  return value as SetupV3;
}

export function validateCondition(value: unknown): ConditionV3 {
  const record = object(value, 'condition', 'E_BAD_CONFIG');
  required(record, CONDITION_V3_FIELDS, 'condition', 'E_BAD_CONFIG');
  enumeration(record.venue, ['rig', 'provingGround'], 'condition.venue');
  enumeration(record.regime, ['static', 'cruise', 'corner'], 'condition.regime');
  validateNumbers(record, CONDITION_RANGES, 'condition');
  boolean(record.speedHold, 'condition.speedHold');
  return value as ConditionV3;
}

function expectedImpulseKind(kind: ExcitationKind): 'heave' | 'roll' | 'pitch' | null {
  if (kind === 'impulseHeave') return 'heave';
  if (kind === 'impulseRoll') return 'roll';
  if (kind === 'impulsePitch') return 'pitch';
  return null;
}

const CURVE_SEGMENT_KEYS = new Set(['kind', 'amplitude', 'cycles', 'freqStart', 'freqEnd']);
const PIECEWISE_CURVE_KEYS = new Set(['keyframes', 'segments', 'clampOutside']);
const EXCITATION_PROGRAM_KEYS = new Set([
  'version', 'domain', 'startTime', 'span', 'tailDurationS', 'road', 'grip', 'aero', 'driver',
]);
const CORNER_CHANNEL_KEYS = new Set(['dispatchMode', 'corners']);
const AERO_CHANNEL_KEYS = new Set(['clScale', 'copDeltaPct']);
const DRIVER_CHANNEL_KEYS = new Set(['steerDeg', 'throttle', 'brake']);
const DEPARTURE_DIAGNOSIS_KEYS = new Set([
  'kind', 'triggerTimeS', 'triggerDistanceM', 'wheel', 'reason', 'detail',
]);
const GRAPHICS_SETTINGS_KEY_SET = new Set<string>(GRAPHICS_SETTINGS_FIELDS);

export function validatePiecewiseCurve(
  value: unknown,
  path = 'curve',
  valueRange?: readonly [number, number],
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
  if (!Array.isArray(record.keyframes)
      || record.keyframes.length < 2
      || record.keyframes.length > EXCITATION_PROGRAM_LIMITS.maxKeyframes) {
    fail(code, `${path}.keyframes`, `array of 2..${EXCITATION_PROGRAM_LIMITS.maxKeyframes} keyframes required`);
  }
  let prevX = Number.NEGATIVE_INFINITY;
  for (const [index, kfVal] of record.keyframes.entries()) {
    const kf = object(kfVal, `${path}.keyframes[${index}]`, code);
    required(kf, ['x', 'y'], `${path}.keyframes[${index}]`, code);
    const x = finite(kf.x, `${path}.keyframes[${index}].x`, [0, EXCITATION_PROGRAM_LIMITS.maxSpan], code);
    if (x <= prevX) {
      fail(code, `${path}.keyframes[${index}].x`, 'strictly increasing coordinates required');
    }
    prevX = x;
    finite(kf.y, `${path}.keyframes[${index}].y`, valueRange, code);
  }
  if (!Array.isArray(record.segments) || record.segments.length !== record.keyframes.length - 1) {
    fail(code, `${path}.segments`, `${record.keyframes.length - 1} segments required`);
  }
  for (const [index, segVal] of record.segments.entries()) {
    const seg = object(segVal, `${path}.segments[${index}]`, code);
    for (const key of Object.keys(seg)) {
      if (!CURVE_SEGMENT_KEYS.has(key)) fail(code, `${path}.segments[${index}].${key}`, 'unknown field');
    }
    required(seg, ['kind'], `${path}.segments[${index}]`, code);
    enumeration(seg.kind, CURVE_SEGMENT_KINDS, `${path}.segments[${index}].kind`, code);
    if (seg.amplitude !== undefined) {
      const ampBound = valueRange ? Math.abs(valueRange[1] - valueRange[0]) : EXCITATION_PROGRAM_LIMITS.maxSpan;
      finite(seg.amplitude, `${path}.segments[${index}].amplitude`, [-ampBound, ampBound], code);
    }
    if (seg.cycles !== undefined) {
      finite(seg.cycles, `${path}.segments[${index}].cycles`, [0, EXCITATION_PROGRAM_LIMITS.maxCycles], code);
    }
    if (seg.freqStart !== undefined) {
      finite(seg.freqStart, `${path}.segments[${index}].freqStart`, [0, EXCITATION_PROGRAM_LIMITS.maxFreq], code);
    }
    if (seg.freqEnd !== undefined) {
      finite(seg.freqEnd, `${path}.segments[${index}].freqEnd`, [0, EXCITATION_PROGRAM_LIMITS.maxFreq], code);
    }
  }
  return value as PiecewiseCurveV1;
}

function validateCornerCurveChannel(
  value: unknown,
  path: string,
  valueRange: readonly [number, number],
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
    fail(code, `${path}.corners`, '4 corner curve slots [FL, FR, RL, RR] required');
  }
  for (const [index, corner] of channel.corners.entries()) {
    if (corner !== null) {
      validatePiecewiseCurve(corner, `${path}.corners[${index}]`, valueRange, code);
    }
  }
}

export function validateExcitationProgram(
  value: unknown,
  path = 'program',
  code: ProtocolErrorCode = 'E_BAD_CONFIG',
): ExcitationProgramV1 {
  const record = object(value, path, code);
  for (const key of Object.keys(record)) {
    if (!EXCITATION_PROGRAM_KEYS.has(key)) fail(code, `${path}.${key}`, 'unknown field');
  }
  required(
    record,
    ['version', 'domain', 'startTime', 'span', 'tailDurationS', 'road', 'grip', 'aero', 'driver'],
    path,
    code,
  );
  if (record.version !== 1) fail(code, `${path}.version`, '1 required');
  enumeration(record.domain, EXCITATION_DOMAINS, `${path}.domain`, code);
  if (record.startTime !== null) {
    finite(record.startTime, `${path}.startTime`, [0, Number.MAX_SAFE_INTEGER], code);
  }
  finite(record.span, `${path}.span`, [EXCITATION_PROGRAM_LIMITS.minSpan, EXCITATION_PROGRAM_LIMITS.maxSpan], code);
  finite(record.tailDurationS, `${path}.tailDurationS`, [0, EXCITATION_PROGRAM_LIMITS.maxTailDurationS], code);

  if (record.road !== null) {
    validateCornerCurveChannel(record.road, `${path}.road`, EXCITATION_PROGRAM_LIMITS.roadMm, code);
  }
  if (record.grip !== null) {
    validateCornerCurveChannel(record.grip, `${path}.grip`, EXCITATION_PROGRAM_LIMITS.gripScale, code);
  }
  if (record.aero !== null) {
    const aero = object(record.aero, `${path}.aero`, code);
    for (const key of Object.keys(aero)) {
      if (!AERO_CHANNEL_KEYS.has(key)) fail(code, `${path}.aero.${key}`, 'unknown field');
    }
    required(aero, ['clScale', 'copDeltaPct'], `${path}.aero`, code);
    if (aero.clScale !== null) {
      validatePiecewiseCurve(aero.clScale, `${path}.aero.clScale`, EXCITATION_PROGRAM_LIMITS.clScale, code);
    }
    if (aero.copDeltaPct !== null) {
      validatePiecewiseCurve(aero.copDeltaPct, `${path}.aero.copDeltaPct`, EXCITATION_PROGRAM_LIMITS.copDeltaPct, code);
    }
  }
  if (record.driver !== null) {
    const driver = object(record.driver, `${path}.driver`, code);
    for (const key of Object.keys(driver)) {
      if (!DRIVER_CHANNEL_KEYS.has(key)) fail(code, `${path}.driver.${key}`, 'unknown field');
    }
    required(driver, ['steerDeg', 'throttle', 'brake'], `${path}.driver`, code);
    if (driver.steerDeg !== null) {
      validatePiecewiseCurve(driver.steerDeg, `${path}.driver.steerDeg`, EXCITATION_PROGRAM_LIMITS.steerDeg, code);
    }
    if (driver.throttle !== null) {
      validatePiecewiseCurve(driver.throttle, `${path}.driver.throttle`, EXCITATION_PROGRAM_LIMITS.throttle, code);
    }
    if (driver.brake !== null) {
      validatePiecewiseCurve(driver.brake, `${path}.driver.brake`, EXCITATION_PROGRAM_LIMITS.brake, code);
    }
  }
  return value as ExcitationProgramV1;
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
    finite(record.triggerTimeS, `${path}.triggerTimeS`, [0, Number.MAX_SAFE_INTEGER], code);
  }
  if (record.triggerDistanceM !== null) {
    finite(record.triggerDistanceM, `${path}.triggerDistanceM`, undefined, code);
  }
  if (record.wheel !== null) {
    enumeration(record.wheel, ['FL', 'FR', 'RL', 'RR'] as const, `${path}.wheel`, code);
  }
  if (typeof record.reason !== 'string') {
    fail(code, `${path}.reason`, 'string required');
  }
  if (record.detail !== null && typeof record.detail !== 'string') {
    fail(code, `${path}.detail`, 'string or null required');
  }
  if (kind === 'none' && record.triggerTimeS !== null) {
    fail(code, `${path}.triggerTimeS`, 'must be null when kind is none');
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
  finite(record.renderScalePct, `${path}.renderScalePct`, GRAPHICS_SETTINGS_RANGES.renderScalePct, code);
  enumeration(record.antiAliasing, ANTI_ALIASING_MODES, `${path}.antiAliasing`, code);
  enumeration(record.geometryTier, GEOMETRY_TIERS, `${path}.geometryTier`, code);
  if (typeof record.shadowResolution !== 'number'
      || !(SHADOW_RESOLUTIONS as readonly number[]).includes(record.shadowResolution)) {
    fail(code, `${path}.shadowResolution`, '1024/2048/4096/8192 required');
  }
  enumeration(record.gtaoTier, GTAO_TIERS, `${path}.gtaoTier`, code);
  finite(record.bloomIntensity, `${path}.bloomIntensity`, GRAPHICS_SETTINGS_RANGES.bloomIntensity, code);
  enumeration(record.fpsCap, FPS_CAP_MODES, `${path}.fpsCap`, code);
  return value as GraphicsSettingsV1;
}

export function validateInput(value: unknown): InputV3 {
  const record = object(value, 'input', 'E_BAD_CONFIG');
  required(record, INPUT_V3_REQUIRED_FIELDS, 'input', 'E_BAD_CONFIG');
  validateNumbers(record, INPUT_RANGES, 'input');
  boolean(record.steerHold, 'input.steerHold');
  boolean(record.excitationLoop, 'input.excitationLoop');
  if (record.excitation !== null) {
    const excitation = object(record.excitation, 'input.excitation', 'E_BAD_CONFIG');
    required(excitation, ['kind', 'startTime', 'duration', 'loop', 'loopMode', 'cycleCount', 'params'],
      'input.excitation', 'E_BAD_CONFIG');
    const kind = enumeration(excitation.kind, [...EXCITATION_KINDS], 'input.excitation.kind');
    finite(excitation.startTime, 'input.excitation.startTime', [0, Number.MAX_SAFE_INTEGER]);
    const duration = finite(excitation.duration, 'input.excitation.duration', [0.05, Number.MAX_SAFE_INTEGER]);
    boolean(excitation.loop, 'input.excitation.loop');
    enumeration(excitation.loopMode, ['continuous', 'reset'], 'input.excitation.loopMode');
    integer(excitation.cycleCount, 'input.excitation.cycleCount', 1, 'E_BAD_CONFIG');
    const params = object(excitation.params, 'input.excitation.params', 'E_BAD_CONFIG');
    required(params, [...Object.keys(PARAM_RANGES), 'side', 'speedHold', 'impulseKind'],
      'input.excitation.params', 'E_BAD_CONFIG');
    validateNumbers(params, PARAM_RANGES, 'input.excitation.params');
    const maxSweepDuration = Math.max(0.2, duration);
    if ((params.sweepDuration as number) > maxSweepDuration) {
      fail('E_BAD_CONFIG', 'input.excitation.params.sweepDuration', `must be <= ${maxSweepDuration}`);
    }
    integer(params.cycles, 'input.excitation.params.cycles', 1, 'E_BAD_CONFIG');
    enumeration(params.side, ['left', 'right'], 'input.excitation.params.side');
    boolean(params.speedHold, 'input.excitation.params.speedHold');
    if (params.impulseKind !== expectedImpulseKind(kind)) {
      fail('E_BAD_CONFIG', 'input.excitation.params.impulseKind', 'derived impulse kind mismatch');
    }
  }
  if ('program' in record && record.program !== undefined && record.program !== null) {
    validateExcitationProgram(record.program, 'input.program', 'E_BAD_CONFIG');
  }
  return value as InputV3;
}

export function validateView(value: unknown): ViewV3 {
  const record = object(value, 'view', 'E_BAD_CONFIG');
  required(record, VIEW_V3_FIELDS, 'view', 'E_BAD_CONFIG');
  enumeration(record.units, ['N', 'kg'], 'view.units');
  for (const key of VIEW_V3_FIELDS) {
    if (!['units', 'cameraMode', 'playbackRate', 'renderBackend', 'qualityPreset'].includes(key)) {
      boolean(record[key], `view.${key}`);
    }
  }
  enumeration(record.cameraMode, ['preset', 'followOrbit', 'chase'], 'view.cameraMode');
  enumeration(record.renderBackend, ['auto', 'webgpu', 'webgl2'], 'view.renderBackend');
  enumeration(record.qualityPreset, ['ultra', 'balanced', 'performance'], 'view.qualityPreset');
  if (typeof record.playbackRate !== 'number' || ![0.05, 0.1, 0.25, 0.5, 1, 2].includes(record.playbackRate)) {
    fail('E_BAD_CONFIG', 'view.playbackRate', 'unsupported playback rate');
  }
  return value as ViewV3;
}

export function validateRigConfig(value: unknown): RigConfigV3 {
  const record = object(value, 'config', 'E_BAD_CONFIG');
  required(record, RIG_CONFIG_V3_FIELDS, 'config', 'E_BAD_CONFIG');
  validateSpec(record.spec);
  validateSetup(record.setup);
  validateCondition(record.condition);
  validateInput(record.input);
  validateView(record.view);
  return value as RigConfigV3;
}

export function validateRevisionToken(value: unknown, path = 'revisions'): RevisionToken {
  const record = object(value, path);
  integer(record.geometryRevision, `${path}.geometryRevision`);
  integer(record.setupRevision, `${path}.setupRevision`);
  return value as RevisionToken;
}

export function validateTransportInit(value: unknown, epoch?: number): TransportInit {
  const record = object(value, 'transport');
  if (record.mode === 'shared') {
    const buffer = assertSharedFrameBuffer(record.buffer);
    if (epoch !== undefined) {
      const control = new BigInt64Array(buffer, 0, 8);
      if (Atomics.load(control, SHARED_CONTROL.EPOCH) !== BigInt(epoch)) {
        fail('E_BAD_MESSAGE', 'transport.buffer', 'shared epoch mismatch');
      }
    }
    return value as TransportInit;
  }
  if (record.mode === 'transferable') {
    if (!Array.isArray(record.core) || record.core.length !== 2
        || !Array.isArray(record.extension) || record.extension.length !== 2) {
      fail('E_BAD_MESSAGE', 'transport', 'two core and extension buffers required');
    }
    for (const [index, buffer] of record.core.entries()) {
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== CORE_FRAME_BYTE_LENGTH) {
        fail('E_BUFFER_DETACHED', `transport.core[${index}]`, `${CORE_FRAME_BYTE_LENGTH} bytes required`);
      }
    }
    for (const [index, buffer] of record.extension.entries()) {
      if (!(buffer instanceof ArrayBuffer) || buffer.byteLength !== FRAME_EXTENSION_BYTE_LENGTH) {
        fail('E_BUFFER_DETACHED', `transport.extension[${index}]`, `${FRAME_EXTENSION_BYTE_LENGTH} bytes required`);
      }
    }
    if (new Set([...record.core, ...record.extension]).size !== 4) {
      fail('E_BAD_MESSAGE', 'transport', 'four distinct transferable buffers required');
    }
    return value as TransportInit;
  }
  return fail('E_BAD_MESSAGE', 'transport.mode', 'shared or transferable required');
}

export function validatePhysicsInit(value: unknown): WorkerInitPayload {
  const record = object(value, 'init');
  required(record, ['protocolVersion', 'sessionId', 'epoch', 'config', 'stepHz', 'seed', 'transport', 'recordReplay'], 'init');
  if (record.protocolVersion !== 5) fail('E_PROTOCOL_VERSION', 'init.protocolVersion', '5 required');
  string(record.sessionId, 'init.sessionId');
  const epoch = integer(record.epoch, 'init.epoch', 1);
  validateRigConfig(record.config);
  if (![500, 1000, 2000].includes(record.stepHz as number)) fail('E_BAD_CONFIG', 'init.stepHz', '500/1000/2000 required');
  integer(record.seed, 'init.seed', 0, 'E_BAD_CONFIG');
  validateTransportInit(record.transport, epoch);
  boolean(record.recordReplay, 'init.recordReplay', 'E_BAD_MESSAGE');
  if (record.autoStartClock !== undefined) {
    boolean(record.autoStartClock, 'init.autoStartClock', 'E_BAD_MESSAGE');
  }
  return value as WorkerInitPayload;
}

export function validateWorkerEnvelope(value: unknown): WorkerEnvelope {
  const record = object(value, 'message');
  required(record, ['protocol', 'sessionId', 'seq', 'requestId', 'epoch'], 'message');
  if (record.protocol !== WORKER_PROTOCOL) fail('E_PROTOCOL_VERSION', 'message.protocol', WORKER_PROTOCOL);
  string(record.sessionId, 'message.sessionId');
  integer(record.seq, 'message.seq', 1);
  if (record.requestId !== null) string(record.requestId, 'message.requestId');
  integer(record.epoch, 'message.epoch', 1);
  return value as WorkerEnvelope;
}

function warnings(value: unknown): ConfigWarning[] {
  if (!Array.isArray(value)) fail('E_BAD_MESSAGE', 'warnings', 'array required');
  for (const [index, item] of value.entries()) {
    const warning = object(item, `warnings[${index}]`);
    string(warning.path, `warnings[${index}].path`);
    enumeration(warning.code, ['missing', 'invalidType', 'invalidEnum', 'clamped', 'unknownField', 'unsafeInteger'],
      `warnings[${index}].code`, 'E_BAD_MESSAGE');
    if (typeof warning.message !== 'string') fail('E_BAD_MESSAGE', `warnings[${index}].message`, 'string required');
  }
  return value as ConfigWarning[];
}

export function validatePlaybackRate(value: unknown, path = 'playbackRate'): number {
  return finite(value, path, [PLAYBACK_RATE_MIN, PLAYBACK_RATE_MAX], 'E_BAD_CONFIG');
}

export function validateStaticFeatures(value: unknown, path = 'staticFeatures'): StaticFeatures {
  const record = object(value, path);
  required(record, [
    'frontWeightPct', 'frontRollStiffnessPct', 'aeroBalancePct', 'aeroLevel',
    'aeroClA', 'aeroCdA', 'downforceAt300N', 'dragAt300N', 'frequencies',
    'heaveDampingRatio', 'dampingRatio', 'rideHeightStaticMm', 'bumpStopGapMm',
    'levelLoads', 'suspKinematicsSweep',
  ], path);
  for (const key of [
    'frontWeightPct', 'frontRollStiffnessPct', 'aeroBalancePct', 'aeroLevel',
    'aeroClA', 'aeroCdA', 'downforceAt300N', 'dragAt300N', 'heaveDampingRatio',
  ]) {
    finite(record[key], `${path}.${key}`, undefined, 'E_BAD_MESSAGE');
  }
  const freq = object(record.frequencies, `${path}.frequencies`);
  for (const key of ['heave', 'roll', 'pitch']) {
    finite(freq[key], `${path}.frequencies.${key}`, undefined, 'E_BAD_MESSAGE');
  }
  for (const pairKey of ['dampingRatio', 'rideHeightStaticMm', 'bumpStopGapMm']) {
    const pair = object(record[pairKey], `${path}.${pairKey}`);
    finite(pair.front, `${path}.${pairKey}.front`, undefined, 'E_BAD_MESSAGE');
    finite(pair.rear, `${path}.${pairKey}.rear`, undefined, 'E_BAD_MESSAGE');
  }
  numbers(record.levelLoads, `${path}.levelLoads`, 4);
  const sweep = object(record.suspKinematicsSweep, `${path}.suspKinematicsSweep`);
  for (const axle of ['front', 'rear']) {
    const points = sweep[axle];
    if (!Array.isArray(points) || points.length === 0) {
      fail('E_BAD_MESSAGE', `${path}.suspKinematicsSweep.${axle}`, 'non-empty point array required');
    }
    for (const [index, ptVal] of points.entries()) {
      const pt = object(ptVal, `${path}.suspKinematicsSweep.${axle}[${index}]`);
      finite(pt.bumpMm, `${path}.suspKinematicsSweep.${axle}[${index}].bumpMm`, undefined, 'E_BAD_MESSAGE');
      if (pt.motionRatio !== null) {
        finite(pt.motionRatio, `${path}.suspKinematicsSweep.${axle}[${index}].motionRatio`, undefined, 'E_BAD_MESSAGE');
      }
      finite(pt.camberDeltaDeg, `${path}.suspKinematicsSweep.${axle}[${index}].camberDeltaDeg`, undefined, 'E_BAD_MESSAGE');
      finite(pt.bumpSteerDeg, `${path}.suspKinematicsSweep.${axle}[${index}].bumpSteerDeg`, undefined, 'E_BAD_MESSAGE');
      boolean(pt.ok, `${path}.suspKinematicsSweep.${axle}[${index}].ok`, 'E_BAD_MESSAGE');
    }
  }
  return value as StaticFeatures;
}

export function validateBackendReady(value: unknown, expected?: {
  sessionId: string; epoch: number; transport?: 'shared' | 'transferable';
}): BackendReady {
  const record = object(value, 'ready');
  required(record, ['protocolVersion', 'sessionId', 'epoch', 'backend', 'transport', 'capabilities',
    'config', 'revisions', 'physicsConfigHash', 'experimentConfigHash', 'effectiveStep',
    'inputEventSeq', 'staticFeatures', 'warnings'], 'ready');
  if (record.protocolVersion !== 5) fail('E_PROTOCOL_VERSION', 'ready.protocolVersion', '5 required');
  string(record.sessionId, 'ready.sessionId');
  integer(record.epoch, 'ready.epoch', 1);
  if (expected && (record.sessionId !== expected.sessionId || record.epoch !== expected.epoch)) {
    fail('E_BAD_MESSAGE', 'ready', 'session or epoch mismatch');
  }
  enumeration(record.backend, ['wasm-worker', 'tauri-hybrid'], 'ready.backend', 'E_BAD_MESSAGE');
  const transport = enumeration(record.transport, ['shared', 'transferable'], 'ready.transport', 'E_BAD_MESSAGE');
  if (expected?.transport && transport !== expected.transport) fail('E_BAD_MESSAGE', 'ready.transport', 'transport mismatch');
  const capabilities = object(record.capabilities, 'ready.capabilities');
  for (const key of ['sharedTransport', 'transferableTransport', 'nativeSweep', 'workerPoolSweep']) {
    boolean(capabilities[key], `ready.capabilities.${key}`, 'E_BAD_MESSAGE');
  }
  integer(capabilities.maxSweepWorkers, 'ready.capabilities.maxSweepWorkers', 1);
  validateRigConfig(record.config);
  validateRevisionToken(record.revisions, 'ready.revisions');
  hash(record.physicsConfigHash, 'ready.physicsConfigHash');
  hash(record.experimentConfigHash, 'ready.experimentConfigHash');
  if (record.effectiveStep !== 0 || record.inputEventSeq !== 0) fail('E_BAD_MESSAGE', 'ready', 'zero initial counters required');
  validateStaticFeatures(record.staticFeatures, 'ready.staticFeatures');
  warnings(record.warnings);
  return value as BackendReady;
}

export function validateProtocolError(value: unknown): ProtocolError {
  const record = object(value, 'error');
  required(record, ['code', 'sessionId', 'requestId', 'fatal', 'message', 'details'], 'error');
  if (typeof record.code !== 'string' || !(PROTOCOL_ERROR_CODES as readonly string[]).includes(record.code)) {
    fail('E_BAD_MESSAGE', 'error.code', 'frozen error code required');
  }
  if (record.sessionId !== null && typeof record.sessionId !== 'string') fail('E_BAD_MESSAGE', 'error.sessionId', 'string/null required');
  if (record.requestId !== null && typeof record.requestId !== 'string') fail('E_BAD_MESSAGE', 'error.requestId', 'string/null required');
  boolean(record.fatal, 'error.fatal', 'E_BAD_MESSAGE');
  if (typeof record.message !== 'string') fail('E_BAD_MESSAGE', 'error.message', 'string required');
  if (record.details !== null) object(record.details, 'error.details');
  return value as ProtocolError;
}

export function validateCommandAck(value: unknown, expected?: {
  sessionId?: string; epoch?: number; requestId?: string; command?: string;
}): CommandAck {
  const record = object(value, 'ack');
  required(record, ['sessionId', 'epoch', 'requestId', 'command', 'applied', 'effectiveStep',
    'inputEventSeq', 'frameSeq', 'revisions', 'warnings'], 'ack');
  string(record.sessionId, 'ack.sessionId');
  integer(record.epoch, 'ack.epoch', 1);
  string(record.requestId, 'ack.requestId');
  if (expected && ((expected.sessionId !== undefined && record.sessionId !== expected.sessionId)
      || (expected.epoch !== undefined && record.epoch !== expected.epoch)
      || (expected.requestId !== undefined && record.requestId !== expected.requestId))) {
    fail('E_BAD_MESSAGE', 'ack', 'response identity mismatch');
  }
  if (typeof record.command !== 'string' || !BACKEND_COMMANDS.has(record.command)
      || (expected?.command && record.command !== expected.command)) {
    fail('E_BAD_MESSAGE', 'ack.command', 'unexpected command');
  }
  boolean(record.applied, 'ack.applied', 'E_BAD_MESSAGE');
  integer(record.effectiveStep, 'ack.effectiveStep');
  integer(record.inputEventSeq, 'ack.inputEventSeq');
  if (record.frameSeq !== null) integer(record.frameSeq, 'ack.frameSeq', 1);
  validateRevisionToken(record.revisions, 'ack.revisions');
  warnings(record.warnings);
  if (record.command === 'configure') {
    const config = value as ConfigAck;
    validateRigConfig(config.config);
    hash(config.physicsConfigHash, 'ack.physicsConfigHash');
    hash(config.experimentConfigHash, 'ack.experimentConfigHash');
    validateStaticFeatures(config.staticFeatures, 'ack.staticFeatures');
  }
  if (record.command === 'input') {
    const input = value as InputAck;
    validateInput(input.input);
    if (input.effectiveLoop !== null) boolean(input.effectiveLoop, 'ack.effectiveLoop', 'E_BAD_MESSAGE');
    hash(input.experimentConfigHash, 'ack.experimentConfigHash');
  }
  if (record.command === 'sweepApply' && record.staticFeatures !== undefined) {
    validateStaticFeatures(record.staticFeatures, 'ack.staticFeatures');
  }
  return value as CommandAck;
}

export function validateReplayClosedPayload(value: unknown): ReplayClosedPayload | null {
  if (value === null || value === undefined) return null;
  const record = object(value, 'replayClosed');
  required(record, ['revisions', 'running'], 'replayClosed');
  const revisions = validateRevisionToken(record.revisions, 'replayClosed.revisions');
  const running = boolean(record.running, 'replayClosed.running', 'E_BAD_MESSAGE');
  return { revisions, running };
}

function validateTrimResult(value: unknown): void {
  const result = object(value, 'trim.result');
  required(result, ['regime', 'feasible', 'reason', 'limitAxle', 'limitLabel', 'speedKph',
    'targetLatG', 'achievedLatG', 'maxLatG', 'turnRadiusM', 'u0', 'x0', 'aero',
    'rideHeightMm', 'bottomed', 'residual', 'iterations'], 'trim.result');
  enumeration(result.regime, ['static', 'cruise', 'corner'], 'trim.result.regime', 'E_BAD_MESSAGE');
  boolean(result.feasible, 'trim.result.feasible', 'E_BAD_MESSAGE');
  if (result.reason !== null) enumeration(result.reason,
    ['power', 'traction', 'grip', 'steer', 'lift', 'speed', 'unsupported', 'residual'],
    'trim.result.reason', 'E_BAD_MESSAGE');
  if (result.limitAxle !== null) enumeration(result.limitAxle, ['front', 'rear'], 'trim.result.limitAxle', 'E_BAD_MESSAGE');
  if (typeof result.limitLabel !== 'string') fail('E_BAD_MESSAGE', 'trim.result.limitLabel', 'string required');
  for (const key of ['speedKph', 'targetLatG', 'achievedLatG', 'maxLatG', 'turnRadiusM']) {
    finite(result[key], `trim.result.${key}`, undefined, 'E_BAD_MESSAGE');
  }
  const u0 = object(result.u0, 'trim.result.u0');
  for (const key of ['steerDeg', 'throttle', 'brake', 'rackShift']) finite(u0[key], `trim.result.u0.${key}`, undefined, 'E_BAD_MESSAGE');
  const x0 = object(result.x0, 'trim.result.x0');
  for (const key of ['heave', 'pitch', 'roll', 'betaRad', 'betaDeg', 'yawRate']) finite(x0[key], `trim.result.x0.${key}`, undefined, 'E_BAD_MESSAGE');
  numbers(x0.wheelOmega, 'trim.result.x0.wheelOmega', 4);
  numbers(x0.kappa, 'trim.result.x0.kappa', 4);
  numbers(x0.sigmaY, 'trim.result.x0.sigmaY', 4);
  const aero = object(result.aero, 'trim.result.aero');
  for (const key of ['downforceN', 'dragN', 'downforceFrontEqN', 'downforceRearEqN', 'xCoP']) {
    finite(aero[key], `trim.result.aero.${key}`, undefined, 'E_BAD_MESSAGE');
  }
  const ride = object(result.rideHeightMm, 'trim.result.rideHeightMm');
  finite(ride.front, 'trim.result.rideHeightMm.front', undefined, 'E_BAD_MESSAGE');
  finite(ride.rear, 'trim.result.rideHeightMm.rear', undefined, 'E_BAD_MESSAGE');
  boolean(result.bottomed, 'trim.result.bottomed', 'E_BAD_MESSAGE');
  if (typeof result.residual !== 'number' || Number.isNaN(result.residual) || result.residual < 0) {
    fail('E_BAD_MESSAGE', 'trim.result.residual', 'non-negative number or +Infinity required');
  }
  integer(result.iterations, 'trim.result.iterations');
}

export function validateTrimResponse(value: unknown, requestId: string): TrimResponse {
  const record = object(value, 'trim');
  if (record.requestId !== requestId) fail('E_BAD_MESSAGE', 'trim.requestId', 'request mismatch');
  validateTrimResult(record.result);
  validateRevisionToken(record.revisions, 'trim.revisions');
  hash(record.physicsConfigHash, 'trim.physicsConfigHash');
  hash(record.experimentConfigHash, 'trim.experimentConfigHash');
  integer(record.effectiveStep, 'trim.effectiveStep');
  return value as TrimResponse;
}

export function validateReplaySessionInfo(value: unknown, requestId?: string): ReplaySessionInfo {
  const record = object(value, 'replay');
  required(record, ['replaySessionId', 'sessionId', 'source', 'active', 'sampleIndex', 'sampleCount',
    'segment', 't', 'liveTime', 'stepCount', 'inputEventSeq', 'revisions', 'physicsConfigHash',
    'experimentConfigHash'], 'replay');
  string(record.replaySessionId, 'replay.replaySessionId');
  string(record.sessionId, 'replay.sessionId');
  const source = enumeration(record.source, ['live-ring', 'fs01replay'], 'replay.source', 'E_BAD_MESSAGE');
  boolean(record.active, 'replay.active', 'E_BAD_MESSAGE');
  const sampleCount = integer(record.sampleCount, 'replay.sampleCount', 1);
  const maxSamples = source === 'fs01replay' ? EPISODE_BUNDLE_MAX_SAMPLES : 6000;
  if (sampleCount > maxSamples) fail('E_BAD_MESSAGE', 'replay.sampleCount', `<=${maxSamples} required`);
  const sampleIndex = integer(record.sampleIndex, 'replay.sampleIndex');
  if (sampleIndex >= sampleCount) fail('E_BAD_MESSAGE', 'replay.sampleIndex', 'outside sample count');
  integer(record.segment, 'replay.segment');
  finite(record.t, 'replay.t', undefined, 'E_BAD_MESSAGE');
  finite(record.liveTime, 'replay.liveTime', undefined, 'E_BAD_MESSAGE');
  integer(record.stepCount, 'replay.stepCount');
  integer(record.inputEventSeq, 'replay.inputEventSeq');
  validateRevisionToken(record.revisions, 'replay.revisions');
  hash(record.physicsConfigHash, 'replay.physicsConfigHash');
  hash(record.experimentConfigHash, 'replay.experimentConfigHash');
  void requestId;
  return value as ReplaySessionInfo;
}

export function validateSweepProgress(value: unknown): SweepProgressEvent {
  const record = object(value, 'sweepProgress');
  string(record.runId, 'sweepProgress.runId');
  const total = integer(record.total, 'sweepProgress.total', 1);
  const completed = integer(record.completedCount, 'sweepProgress.completedCount');
  if (completed > total) fail('E_BAD_MESSAGE', 'sweepProgress.completedCount', 'exceeds total');
  if (record.lastCellIndex !== null) {
    const index = integer(record.lastCellIndex, 'sweepProgress.lastCellIndex');
    if (index >= total) fail('E_BAD_MESSAGE', 'sweepProgress.lastCellIndex', 'outside sweep grid');
  }
  return value as SweepProgressEvent;
}

export function validateSweepCell(value: unknown): SweepCellEvent {
  const record = object(value, 'sweepCell');
  string(record.runId, 'sweepCell.runId');
  integer(record.cellIndex, 'sweepCell.cellIndex');
  const status = integer(record.status, 'sweepCell.status');
  if (status > 5) fail('E_BAD_MESSAGE', 'sweepCell.status', '0..5 required');
  if (!Array.isArray(record.metrics)) fail('E_BAD_MESSAGE', 'sweepCell.metrics', 'number array required');
  for (const [index, metric] of record.metrics.entries()) {
    sampleNumber(metric, `sweepCell.metrics[${index}]`, status !== 0);
  }
  return value as SweepCellEvent;
}

export function validateSweepResult(value: unknown, requestId?: string): SweepResultV1 {
  const record = object(value, 'sweepResult');
  required(record, ['runId', 'status', 'axes', 'metrics', 'cellStatus', 'cellTrim',
    'physicsConfigHash', 'experimentConfigHash', 'sweepRequestHash', 'durationS', 'stepHz',
    'seed', 'totalSteps', 'activeSteps', 'tailSteps', 'sampleStride', 'completedCount',
    'error', 'baseRevisions', 'baseInputEventSeq'], 'sweepResult');
  string(record.runId, 'sweepResult.runId');
  const status = enumeration(record.status, ['completed', 'cancelled', 'failed'], 'sweepResult.status', 'E_BAD_MESSAGE');
  if (!Array.isArray(record.axes) || record.axes.length !== 2) fail('E_BAD_MESSAGE', 'sweepResult.axes', 'two axes required');
  let cells = 1;
  const axisPaths = new Set<string>();
  for (const [index, axis] of record.axes.entries()) {
    const item = object(axis, `sweepResult.axes[${index}]`);
    const axisPath = string(item.path, `sweepResult.axes[${index}].path`);
    if (!Object.prototype.hasOwnProperty.call(SETUP_NUMERIC_RANGES, axisPath)) {
      fail('E_BAD_MESSAGE', `sweepResult.axes[${index}].path`, 'numeric setup path required');
    }
    if (axisPaths.has(axisPath)) {
      fail('E_BAD_MESSAGE', 'sweepResult.axes', 'axes must differ');
    }
    axisPaths.add(axisPath);
    finite(item.start, 'sweepResult.axes.start', undefined, 'E_BAD_MESSAGE');
    finite(item.end, 'sweepResult.axes.end', undefined, 'E_BAD_MESSAGE');
    const count = integer(item.count, 'sweepResult.axes.count', 16);
    if (count > 48) fail('E_BAD_MESSAGE', 'sweepResult.axes.count', '<=48 required');
    const values = numbers(item.values, 'sweepResult.axes.values', count);
    if (values[0] !== item.start || values[count - 1] !== item.end) fail('E_BAD_MESSAGE', 'sweepResult.axes.values', 'endpoints mismatch');
    cells *= count;
  }
  if (!Array.isArray(record.metrics) || record.metrics.length === 0) {
    fail('E_BAD_MESSAGE', 'sweepResult.metrics', 'at least one metric required');
  }
  const seenMetrics = new Set<string>();
  for (const [index, metric] of record.metrics.entries()) {
    const item = object(metric, `sweepResult.metrics[${index}]`);
    if (typeof item.metric !== 'string' || !SWEEP_METRICS.has(item.metric) || seenMetrics.has(item.metric)) {
      fail('E_BAD_MESSAGE', `sweepResult.metrics[${index}].metric`, 'unique known metric required');
    }
    seenMetrics.add(item.metric);
    if (!(item.values instanceof Float64Array) || item.values.length !== cells) {
      fail('E_BAD_MESSAGE', `sweepResult.metrics[${index}].values`, `Float64Array(${cells}) required`);
    }
  }
  if (!(record.cellStatus instanceof Uint16Array) || record.cellStatus.length !== cells) fail('E_BAD_MESSAGE', 'sweepResult.cellStatus', `Uint16Array(${cells}) required`);
  const cellStatus = record.cellStatus;
  for (const [index, cellStat] of cellStatus.entries()) {
    if (cellStat > 5) fail('E_BAD_MESSAGE', `sweepResult.cellStatus[${index}]`, '0..5 required');
  }
  if (!Array.isArray(record.cellTrim) || record.cellTrim.length !== cells) fail('E_BAD_MESSAGE', 'sweepResult.cellTrim', `${cells} cells required`);
  for (const [metricIndex, metric] of record.metrics.entries()) {
    const values = (metric as { values: Float64Array }).values;
    for (let cellIndex = 0; cellIndex < cells; cellIndex += 1) {
      sampleNumber(values[cellIndex],
        `sweepResult.metrics[${metricIndex}].values[${cellIndex}]`, cellStatus[cellIndex] !== 0);
    }
  }
  for (const [index, trim] of record.cellTrim.entries()) {
    const item = object(trim, `sweepResult.cellTrim[${index}]`);
    const allowNaN = cellStatus[index] !== 0;
    sampleNumber(item.achievedLatG, `sweepResult.cellTrim[${index}].achievedLatG`, allowNaN);
    sampleNumber(item.maxLatG, `sweepResult.cellTrim[${index}].maxLatG`, allowNaN);
    if (item.limitAxle !== null) enumeration(item.limitAxle, ['front', 'rear'], `sweepResult.cellTrim[${index}].limitAxle`, 'E_BAD_MESSAGE');
  }
  hash(record.physicsConfigHash, 'sweepResult.physicsConfigHash');
  hash(record.experimentConfigHash, 'sweepResult.experimentConfigHash');
  hash(record.sweepRequestHash, 'sweepResult.sweepRequestHash');
  finite(record.durationS, 'sweepResult.durationS', undefined, 'E_BAD_MESSAGE');
  if (![500, 1000, 2000].includes(record.stepHz as number)) fail('E_BAD_MESSAGE', 'sweepResult.stepHz', 'invalid step rate');
  integer(record.seed, 'sweepResult.seed');
  for (const key of ['totalSteps', 'activeSteps', 'tailSteps', 'sampleStride', 'completedCount', 'baseInputEventSeq']) {
    integer(record[key], `sweepResult.${key}`);
  }
  if ((record.completedCount as number) > cells) {
    fail('E_BAD_MESSAGE', 'sweepResult.completedCount', `<= ${cells} required`);
  }
  if (status === 'completed' && record.error !== null) {
    fail('E_BAD_MESSAGE', 'sweepResult.error', 'must be null for completed sweep');
  }
  if (status === 'failed' && record.error === null) {
    fail('E_BAD_MESSAGE', 'sweepResult.error', 'ProtocolError required for failed sweep');
  }
  if (record.error !== null) validateProtocolError(record.error);
  validateRevisionToken(record.baseRevisions, 'sweepResult.baseRevisions');
  void requestId;
  return value as SweepResultV1;
}

function validateFramePairSnapshot(value: unknown): FramePairSnapshot {
  const record = object(value, 'snapshot.frame');
  const frameSeq = integer(record.frameSeq, 'snapshot.frame.frameSeq', 1);
  if (!(record.core instanceof ArrayBuffer) || record.core.byteLength !== CORE_FRAME_BYTE_LENGTH
      || !(record.extension instanceof ArrayBuffer) || record.extension.byteLength !== FRAME_EXTENSION_BYTE_LENGTH) {
    fail('E_BUFFER_DETACHED', 'snapshot.frame', 'invalid frame buffer pair');
  }
  if (readFrameHeader(new Float64Array(record.core)).frameSeq !== frameSeq) {
    fail('E_SNAPSHOT_INVALID', 'snapshot.frame.frameSeq', 'core sequence mismatch');
  }
  return value as FramePairSnapshot;
}

export function validateTelemetrySnapshot(value: unknown): TelemetrySnapshotV1 {
  const record = object(value, 'snapshot');
  required(record, ['replay', 'frame', 'diagnostics', 'summary', 'warnings'], 'snapshot');
  object(record.replay, 'snapshot.replay');
  validateFramePairSnapshot(record.frame);
  const diagnostics = object(record.diagnostics, 'snapshot.diagnostics');
  required(diagnostics, ['fallbackReason', 'motionRatioState', 'rockerFeasible', 'solverOk'], 'snapshot.diagnostics');
  if (!Array.isArray(diagnostics.fallbackReason) || diagnostics.fallbackReason.length !== 4) {
    fail('E_SNAPSHOT_INVALID', 'snapshot.diagnostics.fallbackReason', '4 elements required');
  }
  for (const [index, item] of diagnostics.fallbackReason.entries()) {
    if (item !== null && typeof item !== 'string') {
      fail('E_SNAPSHOT_INVALID', `snapshot.diagnostics.fallbackReason[${index}]`, 'string or null required');
    }
  }
  if (!Array.isArray(diagnostics.motionRatioState) || diagnostics.motionRatioState.length !== 4) {
    fail('E_SNAPSHOT_INVALID', 'snapshot.diagnostics.motionRatioState', '4 elements required');
  }
  for (const [index, item] of diagnostics.motionRatioState.entries()) {
    if (item !== 'ok' && item !== 'unavailable') {
      fail('E_SNAPSHOT_INVALID', `snapshot.diagnostics.motionRatioState[${index}]`, "'ok' or 'unavailable' required");
    }
  }
  if (!Array.isArray(diagnostics.rockerFeasible) || diagnostics.rockerFeasible.length !== 4) {
    fail('E_SNAPSHOT_INVALID', 'snapshot.diagnostics.rockerFeasible', '4 elements required');
  }
  for (const [index, item] of diagnostics.rockerFeasible.entries()) {
    boolean(item, `snapshot.diagnostics.rockerFeasible[${index}]`, 'E_SNAPSHOT_INVALID');
  }
  boolean(diagnostics.solverOk, 'snapshot.diagnostics.solverOk', 'E_SNAPSHOT_INVALID');
  if (record.summary !== null) {
    const summary = object(record.summary, 'snapshot.summary');
    if ('departure' in summary && summary.departure !== undefined && summary.departure !== null) {
      validateDepartureDiagnosis(summary.departure, 'snapshot.summary.departure', 'E_SNAPSHOT_INVALID');
    }
  }
  warnings(record.warnings);
  return value as TelemetrySnapshotV1;
}

export function validateInputPatch(value: unknown): InputPatch {
  const record = object(value, 'inputPatch', 'E_BAD_CONFIG');
  for (const key of Object.keys(record)) {
    if (!(INPUT_V3_FIELDS as readonly string[]).includes(key)) fail('E_BAD_CONFIG', `inputPatch.${key}`, 'unknown field');
  }
  for (const [key, range] of Object.entries(INPUT_RANGES)) {
    if (key in record) finite(record[key], `inputPatch.${key}`, range);
  }
  for (const key of ['steerHold', 'excitationLoop']) {
    if (key in record) boolean(record[key], `inputPatch.${key}`);
  }
  if ('excitation' in record && record.excitation !== null) {
    const excitation = object(record.excitation, 'inputPatch.excitation', 'E_BAD_CONFIG');
    for (const key of Object.keys(excitation)) {
      if (!EXCITATION_SPEC_KEYS.has(key)) {
        fail('E_BAD_CONFIG', `inputPatch.excitation.${key}`, 'unknown field');
      }
    }
    required(excitation, ['kind', 'params'], 'inputPatch.excitation', 'E_BAD_CONFIG');
    enumeration(excitation.kind, [...EXCITATION_KINDS], 'inputPatch.excitation.kind');
    if ('startTime' in excitation && excitation.startTime !== null) {
      finite(excitation.startTime, 'inputPatch.excitation.startTime', [0, Number.MAX_SAFE_INTEGER]);
    }
    let explicitDuration: number | null = null;
    if ('duration' in excitation && excitation.duration !== null) {
      explicitDuration = finite(excitation.duration, 'inputPatch.excitation.duration', [0.05, Number.MAX_SAFE_INTEGER]);
    }
    if ('loop' in excitation && excitation.loop !== null) {
      boolean(excitation.loop, 'inputPatch.excitation.loop');
    }
    if ('loopMode' in excitation && excitation.loopMode !== null) {
      enumeration(excitation.loopMode, ['continuous', 'reset'], 'inputPatch.excitation.loopMode');
    }
    if ('cycleCount' in excitation && excitation.cycleCount !== null) {
      integer(excitation.cycleCount, 'inputPatch.excitation.cycleCount', 1, 'E_BAD_CONFIG');
    }
    const params = object(excitation.params, 'inputPatch.excitation.params', 'E_BAD_CONFIG');
    if (Object.prototype.hasOwnProperty.call(params, 'impulseKind')) {
      fail('E_BAD_CONFIG', 'inputPatch.excitation.params.impulseKind', 'derived field is forbidden');
    }
    for (const key of Object.keys(params)) {
      if (!EXCITATION_PARAM_INPUT_KEYS.has(key)) {
        fail('E_BAD_CONFIG', `inputPatch.excitation.params.${key}`, 'unknown field');
      }
    }
    for (const [key, range] of Object.entries(PARAM_RANGES)) {
      if (key in params) finite(params[key], `inputPatch.excitation.params.${key}`, range);
    }
    if ('cycles' in params) {
      integer(params.cycles, 'inputPatch.excitation.params.cycles', 1, 'E_BAD_CONFIG');
    }
    if ('side' in params) {
      enumeration(params.side, ['left', 'right'], 'inputPatch.excitation.params.side');
    }
    if ('speedHold' in params) {
      boolean(params.speedHold, 'inputPatch.excitation.params.speedHold');
    }
    if (explicitDuration !== null && 'sweepDuration' in params) {
      const maxSweepDuration = Math.max(0.2, explicitDuration);
      if ((params.sweepDuration as number) > maxSweepDuration) {
        fail('E_BAD_CONFIG', 'inputPatch.excitation.params.sweepDuration', `must be <= ${maxSweepDuration}`);
      }
    }
  }
  if ('program' in record && record.program !== undefined && record.program !== null) {
    validateExcitationProgram(record.program, 'inputPatch.program', 'E_BAD_CONFIG');
  }
  return value as InputPatch;
}

export function validateOpenReplayRequest(value: unknown): OpenReplayRequest {
  const record = object(value, 'replayOpen');
  if (record.source === 'live-ring') {
    if (record.initialSampleIndex !== null) integer(record.initialSampleIndex, 'replayOpen.initialSampleIndex');
  } else if (record.source === 'fs01replay') {
    if (!(record.data instanceof ArrayBuffer)) fail('E_BAD_MESSAGE', 'replayOpen.data', 'ArrayBuffer required');
    for (const key of ['expectedPhysicsConfigHash', 'expectedExperimentConfigHash']) {
      if (record[key] !== null) hash(record[key], `replayOpen.${key}`);
    }
  } else fail('E_BAD_MESSAGE', 'replayOpen.source', 'unknown source');
  return value as OpenReplayRequest;
}

export function validateExportReplayOptions(value?: unknown): ExportReplayOptions {
  if (value === undefined) return {};
  const record = object(value, 'replayExport');
  if (record.format !== undefined) {
    enumeration(record.format, ['fs01replay', 'csv'], 'replayExport.format', 'E_BAD_MESSAGE');
  }
  if (record.compression !== undefined) {
    enumeration(record.compression, ['none', 'gzip'], 'replayExport.compression', 'E_BAD_MESSAGE');
  }
  if (record.source !== undefined) {
    enumeration(record.source, ['live-ring', 'active-replay'], 'replayExport.source', 'E_BAD_MESSAGE');
  }
  if (record.source === 'active-replay') {
    string(record.replaySessionId, 'replayExport.replaySessionId');
  } else if (record.replaySessionId !== undefined && record.replaySessionId !== null) {
    string(record.replaySessionId, 'replayExport.replaySessionId');
  }
  return value as ExportReplayOptions;
}

export function validateReplayExportResult(value: unknown): ReplayExportResult {
  const record = object(value, 'replayExportResult');
  required(record, [
    'format', 'compression', 'mimeType', 'suggestedFileName', 'byteLength',
    'sampleCount', 'physicsConfigHash', 'experimentConfigHash', 'data',
  ], 'replayExportResult');
  const format = enumeration(record.format, ['fs01replay', 'csv'], 'replayExportResult.format', 'E_BAD_MESSAGE');
  const compression = enumeration(record.compression, ['none', 'gzip'], 'replayExportResult.compression', 'E_BAD_MESSAGE');
  if (format === 'csv' && compression !== 'none') {
    fail('E_BAD_MESSAGE', 'replayExportResult.compression', 'csv export must use compression=none');
  }
  string(record.mimeType, 'replayExportResult.mimeType');
  string(record.suggestedFileName, 'replayExportResult.suggestedFileName');
  if (!(record.data instanceof ArrayBuffer)) {
    fail('E_BUFFER_DETACHED', 'replayExportResult.data', 'ArrayBuffer required');
  }
  const byteLength = integer(record.byteLength, 'replayExportResult.byteLength', 0);
  if (record.data.byteLength !== byteLength) {
    fail('E_BUFFER_DETACHED', 'replayExportResult.byteLength', 'byteLength mismatch');
  }
  const sampleCount = integer(record.sampleCount, 'replayExportResult.sampleCount', 1);
  if (sampleCount > EPISODE_BUNDLE_MAX_SAMPLES) {
    fail('E_BAD_MESSAGE', 'replayExportResult.sampleCount', `<=${EPISODE_BUNDLE_MAX_SAMPLES} required`);
  }
  hash(record.physicsConfigHash, 'replayExportResult.physicsConfigHash');
  hash(record.experimentConfigHash, 'replayExportResult.experimentConfigHash');
  return value as ReplayExportResult;
}

export function validateReplaySeriesData(value: unknown): ReplaySeriesData {
  const record = object(value, 'replaySeries');
  required(record, [
    'replaySessionId', 'source', 'stepHz', 'sampleHz', 'sampleCount', 'stride',
    'physicsConfigHash', 'experimentConfigHash', 'initialInput', 'inputEvents',
    'summary', 'words',
  ], 'replaySeries');
  string(record.replaySessionId, 'replaySeries.replaySessionId');
  const source = enumeration(record.source, ['live-ring', 'fs01replay'], 'replaySeries.source', 'E_BAD_MESSAGE');
  if (![500, 1000, 2000].includes(record.stepHz as number)) {
    fail('E_BAD_MESSAGE', 'replaySeries.stepHz', '500/1000/2000 required');
  }
  if (record.sampleHz !== 100) fail('E_BAD_MESSAGE', 'replaySeries.sampleHz', '100 required');
  const sampleCount = integer(record.sampleCount, 'replaySeries.sampleCount', 1);
  const maxSamples = source === 'fs01replay' ? EPISODE_BUNDLE_MAX_SAMPLES : 6000;
  if (sampleCount > maxSamples) fail('E_BAD_MESSAGE', 'replaySeries.sampleCount', `<=${maxSamples} required`);
  const stride = record.stride;
  if (stride !== TELEMETRY_SAMPLE_V5_WORD_COUNT && stride !== TELEMETRY_SAMPLE_V6_WORD_COUNT) {
    fail(
      'E_BAD_MESSAGE',
      'replaySeries.stride',
      `${TELEMETRY_SAMPLE_V5_WORD_COUNT} or ${TELEMETRY_SAMPLE_V6_WORD_COUNT} required`,
    );
  }
  const sampleByteLength = stride * F64_BYTES;
  hash(record.physicsConfigHash, 'replaySeries.physicsConfigHash');
  hash(record.experimentConfigHash, 'replaySeries.experimentConfigHash');
  validateInput(record.initialInput);
  if (!Array.isArray(record.inputEvents)) {
    fail('E_BAD_MESSAGE', 'replaySeries.inputEvents', 'array required');
  }
  for (const [index, evVal] of record.inputEvents.entries()) {
    const ev = object(evVal, `replaySeries.inputEvents[${index}]`);
    integer(ev.segment, `replaySeries.inputEvents[${index}].segment`);
    integer(ev.effectiveStep, `replaySeries.inputEvents[${index}].effectiveStep`);
    integer(ev.eventSeq, `replaySeries.inputEvents[${index}].eventSeq`, 1);
    enumeration(ev.kind, ['input', 'stopExcitation', 'reset', 'resetLoop', 'trimApply'],
      `replaySeries.inputEvents[${index}].kind`, 'E_BAD_MESSAGE');
    validateInput(ev.resultingInput);
    if (ev.trim !== null) validateTrimResult(ev.trim);
  }
  if (record.summary !== null) {
    const summary = object(record.summary, 'replaySeries.summary');
    if ('departure' in summary && summary.departure !== undefined && summary.departure !== null) {
      validateDepartureDiagnosis(summary.departure, 'replaySeries.summary.departure', 'E_BAD_MESSAGE');
    }
  }
  if (!(record.words instanceof ArrayBuffer)
      || record.words.byteLength !== sampleCount * sampleByteLength) {
    fail('E_BUFFER_DETACHED', 'replaySeries.words',
      `ArrayBuffer of ${sampleCount * sampleByteLength} bytes required`);
  }
  return value as ReplaySeriesData;
}

export function validateSelfTestExpected(value?: unknown): SelfTestExpected {
  if (value === undefined) return {};
  const record = object(value, 'selfTests.expected');
  if (record.revisions !== undefined) {
    validateRevisionToken(record.revisions, 'selfTests.expected.revisions');
  }
  if (record.physicsConfigHash !== undefined) {
    hash(record.physicsConfigHash, 'selfTests.expected.physicsConfigHash');
  }
  return value as SelfTestExpected;
}

export function validateSelfTestReport(value: unknown): SelfTestReport {
  const record = object(value, 'selfTestReport');
  required(record, [
    'revisions', 'physicsConfigHash', 'total', 'passed', 'allPass',
    'staticCount', 'dynamicCount', 'durationMs', 'tests',
  ], 'selfTestReport');
  validateRevisionToken(record.revisions, 'selfTestReport.revisions');
  hash(record.physicsConfigHash, 'selfTestReport.physicsConfigHash');
  if (record.total !== 30) fail('E_BAD_MESSAGE', 'selfTestReport.total', '30 required');
  if (record.staticCount !== 14) fail('E_BAD_MESSAGE', 'selfTestReport.staticCount', '14 required');
  if (record.dynamicCount !== 16) fail('E_BAD_MESSAGE', 'selfTestReport.dynamicCount', '16 required');
  const passed = integer(record.passed, 'selfTestReport.passed', 0);
  if (passed > 30) fail('E_BAD_MESSAGE', 'selfTestReport.passed', '<=30 required');
  const allPass = boolean(record.allPass, 'selfTestReport.allPass', 'E_BAD_MESSAGE');
  if (allPass !== (passed === 30)) fail('E_BAD_MESSAGE', 'selfTestReport.allPass', 'must equal passed === 30');
  finite(record.durationMs, 'selfTestReport.durationMs', [0, Number.MAX_SAFE_INTEGER], 'E_BAD_MESSAGE');
  if (!Array.isArray(record.tests) || record.tests.length !== 30) {
    fail('E_BAD_MESSAGE', 'selfTestReport.tests', '30 items required');
  }
  let okCount = 0;
  for (const [index, itemVal] of record.tests.entries()) {
    const item = object(itemVal, `selfTestReport.tests[${index}]`);
    string(item.id, `selfTestReport.tests[${index}].id`);
    const expectedGroup = index < 14 ? 'static' : 'dynamic';
    if (item.group !== expectedGroup) {
      fail('E_BAD_MESSAGE', `selfTestReport.tests[${index}].group`, `${expectedGroup} required`);
    }
    string(item.name, `selfTestReport.tests[${index}].name`);
    if (boolean(item.ok, `selfTestReport.tests[${index}].ok`, 'E_BAD_MESSAGE')) okCount += 1;
  }
  if (okCount !== passed) fail('E_BAD_MESSAGE', 'selfTestReport.passed', 'passed count mismatch');
  return value as SelfTestReport;
}

export function validateTelemetrySamplesPayload(
  value: unknown,
  sampleWordCount?: TelemetrySampleStride,
): TelemetrySamplesPayload {
  const record = object(value, 'telemetrySamples');
  required(record, ['experimentConfigHash', 'segment', 'sampleCount', 'reset', 'words'], 'telemetrySamples');
  hash(record.experimentConfigHash, 'telemetrySamples.experimentConfigHash');
  integer(record.segment, 'telemetrySamples.segment');
  const sampleCount = integer(record.sampleCount, 'telemetrySamples.sampleCount');
  if (sampleCount > 6000) fail('E_BAD_MESSAGE', 'telemetrySamples.sampleCount', '<=6000 required');
  const reset = boolean(record.reset, 'telemetrySamples.reset', 'E_BAD_MESSAGE');
  if (sampleCount === 0 && !reset) {
    fail('E_BAD_MESSAGE', 'telemetrySamples', 'non-empty batch or reset required');
  }
  const detached = !(record.words instanceof ArrayBuffer)
    || ('detached' in record.words && (record.words as ArrayBuffer & { detached?: boolean }).detached);
  if (detached) {
    fail('E_BUFFER_DETACHED', 'telemetrySamples.words', 'non-detached ArrayBuffer required');
  }
  const byteLength = (record.words as ArrayBuffer).byteLength;
  const expectedValid = sampleWordCount !== undefined
    ? byteLength === sampleCount * sampleWordCount * F64_BYTES
    : (byteLength === sampleCount * TELEMETRY_SAMPLE_V5_BYTE_LENGTH
      || byteLength === sampleCount * TELEMETRY_SAMPLE_V6_BYTE_LENGTH);
  if (!expectedValid) {
    const expectedDesc = sampleWordCount !== undefined
      ? `${sampleCount * sampleWordCount * F64_BYTES}`
      : `${sampleCount * TELEMETRY_SAMPLE_V5_BYTE_LENGTH} or ${sampleCount * TELEMETRY_SAMPLE_V6_BYTE_LENGTH}`;
    fail('E_BUFFER_DETACHED', 'telemetrySamples.words', `ArrayBuffer of ${expectedDesc} bytes required`);
  }
  try {
    new Float64Array(record.words as ArrayBuffer);
  } catch (error) {
    throw new ProtocolException('E_BUFFER_DETACHED', 'Invalid telemetrySamples.words: buffer is detached', {
      details: { path: 'telemetrySamples.words' },
      cause: error,
    });
  }
  return value as TelemetrySamplesPayload;
}

export function validateSweepCellApplyRequest(value: unknown): SweepCellApplyRequest {
  const record = object(value, 'sweepApply');
  string(record.runId, 'sweepApply.runId');
  integer(record.cellIndex, 'sweepApply.cellIndex');
  const expected = object(record.expected, 'sweepApply.expected');
  validateRevisionToken(expected.revisions, 'sweepApply.expected.revisions');
  hash(expected.physicsConfigHash, 'sweepApply.expected.physicsConfigHash');
  if (expected.experimentConfigHash !== undefined) {
    hash(expected.experimentConfigHash, 'sweepApply.expected.experimentConfigHash');
  }
  if (expected.inputEventSeq !== undefined) {
    integer(expected.inputEventSeq, 'sweepApply.expected.inputEventSeq');
  }
  return value as SweepCellApplyRequest;
}

function steps(value: number, stepHz: number, stride: number, path: string): number {
  const raw = value * stepHz;
  const rounded = Math.round(raw);
  if (!Number.isSafeInteger(rounded) || Math.abs(raw - rounded) > 1e-9 || rounded % stride !== 0) {
    fail('E_SWEEP_INVALID', path, 'integral steps on sample boundary required');
  }
  return rounded;
}

export function validateSweepRequest(value: unknown): SweepRequestV1 {
  const request = object(value, 'sweep', 'E_SWEEP_INVALID');
  required(request, ['runId', 'base', 'baseRevisions', 'baseInputEventSeq', 'axes', 'metrics',
    'durationS', 'stepHz', 'seed', 'tailPolicy'], 'sweep', 'E_SWEEP_INVALID');
  string(request.runId, 'sweep.runId');
  const base = object(request.base, 'sweep.base', 'E_SWEEP_INVALID');
  validateSpec(base.spec);
  validateSetup(base.setup);
  validateCondition(base.condition);
  const input = validateInput(base.input);
  validateRevisionToken(request.baseRevisions, 'sweep.baseRevisions');
  integer(request.baseInputEventSeq, 'sweep.baseInputEventSeq');
  if (!Array.isArray(request.axes) || request.axes.length !== 2) fail('E_SWEEP_INVALID', 'sweep.axes', 'two axes required');
  const paths = new Set<string>();
  for (const [index, axisValue] of request.axes.entries()) {
    const axis = object(axisValue, `sweep.axes[${index}]`, 'E_SWEEP_INVALID');
    if (typeof axis.path !== 'string') fail('E_SWEEP_INVALID', `sweep.axes[${index}].path`, 'numeric setup path required');
    if (paths.has(axis.path)) fail('E_SWEEP_INVALID', 'sweep.axes', 'axes must differ');
    paths.add(axis.path);
    resolveSweepAxisValues(axis as unknown as SweepAxis);
  }
  if (!Array.isArray(request.metrics) || request.metrics.length === 0) fail('E_SWEEP_INVALID', 'sweep.metrics', 'at least one metric required');
  const metrics = new Set<string>();
  for (const metric of request.metrics) {
    if (typeof metric !== 'string' || !SWEEP_METRICS.has(metric) || metrics.has(metric)) {
      fail('E_SWEEP_INVALID', 'sweep.metrics', 'unknown or duplicate metric');
    }
    metrics.add(metric);
  }
  const durationS = finite(request.durationS, 'sweep.durationS', undefined, 'E_SWEEP_INVALID');
  if (durationS <= 0 || durationS > 60) fail('E_SWEEP_INVALID', 'sweep.durationS', '(0,60] required');
  const stepHz = request.stepHz;
  if (stepHz !== 500 && stepHz !== 1000 && stepHz !== 2000) fail('E_SWEEP_INVALID', 'sweep.stepHz', '500/1000/2000 required');
  integer(request.seed, 'sweep.seed', 0, 'E_SWEEP_INVALID');
  if (request.tailPolicy !== 'preset') fail('E_SWEEP_INVALID', 'sweep.tailPolicy', 'preset required');
  const stride = stepHz / 100;
  const totalSteps = steps(durationS, stepHz, stride, 'sweep.durationS');
  let activeSteps = 0;
  let tailSteps = 0;
  if (input.excitation) {
    if (input.excitation.startTime !== 0 || input.excitation.loop || input.excitationLoop) {
      fail('E_SWEEP_INVALID', 'sweep.base.input.excitation', 'non-looping excitation starting at zero required');
    }
    activeSteps = steps(input.excitation.duration, stepHz, stride, 'sweep.excitation.duration');
    const category: 'road' | 'impulse' | 'maneuver' =
      ['kerbStrike', 'kerbSawtooth', 'heaveSweep', 'rollWarp'].includes(input.excitation.kind) ? 'road'
        : ['impulseHeave', 'impulseRoll', 'impulsePitch'].includes(input.excitation.kind) ? 'impulse' : 'maneuver';
    const tailDuration = category === 'road' ? 0.6 : category === 'impulse' ? 1.4 : 0.4;
    tailSteps = steps(tailDuration, stepHz, stride, 'sweep.tailDuration');
  }
  if (totalSteps < activeSteps + tailSteps || totalSteps / stride < 2) {
    fail('E_SWEEP_INVALID', 'sweep.durationS', 'duration does not cover excitation/tail and two samples');
  }
  return value as SweepRequestV1;
}

export function validateTrackGeometrySnapshot(
  value: unknown,
  path = 'geometrySnapshot',
): TrackGeometrySnapshot {
  const record = object(value, path, 'E_BAD_MESSAGE');
  validateSpec(record.spec);
  const setup = object(record.setup, `${path}.setup`, 'E_BAD_MESSAGE');
  for (const key of ['fuelMass', 'frontWeightPct', 'cgHeight', 'cgLateral', 'arbFront', 'arbRear'] as const) {
    finite(setup[key], `${path}.setup.${key}`, SETUP_RANGES[key], 'E_BAD_MESSAGE');
  }
  enumeration(setup.tireCompound, ['C1', 'C3', 'C5', 'Inter'], `${path}.setup.tireCompound`, 'E_BAD_MESSAGE');
  finite(record.slope, `${path}.slope`, CONDITION_RANGES.slope, 'E_BAD_MESSAGE');
  finite(record.bank, `${path}.bank`, CONDITION_RANGES.bank, 'E_BAD_MESSAGE');
  enumeration(record.venue, ['rig', 'provingGround'], `${path}.venue`, 'E_BAD_MESSAGE');
  if (record.configSnapshot !== undefined && record.configSnapshot !== null) {
    const cfg = object(record.configSnapshot, `${path}.configSnapshot`, 'E_BAD_MESSAGE');
    validateSpec(cfg.spec);
    validateSetup(cfg.setup);
    validateCondition(cfg.condition);
    if (cfg.input !== undefined && cfg.input !== null) {
      validateInput(cfg.input);
    }
  }
  return value as TrackGeometrySnapshot;
}

export function validateViewportObserverState(
  value: unknown,
  path = 'viewportObserverState',
): ViewportObserverState {
  const record = object(value, path, 'E_BAD_CONFIG');
  for (const key of [
    'opaqueBody', 'elasticLayer', 'linkageLayer', 'showLabels', 'showLoads',
    'showTireForces', 'showCG', 'showAeroCoP', 'showAeroFlow',
    'showBrakeGlow', 'showSparks', 'showTireMarks',
  ] as const) {
    boolean(record[key], `${path}.${key}`, 'E_BAD_CONFIG');
  }
  enumeration(record.cameraMode, ['preset', 'followOrbit', 'chase'], `${path}.cameraMode`, 'E_BAD_CONFIG');
  if (record.cameraPreset !== null) {
    enumeration(record.cameraPreset, VIEWPORT_CAMERA_PRESETS, `${path}.cameraPreset`, 'E_BAD_CONFIG');
  }
  enumeration(
    record.cameraProjection,
    VIEWPORT_CAMERA_PROJECTIONS,
    `${path}.cameraProjection`,
    'E_BAD_CONFIG',
  );
  enumeration(record.units, ['N', 'kg'], `${path}.units`, 'E_BAD_CONFIG');
  validateGraphicsSettings(record.graphics, `${path}.graphics`, 'E_BAD_CONFIG');
  return value as ViewportObserverState;
}

export function validateEpisodeSolveRequest(
  value: unknown,
  path = 'episodeSolve',
): EpisodeSolveRequest {
  const record = object(value, path, 'E_BAD_CONFIG');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0, 'E_BAD_CONFIG');
  if (
    !Array.isArray(record.tracks)
    || record.tracks.length < 1
    || record.tracks.length > EPISODE_BUNDLE_MAX_TRACKS
  ) {
    fail('E_BAD_CONFIG', `${path}.tracks`, `1..${EPISODE_BUNDLE_MAX_TRACKS} tracks required`);
  }
  const seenIds = new Set<string>();
  for (const [index, trackVal] of record.tracks.entries()) {
    const tr = object(trackVal, `${path}.tracks[${index}]`, 'E_BAD_CONFIG');
    const id = string(tr.id, `${path}.tracks[${index}].id`);
    if (seenIds.has(id)) {
      fail('E_BAD_CONFIG', `${path}.tracks[${index}].id`, `duplicate track id "${id}"`);
    }
    seenIds.add(id);
    if (typeof tr.label !== 'string') {
      fail('E_BAD_CONFIG', `${path}.tracks[${index}].label`, 'string required');
    }
    validateSpec(tr.spec);
    validateSetup(tr.setup);
  }
  validateCondition(record.condition);
  if (record.program !== null) {
    validateExcitationProgram(record.program, `${path}.program`, 'E_BAD_CONFIG');
  }
  if (record.input !== undefined && record.input !== null) {
    validateInput(record.input);
  }
  if (record.durationS !== undefined && record.durationS !== null) {
    finite(record.durationS, `${path}.durationS`, [0.05, 60], 'E_BAD_CONFIG');
  }
  if (record.stepHz !== 500 && record.stepHz !== 1000 && record.stepHz !== 2000) {
    fail('E_BAD_CONFIG', `${path}.stepHz`, '500/1000/2000 required');
  }
  integer(record.seed, `${path}.seed`, 0, 'E_BAD_CONFIG');
  if (record.chunkSamples !== undefined) {
    const chunk = integer(record.chunkSamples, `${path}.chunkSamples`, 1, 'E_BAD_CONFIG');
    if (chunk > EPISODE_BUNDLE_MAX_SAMPLES) {
      fail('E_BAD_CONFIG', `${path}.chunkSamples`, `<=${EPISODE_BUNDLE_MAX_SAMPLES} required`);
    }
  }
  return value as EpisodeSolveRequest;
}

export function validateEpisodeProgressChunk(
  value: unknown,
  path = 'episodeProgress',
): EpisodeProgressChunk {
  const record = object(value, path, 'E_BAD_MESSAGE');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0);
  const trackIndex = integer(record.trackIndex, `${path}.trackIndex`, 0);
  if (trackIndex >= EPISODE_BUNDLE_MAX_TRACKS) {
    fail('E_BAD_MESSAGE', `${path}.trackIndex`, `<${EPISODE_BUNDLE_MAX_TRACKS} required`);
  }
  string(record.trackId, `${path}.trackId`);
  const startSampleIndex = integer(record.startSampleIndex, `${path}.startSampleIndex`, 0);
  const chunkSampleCount = integer(record.chunkSampleCount, `${path}.chunkSampleCount`, 0);
  const solvedSampleCount = integer(record.solvedSampleCount, `${path}.solvedSampleCount`, 0);
  const totalSampleCount = integer(record.totalSampleCount, `${path}.totalSampleCount`, 1);
  if (totalSampleCount > EPISODE_BUNDLE_MAX_SAMPLES) {
    fail('E_BAD_MESSAGE', `${path}.totalSampleCount`, `<=${EPISODE_BUNDLE_MAX_SAMPLES} required`);
  }
  if (startSampleIndex + chunkSampleCount > solvedSampleCount || solvedSampleCount > totalSampleCount) {
    fail('E_BAD_MESSAGE', path, 'inconsistent start/chunk/solved/total sample counts');
  }
  finite(record.progress, `${path}.progress`, [0, 1], 'E_BAD_MESSAGE');

  if (record.framesBuffer !== undefined && record.framesBuffer !== null) {
    const detached = !(record.framesBuffer instanceof ArrayBuffer)
      || ('detached' in record.framesBuffer
        && (record.framesBuffer as ArrayBuffer & { detached?: boolean }).detached);
    if (detached) {
      fail('E_BUFFER_DETACHED', `${path}.framesBuffer`, 'non-detached ArrayBuffer required');
    }
    const expected = chunkSampleCount * FRAME_PAIR_BYTE_LENGTH;
    if ((record.framesBuffer as ArrayBuffer).byteLength !== expected) {
      fail('E_BUFFER_DETACHED', `${path}.framesBuffer`, `ArrayBuffer of ${expected} bytes required`);
    }
  }
  if (record.telemetryBuffer !== undefined && record.telemetryBuffer !== null) {
    const detached = !(record.telemetryBuffer instanceof ArrayBuffer)
      || ('detached' in record.telemetryBuffer
        && (record.telemetryBuffer as ArrayBuffer & { detached?: boolean }).detached);
    if (detached) {
      fail('E_BUFFER_DETACHED', `${path}.telemetryBuffer`, 'non-detached ArrayBuffer required');
    }
    const expected = chunkSampleCount * TELEMETRY_SAMPLE_V6_BYTE_LENGTH;
    if ((record.telemetryBuffer as ArrayBuffer).byteLength !== expected) {
      fail('E_BUFFER_DETACHED', `${path}.telemetryBuffer`, `ArrayBuffer of ${expected} bytes required`);
    }
  }
  return value as EpisodeProgressChunk;
}

export function validateEpisodeSolveComplete(
  value: unknown,
  path = 'episodeComplete',
): EpisodeSolveComplete {
  const record = object(value, path, 'E_BAD_MESSAGE');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0);
  enumeration(record.status, ['ready', 'partial_diverged'], `${path}.status`, 'E_BAD_MESSAGE');
  const detached = !(record.bundleBuffer instanceof ArrayBuffer)
    || ('detached' in record.bundleBuffer
      && (record.bundleBuffer as ArrayBuffer & { detached?: boolean }).detached);
  if (detached) {
    fail('E_BUFFER_DETACHED', `${path}.bundleBuffer`, 'non-detached ArrayBuffer required');
  }
  if (record.solveDurationMs !== undefined) {
    finite(record.solveDurationMs, `${path}.solveDurationMs`, [0, Number.MAX_SAFE_INTEGER], 'E_BAD_MESSAGE');
  }
  return value as EpisodeSolveComplete;
}

export function validateEpisodeCancelRequest(
  value: unknown,
  path = 'episodeCancel',
): EpisodeCancelRequest {
  const record = object(value, path, 'E_BAD_MESSAGE');
  integer(record.episodeEpoch, `${path}.episodeEpoch`, 0);
  return value as EpisodeCancelRequest;
}

export function validateEpisodeExportReplayRequest(
  value: unknown,
  path = 'episodeExportReplay',
): EpisodeExportReplayRequest {
  const record = object(value, path, 'E_BAD_MESSAGE');
  const config = validateRigConfig(record.config);
  const stepHz = record.stepHz;
  if (stepHz !== 500 && stepHz !== 1000 && stepHz !== 2000) {
    fail('E_BAD_CONFIG', `${path}.stepHz`, '500/1000/2000 required');
  }
  const seed = integer(record.seed, `${path}.seed`, 0, 'E_BAD_CONFIG');
  const sampleCount = integer(record.sampleCount, `${path}.sampleCount`, 1, 'E_BAD_CONFIG');
  if (sampleCount > EPISODE_BUNDLE_MAX_SAMPLES) {
    fail('E_BAD_CONFIG', `${path}.sampleCount`, `<=${EPISODE_BUNDLE_MAX_SAMPLES} required`);
  }
  const compression = enumeration(
    record.compression,
    ['none', 'gzip'],
    `${path}.compression`,
    'E_BAD_MESSAGE',
  );
  let appVersion: string | undefined;
  if (record.appVersion !== undefined) {
    appVersion = string(record.appVersion, `${path}.appVersion`);
  }
  let createdAt: string | undefined;
  if (record.createdAt !== undefined) {
    createdAt = string(record.createdAt, `${path}.createdAt`);
  }
  return {
    config,
    stepHz,
    seed,
    sampleCount,
    compression,
    ...(appVersion !== undefined ? { appVersion } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
  };
}

export function isSharedTransportAvailable(crossOriginIsolated: boolean): boolean {
  if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined'
      || typeof Atomics === 'undefined' || typeof BigInt64Array === 'undefined') {
    return false;
  }
  try {
    const buffer = new SharedArrayBuffer(SHARED_FRAME_BYTE_LENGTH);
    if (!isSharedArrayBuffer(buffer)) return false;
    new BigInt64Array(buffer, 0, 8);
    return true;
  } catch {
    return false;
  }
}
