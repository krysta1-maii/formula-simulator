import type { ManeuverSummaryV1, ReplayCompression, StaticFeatures, StepHz } from './backend';
import { ProtocolException } from './errors';
import type { ExcitationProgramV1 } from './excitation-program';
import {
  F64_BYTES,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
} from './frame-layout';
import { DEFAULT_GRAPHICS_SETTINGS, type GraphicsSettingsV1 } from './graphics';
import type {
  CameraMode,
  ConditionV3,
  InputV3,
  LoadUnit,
  PlaybackRate,
  RigConfigV3,
  SetupV3,
  SpecV3,
  TireCompound,
  Venue,
} from './schema';

export const EPISODE_BUNDLE_MAGIC = 'FS02' as const;
export const EPISODE_BUNDLE_MAGIC_BYTES = Object.freeze([0x46, 0x53, 0x30, 0x32] as const);
export const EPISODE_BUNDLE_MAGIC_U32 = 0x32305346 as const;
export const EPISODE_BUNDLE_VERSION = 1 as const;
export const EPISODE_BUNDLE_HEADER_BYTES = 48 as const;
export const EPISODE_BUNDLE_ALIGNMENT_BYTES = F64_BYTES;
export const EPISODE_BUNDLE_MAX_TRACKS = 4 as const;
export const EPISODE_BUNDLE_MAX_SAMPLES = 6001 as const;
export const EPISODE_BUNDLE_SAMPLE_HZ = 100 as const;

export const EPISODE_BUNDLE_FLAG_DYNAMIC = 1 as const;
export const EPISODE_BUNDLE_FLAG_IMPORTED_FILE = 2 as const;
export const EPISODE_BUNDLE_FLAGS_MASK = 0x3 as const;

export type EpisodeMode = 'steady_trim' | 'dynamic';
export type EpisodeSourceKind = 'live-experiment' | 'imported-file';
export type EpisodeStatus = 'ready' | 'solving' | 'dirty' | 'partial_diverged' | 'error';
export type EpisodePlayState = 'paused' | 'playing';

export type ViewportCameraPreset =
  | 'threeQuarter'
  | 'side'
  | 'front'
  | 'rear'
  | 'top'
  | 'portrait'
  | 'inspectSteering'
  | 'inspectDrivetrain'
  | 'inspectArb'
  | 'inspectArbRear';

export type ViewportCameraProjection = 'perspective' | 'orthographic';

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
  'dirty',
  'partial_diverged',
  'error',
] as const satisfies readonly EpisodeStatus[]);

export const EPISODE_PLAY_STATES = Object.freeze([
  'paused',
  'playing',
] as const satisfies readonly EpisodePlayState[]);

export const VIEWPORT_CAMERA_PRESETS = Object.freeze([
  'threeQuarter',
  'side',
  'front',
  'rear',
  'top',
  'portrait',
  'inspectSteering',
  'inspectDrivetrain',
  'inspectArb',
  'inspectArbRear',
] as const satisfies readonly ViewportCameraPreset[]);

export const VIEWPORT_CAMERA_PROJECTIONS = Object.freeze([
  'perspective',
  'orthographic',
] as const satisfies readonly ViewportCameraProjection[]);

export interface TrackSetupRenderSnapshot {
  fuelMass: number;
  frontWeightPct: number;
  cgHeight: number;
  cgLateral: number;
  arbFront: number;
  arbRear: number;
  tireCompound: TireCompound;
}

export interface EpisodeTrackConfigSnapshot {
  spec: SpecV3;
  setup: SetupV3;
  condition: ConditionV3;
  input?: InputV3 | null;
}

export interface TrackGeometrySnapshot {
  spec: SpecV3;
  setup: TrackSetupRenderSnapshot;
  slope: number;
  bank: number;
  venue: Venue;
  configSnapshot?: EpisodeTrackConfigSnapshot | null;
}

export interface EpisodeTrackSpec {
  id: string;
  label: string;
  spec: SpecV3;
  setup: SetupV3;
}

export interface ViewportOverlayVisibility {
  opaqueBody: boolean;
  elasticLayer: boolean;
  linkageLayer: boolean;
  showLabels: boolean;
  showLoads: boolean;
  showTireForces: boolean;
  showCG: boolean;
  showAeroCoP: boolean;
  showAeroFlow: boolean;
}

export interface ViewportObserverState extends ViewportOverlayVisibility {
  cameraMode: CameraMode;
  cameraPreset: ViewportCameraPreset | null;
  cameraProjection: ViewportCameraProjection;
  showBrakeGlow: boolean;
  showSparks: boolean;
  showTireMarks: boolean;
  units: LoadUnit;
  graphics: GraphicsSettingsV1;
}

export interface TimelineTransportState {
  playState: EpisodePlayState;
  cursorTimeS: number;
  cursorSampleIndex: number;
  durationS: number;
  activeDurationS: number;
  loop: boolean;
  playbackRate: PlaybackRate;
  focusTrackId: string | null;
}

export interface EpisodeTrackMetaV1 {
  id: string;
  label: string;
  sampleCount: number;
  frameWordOffset: number;
  telemetryWordOffset: number;
  activeDurationS: number;
  totalDurationS: number;
  truncatedByStop: boolean;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
}

export interface EpisodeBundleMetaV1 {
  episodeEpoch: number;
  mode: EpisodeMode;
  sourceKind: EpisodeSourceKind;
  stepHz: StepHz;
  sampleHz: 100;
  tracks: EpisodeTrackMetaV1[];
}

export interface EpisodeTrackDataV1 {
  id: string;
  label: string;
  sampleCount: number;
  activeDurationS: number;
  totalDurationS: number;
  truncatedByStop: boolean;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  geometrySnapshot: TrackGeometrySnapshot;
  staticFeatures: StaticFeatures | null;
  summary: ManeuverSummaryV1 | null;
  framesF64: Float64Array;
  telemetryF64: Float64Array;
}

export interface EpisodeBundleV1 {
  version: 1;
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
  tracks: EpisodeTrackDataV1[];
}

export interface EpisodeTrackEncodeInput {
  id: string;
  label: string;
  sampleCount: number;
  activeDurationS: number;
  totalDurationS: number;
  truncatedByStop: boolean;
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
  condition: ConditionV3;
  program: ExcitationProgramV1 | null;
  input?: InputV3 | null;
  durationS?: number | null;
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
  config: RigConfigV3;
  stepHz: StepHz;
  seed: number;
  sampleCount: number;
  compression: ReplayCompression;
  appVersion?: string;
  createdAt?: string;
}

export function createTrackGeometrySnapshot(
  config: {
    spec: SpecV3;
    setup: SetupV3;
    condition: ConditionV3;
    input?: InputV3 | null;
  },
  options?: { includeConfigSnapshot?: boolean },
): TrackGeometrySnapshot {
  const snapshot: TrackGeometrySnapshot = {
    spec: { ...config.spec },
    setup: {
      fuelMass: config.setup.fuelMass,
      frontWeightPct: config.setup.frontWeightPct,
      cgHeight: config.setup.cgHeight,
      cgLateral: config.setup.cgLateral,
      arbFront: config.setup.arbFront,
      arbRear: config.setup.arbRear,
      tireCompound: config.setup.tireCompound,
    },
    slope: config.condition.slope,
    bank: config.condition.bank,
    venue: config.condition.venue,
  };
  if (options?.includeConfigSnapshot) {
    snapshot.configSnapshot = {
      spec: { ...config.spec },
      setup: { ...config.setup },
      condition: { ...config.condition },
      ...(config.input !== undefined ? { input: config.input } : {}),
    };
  }
  return snapshot;
}

export function createDefaultViewportObserverState(): ViewportObserverState {
  return {
    opaqueBody: true,
    elasticLayer: false,
    linkageLayer: false,
    showLabels: false,
    showLoads: true,
    showTireForces: true,
    showCG: true,
    showAeroCoP: true,
    showAeroFlow: true,
    cameraMode: 'preset',
    cameraPreset: 'threeQuarter',
    cameraProjection: 'perspective',
    showBrakeGlow: true,
    showSparks: true,
    showTireMarks: true,
    units: 'N',
    graphics: { ...DEFAULT_GRAPHICS_SETTINGS },
  };
}

export const DEFAULT_VIEWPORT_OBSERVER_STATE: Readonly<ViewportObserverState> = Object.freeze({
  ...createDefaultViewportObserverState(),
  graphics: DEFAULT_GRAPHICS_SETTINGS,
});

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const VALID_CHASSIS_PRESETS = new Set(['modern', 'lightweight', 'custom']);
const VALID_TIRE_COMPOUNDS = new Set(['C1', 'C3', 'C5', 'Inter']);
const VALID_VENUES = new Set(['rig', 'provingGround']);
const SPEC_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  wheelbase: [3.20, 3.90],
  trackFront: [1.45, 1.75],
  trackRear: [1.40, 1.72],
  wheelRadius: [0.31, 0.39],
  tireWidthF: [0.24, 0.50],
  tireWidthR: [0.24, 0.50],
  dryMass: [580, 1000],
  inertiaScale: [0.80, 1.20],
  maxDriveTorque: [2000, 6000],
  maxBrakeTorque: [8000, 22000],
  aeroRefClA: [1, 6],
  aeroRefCdA: [0.4, 2],
};
const RENDER_SETUP_RANGES: Readonly<Record<string, readonly [number, number]>> = {
  fuelMass: [0, 110],
  frontWeightPct: [40, 55],
  cgHeight: [0.15, 0.60],
  cgLateral: [-0.12, 0.12],
  arbFront: [0, 100],
  arbRear: [0, 100],
};

function alignUp8(byteLength: number): number {
  return Math.ceil(byteLength / EPISODE_BUNDLE_ALIGNMENT_BYTES) * EPISODE_BUNDLE_ALIGNMENT_BYTES;
}

function isDetachedBuffer(buffer: ArrayBufferLike): boolean {
  return 'detached' in buffer && Boolean((buffer as ArrayBuffer & { detached?: boolean }).detached);
}

function assertRecord(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: object required`, {
      details: { path },
    });
  }
  return value as Record<string, unknown>;
}

function assertFiniteInRange(
  value: unknown,
  path: string,
  min?: number,
  max?: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}: finite number required`, {
      details: { path },
    });
  }
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid ${path}: value ${value} out of range [${min ?? '-inf'}, ${max ?? '+inf'}]`,
      { details: { path } },
    );
  }
  return value;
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

function assertGeometrySnapshotInternal(value: unknown, path: string): TrackGeometrySnapshot {
  const rec = assertRecord(value, path);
  const specRec = assertRecord(rec.spec, `${path}.spec`);
  if (typeof specRec.chassisPreset !== 'string' || !VALID_CHASSIS_PRESETS.has(specRec.chassisPreset)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.spec.chassisPreset`, {
      details: { path: `${path}.spec.chassisPreset` },
    });
  }
  for (const [key, range] of Object.entries(SPEC_RANGES)) {
    assertFiniteInRange(specRec[key], `${path}.spec.${key}`, range[0], range[1]);
  }
  const setupRec = assertRecord(rec.setup, `${path}.setup`);
  for (const [key, range] of Object.entries(RENDER_SETUP_RANGES)) {
    assertFiniteInRange(setupRec[key], `${path}.setup.${key}`, range[0], range[1]);
  }
  if (typeof setupRec.tireCompound !== 'string' || !VALID_TIRE_COMPOUNDS.has(setupRec.tireCompound)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.setup.tireCompound`, {
      details: { path: `${path}.setup.tireCompound` },
    });
  }
  assertFiniteInRange(rec.slope, `${path}.slope`, -10, 10);
  assertFiniteInRange(rec.bank, `${path}.bank`, -10, 10);
  if (typeof rec.venue !== 'string' || !VALID_VENUES.has(rec.venue)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${path}.venue`, {
      details: { path: `${path}.venue` },
    });
  }
  if (rec.configSnapshot !== undefined && rec.configSnapshot !== null) {
    const cfg = assertRecord(rec.configSnapshot, `${path}.configSnapshot`);
    assertRecord(cfg.spec, `${path}.configSnapshot.spec`);
    assertRecord(cfg.setup, `${path}.configSnapshot.setup`);
    assertRecord(cfg.condition, `${path}.configSnapshot.condition`);
    if (cfg.input !== undefined && cfg.input !== null) {
      assertRecord(cfg.input, `${path}.configSnapshot.input`);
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
  const trackMetas: EpisodeTrackMetaV1[] = [];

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
    const activeDurationS = assertFiniteInRange(track.activeDurationS, `${trackPath}.activeDurationS`, 0);
    const totalDurationS = assertFiniteInRange(track.totalDurationS, `${trackPath}.totalDurationS`, 0);
    if (typeof track.truncatedByStop !== 'boolean') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.truncatedByStop: boolean required`);
    }
    const truncatedDistanceM = track.truncatedDistanceM ?? null;
    if (truncatedDistanceM !== null) {
      assertFiniteInRange(truncatedDistanceM, `${trackPath}.truncatedDistanceM`, 0);
    }
    if (track.divergedAtSample !== null) {
      assertSafeNonNegInt(track.divergedAtSample, `${trackPath}.divergedAtSample`, sampleCount);
    }
    assertGeometrySnapshotInternal(track.geometrySnapshot, `${trackPath}.geometrySnapshot`);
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
      activeDurationS,
      totalDurationS,
      truncatedByStop: track.truncatedByStop,
      truncatedDistanceM,
      divergedAtSample: track.divergedAtSample,
      failureReason: track.failureReason,
      geometrySnapshot: track.geometrySnapshot,
      staticFeatures: track.staticFeatures,
      summary: track.summary,
    });
  }

  const meta: EpisodeBundleMetaV1 = {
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

export function decodeEpisodeBundle(input: ArrayBuffer | Uint8Array): EpisodeBundleV1 {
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
  const tracks: EpisodeTrackDataV1[] = [];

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

    const activeDurationS = assertFiniteInRange(tr.activeDurationS, `${trackPath}.activeDurationS`, 0);
    const totalDurationS = assertFiniteInRange(tr.totalDurationS, `${trackPath}.totalDurationS`, 0);
    if (typeof tr.truncatedByStop !== 'boolean') {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${trackPath}.truncatedByStop: boolean required`);
    }
    const truncatedDistanceM = tr.truncatedDistanceM === undefined || tr.truncatedDistanceM === null
      ? null
      : assertFiniteInRange(tr.truncatedDistanceM, `${trackPath}.truncatedDistanceM`, 0);
    const divergedAtSample = tr.divergedAtSample === null
      ? null
      : assertSafeNonNegInt(tr.divergedAtSample, `${trackPath}.divergedAtSample`, sampleCount);
    const geometrySnapshot = assertGeometrySnapshotInternal(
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
      activeDurationS,
      totalDurationS,
      truncatedByStop: tr.truncatedByStop,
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
