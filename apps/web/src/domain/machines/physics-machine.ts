import { batch, createSignal, type Accessor } from 'solid-js';
import {
  F64_BYTES,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createDefaultPhysicsInputV1,
  createFeasibleReport,
  hasActiveExcitation,
  validatePhysicsInput,
  type BoundaryConditionV1,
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
  type SetupV1,
  type StaticFeatures,
  type StepHz,
  type TrackGeometrySnapshot,
  type TrimResult,
  type VehicleSpecV1,
} from '@fs01/protocol';
import type { EpisodeSolverHost } from '../ports/episode-solver';
import {
  PRODUCT_ENVELOPE_B,
  buildFeasibilityRanges,
  clampToProductEnvelope,
  clonePhysicsInput,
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

export type SynchronousInputHashEvaluator = (input: PhysicsInputV1) => string;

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
  readonly accepted: true;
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
  readonly bundle: EpisodeBundleV2 | null;
  readonly tracks: readonly EpisodeTrackDataV2[];
  readonly staticFeatures: StaticFeatures | null;
  readonly sourceKind: EpisodeSourceKind;
  readonly importedFileName: string | null;
  readonly alignedSetupPresetId: string | null;
  readonly alignedExcitationPresetId: string | null;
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
}

export interface PhysicsMachineOptions {
  readonly initialInput?: PhysicsInputV1;
  readonly stepHz?: StepHz;
  readonly seed?: number;
  readonly lockSuspensionGeometry?: boolean;
  readonly evaluateFeasibility?: SynchronousFeasibilityEvaluator | null;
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
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
}

export type PhysicsMachineListener = (snapshot: PhysicsMachineSnapshot) => void;

export interface PhysicsMachine {
  readonly input: Accessor<PhysicsInputV1>;
  readonly vehicle: Accessor<VehicleSpecV1>;
  readonly setup: Accessor<SetupV1>;
  readonly boundary: Accessor<BoundaryConditionV1>;
  readonly excitation: Accessor<ExcitationFunctionsV1 | null>;
  readonly feasibilityReport: Accessor<FeasibilityReportV1>;
  readonly suspended: Accessor<boolean>;
  readonly mode: Accessor<EpisodeMode>;
  readonly status: Accessor<EpisodeStatus>;
  readonly progress: Accessor<number>;
  readonly solvedSampleCount: Accessor<number>;
  readonly totalSampleCount: Accessor<number>;
  readonly episodeEpoch: Accessor<number>;
  readonly failureReason: Accessor<string | null>;
  readonly bundle: Accessor<EpisodeBundleV2 | null>;
  readonly tracks: Accessor<readonly EpisodeTrackDataV2[]>;
  readonly staticFeatures: Accessor<StaticFeatures | null>;
  readonly sourceKind: Accessor<EpisodeSourceKind>;
  readonly importedFileName: Accessor<string | null>;
  readonly alignedSetupPresetId: Accessor<string | null>;
  readonly alignedExcitationPresetId: Accessor<string | null>;
  readonly cacheStats: Accessor<PhysicsCacheStats>;

  getSnapshot(): PhysicsMachineSnapshot;
  getSliceForPath(path: string): ParameterFeasibilitySliceV1 | null;
  getStage1Slot(): Stage1CacheSlot | null;
  getStage2Slot(): Stage2CacheSlot | null;
  getStage3Slot(): Stage3CacheSlot | null;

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
  applyPreset(preset: ApplyPresetPatch, options?: PhysicsCommitOptions): PhysicsCommitResult;
  loadImportedInput(input: PhysicsInputV1, options?: PhysicsCommitOptions): PhysicsCommitResult;

  setCompareTracks(tracks: readonly EpisodeTrackSpec[], options?: PhysicsCommitOptions): PhysicsCommitResult;
  getCompareTracks(): readonly EpisodeTrackSpec[];

  loadImportedEpisode(
    bundle: EpisodeBundleV2,
    options?: { readonly fileName?: string | null; readonly input?: PhysicsInputV1 | null },
  ): void;
  cloneImportedToEditable(): PhysicsCommitResult | null;
  exitImportedFile(): PhysicsCommitResult;

  setFeasibilityEvaluator(
    evaluator: SynchronousFeasibilityEvaluator | null,
    options?: { readonly reevaluate?: boolean },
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

export function computeStage1CacheKey(input: Readonly<PhysicsInputV1>): string {
  return stableJson({
    vehicle: input.vehicle,
    setup: input.setup,
    slopeDeg: input.boundary.slopeDeg,
    bankDeg: input.boundary.bankDeg,
  });
}

export function computeStage2CacheKey(
  stage1Key: string,
  boundary: Readonly<BoundaryConditionV1>,
): string {
  return stableJson({
    stage1Key,
    speedKph: boundary.speedKph,
    targetLatG: boundary.targetLatG,
    surfaceGrip: boundary.surfaceGrip,
    speedHold: boundary.speedHold,
  });
}

export function computeStage3CacheKey(params: {
  readonly stage2Key: string;
  readonly excitation: Readonly<ExcitationFunctionsV1> | null;
  readonly stepHz: StepHz;
  readonly seed: number;
  readonly compareTracks: readonly EpisodeTrackSpec[];
}): string {
  const effectiveExcitation = hasActiveExcitation(params.excitation) ? params.excitation : null;
  return stableJson({
    stage2Key: params.stage2Key,
    excitation: effectiveExcitation,
    stepHz: params.stepHz,
    seed: params.seed,
    compareTracks: params.compareTracks.map((t) => ({
      id: t.id,
      vehicle: t.vehicle,
      setup: t.setup,
    })),
  });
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
  let inputHashEvaluator: SynchronousInputHashEvaluator | null =
    options.computeInputHash ?? null;
  let episodeHost: EpisodeSolverHost | null = options.episodeHost ?? null;
  let setupPresets: readonly SetupPresetComparable[] = options.setupPresets ?? [];
  let excitationPresets: readonly ExcitationPresetComparable[] = options.excitationPresets ?? [];
  let compareTracks: EpisodeTrackSpec[] = [];

  const exactCache = new ExactEpisodeCache(
    options.maxCacheBytes ?? EPISODE_CACHE_MAX_BYTES,
    options.maxCacheTracks ?? EPISODE_CACHE_MAX_TRACKS,
  );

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
  let activeSolveEpoch: number | null = null;
  let importedInputSnapshot: PhysicsInputV1 | null = null;
  let liveInputBackup: PhysicsInputV1 | null = null;
  let disposed = false;

  const listeners = new Set<PhysicsMachineListener>();

  const validateAndClamp = (rawInput: PhysicsInputV1): PhysicsInputV1 => {
    validatePhysicsInput(rawInput, 'input');
    const clamped = clampToProductEnvelope(rawInput, { lockSuspensionGeometry });
    validatePhysicsInput(clamped, 'input');
    return clamped;
  };

  const initialInput = validateAndClamp(
    options.initialInput ? clonePhysicsInput(options.initialInput) : createDefaultPhysicsInputV1(),
  );

  const initialStage1Key = computeStage1CacheKey(initialInput);
  const initialStage2Key = computeStage2CacheKey(initialStage1Key, initialInput.boundary);
  const initialReport = feasibilityEvaluator
    ? feasibilityEvaluator({ input: initialInput, parameterRanges })
    : buildPermissiveFeasibilityReport(initialInput, parameterRanges);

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
  const [bundle, setBundleSignal] = createSignal<EpisodeBundleV2 | null>(null);
  const [tracks, setTracksSignal] = createSignal<readonly EpisodeTrackDataV2[]>([]);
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

  const getSnapshot = (): PhysicsMachineSnapshot => ({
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
    bundle: bundle(),
    tracks: tracks(),
    staticFeatures: staticFeatures(),
    sourceKind: sourceKind(),
    importedFileName: importedFileName(),
    alignedSetupPresetId: alignedSetupPresetId(),
    alignedExcitationPresetId: alignedExcitationPresetId(),
    cacheStats: cacheStats(),
  });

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

  const cancelInFlight = (): void => {
    if (activeSolveEpoch !== null) {
      const staleEpoch = activeSolveEpoch;
      activeSolveEpoch = null;
      void episodeHost?.cancel(staleEpoch).catch(() => {});
    }
  };

  const computeInputHashValue = (canonicalInput: Readonly<PhysicsInputV1>): string => {
    if (inputHashEvaluator) {
      return inputHashEvaluator(canonicalInput);
    }
    return fnv1a64Hex(stableJson(canonicalInput));
  };

  const buildRequestTracks = (canonicalInput: Readonly<PhysicsInputV1>): EpisodeTrackSpec[] => {
    if (compareTracks.length > 0) {
      return compareTracks.map((t) => ({
        id: t.id,
        label: t.label,
        vehicle: clonePhysicsInput({ ...canonicalInput, vehicle: t.vehicle }).vehicle,
        setup: { ...t.setup },
      }));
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

  const applyResolvedBundle = (
    resolvedBundle: EpisodeBundleV2,
    resolvedStatus: 'ready' | 'partial_diverged',
    stage1Key: string,
    stage2Key: string,
    stage3Key: string,
    inputHash: string,
    fromCache: boolean,
    resetCursor: boolean,
    autoPlay: boolean,
  ): void => {
    const primaryTrack = resolvedBundle.tracks[0] ?? null;
    const sf = primaryTrack?.staticFeatures ?? null;
    const geom = primaryTrack?.geometrySnapshot ?? null;
    const samples = primaryTrack?.sampleCount ?? 0;

    if (stage1Slot && stage1Slot.key === stage1Key) {
      stage1Slot = {
        key: stage1Key,
        staticFeatures: sf,
        geometrySnapshot: geom,
      };
    }

    const byteWeight = computeEpisodeBundleByteWeight(resolvedBundle);
    stage3Slot = {
      key: stage3Key,
      stage2Key,
      inputHash,
      bundle: resolvedBundle,
      byteWeight,
    };

    if (!fromCache && resolvedStatus === 'ready') {
      exactCache.set(stage3Key, inputHash, resolvedBundle);
    }

    batch(() => {
      setBundleSignal(resolvedBundle);
      setTracksSignal(resolvedBundle.tracks);
      setStaticFeaturesSignal(sf);
      setModeSignal(resolvedBundle.mode);
      setStatusSignal(resolvedStatus);
      setProgressSignal(1);
      setSolvedSampleCountSignal(samples);
      setTotalSampleCountSignal(samples);
      setFailureReasonSignal(primaryTrack?.failureReason ?? null);
      setCacheStatsSignal(computeCacheStats());
    });

    options.onEpisodeReady?.(resolvedBundle, { fromCache, resetCursor, autoPlay });
    notifyListeners();
  };

  const commitInput = (
    rawInput: PhysicsInputV1,
    commitOptions: PhysicsCommitOptions = {},
  ): PhysicsCommitResult => {
    const clamped = validateAndClamp(rawInput);
    const prevSuspended = suspended();

    const stage1Key = computeStage1CacheKey(clamped);
    const stage2Key = computeStage2CacheKey(stage1Key, clamped.boundary);
    const stage3Key = computeStage3CacheKey({
      stage2Key,
      excitation: clamped.excitation,
      stepHz,
      seed,
      compareTracks,
    });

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
      !commitOptions.forceFeasibilityReeval
      && stage2Slot !== null
      && stage2Slot.key === stage2Key
      && stage2Slot.rangesKey === rangesKey;

    let report: FeasibilityReportV1;
    if (stage2Hit && stage2Slot) {
      stage2Hits += 1;
      report = stage2Slot.report;
    } else {
      stage2Misses += 1;
      report = feasibilityEvaluator
        ? feasibilityEvaluator({ input: clamped, parameterRanges })
        : buildPermissiveFeasibilityReport(clamped, parameterRanges);
      stage2Slot = {
        key: stage2Key,
        stage1Key,
        rangesKey,
        report,
        trim: null,
      };
    }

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

    importedInputSnapshot = null;
    liveInputBackup = null;

    if (!report.feasible) {
      cancelInFlight();
      epochCounter += 1;
      const infeasibleEpoch = epochCounter;
      const reason = report.violations[0]?.message ?? 'Physical feasibility violated';
      batch(() => {
        setInputSignal(clamped);
        setVehicleSignal(clamped.vehicle);
        setSetupSignal(clamped.setup);
        setBoundarySignal(clamped.boundary);
        setExcitationSignal(clamped.excitation);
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

    const inputHash = computeInputHashValue(clamped);
    const resetCursor = Boolean(commitOptions.resetCursor);
    const autoPlay = Boolean(commitOptions.autoPlay);

    if (!commitOptions.forceSolve && stage3Slot !== null && stage3Slot.key === stage3Key) {
      cancelInFlight();
      stage3Hits += 1;
      epochCounter += 1;
      const hitEpoch = epochCounter;
      const cachedBundle = stage3Slot.bundle;
      batch(() => {
        setInputSignal(clamped);
        setVehicleSignal(clamped.vehicle);
        setSetupSignal(clamped.setup);
        setBoundarySignal(clamped.boundary);
        setExcitationSignal(clamped.excitation);
        setFeasibilityReportSignal(report);
        setSuspendedSignal(false);
        setEpisodeEpochSignal(hitEpoch);
        setSourceKindSignal('live-experiment');
        setImportedFileNameSignal(null);
        setAlignedSetupPresetIdSignal(nextSetupPreset);
        setAlignedExcitationPresetIdSignal(nextExcitationPreset);
      });
      syncSuspendedCallback(prevSuspended, false);
      applyResolvedBundle(
        cachedBundle,
        'ready',
        stage1Key,
        stage2Key,
        stage3Key,
        inputHash,
        true,
        resetCursor,
        autoPlay,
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
      cancelInFlight();
      stage3Misses += 1;
      exactCacheHits += 1;
      epochCounter += 1;
      const hitEpoch = epochCounter;
      const cachedBundle = exactHit.bundle;
      batch(() => {
        setInputSignal(clamped);
        setVehicleSignal(clamped.vehicle);
        setSetupSignal(clamped.setup);
        setBoundarySignal(clamped.boundary);
        setExcitationSignal(clamped.excitation);
        setFeasibilityReportSignal(report);
        setSuspendedSignal(false);
        setEpisodeEpochSignal(hitEpoch);
        setSourceKindSignal('live-experiment');
        setImportedFileNameSignal(null);
        setAlignedSetupPresetIdSignal(nextSetupPreset);
        setAlignedExcitationPresetIdSignal(nextExcitationPreset);
      });
      syncSuspendedCallback(prevSuspended, false);
      applyResolvedBundle(
        cachedBundle,
        'ready',
        stage1Key,
        stage2Key,
        stage3Key,
        inputHash,
        true,
        resetCursor,
        autoPlay,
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
    cancelInFlight();
    epochCounter += 1;
    const targetEpoch = epochCounter;

    batch(() => {
      setInputSignal(clamped);
      setVehicleSignal(clamped.vehicle);
      setSetupSignal(clamped.setup);
      setBoundarySignal(clamped.boundary);
      setExcitationSignal(clamped.excitation);
      setFeasibilityReportSignal(report);
      setSuspendedSignal(false);
      setModeSignal(nextMode);
      setEpisodeEpochSignal(targetEpoch);
      setFailureReasonSignal(null);
      setSourceKindSignal('live-experiment');
      setImportedFileNameSignal(null);
      setAlignedSetupPresetIdSignal(nextSetupPreset);
      setAlignedExcitationPresetIdSignal(nextExcitationPreset);
      if (episodeHost) {
        setStatusSignal('solving');
        setProgressSignal(0);
        setSolvedSampleCountSignal(0);
        setTotalSampleCountSignal(0);
      } else {
        setStatusSignal('ready');
        setProgressSignal(1);
      }
      setCacheStatsSignal(computeCacheStats());
    });
    syncSuspendedCallback(prevSuspended, false);
    notifyListeners();

    if (!episodeHost) {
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

    activeSolveEpoch = targetEpoch;
    const solveRequest: EpisodeSolveRequest = {
      episodeEpoch: targetEpoch,
      tracks: buildRequestTracks(clamped),
      boundary: { ...clamped.boundary },
      excitation: clamped.excitation,
      stepHz,
      seed,
    };

    const solvePromise = episodeHost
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
        if (activeSolveEpoch === targetEpoch) {
          activeSolveEpoch = null;
        }
        if (res.cancelled) return null;
        applyResolvedBundle(
          res.bundle,
          res.status,
          stage1Key,
          stage2Key,
          stage3Key,
          inputHash,
          false,
          resetCursor,
          autoPlay,
        );
        return res.bundle;
      })
      .catch((error: unknown) => {
        if (disposed || targetEpoch !== epochCounter || suspended()) return null;
        if (activeSolveEpoch === targetEpoch) {
          activeSolveEpoch = null;
        }
        const message = error instanceof Error ? error.message : String(error);
        batch(() => {
          setStatusSignal('error');
          setFailureReasonSignal(message);
          setProgressSignal(0);
        });
        notifyListeners();
        return null;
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

  return {
    input,
    vehicle,
    setup,
    boundary,
    excitation,
    feasibilityReport,
    suspended,
    mode,
    status,
    progress,
    solvedSampleCount,
    totalSampleCount,
    episodeEpoch,
    failureReason,
    bundle,
    tracks,
    staticFeatures,
    sourceKind,
    importedFileName,
    alignedSetupPresetId,
    alignedExcitationPresetId,
    cacheStats,

    getSnapshot,

    getSliceForPath(path: string): ParameterFeasibilitySliceV1 | null {
      const report = feasibilityReport();
      return report.slices.find((s) => s.path === path) ?? null;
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

    commitInput,

    patchVehicle(
      patch: Partial<Pick<VehicleSpecV1, VehicleNumericKey>>,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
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
      const cur = clonePhysicsInput(input());
      const next: PhysicsInputV1 = {
        ...cur,
        excitation: nextExcitation,
      };
      return commitInput(next, commitOptions);
    },

    applyPreset(
      preset: ApplyPresetPatch,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      const cur = clonePhysicsInput(input());
      const next: PhysicsInputV1 = {
        vehicle: preset.vehicle ? clonePhysicsInput({ ...cur, vehicle: preset.vehicle }).vehicle : cur.vehicle,
        setup: preset.setup ? { ...preset.setup } : cur.setup,
        boundary: preset.boundary ? { ...preset.boundary } : cur.boundary,
        excitation: preset.excitation !== undefined ? preset.excitation : cur.excitation,
      };
      return commitInput(next, commitOptions);
    },

    loadImportedInput(
      importedInput: PhysicsInputV1,
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      return commitInput(clonePhysicsInput(importedInput), commitOptions);
    },

    setCompareTracks(
      nextTracks: readonly EpisodeTrackSpec[],
      commitOptions?: PhysicsCommitOptions,
    ): PhysicsCommitResult {
      compareTracks = nextTracks.map((t) => ({
        id: t.id,
        label: t.label,
        vehicle: clonePhysicsInput({ ...input(), vehicle: t.vehicle }).vehicle,
        setup: { ...t.setup },
      }));
      return commitInput(input(), commitOptions);
    },

    getCompareTracks(): readonly EpisodeTrackSpec[] {
      return compareTracks;
    },

    loadImportedEpisode(
      importedBundle: EpisodeBundleV2,
      importOptions?: { readonly fileName?: string | null; readonly input?: PhysicsInputV1 | null },
    ): void {
      cancelInFlight();
      const prevSuspended = suspended();
      if (sourceKind() === 'live-experiment') {
        liveInputBackup = clonePhysicsInput(input());
      }
      const extracted =
        importOptions?.input
        ?? importedBundle.tracks[0]?.geometrySnapshot.inputSnapshot
        ?? null;
      importedInputSnapshot = extracted ? clonePhysicsInput(extracted) : null;
      const primaryTrack = importedBundle.tracks[0] ?? null;
      const samples = primaryTrack?.sampleCount ?? 0;

      epochCounter += 1;
      const nextEpoch = epochCounter;

      batch(() => {
        setSourceKindSignal('imported-file');
        setImportedFileNameSignal(importOptions?.fileName ?? null);
        setBundleSignal(importedBundle);
        setTracksSignal(importedBundle.tracks);
        setStaticFeaturesSignal(primaryTrack?.staticFeatures ?? null);
        setModeSignal(importedBundle.mode);
        setStatusSignal('ready');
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
      const candidate =
        importedInputSnapshot
        ?? bundle()?.tracks[0]?.geometrySnapshot.inputSnapshot
        ?? null;
      if (!candidate) return null;
      return commitInput(clonePhysicsInput(candidate), { resetCursor: true });
    },

    exitImportedFile(): PhysicsCommitResult {
      const restore = liveInputBackup ? clonePhysicsInput(liveInputBackup) : clonePhysicsInput(input());
      liveInputBackup = null;
      importedInputSnapshot = null;
      return commitInput(restore, { resetCursor: false });
    },

    setFeasibilityEvaluator(
      evaluator: SynchronousFeasibilityEvaluator | null,
      evalOptions?: { readonly reevaluate?: boolean },
    ): void {
      feasibilityEvaluator = evaluator;
      stage2Slot = null;
      if (evalOptions?.reevaluate) {
        commitInput(input(), { forceFeasibilityReeval: true });
      }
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
      if (activeSolveEpoch === null) return;
      const target = activeSolveEpoch;
      activeSolveEpoch = null;
      await episodeHost?.cancel(target).catch(() => {});
    },

    clearCaches(): void {
      stage1Slot = null;
      stage2Slot = null;
      stage3Slot = null;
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
      cancelInFlight();
      listeners.clear();
    },
  };
}
