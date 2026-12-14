import { batch, createSignal, type Accessor } from 'solid-js';
import {
  F64_BYTES,
  FRAME_PAIR_WORD_COUNT,
  FS01_APP_VERSION,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createDefaultPhysicsInputV1,
  createFeasibleReport,
  hasActiveExcitation,
  normalizeDriverSpec,
  validatePhysicsInput,
  type BoundaryConditionV1,
  type ConstraintViolationV1,
  type DriverRegulatorModeV1,
  type DriverRegulatorParamsV1,
  type DriverSpecV1,
  type EpisodeBundleV2,
  type EpisodeMode,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type EpisodeSourceKind,
  type EpisodeStatus,
  type EpisodeTrackDataV2,
  type EpisodeTrackSpec,
  type ExcitationFunctionsV1,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type ParameterFeasibilitySliceV1,
  type ParameterRangeSpecV1,
  type PhysicsInputV1,
  type ReplayHeaderV2,
  type SetupV1,
  type SolvedEpisodeSnapshot,
  type StaticFeatures,
  type StepHz,
  type TrackGeometrySnapshot,
  type TrimResult,
  type VehicleSpecV1,
} from '@fs01/protocol';
import type {
  AsyncFeasibilityPort,
  EpisodeSolveHostResult,
  EpisodeSolverHost,
} from '../ports/episode-solver';
import {
  PRODUCT_ENVELOPE_B,
  buildFeasibilityRanges,
  clampDriverSpec,
  clampToProductEnvelope,
  cloneDriverParams,
  cloneDriverSpec,
  clonePhysicsInput,
  computePlantStage1Key,
  matchAlignedExcitationPresetId,
  matchAlignedSetupPresetId,
  type ExcitationPresetComparable,
  type SetupPresetComparable,
  type VehicleNumericKey,
} from './envelope';

export {
  PRODUCT_ENVELOPE_B,
  buildFeasibilityRanges,
  clampToProductEnvelope,
  matchAlignedExcitationPresetId,
  matchAlignedSetupPresetId,
};

export const EPISODE_BYTES_PER_SAMPLE =
  (FRAME_PAIR_WORD_COUNT + TELEMETRY_SAMPLE_V6_WORD_COUNT) * F64_BYTES;
export const EPISODE_TRACK_METADATA_OVERHEAD_BYTES = 4096 as const;
export const EPISODE_BUNDLE_METADATA_OVERHEAD_BYTES = 512 as const;
export const EPISODE_CACHE_MAX_BYTES = 64 * 1024 * 1024;
export const EPISODE_CACHE_MAX_TRACKS = 6 as const;

export type SynchronousFeasibilityEvaluator = (
  request: FeasibilityEvalRequest,
) => FeasibilityReportV1;

export type SynchronousInputHashEvaluator = (
  input: PhysicsInputV1,
  stepHz?: StepHz,
  seed?: number,
) => string;

export interface Stage1CacheSlot {
  readonly key: string;
  readonly staticFeatures: StaticFeatures | null;
  readonly geometrySnapshot: TrackGeometrySnapshot | null;
}

export interface Stage2CacheSlot {
  readonly key: string;
  readonly stage1Key: string;
  readonly rangesKey: string;
  readonly report: FeasibilityReportV1;
  readonly trim: TrimResult | null;
}

export interface Stage3CacheSlot {
  readonly key: string;
  readonly stage2Key: string;
  readonly inputHash: string;
  readonly bundle: EpisodeBundleV2;
  readonly byteWeight: number;
}

export interface ExactEpisodeCacheEntry {
  readonly key: string;
  readonly inputHash: string;
  readonly bundle: EpisodeBundleV2;
  readonly byteWeight: number;
  readonly trackCount: number;
}

export interface PhysicsCacheStats {
  readonly stage1Hits: number;
  readonly stage1Misses: number;
  readonly stage2Hits: number;
  readonly stage2Misses: number;
  readonly stage3Hits: number;
  readonly stage3Misses: number;
  readonly exactCacheHits: number;
  readonly exactCacheMisses: number;
  readonly exactCacheEvictions: number;
  readonly exactCacheEntries: number;
  readonly exactCacheTracks: number;
  readonly exactCacheBytes: number;
  readonly maxCacheBytes: number;
  readonly maxCacheTracks: number;
}

export type CacheHitLayer = 'stage3' | 'exactHash' | null;

export interface PhysicsCommitResult {
  readonly accepted: boolean;
  readonly rejectedReason?: 'readonly-imported' | 'disposed';
  readonly feasible: boolean;
  readonly suspended: boolean;
  readonly fromCache: boolean;
  readonly cacheHitLayer: CacheHitLayer;
  readonly stage1Hit: boolean;
  readonly stage2Hit: boolean;
  readonly episodeEpoch: number;
  readonly input: PhysicsInputV1;
  readonly report: FeasibilityReportV1;
  readonly bundle: EpisodeBundleV2 | null;
  readonly solvePromise: Promise<EpisodeBundleV2 | null> | null;
}

export interface PhysicsMachineSnapshot {
  readonly input: PhysicsInputV1;
  readonly mode: EpisodeMode;
  readonly status: EpisodeStatus;
  readonly suspended: boolean;
  readonly feasibilityReport: FeasibilityReportV1;
  readonly progress: number;
  readonly solvedSampleCount: number;
  readonly totalSampleCount: number;
  readonly episodeEpoch: number;
  readonly failureReason: string | null;
  readonly solvedSnapshot: SolvedEpisodeSnapshot | null;
  readonly bundle: EpisodeBundleV2 | null;
  readonly tracks: readonly EpisodeTrackDataV2[];
  readonly staticFeatures: StaticFeatures | null;
  readonly sourceKind: EpisodeSourceKind;
  readonly importedFileName: string | null;
  readonly alignedSetupPresetId: string | null;
  readonly alignedExcitationPresetId: string | null;
  readonly isFeasibilityScanning: boolean;
  readonly cacheStats: PhysicsCacheStats;
}

export interface PhysicsCommitOptions {
  readonly forceSolve?: boolean;
  readonly forceFeasibilityReeval?: boolean;
  readonly resetCursor?: boolean;
  readonly autoPlay?: boolean;
}

export interface ApplyPresetPatch {
  readonly vehicle?: VehicleSpecV1;
  readonly setup?: SetupV1;
  readonly boundary?: BoundaryConditionV1;
  readonly excitation?: ExcitationFunctionsV1 | null;
  readonly driver?: DriverSpecV1;
}

export interface PhysicsMachineOptions {
  readonly initialInput?: PhysicsInputV1;
  readonly stepHz?: StepHz;
  readonly seed?: number;
  readonly lockSuspensionGeometry?: boolean;
  readonly evaluateFeasibility?: SynchronousFeasibilityEvaluator | null;
  readonly asyncFeasibility?: AsyncFeasibilityPort | null;
  readonly evaluatePlantPointSync?: ((input: PhysicsInputV1) => FeasibilityReportV1) | null;
  readonly computeInputHash?: SynchronousInputHashEvaluator | null;
  readonly episodeHost?: EpisodeSolverHost | null;
  readonly parameterRanges?: readonly ParameterRangeSpecV1[];
  readonly setupPresets?: readonly SetupPresetComparable[];
  readonly excitationPresets?: readonly ExcitationPresetComparable[];
  readonly maxCacheBytes?: number;
  readonly maxCacheTracks?: number;
  readonly onSuspendedChange?: (suspended: boolean) => void;
  readonly onEpisodeReady?: (
    bundle: EpisodeBundleV2,
    meta: { readonly fromCache: boolean; readonly resetCursor: boolean; readonly autoPlay: boolean },
  ) => void;
  readonly onEpisodeAborted?: (meta: {
    readonly episodeEpoch: number;
    readonly reason: 'cancelled' | 'error' | 'infeasible' | 'preempted';
  }) => void;
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
}

export type PhysicsMachineListener = (snapshot: PhysicsMachineSnapshot) => void;

export interface PhysicsMachine {
  readonly input: Accessor<PhysicsInputV1>;
  readonly vehicle: Accessor<VehicleSpecV1>;
  readonly setup: Accessor<SetupV1>;
  readonly boundary: Accessor<BoundaryConditionV1>;
  readonly excitation: Accessor<ExcitationFunctionsV1 | null>;
  readonly driver: Accessor<DriverSpecV1>;
  readonly feasibilityReport: Accessor<FeasibilityReportV1>;
  readonly suspended: Accessor<boolean>;
  readonly mode: Accessor<EpisodeMode>;
  readonly status: Accessor<EpisodeStatus>;
  readonly progress: Accessor<number>;
  readonly solvedSampleCount: Accessor<number>;
  readonly totalSampleCount: Accessor<number>;
  readonly episodeEpoch: Accessor<number>;
  readonly failureReason: Accessor<string | null>;
  readonly solvedSnapshot: Accessor<SolvedEpisodeSnapshot | null>;
  readonly bundle: Accessor<EpisodeBundleV2 | null>;
  readonly tracks: Accessor<readonly EpisodeTrackDataV2[]>;
  readonly staticFeatures: Accessor<StaticFeatures | null>;
  readonly sourceKind: Accessor<EpisodeSourceKind>;
  readonly importedFileName: Accessor<string | null>;
  readonly alignedSetupPresetId: Accessor<string | null>;
  readonly alignedExcitationPresetId: Accessor<string | null>;
  readonly cacheStats: Accessor<PhysicsCacheStats>;
  readonly compareTrackCount: Accessor<number>;
  readonly lastCommittedInput: Accessor<PhysicsInputV1 | null>;
  readonly isFeasibilityScanning: Accessor<boolean>;

  getSnapshot(): PhysicsMachineSnapshot;
  getSliceForPath(path: string): ParameterFeasibilitySliceV1 | null;
  setPrioritySlicePaths(paths: readonly string[]): void;
  getStage1Slot(): Stage1CacheSlot | null;
  getStage2Slot(): Stage2CacheSlot | null;
  getStage3Slot(): Stage3CacheSlot | null;
  getCommittedInputForTrack(trackId?: string | null): PhysicsInputV1 | null;
  isCompareActive(): boolean;
  canApplySetupPatch(patch: Partial<SetupV1>): boolean;
  tryApplySetupPatch(patch: Partial<SetupV1>, options?: PhysicsCommitOptions): Promise<boolean>;

  commitInput(input: PhysicsInputV1, options?: PhysicsCommitOptions): PhysicsCommitResult;
  patchVehicle(
    patch: Partial<Pick<VehicleSpecV1, VehicleNumericKey>>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchSetup(patch: Partial<SetupV1>, options?: PhysicsCommitOptions): PhysicsCommitResult;
  patchBoundary(
    patch: Partial<BoundaryConditionV1>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchExcitation(
    excitation: ExcitationFunctionsV1 | null,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchDriver(
    patch: Partial<DriverSpecV1>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  setDriverMode(
    mode: DriverRegulatorModeV1,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  patchDriverParams(
    patch: Partial<DriverRegulatorParamsV1>,
    options?: PhysicsCommitOptions,
  ): PhysicsCommitResult;
  applyPreset(preset: ApplyPresetPatch, options?: PhysicsCommitOptions): PhysicsCommitResult;
  loadImportedInput(input: PhysicsInputV1, options?: PhysicsCommitOptions): PhysicsCommitResult;

  setCompareTracks(tracks: readonly EpisodeTrackSpec[], options?: PhysicsCommitOptions): PhysicsCommitResult;
  getCompareTracks(): readonly EpisodeTrackSpec[];

  loadImportedEpisode(
    bundle: EpisodeBundleV2,
    options?: {
      readonly fileName?: string | null;
      readonly input?: PhysicsInputV1 | null;
      readonly replayHeader?: ReplayHeaderV2 | null;
    },
  ): void;
  cloneImportedToEditable(): PhysicsCommitResult | null;
  exitImportedFile(): PhysicsCommitResult;

  setFeasibilityEvaluator(
    evaluator: SynchronousFeasibilityEvaluator | null,
    options?: { readonly reevaluate?: boolean },
  ): void;
  setPlantPointSyncEvaluator(
    evaluator: ((input: PhysicsInputV1) => FeasibilityReportV1) | null,
  ): void;
  setEpisodeHost(host: EpisodeSolverHost | null): void;
  setInputHashEvaluator(evaluator: SynchronousInputHashEvaluator | null): void;
  setPresetCatalogs(catalogs: {
    readonly setupPresets?: readonly SetupPresetComparable[];
    readonly excitationPresets?: readonly ExcitationPresetComparable[];
  }): void;

  cancelActiveSolve(): Promise<void>;
  clearCaches(): void;
  subscribe(listener: PhysicsMachineListener): () => void;
  dispose(): void;
}

export function computeEpisodeBundleByteWeight(bundle: Readonly<EpisodeBundleV2>): number {
  let bytes = EPISODE_BUNDLE_METADATA_OVERHEAD_BYTES;
  for (const track of bundle.tracks) {
    const sampleCount = Math.max(0, Math.trunc(track.sampleCount));
    bytes += sampleCount * EPISODE_BYTES_PER_SAMPLE + EPISODE_TRACK_METADATA_OVERHEAD_BYTES;
  }
  return bytes;
}

export class ExactEpisodeCache {
  readonly maxBytes: number;
  readonly maxTracks: number;
  private readonly entries = new Map<string, ExactEpisodeCacheEntry>();
  private totalBytes = 0;
  private totalTracks = 0;
  private evictions = 0;

  constructor(
    maxBytes: number = EPISODE_CACHE_MAX_BYTES,
    maxTracks: number = EPISODE_CACHE_MAX_TRACKS,
  ) {
    this.maxBytes = Math.max(1, Math.trunc(maxBytes));
    this.maxTracks = Math.max(1, Math.trunc(maxTracks));
  }

  get byteCount(): number {
    return this.totalBytes;
  }

  get trackCount(): number {
    return this.totalTracks;
  }

  get size(): number {
    return this.entries.size;
  }

  get evictionCount(): number {
    return this.evictions;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): ExactEpisodeCacheEntry | null {
    const existing = this.entries.get(key);
    if (!existing) return null;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  set(key: string, inputHash: string, bundle: EpisodeBundleV2): boolean {
    const byteWeight = computeEpisodeBundleByteWeight(bundle);
    const trackCount = Math.max(1, bundle.tracks.length);

    if (byteWeight > this.maxBytes || trackCount > this.maxTracks) {
      return false;
    }

    const prev = this.entries.get(key);
    if (prev) {
      this.entries.delete(key);
      this.totalBytes -= prev.byteWeight;
      this.totalTracks -= prev.trackCount;
    }

    while (
      this.entries.size > 0
      && (this.totalBytes + byteWeight > this.maxBytes
        || this.totalTracks + trackCount > this.maxTracks)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey)!;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldest.byteWeight;
      this.totalTracks -= oldest.trackCount;
      this.evictions += 1;
    }

    const entry: ExactEpisodeCacheEntry = {
      key,
      inputHash,
      bundle,
      byteWeight,
      trackCount,
    };
    this.entries.set(key, entry);
    this.totalBytes += byteWeight;
    this.totalTracks += trackCount;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.totalTracks = 0;
  }

  keys(): string[] {
    return [...this.entries.keys()];
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const v = rec[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableJson(v)}`);
  }
  return `{${parts.join(',')}}`;
}

function fnv1a64Hex(text: string): string {
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i += 1) {
    const code = BigInt(text.charCodeAt(i));
    h1 ^= code;
    h1 = (h1 * 0x100000001b3n) & mask;
    h2 ^= (code << 7n) ^ (code >> 3n);
    h2 = (h2 * 0x9e3779b185ebca87n) & mask;
  }
  return `${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`;
}

const EMPTY_TRACKS: readonly EpisodeTrackDataV2[] = Object.freeze([]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function toValidSha256Hex(raw: string | undefined | null, fallbackPayload: string): string {
  if (typeof raw === 'string' && SHA256_HEX_RE.test(raw)) {
    return raw;
  }
  return `${fnv1a64Hex(fallbackPayload)}${fnv1a64Hex(`#2:${fallbackPayload}`)}`;
}

function buildTrackReplayHeader(params: {
  readonly track: EpisodeTrackDataV2;
  readonly bundle: EpisodeBundleV2;
  readonly trackInput: PhysicsInputV1;
  readonly trackInputHash: string;
  readonly seed: number;
  readonly createdAt: string;
  readonly importedHeader?: ReplayHeaderV2 | null;
}): ReplayHeaderV2 {
  const { track, bundle, trackInput, trackInputHash, seed, createdAt, importedHeader } = params;
  const matchesImportedHeader =
    importedHeader !== undefined
    && importedHeader !== null
    && importedHeader.sampleCount === track.sampleCount
    && importedHeader.totalDurationS === track.totalDurationS
    && importedHeader.terminationKind === track.terminationKind
    && importedHeader.activeExcitationDurationS === track.activeExcitationDurationS
    && importedHeader.settlingTimeS === track.settlingTimeS
    && importedHeader.stepHz === bundle.stepHz
    && importedHeader.sampleHz === bundle.sampleHz;
  if (matchesImportedHeader) {
    return Object.freeze({
      ...importedHeader,
      input: clonePhysicsInput(importedHeader.input),
    });
  }
  return Object.freeze({
    formatMajor: FS01_REPLAY_FORMAT_MAJOR,
    formatMinor: FS01_REPLAY_FORMAT_MINOR,
    contract: FS01_REPLAY_CONTRACT_ID,
    appVersion: bundle.appVersion ?? FS01_APP_VERSION,
    createdAt: importedHeader?.createdAt ?? createdAt,
    stepHz: bundle.stepHz,
    sampleHz: bundle.sampleHz,
    seed: bundle.seed ?? seed,
    input: clonePhysicsInput(trackInput),
    inputHash: trackInputHash,
    terminationKind: track.terminationKind,
    activeExcitationDurationS: track.activeExcitationDurationS,
    totalDurationS: track.totalDurationS,
    settlingTimeS: track.settlingTimeS,
    sampleCount: track.sampleCount,
    thermalModel: 'brake-disc-v1',
    initialTrim: track.initialTrim ?? importedHeader?.initialTrim ?? null,
    staticFeatures: track.staticFeatures,
    summary: track.summary,
  });
}

export function computeStage1CacheKey(input: Readonly<PhysicsInputV1>): string {
  return computePlantStage1Key(input.vehicle, input.setup);
}

export function computeStage2CacheKey(
  stage1Key: string,
  boundary: Readonly<BoundaryConditionV1>,
): string {
  return stableJson({
    stage1Key,
    slopeDeg: boundary.slopeDeg,
    bankDeg: boundary.bankDeg,
    speedKph: boundary.speedKph,
    targetLatG: boundary.targetLatG,
    surfaceGrip: boundary.surfaceGrip,
    speedHold: boundary.speedHold,
  });
}

export function computeStage3CacheKey(params: {
  readonly stage2Key: string;
  readonly excitation: Readonly<ExcitationFunctionsV1> | null;
  readonly driver?: Readonly<DriverSpecV1> | null;
  readonly stepHz: StepHz;
  readonly seed: number;
  readonly compareTracks: readonly EpisodeTrackSpec[];
}): string {
  const effectiveExcitation = hasActiveExcitation(params.excitation) ? params.excitation : null;
  const effectiveDriver = cloneDriverSpec(params.driver);
  const activeCompare = params.compareTracks.length >= 2 ? params.compareTracks : [];
  return stableJson({
    stage2Key: params.stage2Key,
    excitation: effectiveExcitation,
    driver: effectiveDriver,
    stepHz: params.stepHz,
    seed: params.seed,
    compareTracks: activeCompare.map((t) => ({
      id: t.id,
      vehicle: t.vehicle,
      setup: t.setup,
    })),
  });
}

function resolveBundleStatus(bundle: Readonly<EpisodeBundleV2> | null): 'ready' | 'partial_diverged' {
  if (!bundle) return 'ready';
  return bundle.tracks.some((t) => t.divergedAtSample !== null || t.terminationKind === 'diverged')
    ? 'partial_diverged'
    : 'ready';
}

function readInputValueAtPath(input: Readonly<PhysicsInputV1>, path: string): number {
  const parts = path.split('.');
  if (parts.length !== 2) return 0;
  const [group, key] = parts as [string, string];
  if (group === 'vehicle') {
    const val = (input.vehicle as unknown as Record<string, unknown>)[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }
  if (group === 'setup') {
    const val = (input.setup as unknown as Record<string, unknown>)[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }
  if (group === 'boundary') {
    const val = (input.boundary as unknown as Record<string, unknown>)[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  }
  return 0;
}

function buildPermissiveFeasibilityReport(
  input: Readonly<PhysicsInputV1>,
  ranges: readonly ParameterRangeSpecV1[],
): FeasibilityReportV1 {
  return createFeasibleReport(
    ranges.map((range): ParameterFeasibilitySliceV1 => ({
      path: range.path,
      intervals: [[range.min, range.max]],
      bestApproachValue: readInputValueAtPath(input, range.path),
      minViolationMargin: 0,
    })),
  );
}

const MAX_PLANT_CACHE_ENTRIES = 16;

interface PlantFeasibilityCacheEntry {
  readonly stage1Key: string;
  readonly feasible: boolean;
  readonly violations: readonly ConstraintViolationV1[];
  readonly slicesByPath: Map<string, ParameterFeasibilitySliceV1>;
  slicesComplete: boolean;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof ProtocolException && error.code === 'E_CANCELLED') {
    return true;
  }
  if (typeof error === 'object' && error !== null) {
    const name = (error as { name?: unknown }).name;
    if (name === 'AbortError') return true;
  }
  return false;
}

function orderRangesWithPriority(
  ranges: readonly ParameterRangeSpecV1[],
  priorityPaths: readonly string[],
): ParameterRangeSpecV1[] {
  if (priorityPaths.length === 0 || ranges.length <= 1) {
    return [...ranges];
  }
  const byPath = new Map<string, ParameterRangeSpecV1>();
  for (const spec of ranges) {
    byPath.set(spec.path, spec);
  }
  const ordered: ParameterRangeSpecV1[] = [];
  const seen = new Set<string>();
  for (const path of priorityPaths) {
    if (seen.has(path)) continue;
    const spec = byPath.get(path);
    if (spec) {
      ordered.push(spec);
      seen.add(path);
    }
  }
  for (const spec of ranges) {
    if (!seen.has(spec.path)) {
      ordered.push(spec);
    }
  }
  return ordered;
}

function collectOrderedSlices(
  ranges: readonly ParameterRangeSpecV1[],
  slicesByPath: ReadonlyMap<string, ParameterFeasibilitySliceV1>,
): ParameterFeasibilitySliceV1[] {
  const out: ParameterFeasibilitySliceV1[] = [];
  for (const spec of ranges) {
    const slice = slicesByPath.get(spec.path);
    if (slice) {
      out.push(slice);
    }
  }
  return out;
}

function buildPendingFeasibilityReport(): FeasibilityReportV1 {
  return {
    feasible: true,
    violations: [],
    slices: [],
  };
}

function mergeTrackPlantViolations(
  baseFeasible: boolean,
  baseViolations: readonly ConstraintViolationV1[],
  trackResults: ReadonlyArray<{
    readonly label: string;
    readonly feasible: boolean;
    readonly violations: readonly ConstraintViolationV1[];
  }>,
): { readonly feasible: boolean; readonly violations: ConstraintViolationV1[] } {
  const merged = [...baseViolations];
  const seenKeys = new Set(
    merged.map((v) => `${v.id}:${v.message}:${v.involvedPaths.join(',')}`),
  );
  let allFeasible = baseFeasible;
  for (const tr of trackResults) {
    if (!tr.feasible) {
      allFeasible = false;
      for (const v of tr.violations) {
        const taggedMessage = `[${tr.label}] ${v.message}`;
        const key = `${v.id}:${taggedMessage}:${v.involvedPaths.join(',')}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          merged.push({
            ...v,
            message: taggedMessage,
          });
        }
      }
    }
  }
  return { feasible: allFeasible, violations: merged };
}

export function createPhysicsMachine(
  options: PhysicsMachineOptions = {},
): PhysicsMachine {
  const lockSuspensionGeometry = options.lockSuspensionGeometry !== false;
  const stepHz: StepHz = options.stepHz ?? 500;
  const seed = options.seed ?? 0;
  const parameterRanges = options.parameterRanges
    ? [...options.parameterRanges]
    : buildFeasibilityRanges({ includeVehicleScalars: true });
  const rangesKey = stableJson(parameterRanges);

  let feasibilityEvaluator: SynchronousFeasibilityEvaluator | null =
    options.evaluateFeasibility ?? null;
  const asyncFeasibility: AsyncFeasibilityPort | null = options.asyncFeasibility ?? null;
  let plantPointSyncEvaluator: ((input: PhysicsInputV1) => FeasibilityReportV1) | null =
    options.evaluatePlantPointSync ?? null;
  let inputHashEvaluator: SynchronousInputHashEvaluator | null =
    options.computeInputHash ?? null;
  let episodeHost: EpisodeSolverHost | null = options.episodeHost ?? null;
  let setupPresets: readonly SetupPresetComparable[] = options.setupPresets ?? [];
  let excitationPresets: readonly ExcitationPresetComparable[] = options.excitationPresets ?? [];
  let compareTracks: EpisodeTrackSpec[] = [];
  let prioritySlicePaths: string[] = [];

  const exactCache = new ExactEpisodeCache(
    options.maxCacheBytes ?? EPISODE_CACHE_MAX_BYTES,
    options.maxCacheTracks ?? EPISODE_CACHE_MAX_TRACKS,
  );
  const plantCache = new Map<string, PlantFeasibilityCacheEntry>();

  const getPlantCacheEntry = (key: string): PlantFeasibilityCacheEntry | null => {
    const existing = plantCache.get(key);
    if (!existing) return null;
    plantCache.delete(key);
    plantCache.set(key, existing);
    return existing;
  };

  const setPlantCacheEntry = (key: string, entry: PlantFeasibilityCacheEntry): void => {
    plantCache.delete(key);
    plantCache.set(key, entry);
    while (plantCache.size > MAX_PLANT_CACHE_ENTRIES) {
      const oldestKey = plantCache.keys().next().value;
      if (oldestKey === undefined) break;
      plantCache.delete(oldestKey);
    }
  };

  let stage1Slot: Stage1CacheSlot | null = null;
  let stage2Slot: Stage2CacheSlot | null = null;
  let stage3Slot: Stage3CacheSlot | null = null;

  let stage1Hits = 0;
  let stage1Misses = 0;
  let stage2Hits = 0;
  let stage2Misses = 0;
  let stage3Hits = 0;
  let stage3Misses = 0;
  let exactCacheHits = 0;
  let exactCacheMisses = 0;

  let epochCounter = 0;
  let hostSolveEpochCounter = 0;
  let activeSolveEpoch: number | null = null;
  let feasibilityRevision = 0;
  let activePointRevision = 0;
  let activePointAbort: AbortController | null = null;
  let activeProbePointChecks = 0;
  let activeSliceScanRevision = 0;
  let activeSliceScanAbort: AbortController | null = null;
  let activeSliceScanStage1Key: string | null = null;
  let importedInputSnapshot: PhysicsInputV1 | null = null;
  let liveInputBackup: PhysicsInputV1 | null = null;
  const bundleTrackHeaders = new WeakMap<EpisodeBundleV2, Readonly<Record<string, ReplayHeaderV2>>>();
  let disposed = false;

  const allocateCommitEpoch = (): number => {
    epochCounter = Math.max(epochCounter, hostSolveEpochCounter) + 1;
    hostSolveEpochCounter = epochCounter;
    return epochCounter;
  };

  const allocateProbeSolveEpoch = (): number => {
    hostSolveEpochCounter = Math.max(hostSolveEpochCounter, epochCounter) + 1;
    return hostSolveEpochCounter;
  };

  interface CommittedPhysicsSnapshot {
    readonly input: PhysicsInputV1;
    readonly report: FeasibilityReportV1;
    readonly compareTracks: readonly EpisodeTrackSpec[];
    readonly stage1Slot: Stage1CacheSlot | null;
    readonly stage2Slot: Stage2CacheSlot | null;
  }

  let lastCommitted: CommittedPhysicsSnapshot | null = null;

  const listeners = new Set<PhysicsMachineListener>();

  const validateAndClamp = (rawInput: PhysicsInputV1): PhysicsInputV1 => {
    validatePhysicsInput(rawInput, 'input');
    const clamped = clampToProductEnvelope(rawInput, { lockSuspensionGeometry });
    validatePhysicsInput(clamped, 'input');
    return clamped;
  };

  const cloneTrackSpecs = (
    specs: readonly EpisodeTrackSpec[],
    refInput: Readonly<PhysicsInputV1>,
  ): EpisodeTrackSpec[] =>
    specs.map((t) => ({
      id: t.id,
      label: t.label,
      vehicle: clonePhysicsInput({ ...refInput, vehicle: t.vehicle }).vehicle,
      setup: { ...t.setup },
    }));

  const clampCompareTrackSpec = (
    track: EpisodeTrackSpec,
    refInput: Readonly<PhysicsInputV1>,
  ): EpisodeTrackSpec => {
    const clampedTrackInput = validateAndClamp({
      vehicle: track.vehicle,
      setup: track.setup,
      boundary: refInput.boundary,
      excitation: refInput.excitation,
      driver: cloneDriverSpec(refInput.driver),
    });
    return {
      id: track.id,
      label: track.label,
      vehicle: clampedTrackInput.vehicle,
      setup: clampedTrackInput.setup,
    };
  };

  const initialInput = validateAndClamp(
    options.initialInput ? clonePhysicsInput(options.initialInput) : createDefaultPhysicsInputV1(),
  );
  let lastCustomDriverParams: DriverRegulatorParamsV1 =
    initialInput.driver?.mode === 'custom'
      ? cloneDriverParams(initialInput.driver.params)
      : cloneDriverParams(null);

  const initialStage1Key = computeStage1CacheKey(initialInput);
  const initialStage2Key = computeStage2CacheKey(initialStage1Key, initialInput.boundary);
  const usesInitialAsyncFeasibility = feasibilityEvaluator === null && asyncFeasibility !== null;
  const initialReport = feasibilityEvaluator
    ? feasibilityEvaluator({ input: initialInput, parameterRanges })
    : usesInitialAsyncFeasibility
      ? buildPendingFeasibilityReport()
      : buildPermissiveFeasibilityReport(initialInput, parameterRanges);
  let displayedStage1Key = initialStage1Key;

  if (!usesInitialAsyncFeasibility) {
    stage1Slot = {
      key: initialStage1Key,
      staticFeatures: null,
      geometrySnapshot: null,
    };
    stage2Slot = {
      key: initialStage2Key,
      stage1Key: initialStage1Key,
      rangesKey,
      report: initialReport,
      trim: null,
    };
  }
  if (!episodeHost && initialReport.feasible && !usesInitialAsyncFeasibility) {
    lastCommitted = {
      input: clonePhysicsInput(initialInput),
      report: initialReport,
      compareTracks: [],
      stage1Slot: stage1Slot ? { ...stage1Slot } : null,
      stage2Slot: stage2Slot ? { ...stage2Slot } : null,
    };
  }

  const computeCacheStats = (): PhysicsCacheStats => ({
    stage1Hits,
    stage1Misses,
    stage2Hits,
    stage2Misses,
    stage3Hits,
    stage3Misses,
    exactCacheHits,
    exactCacheMisses,
    exactCacheEvictions: exactCache.evictionCount,
    exactCacheEntries: exactCache.size,
    exactCacheTracks: exactCache.trackCount,
    exactCacheBytes: exactCache.byteCount,
    maxCacheBytes: exactCache.maxBytes,
    maxCacheTracks: exactCache.maxTracks,
  });

  const [input, setInputSignal] = createSignal<PhysicsInputV1>(initialInput);
  const [vehicle, setVehicleSignal] = createSignal<VehicleSpecV1>(initialInput.vehicle);
  const [setup, setSetupSignal] = createSignal<SetupV1>(initialInput.setup);
  const [boundary, setBoundarySignal] = createSignal<BoundaryConditionV1>(initialInput.boundary);
  const [excitation, setExcitationSignal] = createSignal<ExcitationFunctionsV1 | null>(
    initialInput.excitation,
  );
  const [driver, setDriverSignal] = createSignal<DriverSpecV1>(
    cloneDriverSpec(initialInput.driver),
  );
  const [feasibilityReport, setFeasibilityReportSignal] =
    createSignal<FeasibilityReportV1>(initialReport);
  const [suspended, setSuspendedSignal] = createSignal<boolean>(!initialReport.feasible);
  const [mode, setModeSignal] = createSignal<EpisodeMode>(
    hasActiveExcitation(initialInput.excitation) ? 'dynamic' : 'steady_trim',
  );
  const [status, setStatusSignal] = createSignal<EpisodeStatus>(
    initialReport.feasible ? 'ready' : 'infeasible',
  );
  const [progress, setProgressSignal] = createSignal<number>(initialReport.feasible ? 1 : 0);
  const [solvedSampleCount, setSolvedSampleCountSignal] = createSignal<number>(0);
  const [totalSampleCount, setTotalSampleCountSignal] = createSignal<number>(0);
  const [episodeEpoch, setEpisodeEpochSignal] = createSignal<number>(epochCounter);
  const [failureReason, setFailureReasonSignal] = createSignal<string | null>(
    initialReport.feasible ? null : (initialReport.violations[0]?.message ?? 'Infeasible physics state'),
  );
  const [solvedSnapshot, setSolvedSnapshotSignal] =
    createSignal<SolvedEpisodeSnapshot | null>(null);
  const bundle: Accessor<EpisodeBundleV2 | null> = () => solvedSnapshot()?.bundle ?? null;
  const tracks: Accessor<readonly EpisodeTrackDataV2[]> = () =>
    solvedSnapshot()?.bundle.tracks ?? EMPTY_TRACKS;
  const [staticFeatures, setStaticFeaturesSignal] = createSignal<StaticFeatures | null>(null);
  const [sourceKind, setSourceKindSignal] = createSignal<EpisodeSourceKind>('live-experiment');
  const [importedFileName, setImportedFileNameSignal] = createSignal<string | null>(null);
  const [alignedSetupPresetId, setAlignedSetupPresetIdSignal] = createSignal<string | null>(
    matchAlignedSetupPresetId(initialInput.vehicle, initialInput.setup, setupPresets),
  );
  const [alignedExcitationPresetId, setAlignedExcitationPresetIdSignal] = createSignal<
    string | null
  >(matchAlignedExcitationPresetId(initialInput.boundary, initialInput.excitation, excitationPresets));
  const [cacheStats, setCacheStatsSignal] = createSignal<PhysicsCacheStats>(computeCacheStats());
  const [compareTrackCount, setCompareTrackCountSignal] = createSignal<number>(0);
  const lastCommittedInput: Accessor<PhysicsInputV1 | null> = () =>
    solvedSnapshot()?.solvedInput ?? null;
  const [isFeasibilityScanning, setIsFeasibilityScanningSignal] = createSignal<boolean>(false);

  const getSnapshot = (): PhysicsMachineSnapshot => {
    const activeSolvedSnapshot = solvedSnapshot();
    return {
      input: input(),
      mode: mode(),
      status: status(),
      suspended: suspended(),
      feasibilityReport: feasibilityReport(),
      progress: progress(),
      solvedSampleCount: solvedSampleCount(),
      totalSampleCount: totalSampleCount(),
      episodeEpoch: episodeEpoch(),
      failureReason: failureReason(),
      solvedSnapshot: activeSolvedSnapshot,
      bundle: activeSolvedSnapshot?.bundle ?? null,
      tracks: activeSolvedSnapshot?.bundle.tracks ?? EMPTY_TRACKS,
      staticFeatures: staticFeatures(),
      sourceKind: sourceKind(),
      importedFileName: importedFileName(),
      alignedSetupPresetId: alignedSetupPresetId(),
      alignedExcitationPresetId: alignedExcitationPresetId(),
      isFeasibilityScanning: isFeasibilityScanning(),
      cacheStats: cacheStats(),
    };
  };

  const notifyListeners = (): void => {
    const snap = getSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  };

  const syncSuspendedCallback = (prevSuspended: boolean, nextSuspended: boolean): void => {
    if (prevSuspended !== nextSuspended) {
      options.onSuspendedChange?.(nextSuspended);
    }
  };

  const cancelInFlight = (reason: 'cancelled' | 'infeasible' | 'preempted' = 'preempted'): void => {
    if (activeSolveEpoch !== null) {
      const staleEpoch = activeSolveEpoch;
      activeSolveEpoch = null;
      void episodeHost?.cancel(staleEpoch).catch(() => {});
      options.onEpisodeAborted?.({ episodeEpoch: staleEpoch, reason });
    }
  };

  const abortActivePointCheck = (): void => {
    if (activePointAbort) {
      const ctrl = activePointAbort;
      activePointAbort = null;
      ctrl.abort();
    }
  };

  const abortActiveSliceScan = (): void => {
    if (activeSliceScanAbort) {
      const ctrl = activeSliceScanAbort;
      activeSliceScanAbort = null;
      activeSliceScanStage1Key = null;
      ctrl.abort();
    } else {
      activeSliceScanStage1Key = null;
    }
  };

  const abortAllInFlightFeasibility = (): void => {
    abortActivePointCheck();
    abortActiveSliceScan();
    setIsFeasibilityScanningSignal(false);
  };

  const makeRejectedResult = (reason: 'readonly-imported' | 'disposed'): PhysicsCommitResult => ({
    accepted: false,
    rejectedReason: reason,
    feasible: feasibilityReport().feasible,
    suspended: suspended(),
    fromCache: false,
    cacheHitLayer: null,
    stage1Hit: false,
    stage2Hit: false,
    episodeEpoch: episodeEpoch(),
    input: input(),
    report: feasibilityReport(),
    bundle: bundle(),
    solvePromise: null,
  });

  const tryComputeRealInputHash = (
    canonicalInput: Readonly<PhysicsInputV1>,
    targetStepHz: StepHz = stepHz,
    targetSeed: number = seed,
  ): string | null => {
    if (!inputHashEvaluator) return null;
    try {
      const computed = inputHashEvaluator(canonicalInput, targetStepHz, targetSeed);
      if (typeof computed === 'string' && SHA256_HEX_RE.test(computed)) {
        return computed;
      }
    } catch {
    }
    return null;
  };

  const buildSolvedEpisodeSnapshot = (params: {
    readonly episodeEpoch: number;
    readonly solvedInput: PhysicsInputV1;
    readonly inputHash: string | null;
    readonly bundle: EpisodeBundleV2;
    readonly resolvedTrackInputs?: ReadonlyMap<string, PhysicsInputV1> | null;
    readonly importedHeader?: ReplayHeaderV2 | null;
  }): SolvedEpisodeSnapshot => {
    const committedCopy = clonePhysicsInput(params.solvedInput);
    const cachedHeaders = bundleTrackHeaders.get(params.bundle) ?? null;
    const createdAt = params.importedHeader?.createdAt ?? new Date().toISOString();
    const resolvedSeed = params.bundle.seed ?? seed;
    const trackHeadersRecord: Record<string, ReplayHeaderV2> = {};

    for (let i = 0; i < params.bundle.tracks.length; i += 1) {
      const tr = params.bundle.tracks[i]!;
      const cachedHeader = cachedHeaders?.[tr.id] ?? null;
      const trackImportedHeader = i === 0 ? (params.importedHeader ?? null) : null;
      const trackInput =
        tr.geometrySnapshot.inputSnapshot
        ?? params.resolvedTrackInputs?.get(tr.id)
        ?? cachedHeader?.input
        ?? trackImportedHeader?.input
        ?? committedCopy;
      const authoritativeTrackHash =
        (typeof tr.inputHash === 'string' && SHA256_HEX_RE.test(tr.inputHash) ? tr.inputHash : null)
        ?? (cachedHeader && SHA256_HEX_RE.test(cachedHeader.inputHash) ? cachedHeader.inputHash : null)
        ?? (trackImportedHeader && SHA256_HEX_RE.test(trackImportedHeader.inputHash) ? trackImportedHeader.inputHash : null)
        ?? tryComputeRealInputHash(trackInput, params.bundle.stepHz, resolvedSeed);
      const trackInputHash = toValidSha256Hex(
        authoritativeTrackHash,
        stableJson({
          trackId: tr.id,
          input: trackInput,
          stepHz: params.bundle.stepHz,
          seed: resolvedSeed,
        }),
      );
      trackHeadersRecord[tr.id] = buildTrackReplayHeader({
        track: tr,
        bundle: params.bundle,
        trackInput,
        trackInputHash,
        seed: resolvedSeed,
        createdAt,
        importedHeader: trackImportedHeader ?? cachedHeader,
      });
    }

    const frozenTrackHeaders = Object.freeze(trackHeadersRecord);
    if (params.bundle.tracks.length > 0) {
      bundleTrackHeaders.set(params.bundle, frozenTrackHeaders);
    }

    const primaryTrack = params.bundle.tracks[0] ?? null;
    const primaryTrackHeaderHash =
      primaryTrack && frozenTrackHeaders[primaryTrack.id]
        ? frozenTrackHeaders[primaryTrack.id]!.inputHash
        : null;
    const primaryTrackAuthoritativeHash =
      primaryTrack
      && (
        (typeof primaryTrack.inputHash === 'string' && SHA256_HEX_RE.test(primaryTrack.inputHash))
        || (cachedHeaders?.[primaryTrack.id] && SHA256_HEX_RE.test(cachedHeaders[primaryTrack.id]!.inputHash))
        || (params.importedHeader && SHA256_HEX_RE.test(params.importedHeader.inputHash))
      )
        ? primaryTrackHeaderHash
        : null;
    let matchingCompareTrackHash: string | null = null;
    if (params.bundle.tracks.length >= 2) {
      const committedStage1 = computeStage1CacheKey(committedCopy);
      for (const tr of params.bundle.tracks) {
        const trInput = tr.geometrySnapshot.inputSnapshot ?? params.resolvedTrackInputs?.get(tr.id);
        const trHash = frozenTrackHeaders[tr.id]?.inputHash;
        const trAuthoritative =
          (typeof tr.inputHash === 'string' && SHA256_HEX_RE.test(tr.inputHash))
          || Boolean(cachedHeaders?.[tr.id] && SHA256_HEX_RE.test(cachedHeaders[tr.id]!.inputHash));
        if (
          trInput
          && trHash
          && trAuthoritative
          && SHA256_HEX_RE.test(trHash)
          && computeStage1CacheKey(trInput) === committedStage1
        ) {
          matchingCompareTrackHash = trHash;
          break;
        }
      }
    }
    const computedSnapshotHash = tryComputeRealInputHash(
      committedCopy,
      params.bundle.stepHz,
      resolvedSeed,
    );
    const passedAuthoritativeHash =
      typeof params.inputHash === 'string' && SHA256_HEX_RE.test(params.inputHash)
        ? params.inputHash
        : null;
    const snapshotInputHash =
      params.bundle.tracks.length === 1 && primaryTrackHeaderHash
        ? primaryTrackHeaderHash
        : toValidSha256Hex(
            computedSnapshotHash
              ?? passedAuthoritativeHash
              ?? matchingCompareTrackHash
              ?? primaryTrackAuthoritativeHash,
            stableJson({ input: committedCopy, stepHz: params.bundle.stepHz, seed: resolvedSeed }),
          );

    return Object.freeze({
      episodeEpoch: params.episodeEpoch,
      solvedInput: committedCopy,
      inputHash: snapshotInputHash,
      stepHz: params.bundle.stepHz,
      seed: resolvedSeed,
      bundle: params.bundle,
      trackHeaders: frozenTrackHeaders,
    });
  };

  const getActiveCompareTracks = (): readonly EpisodeTrackSpec[] =>
    compareTracks.length >= 2 ? compareTracks : [];

  const buildRequestTracks = (canonicalInput: Readonly<PhysicsInputV1>): EpisodeTrackSpec[] => {
    const activeCompare = getActiveCompareTracks();
    if (activeCompare.length >= 2) {
      return activeCompare.map((t) => clampCompareTrackSpec(t, canonicalInput));
    }
    return [
      {
        id: 'primary',
        label: alignedSetupPresetId() ?? '当前配置',
        vehicle: clonePhysicsInput(canonicalInput).vehicle,
        setup: { ...canonicalInput.setup },
      },
    ];
  };

  const buildTrackInputMap = (
    requestTracks: readonly EpisodeTrackSpec[],
    canonicalInput: Readonly<PhysicsInputV1>,
  ): Map<string, PhysicsInputV1> => {
    const map = new Map<string, PhysicsInputV1>();
    for (const track of requestTracks) {
      map.set(
        track.id,
        clonePhysicsInput({
          vehicle: track.vehicle,
          setup: track.setup,
          boundary: canonicalInput.boundary,
          excitation: canonicalInput.excitation,
          driver: cloneDriverSpec(canonicalInput.driver),
        }),
      );
    }
    return map;
  };

  const applyResolvedBundle = (
    resolvedBundle: EpisodeBundleV2,
    resolvedStatus: 'ready' | 'partial_diverged',
    stage1Key: string,
    stage2Key: string,
    stage3Key: string,
    inputHash: string | null,
    fromCache: boolean,
    resetCursor: boolean,
    autoPlay: boolean,
    resolvedInput: PhysicsInputV1,
    resolvedReport: FeasibilityReportV1,
    resolvedCompareTracks: readonly EpisodeTrackSpec[],
    resolvedTrackInputs?: ReadonlyMap<string, PhysicsInputV1> | null,
    resolvedEpoch?: number,
  ): void => {
    const primaryTrack = resolvedBundle.tracks[0] ?? null;
    const sf = primaryTrack?.staticFeatures ?? null;
    const geom = primaryTrack?.geometrySnapshot ?? null;
    const samples = primaryTrack?.sampleCount ?? 0;
    const isCompareBundle = resolvedCompareTracks.length >= 2;

    const nextSnapshot = buildSolvedEpisodeSnapshot({
      episodeEpoch: resolvedEpoch ?? Math.max(resolvedBundle.episodeEpoch, epochCounter),
      solvedInput: resolvedInput,
      inputHash,
      bundle: resolvedBundle,
      resolvedTrackInputs: resolvedTrackInputs ?? null,
    });

    let nextStaticFeatures: StaticFeatures | null;
    if (!isCompareBundle) {
      if (stage1Slot && stage1Slot.key === stage1Key) {
        stage1Slot = {
          key: stage1Key,
          staticFeatures: sf,
          geometrySnapshot: geom,
        };
      }
      nextStaticFeatures = sf;
    } else {
      nextStaticFeatures =
        stage1Slot && stage1Slot.key === stage1Key ? stage1Slot.staticFeatures : null;
    }

    const byteWeight = computeEpisodeBundleByteWeight(resolvedBundle);
    stage3Slot = {
      key: stage3Key,
      stage2Key,
      inputHash: nextSnapshot.inputHash,
      bundle: resolvedBundle,
      byteWeight,
    };

    if (!fromCache && resolvedStatus === 'ready') {
      exactCache.set(stage3Key, nextSnapshot.inputHash, resolvedBundle);
    }

    lastCommitted = {
      input: nextSnapshot.solvedInput,
      report: resolvedReport,
      compareTracks: cloneTrackSpecs(resolvedCompareTracks, nextSnapshot.solvedInput),
      stage1Slot: stage1Slot ? { ...stage1Slot } : null,
      stage2Slot: stage2Slot ? { ...stage2Slot } : null,
    };

    batch(() => {
      setSolvedSnapshotSignal(nextSnapshot);
      setStaticFeaturesSignal(nextStaticFeatures);
      setModeSignal(resolvedBundle.mode);
      setStatusSignal(resolvedStatus);
      setProgressSignal(1);
      setSolvedSampleCountSignal(samples);
      setTotalSampleCountSignal(samples);
      setFailureReasonSignal(primaryTrack?.failureReason ?? null);
      setCompareTrackCountSignal(resolvedCompareTracks.length);
      setCacheStatsSignal(computeCacheStats());
    });

    options.onEpisodeReady?.(resolvedBundle, { fromCache, resetCursor, autoPlay });
    notifyListeners();
  };

  const syncLastCommittedSlices = (
    stage1Key: string,
    mergedSlices: ParameterFeasibilitySliceV1[],
  ): void => {
    if (!lastCommitted || computeStage1CacheKey(lastCommitted.input) !== stage1Key) {
      return;
    }
    const updatedReport: FeasibilityReportV1 = {
      ...lastCommitted.report,
      slices: mergedSlices,
    };
    lastCommitted = {
      ...lastCommitted,
      report: updatedReport,
      stage2Slot:
        lastCommitted.stage2Slot && lastCommitted.stage2Slot.stage1Key === stage1Key
          ? { ...lastCommitted.stage2Slot, report: updatedReport }
          : lastCommitted.stage2Slot,
    };
  };

  const rollbackCancelledSolve = (abortedEpoch: number, bumpEpoch: boolean): void => {
    if (bumpEpoch) {
      allocateCommitEpoch();
    }
    const nextEpoch = epochCounter;
    const prevSuspended = suspended();
    const existingSnapshot = solvedSnapshot();
    const existingBundle = existingSnapshot?.bundle ?? null;
    const primaryTrack = existingBundle?.tracks[0] ?? null;
    const restoredSamples = primaryTrack?.sampleCount ?? 0;
    const rollbackSnapshot = lastCommitted;
    const restoredInput = existingSnapshot
      ? clonePhysicsInput(existingSnapshot.solvedInput)
      : (rollbackSnapshot
        ? clonePhysicsInput(rollbackSnapshot.input)
        : clonePhysicsInput(initialInput));
    const restoredStage1Key = computeStage1CacheKey(restoredInput);
    const baseRestoredReport = rollbackSnapshot ? rollbackSnapshot.report : initialReport;
    const cachedRestoredPlant =
      feasibilityEvaluator === null && asyncFeasibility !== null
        ? getPlantCacheEntry(restoredStage1Key)
        : null;
    const mergedRestoredSlices =
      cachedRestoredPlant && cachedRestoredPlant.slicesByPath.size > 0
        ? collectOrderedSlices(parameterRanges, cachedRestoredPlant.slicesByPath)
        : baseRestoredReport.slices;
    const restoredReport: FeasibilityReportV1 =
      mergedRestoredSlices === baseRestoredReport.slices
        ? baseRestoredReport
        : {
            ...baseRestoredReport,
            slices: mergedRestoredSlices,
          };
    const restoredCompareTracks = rollbackSnapshot
      ? cloneTrackSpecs(rollbackSnapshot.compareTracks, restoredInput)
      : [];
    const restoredSetupPreset = matchAlignedSetupPresetId(
      restoredInput.vehicle,
      restoredInput.setup,
      setupPresets,
    );
    const restoredExcitationPreset = matchAlignedExcitationPresetId(
      restoredInput.boundary,
      restoredInput.excitation,
      excitationPresets,
    );
    const restoredMode: EpisodeMode = existingBundle
      ? existingBundle.mode
      : (hasActiveExcitation(restoredInput.excitation) ? 'dynamic' : 'steady_trim');
    const hasCommittedBundle = existingBundle !== null;
    const nextSuspended = prevSuspended || !hasCommittedBundle;
    const restoredStatus: EpisodeStatus = !hasCommittedBundle
      ? 'error'
      : (prevSuspended ? 'infeasible' : resolveBundleStatus(existingBundle));
    const restoredFailureReason = !hasCommittedBundle
      ? '求解已取消，尚无可用已提交结果'
      : (primaryTrack?.failureReason ?? null);

    abortAllInFlightFeasibility();
    stage1Slot = rollbackSnapshot?.stage1Slot ? { ...rollbackSnapshot.stage1Slot } : null;
    stage2Slot = rollbackSnapshot?.stage2Slot
      ? { ...rollbackSnapshot.stage2Slot, report: restoredReport }
      : null;
    if (rollbackSnapshot) {
      lastCommitted = {
        ...rollbackSnapshot,
        report: restoredReport,
        stage2Slot: stage2Slot ? { ...stage2Slot } : rollbackSnapshot.stage2Slot,
      };
    }
    compareTracks = restoredCompareTracks;
    displayedStage1Key = restoredStage1Key;

    let restartPlantEntry: PlantFeasibilityCacheEntry | null = cachedRestoredPlant;
    if (
      restartPlantEntry === null
      && hasCommittedBundle
      && feasibilityEvaluator === null
      && asyncFeasibility !== null
      && parameterRanges.length > 0
      && restoredReport.feasible
      && restoredReport.slices.length < parameterRanges.length
    ) {
      const seededSlices = new Map<string, ParameterFeasibilitySliceV1>();
      for (const slice of restoredReport.slices) {
        seededSlices.set(slice.path, slice);
      }
      restartPlantEntry = {
        stage1Key: restoredStage1Key,
        feasible: restoredReport.feasible,
        violations: [...restoredReport.violations],
        slicesByPath: seededSlices,
        slicesComplete: parameterRanges.every((r) => seededSlices.has(r.path)),
      };
      setPlantCacheEntry(restoredStage1Key, restartPlantEntry);
    }
    const shouldRestartSliceScan = Boolean(
      restartPlantEntry
      && !restartPlantEntry.slicesComplete
      && parameterRanges.length > 0,
    );

    const restoredStaticFeatures = hasCommittedBundle
      ? (restoredCompareTracks.length >= 2
        ? (stage1Slot?.staticFeatures ?? staticFeatures())
        : (primaryTrack?.staticFeatures ?? null))
      : null;

    batch(() => {
      setInputSignal(restoredInput);
      setVehicleSignal(restoredInput.vehicle);
      setSetupSignal(restoredInput.setup);
      setBoundarySignal(restoredInput.boundary);
      setExcitationSignal(restoredInput.excitation);
      setDriverSignal(cloneDriverSpec(restoredInput.driver));
      setFeasibilityReportSignal(restoredReport);
      setIsFeasibilityScanningSignal(shouldRestartSliceScan);
      setAlignedSetupPresetIdSignal(restoredSetupPreset);
      setAlignedExcitationPresetIdSignal(restoredExcitationPreset);
      setCompareTrackCountSignal(restoredCompareTracks.length);
      setModeSignal(restoredMode);
      setEpisodeEpochSignal(nextEpoch);
      setStatusSignal(restoredStatus);
      setSuspendedSignal(nextSuspended);
      setProgressSignal(hasCommittedBundle ? 1 : 0);
      setSolvedSampleCountSignal(restoredSamples);
      setTotalSampleCountSignal(restoredSamples);
      setFailureReasonSignal(restoredFailureReason);
      setStaticFeaturesSignal(restoredStaticFeatures);
    });
    syncSuspendedCallback(prevSuspended, nextSuspended);
    if (shouldRestartSliceScan && restartPlantEntry) {
      startBackgroundSliceScan(restoredStage1Key, restoredInput, restartPlantEntry, false);
    }
    options.onEpisodeAborted?.({ episodeEpoch: abortedEpoch, reason: 'cancelled' });
    notifyListeners();
  };

  const executeHostSolve = (params: {
    readonly targetEpoch: number;
    readonly clamped: PhysicsInputV1;
    readonly stage1Key: string;
    readonly stage2Key: string;
    readonly stage3Key: string;
    readonly inputHash: string | null;
    readonly resetCursor: boolean;
    readonly autoPlay: boolean;
    readonly activeCompareSnapshot: readonly EpisodeTrackSpec[];
  }): Promise<EpisodeBundleV2 | null> => {
    const host = episodeHost!;
    activeSolveEpoch = params.targetEpoch;
    const requestTracks = buildRequestTracks(params.clamped);
    const requestTrackInputs = buildTrackInputMap(requestTracks, params.clamped);
    const solveRequest: EpisodeSolveRequest = {
      episodeEpoch: params.targetEpoch,
      tracks: requestTracks,
      boundary: { ...params.clamped.boundary },
      excitation: params.clamped.excitation,
      driver: cloneDriverSpec(params.clamped.driver),
      stepHz,
      seed,
    };

    return host
      .solve(solveRequest, {
        onProgress(chunk) {
          if (disposed || chunk.episodeEpoch !== epochCounter || suspended()) return;
          batch(() => {
            setProgressSignal(chunk.progress);
            setSolvedSampleCountSignal(chunk.solvedSampleCount);
            setTotalSampleCountSignal(chunk.totalSampleCount);
          });
          options.onProgress?.(chunk);
        },
      })
      .then((res) => {
        if (disposed || res.episodeEpoch !== epochCounter || suspended()) return null;
        if (activeSolveEpoch === params.targetEpoch) {
          activeSolveEpoch = null;
        }
        if (res.cancelled) {
          rollbackCancelledSolve(res.episodeEpoch, false);
          return null;
        }
        const solvedInputHash =
          tryComputeRealInputHash(params.clamped, res.bundle.stepHz, res.bundle.seed ?? seed)
          ?? params.inputHash;
        applyResolvedBundle(
          res.bundle,
          res.status,
          params.stage1Key,
          params.stage2Key,
          params.stage3Key,
          solvedInputHash,
          false,
          params.resetCursor,
          params.autoPlay,
          params.clamped,
          feasibilityReport(),
          params.activeCompareSnapshot,
          requestTrackInputs,
          params.targetEpoch,
        );
        return res.bundle;
      })
      .catch((error: unknown) => {
        if (disposed || params.targetEpoch !== epochCounter || suspended()) return null;
        if (activeSolveEpoch === params.targetEpoch) {
          activeSolveEpoch = null;
        }
        const errPrevSuspended = suspended();
        const existingBundle = bundle();
        const primaryTrack = existingBundle?.tracks[0] ?? null;
        const restoredSamples = primaryTrack?.sampleCount ?? 0;
        const message = error instanceof Error ? error.message : String(error);
        const isInfeasibleError =
          error instanceof ProtocolException && error.code === 'E_INFEASIBLE';
        if (isInfeasibleError) {
          const trimViolation: ConstraintViolationV1 = {
            id: 'trim.infeasible',
            margin: 1,
            unit: '',
            message,
            involvedPaths: ['boundary.targetLatG', 'boundary.speedKph', 'boundary.surfaceGrip'],
          };
          const currentReport = feasibilityReport();
          const nextReport: FeasibilityReportV1 = {
            ...currentReport,
            feasible: false,
            violations: [trimViolation],
          };
          stage2Slot = null;
          batch(() => {
            setFeasibilityReportSignal(nextReport);
            setStatusSignal('infeasible');
            setSuspendedSignal(true);
            setFailureReasonSignal(message);
            setProgressSignal(0);
            setSolvedSampleCountSignal(restoredSamples);
            setTotalSampleCountSignal(restoredSamples);
          });
          syncSuspendedCallback(errPrevSuspended, true);
          options.onEpisodeAborted?.({ episodeEpoch: params.targetEpoch, reason: 'infeasible' });
          notifyListeners();
          return null;
        }
        batch(() => {
          setStatusSignal('error');
          setSuspendedSignal(true);
          setFailureReasonSignal(message);
          setProgressSignal(0);
          setSolvedSampleCountSignal(restoredSamples);
          setTotalSampleCountSignal(restoredSamples);
        });
        syncSuspendedCallback(errPrevSuspended, true);
        options.onEpisodeAborted?.({ episodeEpoch: params.targetEpoch, reason: 'error' });
        notifyListeners();
        return null;
      });
  };

  const startBackgroundSliceScan = (
    stage1Key: string,
    clamped: PhysicsInputV1,
    cacheEntry: PlantFeasibilityCacheEntry,
    forceAll: boolean,
    retryCount = 0,
  ): void => {
    if (!asyncFeasibility || parameterRanges.length === 0) {
      cacheEntry.slicesComplete = true;
      setIsFeasibilityScanningSignal(false);
      return;
    }
    if (!forceAll && cacheEntry.slicesComplete) {
      setIsFeasibilityScanningSignal(false);
      return;
    }
    if (
      !forceAll
      && activeSliceScanAbort !== null
      && activeSliceScanStage1Key === stage1Key
      && activeSliceScanRevision >= feasibilityRevision
    ) {
      setIsFeasibilityScanningSignal(true);
      return;
    }
    abortActiveSliceScan();
    const remainingRanges = forceAll
      ? parameterRanges
      : parameterRanges.filter((r) => !cacheEntry.slicesByPath.has(r.path));
    if (remainingRanges.length === 0) {
      cacheEntry.slicesComplete = true;
      setIsFeasibilityScanningSignal(false);
      return;
    }
    const orderedRanges = orderRangesWithPriority(remainingRanges, prioritySlicePaths);
    const mySliceRev = ++feasibilityRevision;
    activeSliceScanRevision = mySliceRev;
    const scanAbort = new AbortController();
    activeSliceScanAbort = scanAbort;
    activeSliceScanStage1Key = stage1Key;
    setIsFeasibilityScanningSignal(true);

    const isCurrentSliceOwner = (): boolean =>
      !disposed
      && !scanAbort.signal.aborted
      && activeSliceScanRevision === mySliceRev
      && displayedStage1Key === stage1Key
      && sourceKind() === 'live-experiment';

    void asyncFeasibility
      .scanPlantSlices({
        revision: mySliceRev,
        input: clamped,
        ranges: orderedRanges,
        signal: scanAbort.signal,
        onSliceBatch(batchSlices) {
          if (!isCurrentSliceOwner()) return;
          for (const slice of batchSlices) {
            cacheEntry.slicesByPath.set(slice.path, slice);
          }
          const mergedSlices = collectOrderedSlices(parameterRanges, cacheEntry.slicesByPath);
          const currentReport = feasibilityReport();
          const nextReport: FeasibilityReportV1 = {
            ...currentReport,
            slices: mergedSlices,
          };
          if (stage2Slot && stage2Slot.stage1Key === stage1Key) {
            stage2Slot = { ...stage2Slot, report: nextReport };
          }
          syncLastCommittedSlices(stage1Key, mergedSlices);
          setFeasibilityReportSignal(nextReport);
          notifyListeners();
        },
      })
      .then((finalSlices) => {
        if (!isCurrentSliceOwner()) return;
        for (const slice of finalSlices) {
          cacheEntry.slicesByPath.set(slice.path, slice);
        }
        cacheEntry.slicesComplete = parameterRanges.every((r) => cacheEntry.slicesByPath.has(r.path));
        const mergedSlices = collectOrderedSlices(parameterRanges, cacheEntry.slicesByPath);
        const currentReport = feasibilityReport();
        const nextReport: FeasibilityReportV1 = {
          ...currentReport,
          slices: mergedSlices,
        };
        if (stage2Slot && stage2Slot.stage1Key === stage1Key) {
          stage2Slot = { ...stage2Slot, report: nextReport };
        }
        syncLastCommittedSlices(stage1Key, mergedSlices);
        if (activeSliceScanAbort === scanAbort) {
          activeSliceScanAbort = null;
          activeSliceScanStage1Key = null;
        }
        batch(() => {
          setFeasibilityReportSignal(nextReport);
          setIsFeasibilityScanningSignal(false);
        });
        notifyListeners();
      })
      .catch((error: unknown) => {
        if (!isCurrentSliceOwner()) return;
        if (activeSliceScanAbort === scanAbort) {
          activeSliceScanAbort = null;
          activeSliceScanStage1Key = null;
        }
        if (isAbortError(error)) {
          if (
            !scanAbort.signal.aborted
            && retryCount < 1
            && !cacheEntry.slicesComplete
            && activePointAbort === null
            && activeProbePointChecks === 0
          ) {
            startBackgroundSliceScan(stage1Key, clamped, cacheEntry, false, retryCount + 1);
            return;
          }
          if (activePointAbort === null && activeProbePointChecks === 0) {
            setIsFeasibilityScanningSignal(false);
            notifyListeners();
          }
          return;
        }
        setIsFeasibilityScanningSignal(false);
        notifyListeners();
      });
  };

  const resumeInterruptedSliceScanIfNeeded = (): void => {
    if (
      disposed
      || activePointAbort !== null
      || activeProbePointChecks > 0
      || sourceKind() !== 'live-experiment'
      || feasibilityEvaluator !== null
      || asyncFeasibility === null
    ) {
      return;
    }
    if (activeSliceScanAbort !== null) return;
    const curStage1Key = displayedStage1Key;
    const curEntry = plantCache.get(curStage1Key);
    if (curEntry && !curEntry.slicesComplete && parameterRanges.length > 0) {
      startBackgroundSliceScan(curStage1Key, input(), curEntry, false);
    } else if (isFeasibilityScanning()) {
      setIsFeasibilityScanningSignal(false);
      notifyListeners();
    }
  };

  const commitInputInternal = (
    rawInput: PhysicsInputV1,
    commitOptions: PhysicsCommitOptions = {},
    allowExitImported = false,
  ): PhysicsCommitResult => {
    if (disposed) {
      return makeRejectedResult('disposed');
    }
    if (!allowExitImported && sourceKind() === 'imported-file') {
      return makeRejectedResult('readonly-imported');
    }

    const clamped = validateAndClamp(rawInput);
    if (clamped.driver?.mode === 'custom') {
      lastCustomDriverParams = cloneDriverParams(clamped.driver.params);
    }
    const wasImported = sourceKind() === 'imported-file';
    const prevSuspended = suspended();
    const activeCompare = getActiveCompareTracks();

    const stage1Key = computeStage1CacheKey(clamped);
    const baseStage2Key = computeStage2CacheKey(stage1Key, clamped.boundary);
    const stage2Key = activeCompare.length >= 2
      ? stableJson({
          baseStage2Key,
          compareTracks: activeCompare.map((t) => ({
            id: t.id,
            vehicle: t.vehicle,
            setup: t.setup,
          })),
        })
      : baseStage2Key;
    const stage3Key = computeStage3CacheKey({
      stage2Key,
      excitation: clamped.excitation,
      driver: cloneDriverSpec(clamped.driver),
      stepHz,
      seed,
      compareTracks: activeCompare,
    });

    const nextMode: EpisodeMode = hasActiveExcitation(clamped.excitation)
      ? 'dynamic'
      : 'steady_trim';
    const nextSetupPreset = matchAlignedSetupPresetId(
      clamped.vehicle,
      clamped.setup,
      setupPresets,
    );
    const nextExcitationPreset = matchAlignedExcitationPresetId(
      clamped.boundary,
      clamped.excitation,
      excitationPresets,
    );
    const resetCursor = Boolean(commitOptions.resetCursor);
    const autoPlay = Boolean(commitOptions.autoPlay);
    const activeCompareSnapshot = cloneTrackSpecs(activeCompare, clamped);

    importedInputSnapshot = null;
    liveInputBackup = null;

    let stage1Hit = false;
    let stage2Hit = false;
    let report: FeasibilityReportV1;

    if (feasibilityEvaluator === null && asyncFeasibility !== null) {
      const prevDisplayedStage1Key = displayedStage1Key;
      const stage1Changed = stage1Key !== prevDisplayedStage1Key;
      const forceReeval = Boolean(commitOptions.forceFeasibilityReeval);
      if (stage1Changed || forceReeval) {
        abortActivePointCheck();
        abortActiveSliceScan();
      }
      displayedStage1Key = stage1Key;

      const primaryPlant = !forceReeval ? getPlantCacheEntry(stage1Key) : null;
      const compareTrackPlants: Array<{
        readonly label: string;
        readonly entry: PlantFeasibilityCacheEntry;
      }> = [];
      let allComparePlantsCached = true;
      if (activeCompare.length >= 2) {
        for (const tr of activeCompare) {
          const trKey = computePlantStage1Key(tr.vehicle, tr.setup);
          const trEntry = !forceReeval ? getPlantCacheEntry(trKey) : null;
          if (!trEntry) {
            allComparePlantsCached = false;
            break;
          }
          compareTrackPlants.push({ label: tr.label, entry: trEntry });
        }
      }

      if (primaryPlant !== null && allComparePlantsCached) {
        stage1Hit = true;
        stage1Hits += 1;
        if (stage1Slot === null || stage1Slot.key !== stage1Key) {
          stage1Slot = {
            key: stage1Key,
            staticFeatures: null,
            geometrySnapshot: null,
          };
        }
        stage2Hit =
          !forceReeval
          && stage2Slot !== null
          && stage2Slot.key === stage2Key
          && stage2Slot.rangesKey === rangesKey;
        if (stage2Hit) {
          stage2Hits += 1;
        } else {
          stage2Misses += 1;
        }
        const merged = activeCompare.length >= 2
          ? mergeTrackPlantViolations(
              primaryPlant.feasible,
              primaryPlant.violations,
              compareTrackPlants.map((item) => ({
                label: item.label,
                feasible: item.entry.feasible,
                violations: item.entry.violations,
              })),
            )
          : { feasible: primaryPlant.feasible, violations: primaryPlant.violations };
        report = {
          feasible: merged.feasible,
          violations: [...merged.violations],
          slices: collectOrderedSlices(parameterRanges, primaryPlant.slicesByPath),
        };
        stage2Slot = {
          key: stage2Key,
          stage1Key,
          rangesKey,
          report,
          trim: null,
        };
        if (!primaryPlant.slicesComplete && parameterRanges.length > 0) {
          startBackgroundSliceScan(stage1Key, clamped, primaryPlant, false);
        } else {
          setIsFeasibilityScanningSignal(false);
        }
      } else {
        abortActivePointCheck();
        if (stage1Changed || forceReeval) {
          abortActiveSliceScan();
        }
        stage1Hit = stage1Slot !== null && stage1Slot.key === stage1Key;
        if (stage1Hit) {
          stage1Hits += 1;
        } else {
          stage1Misses += 1;
          stage1Slot = {
            key: stage1Key,
            staticFeatures: null,
            geometrySnapshot: null,
          };
        }
        stage2Hit = false;
        stage2Misses += 1;
        stage2Slot = null;
        stage3Misses += 1;
        exactCacheMisses += 1;

        cancelInFlight('preempted');
        const targetEpoch = allocateCommitEpoch();
        feasibilityRevision += 1;
        const myRevision = feasibilityRevision;
        activePointRevision = myRevision;
        const pointAbort = new AbortController();
        activePointAbort = pointAbort;

        if (wasImported) {
          lastCommitted = null;
        }

        const initialPendingReport: FeasibilityReportV1 =
          !stage1Changed && !forceReeval && primaryPlant !== null
            ? {
                feasible: primaryPlant.feasible,
                violations: [...primaryPlant.violations],
                slices: collectOrderedSlices(parameterRanges, primaryPlant.slicesByPath),
              }
            : buildPendingFeasibilityReport();
        const willScanSlices =
          parameterRanges.length > 0
          && !(primaryPlant !== null && !forceReeval && primaryPlant.slicesComplete);
        const pendingSuspended = prevSuspended && !wasImported;

        batch(() => {
          setInputSignal(clamped);
          setVehicleSignal(clamped.vehicle);
          setSetupSignal(clamped.setup);
          setBoundarySignal(clamped.boundary);
          setExcitationSignal(clamped.excitation);
          setDriverSignal(cloneDriverSpec(clamped.driver));
          setFeasibilityReportSignal(initialPendingReport);
          setIsFeasibilityScanningSignal(willScanSlices);
          setSuspendedSignal(pendingSuspended);
          setModeSignal(nextMode);
          setEpisodeEpochSignal(targetEpoch);
          if (!pendingSuspended) {
            setFailureReasonSignal(null);
          }
          setSourceKindSignal('live-experiment');
          setImportedFileNameSignal(null);
          setAlignedSetupPresetIdSignal(nextSetupPreset);
          setAlignedExcitationPresetIdSignal(nextExcitationPreset);
          setCompareTrackCountSignal(compareTracks.length);
          if (wasImported) {
            setSolvedSnapshotSignal(null);
            setStaticFeaturesSignal(null);
          }
          setStatusSignal(episodeHost ? 'solving' : 'ready');
          setProgressSignal(episodeHost ? 0 : 1);
          setSolvedSampleCountSignal(0);
          setTotalSampleCountSignal(0);
          setCacheStatsSignal(computeCacheStats());
        });
        syncSuspendedCallback(prevSuspended, pendingSuspended);
        notifyListeners();

        const isCurrentPointOwner = (): boolean =>
          !disposed
          && !pointAbort.signal.aborted
          && activePointRevision === myRevision
          && displayedStage1Key === stage1Key
          && targetEpoch === epochCounter
          && sourceKind() === 'live-experiment';

        const solvePromise = (async (): Promise<EpisodeBundleV2 | null> => {
          let primaryEntry: PlantFeasibilityCacheEntry;
          const resolvedCompareResults: Array<{
            readonly label: string;
            readonly feasible: boolean;
            readonly violations: readonly ConstraintViolationV1[];
          }> = [];
          try {
            if (primaryPlant !== null && !forceReeval) {
              primaryEntry = primaryPlant;
            } else {
              const pointReport = await asyncFeasibility.checkPlantPoint({
                revision: myRevision,
                input: clamped,
                signal: pointAbort.signal,
              });
              if (!isCurrentPointOwner()) return null;
              primaryEntry = {
                stage1Key,
                feasible: pointReport.feasible,
                violations: [...pointReport.violations],
                slicesByPath: new Map(),
                slicesComplete: parameterRanges.length === 0,
              };
              setPlantCacheEntry(stage1Key, primaryEntry);
            }

            if (activeCompare.length >= 2) {
              for (const tr of activeCompare) {
                if (!isCurrentPointOwner()) return null;
                const trKey = computePlantStage1Key(tr.vehicle, tr.setup);
                const cachedTr = !forceReeval ? getPlantCacheEntry(trKey) : null;
                if (cachedTr) {
                  resolvedCompareResults.push({
                    label: tr.label,
                    feasible: cachedTr.feasible,
                    violations: cachedTr.violations,
                  });
                } else {
                  const trackInput = validateAndClamp({
                    vehicle: tr.vehicle,
                    setup: tr.setup,
                    boundary: clamped.boundary,
                    excitation: clamped.excitation,
                    driver: cloneDriverSpec(clamped.driver),
                  });
                  const trReport = await asyncFeasibility.checkPlantPoint({
                    revision: myRevision,
                    input: trackInput,
                    signal: pointAbort.signal,
                  });
                  if (!isCurrentPointOwner()) return null;
                  const trEntry: PlantFeasibilityCacheEntry = {
                    stage1Key: trKey,
                    feasible: trReport.feasible,
                    violations: [...trReport.violations],
                    slicesByPath: new Map(),
                    slicesComplete: parameterRanges.length === 0,
                  };
                  setPlantCacheEntry(trKey, trEntry);
                  resolvedCompareResults.push({
                    label: tr.label,
                    feasible: trEntry.feasible,
                    violations: trEntry.violations,
                  });
                }
              }
            }
          } catch (error: unknown) {
            if (activePointAbort === pointAbort) {
              activePointAbort = null;
            }
            if (isAbortError(error) || !isCurrentPointOwner()) {
              return null;
            }
            const errPrevSuspended = suspended();
            const existingBundle = bundle();
            const primaryTrack = existingBundle?.tracks[0] ?? null;
            const restoredSamples = primaryTrack?.sampleCount ?? 0;
            const message = error instanceof Error ? error.message : String(error);
            batch(() => {
              setStatusSignal('error');
              setSuspendedSignal(true);
              setIsFeasibilityScanningSignal(false);
              setFailureReasonSignal(message);
              setProgressSignal(0);
              setSolvedSampleCountSignal(restoredSamples);
              setTotalSampleCountSignal(restoredSamples);
            });
            syncSuspendedCallback(errPrevSuspended, true);
            options.onEpisodeAborted?.({ episodeEpoch: targetEpoch, reason: 'error' });
            notifyListeners();
            return null;
          }

          if (activePointAbort === pointAbort) {
            activePointAbort = null;
          }
          if (!isCurrentPointOwner()) return null;

          const merged = activeCompare.length >= 2
            ? mergeTrackPlantViolations(
                primaryEntry.feasible,
                primaryEntry.violations,
                resolvedCompareResults,
              )
            : { feasible: primaryEntry.feasible, violations: primaryEntry.violations };
          const pointReport: FeasibilityReportV1 = {
            feasible: merged.feasible,
            violations: [...merged.violations],
            slices: collectOrderedSlices(parameterRanges, primaryEntry.slicesByPath),
          };
          stage2Slot = {
            key: stage2Key,
            stage1Key,
            rangesKey,
            report: pointReport,
            trim: null,
          };

          startBackgroundSliceScan(stage1Key, clamped, primaryEntry, forceReeval);

          if (!pointReport.feasible) {
            const curSuspended = suspended();
            const reason = pointReport.violations[0]?.message ?? 'Physical feasibility violated';
            batch(() => {
              setFeasibilityReportSignal(pointReport);
              setSuspendedSignal(true);
              setStatusSignal('infeasible');
              setProgressSignal(0);
              setFailureReasonSignal(reason);
              setCacheStatsSignal(computeCacheStats());
            });
            syncSuspendedCallback(curSuspended, true);
            options.onEpisodeAborted?.({ episodeEpoch: targetEpoch, reason: 'infeasible' });
            notifyListeners();
            return null;
          }

          const curSuspended = suspended();
          if (curSuspended) {
            batch(() => {
              setFeasibilityReportSignal(pointReport);
              setSuspendedSignal(false);
              setFailureReasonSignal(null);
            });
            syncSuspendedCallback(curSuspended, false);
          } else {
            setFeasibilityReportSignal(pointReport);
          }

          if (!commitOptions.forceSolve && stage3Slot !== null && stage3Slot.key === stage3Key) {
            const cachedBundle = stage3Slot.bundle;
            const hitInputHash =
              tryComputeRealInputHash(clamped, cachedBundle.stepHz, cachedBundle.seed ?? seed)
              ?? (stage3Slot.inputHash || null);
            applyResolvedBundle(
              cachedBundle,
              resolveBundleStatus(cachedBundle),
              stage1Key,
              stage2Key,
              stage3Key,
              hitInputHash,
              true,
              resetCursor,
              autoPlay,
              clamped,
              feasibilityReport(),
              activeCompareSnapshot,
              null,
              targetEpoch,
            );
            return cachedBundle;
          }

          const exactHit = !commitOptions.forceSolve ? exactCache.get(stage3Key) : null;
          if (exactHit) {
            const cachedBundle = exactHit.bundle;
            const hitInputHash =
              tryComputeRealInputHash(clamped, cachedBundle.stepHz, cachedBundle.seed ?? seed)
              ?? (exactHit.inputHash || null);
            applyResolvedBundle(
              cachedBundle,
              resolveBundleStatus(cachedBundle),
              stage1Key,
              stage2Key,
              stage3Key,
              hitInputHash,
              true,
              resetCursor,
              autoPlay,
              clamped,
              feasibilityReport(),
              activeCompareSnapshot,
              null,
              targetEpoch,
            );
            return cachedBundle;
          }

          if (!episodeHost) {
            const committedCopy = clonePhysicsInput(clamped);
            lastCommitted = {
              input: committedCopy,
              report: feasibilityReport(),
              compareTracks: activeCompareSnapshot,
              stage1Slot: stage1Slot ? { ...stage1Slot } : null,
              stage2Slot: stage2Slot ? { ...stage2Slot } : null,
            };
            batch(() => {
              setStatusSignal('ready');
              setProgressSignal(1);
              setCacheStatsSignal(computeCacheStats());
            });
            notifyListeners();
            return bundle();
          }

          return executeHostSolve({
            targetEpoch,
            clamped,
            stage1Key,
            stage2Key,
            stage3Key,
            inputHash: tryComputeRealInputHash(clamped, stepHz, seed),
            resetCursor,
            autoPlay,
            activeCompareSnapshot,
          });
        })();

        return {
          accepted: true,
          feasible: true,
          suspended: pendingSuspended,
          fromCache: false,
          cacheHitLayer: null,
          stage1Hit,
          stage2Hit,
          episodeEpoch: targetEpoch,
          input: clamped,
          report: initialPendingReport,
          bundle: bundle(),
          solvePromise,
        };
      }
    } else {
      displayedStage1Key = stage1Key;

      stage1Hit = stage1Slot !== null && stage1Slot.key === stage1Key;
      if (stage1Hit) {
        stage1Hits += 1;
      } else {
        stage1Misses += 1;
        stage1Slot = {
          key: stage1Key,
          staticFeatures: null,
          geometrySnapshot: null,
        };
      }

      stage2Hit =
        !commitOptions.forceFeasibilityReeval
        && stage2Slot !== null
        && stage2Slot.key === stage2Key
        && stage2Slot.rangesKey === rangesKey;

      if (stage2Hit && stage2Slot) {
        stage2Hits += 1;
        report = stage2Slot.report;
      } else {
        stage2Misses += 1;
        if (feasibilityEvaluator) {
          const baseReport = feasibilityEvaluator({ input: clamped, parameterRanges });
          if (activeCompare.length >= 2) {
            const trackResults: Array<{
              readonly label: string;
              readonly feasible: boolean;
              readonly violations: readonly ConstraintViolationV1[];
            }> = [];
            for (const tr of activeCompare) {
              const trackInput = validateAndClamp({
                vehicle: tr.vehicle,
                setup: tr.setup,
                boundary: clamped.boundary,
                excitation: clamped.excitation,
                driver: cloneDriverSpec(clamped.driver),
              });
              const trackReport = feasibilityEvaluator({
                input: trackInput,
                parameterRanges: [],
              });
              trackResults.push({
                label: tr.label,
                feasible: trackReport.feasible,
                violations: trackReport.violations,
              });
            }
            const merged = mergeTrackPlantViolations(
              baseReport.feasible,
              baseReport.violations,
              trackResults,
            );
            report = merged.feasible === baseReport.feasible && merged.violations.length === baseReport.violations.length
              ? baseReport
              : {
                  ...baseReport,
                  feasible: merged.feasible,
                  violations: merged.violations,
                };
          } else {
            report = baseReport;
          }
        } else {
          report = buildPermissiveFeasibilityReport(clamped, parameterRanges);
        }
        stage2Slot = {
          key: stage2Key,
          stage1Key,
          rangesKey,
          report,
          trim: null,
        };
      }
    }

    if (!report.feasible) {
      cancelInFlight('infeasible');
      const infeasibleEpoch = allocateCommitEpoch();
      const reason = report.violations[0]?.message ?? 'Physical feasibility violated';
      if (wasImported) {
        lastCommitted = null;
      }
      batch(() => {
        setInputSignal(clamped);
        setVehicleSignal(clamped.vehicle);
        setSetupSignal(clamped.setup);
        setBoundarySignal(clamped.boundary);
        setExcitationSignal(clamped.excitation);
        setDriverSignal(cloneDriverSpec(clamped.driver));
        setFeasibilityReportSignal(report);
        setSuspendedSignal(true);
        setModeSignal(nextMode);
        setStatusSignal('infeasible');
        setProgressSignal(0);
        setEpisodeEpochSignal(infeasibleEpoch);
        setFailureReasonSignal(reason);
        setSourceKindSignal('live-experiment');
        setImportedFileNameSignal(null);
        setAlignedSetupPresetIdSignal(nextSetupPreset);
        setAlignedExcitationPresetIdSignal(nextExcitationPreset);
        setCompareTrackCountSignal(compareTracks.length);
        if (wasImported) {
          setSolvedSnapshotSignal(null);
          setStaticFeaturesSignal(null);
          setSolvedSampleCountSignal(0);
          setTotalSampleCountSignal(0);
        }
        setCacheStatsSignal(computeCacheStats());
      });
      syncSuspendedCallback(prevSuspended, true);
      notifyListeners();
      return {
        accepted: true,
        feasible: false,
        suspended: true,
        fromCache: false,
        cacheHitLayer: null,
        stage1Hit,
        stage2Hit,
        episodeEpoch: infeasibleEpoch,
        input: clamped,
        report,
        bundle: bundle(),
        solvePromise: null,
      };
    }

    if (!commitOptions.forceSolve && stage3Slot !== null && stage3Slot.key === stage3Key) {
      cancelInFlight('preempted');
      stage3Hits += 1;
      const hitEpoch = allocateCommitEpoch();
      const cachedBundle = stage3Slot.bundle;
      const hitInputHash =
        tryComputeRealInputHash(clamped, cachedBundle.stepHz, cachedBundle.seed ?? seed)
        ?? (stage3Slot.inputHash || null);
      batch(() => {
        setInputSignal(clamped);
        setVehicleSignal(clamped.vehicle);
        setSetupSignal(clamped.setup);
        setBoundarySignal(clamped.boundary);
        setExcitationSignal(clamped.excitation);
        setDriverSignal(cloneDriverSpec(clamped.driver));
        setFeasibilityReportSignal(report);
        setSuspendedSignal(false);
        setEpisodeEpochSignal(hitEpoch);
        setSourceKindSignal('live-experiment');
        setImportedFileNameSignal(null);
        setAlignedSetupPresetIdSignal(nextSetupPreset);
        setAlignedExcitationPresetIdSignal(nextExcitationPreset);
        setCompareTrackCountSignal(compareTracks.length);
      });
      syncSuspendedCallback(prevSuspended, false);
      applyResolvedBundle(
        cachedBundle,
        resolveBundleStatus(cachedBundle),
        stage1Key,
        stage2Key,
        stage3Key,
        hitInputHash,
        true,
        resetCursor,
        autoPlay,
        clamped,
        report,
        activeCompareSnapshot,
        null,
        hitEpoch,
      );
      return {
        accepted: true,
        feasible: true,
        suspended: false,
        fromCache: true,
        cacheHitLayer: 'stage3',
        stage1Hit,
        stage2Hit,
        episodeEpoch: hitEpoch,
        input: clamped,
        report,
        bundle: cachedBundle,
        solvePromise: Promise.resolve(cachedBundle),
      };
    }

    const exactHit = !commitOptions.forceSolve ? exactCache.get(stage3Key) : null;
    if (exactHit) {
      cancelInFlight('preempted');
      stage3Misses += 1;
      exactCacheHits += 1;
      const hitEpoch = allocateCommitEpoch();
      const cachedBundle = exactHit.bundle;
      const hitInputHash =
        tryComputeRealInputHash(clamped, cachedBundle.stepHz, cachedBundle.seed ?? seed)
        ?? (exactHit.inputHash || null);
      batch(() => {
        setInputSignal(clamped);
        setVehicleSignal(clamped.vehicle);
        setSetupSignal(clamped.setup);
        setBoundarySignal(clamped.boundary);
        setExcitationSignal(clamped.excitation);
        setDriverSignal(cloneDriverSpec(clamped.driver));
        setFeasibilityReportSignal(report);
        setSuspendedSignal(false);
        setEpisodeEpochSignal(hitEpoch);
        setSourceKindSignal('live-experiment');
        setImportedFileNameSignal(null);
        setAlignedSetupPresetIdSignal(nextSetupPreset);
        setAlignedExcitationPresetIdSignal(nextExcitationPreset);
        setCompareTrackCountSignal(compareTracks.length);
      });
      syncSuspendedCallback(prevSuspended, false);
      applyResolvedBundle(
        cachedBundle,
        resolveBundleStatus(cachedBundle),
        stage1Key,
        stage2Key,
        stage3Key,
        hitInputHash,
        true,
        resetCursor,
        autoPlay,
        clamped,
        report,
        activeCompareSnapshot,
        null,
        hitEpoch,
      );
      return {
        accepted: true,
        feasible: true,
        suspended: false,
        fromCache: true,
        cacheHitLayer: 'exactHash',
        stage1Hit,
        stage2Hit,
        episodeEpoch: hitEpoch,
        input: clamped,
        report,
        bundle: cachedBundle,
        solvePromise: Promise.resolve(cachedBundle),
      };
    }

    stage3Misses += 1;
    exactCacheMisses += 1;
    cancelInFlight('preempted');
    const targetEpoch = allocateCommitEpoch();

    if (wasImported) {
      lastCommitted = null;
    }

    if (!episodeHost) {
      const committedCopy = clonePhysicsInput(clamped);
      lastCommitted = {
        input: committedCopy,
        report,
        compareTracks: activeCompareSnapshot,
        stage1Slot: stage1Slot ? { ...stage1Slot } : null,
        stage2Slot: stage2Slot ? { ...stage2Slot } : null,
      };
      batch(() => {
        setInputSignal(clamped);
        setVehicleSignal(clamped.vehicle);
        setSetupSignal(clamped.setup);
        setBoundarySignal(clamped.boundary);
        setExcitationSignal(clamped.excitation);
        setDriverSignal(cloneDriverSpec(clamped.driver));
        setFeasibilityReportSignal(report);
        setSuspendedSignal(false);
        setModeSignal(nextMode);
        setEpisodeEpochSignal(targetEpoch);
        setFailureReasonSignal(null);
        setSourceKindSignal('live-experiment');
        setImportedFileNameSignal(null);
        setAlignedSetupPresetIdSignal(nextSetupPreset);
        setAlignedExcitationPresetIdSignal(nextExcitationPreset);
        setCompareTrackCountSignal(compareTracks.length);
        if (wasImported) {
          setSolvedSnapshotSignal(null);
          setStaticFeaturesSignal(null);
          setSolvedSampleCountSignal(0);
          setTotalSampleCountSignal(0);
        }
        setStatusSignal('ready');
        setProgressSignal(1);
        setCacheStatsSignal(computeCacheStats());
      });
      syncSuspendedCallback(prevSuspended, false);
      notifyListeners();
      return {
        accepted: true,
        feasible: true,
        suspended: false,
        fromCache: false,
        cacheHitLayer: null,
        stage1Hit,
        stage2Hit,
        episodeEpoch: targetEpoch,
        input: clamped,
        report,
        bundle: bundle(),
        solvePromise: null,
      };
    }

    batch(() => {
      setInputSignal(clamped);
      setVehicleSignal(clamped.vehicle);
      setSetupSignal(clamped.setup);
      setBoundarySignal(clamped.boundary);
      setExcitationSignal(clamped.excitation);
      setDriverSignal(cloneDriverSpec(clamped.driver));
      setFeasibilityReportSignal(report);
      setSuspendedSignal(false);
      setModeSignal(nextMode);
      setEpisodeEpochSignal(targetEpoch);
      setFailureReasonSignal(null);
      setSourceKindSignal('live-experiment');
      setImportedFileNameSignal(null);
      setAlignedSetupPresetIdSignal(nextSetupPreset);
      setAlignedExcitationPresetIdSignal(nextExcitationPreset);
      setCompareTrackCountSignal(compareTracks.length);
      if (wasImported) {
        setSolvedSnapshotSignal(null);
        setStaticFeaturesSignal(null);
      }
      setStatusSignal('solving');
      setProgressSignal(0);
      setSolvedSampleCountSignal(0);
      setTotalSampleCountSignal(0);
      setCacheStatsSignal(computeCacheStats());
    });
    syncSuspendedCallback(prevSuspended, false);
    notifyListeners();

    const solvePromise = executeHostSolve({
      targetEpoch,
      clamped,
      stage1Key,
      stage2Key,
      stage3Key,
      inputHash: tryComputeRealInputHash(clamped, stepHz, seed),
      resetCursor,
      autoPlay,
      activeCompareSnapshot,
    });

    return {
      accepted: true,
      feasible: true,
      suspended: false,
      fromCache: false,
      cacheHitLayer: null,
      stage1Hit,
      stage2Hit,
      episodeEpoch: targetEpoch,
      input: clamped,
      report,
      bundle: bundle(),
      solvePromise,
    };
  };

  const evaluateCached1DSlicePrecheck = (
    cur: Readonly<PhysicsInputV1>,
    candidate: Readonly<PhysicsInputV1>,
  ): boolean | null => {
    const changedKeys: Array<keyof SetupV1> = [];
    for (const key of Object.keys(candidate.setup) as Array<keyof SetupV1>) {
      if (!Object.is(cur.setup[key], candidate.setup[key])) {
        changedKeys.push(key);
      }
    }
    if (changedKeys.length !== 1) return null;
    const changedKey = changedKeys[0]!;
    if (changedKey === 'tireCompound') return null;
    const slicePath = `setup.${changedKey}`;
    const curStage1Key = computeStage1CacheKey(cur);
    const slice =
      plantCache.get(curStage1Key)?.slicesByPath.get(slicePath)
      ?? (displayedStage1Key === curStage1Key
        ? feasibilityReport().slices.find((s) => s.path === slicePath)
        : undefined);
    if (!slice) return null;
    const nextValue = candidate.setup[changedKey];
    const eps = 1e-6;
    return slice.intervals.some(([lo, hi]) => nextValue >= lo - eps && nextValue <= hi + eps);
  };

  const commitInput = (
    rawInput: PhysicsInputV1,
    commitOptions: PhysicsCommitOptions = {},
  ): PhysicsCommitResult => commitInputInternal(rawInput, commitOptions, false);

  return {
    input,
    vehicle,
    setup,
    boundary,
    excitation,
    driver,
    feasibilityReport,
    suspended,
    mode,
    status,
    progress,
    solvedSampleCount,
    totalSampleCount,
    episodeEpoch,
    failureReason,
    solvedSnapshot,
    bundle,
    tracks,
    staticFeatures,
    sourceKind,
    importedFileName,
    alignedSetupPresetId,
    alignedExcitationPresetId,
    cacheStats,
    compareTrackCount,
    lastCommittedInput,
    isFeasibilityScanning,

    getSnapshot,

    getSliceForPath(path: string): ParameterFeasibilitySliceV1 | null {
      const report = feasibilityReport();
      return report.slices.find((s) => s.path === path) ?? null;
    },

    setPrioritySlicePaths(paths: readonly string[]): void {
      prioritySlicePaths = paths.filter((p) => typeof p === 'string' && p.length > 0);
    },

    getStage1Slot(): Stage1CacheSlot | null {
      return stage1Slot;
    },

    getStage2Slot(): Stage2CacheSlot | null {
      return stage2Slot;
    },

    getStage3Slot(): Stage3CacheSlot | null {
      return stage3Slot;
    },

    getCommittedInputForTrack(trackId?: string | null): PhysicsInputV1 | null {
      const snap = solvedSnapshot();
      if (!snap) {
        if (sourceKind() === 'imported-file' && importedInputSnapshot) {
          return clonePhysicsInput(importedInputSnapshot);
        }
        return null;
      }
      const targetTrack = trackId
        ? (snap.bundle.tracks.find((t) => t.id === trackId) ?? snap.bundle.tracks[0] ?? null)
        : (snap.bundle.tracks[0] ?? null);
      if (targetTrack) {
        const headerInput = snap.trackHeaders[targetTrack.id]?.input ?? null;
        if (headerInput) {
          return clonePhysicsInput(headerInput);
        }
        if (targetTrack.geometrySnapshot.inputSnapshot) {
          return clonePhysicsInput(targetTrack.geometrySnapshot.inputSnapshot);
        }
      }
      return clonePhysicsInput(snap.solvedInput);
    },

    isCompareActive(): boolean {
      return compareTracks.length >= 2;
    },

    canApplySetupPatch(patch: Partial<SetupV1>): boolean {
      if (disposed || sourceKind() === 'imported-file' || compareTracks.length >= 2) {
        return false;
      }
      let cur: PhysicsInputV1;
      let candidate: PhysicsInputV1;
      try {
        cur = clonePhysicsInput(input());
        candidate = validateAndClamp({
          ...cur,
          setup: {
            ...cur.setup,
            ...patch,
          },
        });
      } catch {
        return false;
      }
      if (feasibilityEvaluator) {
        try {
          const report = feasibilityEvaluator({
            input: candidate,
            parameterRanges: [],
          });
          return report.feasible;
        } catch {
          return false;
        }
      }
      const candidateStage1Key = computeStage1CacheKey(candidate);
      const cachedPlant = plantCache.get(candidateStage1Key);
      if (cachedPlant) {
        return cachedPlant.feasible;
      }
      const slicePrecheck = evaluateCached1DSlicePrecheck(cur, candidate);
      if (slicePrecheck === false) {
        return false;
      }
      if (plantPointSyncEvaluator) {
        try {
          return plantPointSyncEvaluator(candidate).feasible;
        } catch {
          return false;
        }
      }
      return true;
    },

    async tryApplySetupPatch(
      patch: Partial<SetupV1>,
      commitOptions: PhysicsCommitOptions = {},
    ): Promise<boolean> {
      if (
        disposed
        || sourceKind() === 'imported-file'
        || compareTracks.length >= 2
        || activeSolveEpoch !== null
      ) {
        return false;
      }
      const startEpoch = epochCounter;
      const startInputRef = input();
      let startInput: PhysicsInputV1;
      let candidate: PhysicsInputV1;
      try {
        startInput = clonePhysicsInput(startInputRef);
        candidate = validateAndClamp({
          ...startInput,
          setup: {
            ...startInput.setup,
            ...patch,
          },
        });
      } catch {
        return false;
      }

      const isStillValidTarget = (): boolean =>
        !disposed
        && sourceKind() === 'live-experiment'
        && compareTracks.length < 2
        && activeSolveEpoch === null
        && epochCounter === startEpoch
        && input() === startInputRef;

      const stage1Key = computeStage1CacheKey(candidate);
      const stage2Key = computeStage2CacheKey(stage1Key, candidate.boundary);
      const stage3Key = computeStage3CacheKey({
        stage2Key,
        excitation: candidate.excitation,
        driver: cloneDriverSpec(candidate.driver),
        stepHz,
        seed,
        compareTracks: [],
      });

      let primaryEntry: PlantFeasibilityCacheEntry | null = null;
      let resolvedReport: FeasibilityReportV1;

      if (feasibilityEvaluator !== null) {
        try {
          const pointReport = feasibilityEvaluator({
            input: candidate,
            parameterRanges: [],
          });
          if (!pointReport.feasible) {
            return false;
          }
          resolvedReport =
            parameterRanges.length > 0
              ? feasibilityEvaluator({
                  input: candidate,
                  parameterRanges,
                })
              : pointReport;
        } catch {
          return false;
        }
        if (!resolvedReport.feasible) {
          return false;
        }
      } else if (asyncFeasibility !== null) {
        const cachedPlant = getPlantCacheEntry(stage1Key);
        if (cachedPlant !== null) {
          if (!cachedPlant.feasible) {
            return false;
          }
          primaryEntry = cachedPlant;
        } else {
          const slicePrecheck = evaluateCached1DSlicePrecheck(startInput, candidate);
          if (slicePrecheck === false) {
            return false;
          }
          if (plantPointSyncEvaluator) {
            try {
              if (!plantPointSyncEvaluator(candidate).feasible) {
                return false;
              }
            } catch {
              return false;
            }
          }
          const probeAbort = new AbortController();
          let pointReport: FeasibilityReportV1 | null = null;
          activeProbePointChecks += 1;
          try {
            const probeRev = ++feasibilityRevision;
            pointReport = await asyncFeasibility.checkPlantPoint({
              revision: probeRev,
              input: candidate,
              signal: probeAbort.signal,
            });
          } catch {
            pointReport = null;
          } finally {
            activeProbePointChecks = Math.max(0, activeProbePointChecks - 1);
          }
          if (pointReport === null) {
            resumeInterruptedSliceScanIfNeeded();
            return false;
          }
          if (!isStillValidTarget()) {
            resumeInterruptedSliceScanIfNeeded();
            return false;
          }
          primaryEntry = {
            stage1Key,
            feasible: pointReport.feasible,
            violations: [...pointReport.violations],
            slicesByPath: new Map(),
            slicesComplete: parameterRanges.length === 0,
          };
          setPlantCacheEntry(stage1Key, primaryEntry);
          if (!pointReport.feasible) {
            resumeInterruptedSliceScanIfNeeded();
            return false;
          }
        }
        resolvedReport = {
          feasible: primaryEntry.feasible,
          violations: [...primaryEntry.violations],
          slices: collectOrderedSlices(parameterRanges, primaryEntry.slicesByPath),
        };
      } else {
        resolvedReport = buildPermissiveFeasibilityReport(candidate, parameterRanges);
      }

      if (!isStillValidTarget()) {
        resumeInterruptedSliceScanIfNeeded();
        return false;
      }

      let probeBundle: EpisodeBundleV2 | null = null;
      let probeStatus: 'ready' | 'partial_diverged' = 'ready';
      let probeFromCache = false;
      let probeHitLayer: CacheHitLayer = null;
      let probeEpoch: number | null = null;
      let probeTrackInputs: Map<string, PhysicsInputV1> | null = null;
      let cachedHitHash: string | null = null;

      if (!commitOptions.forceSolve && stage3Slot !== null && stage3Slot.key === stage3Key) {
        probeBundle = stage3Slot.bundle;
        probeStatus = resolveBundleStatus(probeBundle);
        probeFromCache = true;
        probeHitLayer = 'stage3';
        cachedHitHash = stage3Slot.inputHash || null;
      } else {
        const exactHit = !commitOptions.forceSolve ? exactCache.get(stage3Key) : null;
        if (exactHit) {
          probeBundle = exactHit.bundle;
          probeStatus = resolveBundleStatus(probeBundle);
          probeFromCache = true;
          probeHitLayer = 'exactHash';
          cachedHitHash = exactHit.inputHash || null;
        } else if (episodeHost !== null) {
          probeEpoch = allocateProbeSolveEpoch();
          const requestTracks: EpisodeTrackSpec[] = [
            {
              id: 'primary',
              label: matchAlignedSetupPresetId(candidate.vehicle, candidate.setup, setupPresets) ?? '当前配置',
              vehicle: clonePhysicsInput(candidate).vehicle,
              setup: { ...candidate.setup },
            },
          ];
          probeTrackInputs = buildTrackInputMap(requestTracks, candidate);
          const solveRequest: EpisodeSolveRequest = {
            episodeEpoch: probeEpoch,
            tracks: requestTracks,
            boundary: { ...candidate.boundary },
            excitation: candidate.excitation,
            driver: cloneDriverSpec(candidate.driver),
            stepHz,
            seed,
          };
          let solveRes: EpisodeSolveHostResult;
          try {
            solveRes = await episodeHost.solve(solveRequest);
          } catch {
            resumeInterruptedSliceScanIfNeeded();
            return false;
          }
          if (!isStillValidTarget() || solveRes.cancelled) {
            resumeInterruptedSliceScanIfNeeded();
            return false;
          }
          probeBundle = solveRes.bundle;
          probeStatus = solveRes.status;
        }
      }

      if (!isStillValidTarget()) {
        resumeInterruptedSliceScanIfNeeded();
        return false;
      }

      const prevSuspended = suspended();
      const prevDisplayedStage1Key = displayedStage1Key;
      const stage1Changed = stage1Key !== prevDisplayedStage1Key;
      if (stage1Changed) {
        abortActivePointCheck();
        abortActiveSliceScan();
      }
      displayedStage1Key = stage1Key;

      const stage1Hit = stage1Slot !== null && stage1Slot.key === stage1Key;
      if (stage1Hit) {
        stage1Hits += 1;
      } else {
        stage1Misses += 1;
        stage1Slot = {
          key: stage1Key,
          staticFeatures: null,
          geometrySnapshot: null,
        };
      }
      const stage2Hit =
        stage2Slot !== null
        && stage2Slot.key === stage2Key
        && stage2Slot.rangesKey === rangesKey;
      if (stage2Hit) {
        stage2Hits += 1;
      } else {
        stage2Misses += 1;
      }
      stage2Slot = {
        key: stage2Key,
        stage1Key,
        rangesKey,
        report: resolvedReport,
        trim: null,
      };
      if (probeHitLayer === 'stage3') {
        stage3Hits += 1;
      } else if (probeHitLayer === 'exactHash') {
        stage3Misses += 1;
        exactCacheHits += 1;
      } else {
        stage3Misses += 1;
        exactCacheMisses += 1;
      }

      const commitEpoch = probeEpoch !== null ? probeEpoch : allocateCommitEpoch();
      epochCounter = commitEpoch;
      hostSolveEpochCounter = Math.max(hostSolveEpochCounter, commitEpoch);

      const nextMode: EpisodeMode = probeBundle
        ? probeBundle.mode
        : (hasActiveExcitation(candidate.excitation) ? 'dynamic' : 'steady_trim');
      const nextSetupPreset = matchAlignedSetupPresetId(
        candidate.vehicle,
        candidate.setup,
        setupPresets,
      );
      const nextExcitationPreset = matchAlignedExcitationPresetId(
        candidate.boundary,
        candidate.excitation,
        excitationPresets,
      );
      const resetCursor = Boolean(commitOptions.resetCursor);
      const autoPlay = Boolean(commitOptions.autoPlay);
      const willScanSlices = Boolean(
        feasibilityEvaluator === null
        && asyncFeasibility !== null
        && primaryEntry !== null
        && !primaryEntry.slicesComplete
        && parameterRanges.length > 0,
      );

      let nextSnapshot: SolvedEpisodeSnapshot | null = solvedSnapshot();
      let nextStaticFeatures: StaticFeatures | null = staticFeatures();
      let nextSamples = solvedSampleCount();
      let nextFailureReason: string | null = null;

      if (probeBundle !== null) {
        const primaryTrack = probeBundle.tracks[0] ?? null;
        const sf = primaryTrack?.staticFeatures ?? null;
        const geom = primaryTrack?.geometrySnapshot ?? null;
        nextSamples = primaryTrack?.sampleCount ?? 0;
        nextFailureReason = primaryTrack?.failureReason ?? null;
        const solvedInputHash =
          tryComputeRealInputHash(candidate, probeBundle.stepHz, probeBundle.seed ?? seed)
          ?? cachedHitHash;
        nextSnapshot = buildSolvedEpisodeSnapshot({
          episodeEpoch: commitEpoch,
          solvedInput: candidate,
          inputHash: solvedInputHash,
          bundle: probeBundle,
          resolvedTrackInputs: probeTrackInputs,
        });
        if (stage1Slot && stage1Slot.key === stage1Key) {
          stage1Slot = {
            key: stage1Key,
            staticFeatures: sf,
            geometrySnapshot: geom,
          };
        }
        nextStaticFeatures = sf;
        const byteWeight = computeEpisodeBundleByteWeight(probeBundle);
        stage3Slot = {
          key: stage3Key,
          stage2Key,
          inputHash: nextSnapshot.inputHash,
          bundle: probeBundle,
          byteWeight,
        };
        if (!probeFromCache && probeStatus === 'ready') {
          exactCache.set(stage3Key, nextSnapshot.inputHash, probeBundle);
        }
        lastCommitted = {
          input: nextSnapshot.solvedInput,
          report: resolvedReport,
          compareTracks: [],
          stage1Slot: stage1Slot ? { ...stage1Slot } : null,
          stage2Slot: stage2Slot ? { ...stage2Slot } : null,
        };
      } else {
        lastCommitted = {
          input: clonePhysicsInput(candidate),
          report: resolvedReport,
          compareTracks: [],
          stage1Slot: stage1Slot ? { ...stage1Slot } : null,
          stage2Slot: stage2Slot ? { ...stage2Slot } : null,
        };
      }

      batch(() => {
        setInputSignal(candidate);
        setVehicleSignal(candidate.vehicle);
        setSetupSignal(candidate.setup);
        setBoundarySignal(candidate.boundary);
        setExcitationSignal(candidate.excitation);
        setDriverSignal(cloneDriverSpec(candidate.driver));
        setFeasibilityReportSignal(resolvedReport);
        setIsFeasibilityScanningSignal(willScanSlices);
        setSuspendedSignal(false);
        setModeSignal(nextMode);
        setEpisodeEpochSignal(commitEpoch);
        setStatusSignal(probeBundle !== null ? probeStatus : 'ready');
        setProgressSignal(1);
        setSolvedSampleCountSignal(nextSamples);
        setTotalSampleCountSignal(nextSamples);
        setFailureReasonSignal(nextFailureReason);
        if (probeBundle !== null) {
          setSolvedSnapshotSignal(nextSnapshot);
          setStaticFeaturesSignal(nextStaticFeatures);
        }
        setSourceKindSignal('live-experiment');
        setImportedFileNameSignal(null);
        setAlignedSetupPresetIdSignal(nextSetupPreset);
        setAlignedExcitationPresetIdSignal(nextExcitationPreset);
        setCompareTrackCountSignal(0);
        setCacheStatsSignal(computeCacheStats());
      });

      syncSuspendedCallback(prevSuspended, false);
      if (probeBundle !== null) {
        options.onEpisodeReady?.(probeBundle, {
          fromCache: probeFromCache,
          resetCursor,
          autoPlay,
        });
      }
      if (willScanSlices && primaryEntry !== null) {
        startBackgroundSliceScan(stage1Key, candidate, primaryEntry, false);
      }
      notifyListeners();
      return true;
    },

    commitInput,

    patchVehicle(
      patch: Partial<Pick<VehicleSpecV1, VehicleNumericKey>>,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const next: PhysicsInputV1 = {
        ...cur,
        vehicle: {
          ...cur.vehicle,
          ...patch,
        },
      };
      return commitInput(next, commitOptions);
    },

    patchSetup(
      patch: Partial<SetupV1>,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const next: PhysicsInputV1 = {
        ...cur,
        setup: {
          ...cur.setup,
          ...patch,
        },
      };
      return commitInput(next, commitOptions);
    },

    patchBoundary(
      patch: Partial<BoundaryConditionV1>,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const next: PhysicsInputV1 = {
        ...cur,
        boundary: {
          ...cur.boundary,
          ...patch,
        },
      };
      return commitInput(next, commitOptions);
    },

    patchExcitation(
      nextExcitation: ExcitationFunctionsV1 | null,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const next: PhysicsInputV1 = {
        ...cur,
        excitation: nextExcitation,
      };
      return commitInput(next, commitOptions);
    },

    patchDriver(
      patch: Partial<DriverSpecV1>,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const curDriver = cloneDriverSpec(cur.driver);
      if (curDriver.mode === 'custom') {
        lastCustomDriverParams = cloneDriverParams(curDriver.params);
      }
      const nextMode = patch.mode ?? curDriver.mode;
      const baseParams =
        nextMode === 'custom' && curDriver.mode !== 'custom' && !patch.params
          ? cloneDriverParams(lastCustomDriverParams)
          : curDriver.params;
      const nextDriver = normalizeDriverSpec(
        clampDriverSpec({
          mode: nextMode,
          params: patch.params ? { ...baseParams, ...patch.params } : baseParams,
        }),
      );
      return commitInput({ ...cur, driver: nextDriver }, commitOptions);
    },

    setDriverMode(
      nextMode: DriverRegulatorModeV1,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const curDriver = cloneDriverSpec(cur.driver);
      if (curDriver.mode === 'custom') {
        lastCustomDriverParams = cloneDriverParams(curDriver.params);
      }
      const nextDriver = normalizeDriverSpec(
        clampDriverSpec({
          mode: nextMode,
          params: nextMode === 'custom'
            ? cloneDriverParams(lastCustomDriverParams)
            : curDriver.params,
        }),
      );
      return commitInput({ ...cur, driver: nextDriver }, commitOptions);
    },

    patchDriverParams(
      patch: Partial<DriverRegulatorParamsV1>,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const curDriver = cloneDriverSpec(cur.driver);
      const nextDriver = clampDriverSpec({
        mode: 'custom',
        params: { ...curDriver.params, ...patch },
      });
      return commitInput({ ...cur, driver: nextDriver }, commitOptions);
    },

    applyPreset(
      preset: ApplyPresetPatch,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const cur = clonePhysicsInput(input());
      const next: PhysicsInputV1 = {
        vehicle: preset.vehicle ? clonePhysicsInput({ ...cur, vehicle: preset.vehicle }).vehicle : cur.vehicle,
        setup: preset.setup ? { ...preset.setup } : cur.setup,
        boundary: preset.boundary ? { ...preset.boundary } : cur.boundary,
        excitation: preset.excitation !== undefined ? preset.excitation : cur.excitation,
        driver: preset.driver ? cloneDriverSpec(preset.driver) : cloneDriverSpec(cur.driver),
      };
      return commitInput(next, commitOptions);
    },

    loadImportedInput(
      importedInput: PhysicsInputV1,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      return commitInput(clonePhysicsInput(importedInput), commitOptions);
    },

    setCompareTracks(
      nextTracks: readonly EpisodeTrackSpec[],
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      if (sourceKind() === 'imported-file') return makeRejectedResult('readonly-imported');
      const refInput = input();
      const clampedTracks = nextTracks.map((t) => clampCompareTrackSpec(t, refInput));
      const wasActive = compareTracks.length >= 2;
      compareTracks = clampedTracks;
      setCompareTrackCountSignal(compareTracks.length);
      const isActive = compareTracks.length >= 2;
      if (!wasActive && !isActive) {
        return {
          accepted: true,
          feasible: feasibilityReport().feasible,
          suspended: suspended(),
          fromCache: true,
          cacheHitLayer: null,
          stage1Hit: true,
          stage2Hit: true,
          episodeEpoch: episodeEpoch(),
          input: input(),
          report: feasibilityReport(),
          bundle: bundle(),
          solvePromise: null,
        };
      }
      return commitInput(input(), commitOptions);
    },

    getCompareTracks(): readonly EpisodeTrackSpec[] {
      return compareTracks;
    },

    loadImportedEpisode(
      importedBundle: EpisodeBundleV2,
      importOptions?: {
        readonly fileName?: string | null;
        readonly input?: PhysicsInputV1 | null;
        readonly replayHeader?: ReplayHeaderV2 | null;
      },
    ): void {
      if (disposed) return;
      abortAllInFlightFeasibility();
      cancelInFlight('preempted');
      const prevSuspended = suspended();
      if (sourceKind() === 'live-experiment') {
        const liveSource = status() === 'solving' && lastCommitted ? lastCommitted.input : input();
        liveInputBackup = clonePhysicsInput(liveSource);
      }
      const extracted =
        importOptions?.input
        ?? importOptions?.replayHeader?.input
        ?? importedBundle.tracks[0]?.geometrySnapshot.inputSnapshot
        ?? null;
      importedInputSnapshot = extracted ? clonePhysicsInput(extracted) : null;
      compareTracks = [];
      const primaryTrack = importedBundle.tracks[0] ?? null;
      const samples = primaryTrack?.sampleCount ?? 0;
      const importedStatus = resolveBundleStatus(importedBundle);

      const projectedInput = importedInputSnapshot ? clonePhysicsInput(importedInputSnapshot) : null;
      const projectedSetupPreset = projectedInput
        ? matchAlignedSetupPresetId(projectedInput.vehicle, projectedInput.setup, setupPresets)
        : null;
      const projectedExcitationPreset = projectedInput
        ? matchAlignedExcitationPresetId(projectedInput.boundary, projectedInput.excitation, excitationPresets)
        : null;
      const projectedReport = buildPermissiveFeasibilityReport(
        projectedInput ?? input(),
        parameterRanges,
      );

      const nextEpoch = allocateCommitEpoch();

      const snapshotSolvedInput = projectedInput ?? clonePhysicsInput(input());
      const importedInputHash =
        importOptions?.replayHeader?.inputHash
        ?? primaryTrack?.inputHash
        ?? tryComputeRealInputHash(
          snapshotSolvedInput,
          importedBundle.stepHz,
          importedBundle.seed ?? seed,
        );
      const nextSnapshot = buildSolvedEpisodeSnapshot({
        episodeEpoch: nextEpoch,
        solvedInput: snapshotSolvedInput,
        inputHash: importedInputHash,
        bundle: importedBundle,
        importedHeader: importOptions?.replayHeader ?? null,
      });

      batch(() => {
        if (projectedInput) {
          setInputSignal(projectedInput);
          setVehicleSignal(projectedInput.vehicle);
          setSetupSignal(projectedInput.setup);
          setBoundarySignal(projectedInput.boundary);
          setExcitationSignal(projectedInput.excitation);
          setDriverSignal(cloneDriverSpec(projectedInput.driver));
        }
        setAlignedSetupPresetIdSignal(projectedSetupPreset);
        setAlignedExcitationPresetIdSignal(projectedExcitationPreset);
        setFeasibilityReportSignal(projectedReport);
        setCompareTrackCountSignal(0);
        setSourceKindSignal('imported-file');
        setImportedFileNameSignal(importOptions?.fileName ?? null);
        setSolvedSnapshotSignal(nextSnapshot);
        setStaticFeaturesSignal(primaryTrack?.staticFeatures ?? null);
        setModeSignal(importedBundle.mode);
        setStatusSignal(importedStatus);
        setSuspendedSignal(false);
        setProgressSignal(1);
        setSolvedSampleCountSignal(samples);
        setTotalSampleCountSignal(samples);
        setEpisodeEpochSignal(nextEpoch);
        setFailureReasonSignal(primaryTrack?.failureReason ?? null);
      });
      syncSuspendedCallback(prevSuspended, false);
      options.onEpisodeReady?.(importedBundle, {
        fromCache: true,
        resetCursor: true,
        autoPlay: false,
      });
      notifyListeners();
    },

    cloneImportedToEditable(): PhysicsCommitResult | null {
      if (disposed) return null;
      const candidate =
        importedInputSnapshot
        ?? bundle()?.tracks[0]?.geometrySnapshot.inputSnapshot
        ?? null;
      if (!candidate) return null;
      const validated = validateAndClamp(clonePhysicsInput(candidate));
      compareTracks = [];
      setCompareTrackCountSignal(0);
      liveInputBackup = null;
      importedInputSnapshot = null;
      return commitInputInternal(validated, { resetCursor: true }, true);
    },

    exitImportedFile(): PhysicsCommitResult {
      if (disposed) return makeRejectedResult('disposed');
      const restore = liveInputBackup ? clonePhysicsInput(liveInputBackup) : clonePhysicsInput(input());
      liveInputBackup = null;
      importedInputSnapshot = null;
      return commitInputInternal(restore, { resetCursor: false }, true);
    },

    setFeasibilityEvaluator(
      evaluator: SynchronousFeasibilityEvaluator | null,
      evalOptions?: { readonly reevaluate?: boolean },
    ): void {
      abortAllInFlightFeasibility();
      feasibilityEvaluator = evaluator;
      stage2Slot = null;
      if (evalOptions?.reevaluate && !disposed && sourceKind() !== 'imported-file') {
        commitInputInternal(input(), { forceFeasibilityReeval: true }, false);
      }
    },

    setPlantPointSyncEvaluator(
      evaluator: ((input: PhysicsInputV1) => FeasibilityReportV1) | null,
    ): void {
      plantPointSyncEvaluator = evaluator;
    },

    setEpisodeHost(host: EpisodeSolverHost | null): void {
      episodeHost = host;
    },

    setInputHashEvaluator(evaluator: SynchronousInputHashEvaluator | null): void {
      inputHashEvaluator = evaluator;
    },

    setPresetCatalogs(catalogs: {
      readonly setupPresets?: readonly SetupPresetComparable[];
      readonly excitationPresets?: readonly ExcitationPresetComparable[];
    }): void {
      if (catalogs.setupPresets !== undefined) {
        setupPresets = catalogs.setupPresets;
      }
      if (catalogs.excitationPresets !== undefined) {
        excitationPresets = catalogs.excitationPresets;
      }
      if (sourceKind() === 'imported-file' && importedInputSnapshot === null) {
        batch(() => {
          setAlignedSetupPresetIdSignal(null);
          setAlignedExcitationPresetIdSignal(null);
        });
        return;
      }
      const cur = input();
      batch(() => {
        setAlignedSetupPresetIdSignal(
          matchAlignedSetupPresetId(cur.vehicle, cur.setup, setupPresets),
        );
        setAlignedExcitationPresetIdSignal(
          matchAlignedExcitationPresetId(cur.boundary, cur.excitation, excitationPresets),
        );
      });
    },

    async cancelActiveSolve(): Promise<void> {
      if (activeSolveEpoch === null && status() !== 'solving') return;
      const target = activeSolveEpoch ?? epochCounter;
      activeSolveEpoch = null;
      rollbackCancelledSolve(target, true);
      await episodeHost?.cancel(target).catch(() => {});
    },

    clearCaches(): void {
      stage1Slot = null;
      stage2Slot = null;
      stage3Slot = null;
      plantCache.clear();
      exactCache.clear();
      setCacheStatsSignal(computeCacheStats());
    },

    subscribe(listener: PhysicsMachineListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose(): void {
      disposed = true;
      abortAllInFlightFeasibility();
      cancelInFlight('cancelled');
      listeners.clear();
    },
  };
}
