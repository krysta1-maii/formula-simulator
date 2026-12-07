import { batch, createSignal } from 'solid-js';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEFAULT_DEPARTURE_DIAGNOSIS,
  DEFAULT_GRAPHICS_SETTINGS,
  EXCITATION_PROGRAM_LIMITS,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  GRAPHICS_SETTINGS_PRESETS,
  ProtocolException,
  SUBSYSTEM_IDS,
  SUBSYSTEM_METADATA_LIST,
  SUBSYSTEM_REGISTRY,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createEmptyExcitationProgram,
  createLinearPiecewiseCurve,
  createTrackGeometrySnapshot,
  detectReplayContainerFormat,
  evaluateEpisodeFrameAtTime,
  hasActiveExcitation,
  resolveGraphicsSettings,
  type BackendReady,
  type BuiltinGraphicsPresetTier,
  type ConditionV3,
  type ConfigWarning,
  type CurveSegmentV1,
  type DepartureDiagnosisV1,
  type EpisodeBundleV1,
  type EpisodeMode,
  type EpisodePlayState,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type EpisodeSourceKind,
  type EpisodeStatus,
  type EpisodeTrackDataV1,
  type EpisodeTrackSpec,
  type ExcitationDomain,
  type ExcitationProgramV1,
  type GraphicsSettingsV1,
  type InputV3,
  type LoadUnit,
  type PhysicsWorkerClient,
  type PiecewiseCurveV1,
  type PlaybackRate,
  type RenderBackend,
  type ReplayCompression,
  type ReplayExportFormat,
  type ReplayExportResult,
  type ReplaySeriesData,
  type ReplaySessionInfo,
  type RevisionToken,
  type RigConfigV3,
  type SelfTestReport,
  type SetupV3,
  type SpecV3,
  type StaticFeatures,
  type StepHz,
  type SubsystemId,
  type TrackGeometrySnapshot,
  type TransportMode,
  type ViewportObserverState,
  type ViewV3,
  type WheelDispatchMode,
} from '@fs01/protocol';
import {
  FrictionCirclesRenderer,
  GgDiagramRenderer,
  MAX_KEYPOINT_ANCHORS,
  MultiLaneOscilloscope,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  OSCILLOSCOPE_PALETTE,
  OscilloscopeSeries,
  PRESET_OVERLAY_PALETTE,
  computeCaliperIntervalStats,
  computeSeriesSummary,
  type CaliperIntervalStats,
  type CaliperRange,
  type DeltaModeConfig,
  type EpisodeOscilloscopeTrackInput,
  type FrictionCirclesStateSnapshot,
  type GgDiagramSnapshot,
  type KeypointAnchor,
  type MultiTrackCursorReadout,
  type OscilloscopeChannelGroupId,
  type OscilloscopeLaneSnapshot,
  type OscilloscopeLaneSpec,
  type OscilloscopePalette,
  type PresetSeriesEntry,
  type TimeViewportState,
} from '@fs01/oscilloscope';
import type {
  CameraPresetName,
  CameraProjection,
  ForceVisualizationLayers,
  GraphicsTelemetryStats,
  PickingStats,
  RenderFrameOptions,
  RendererEngine,
  RendererInitOptions,
  RendererOverlayVisibility,
} from '@fs01/renderer';
import { createPhysicsWorkerClient } from '../../runtime/worker-client';
import { exportEpisodeReplay, type EpisodeWorkerClient } from '../../runtime/episode-client';
import {
  createPresetCompareWorkerClient,
  isTauriDesktopRuntime,
  runPresetComparison,
  type PresetCompareOptions,
  type PresetCompareRequest,
  type PresetCompareResult,
  type PresetCompareWorkerClient,
} from '../../runtime/preset-compare';
import type { SweepPoolClient } from '../../runtime/sweep-worker-pool';
import { getProductionBindings, type WasmBindings } from '../../runtime/wasm/adapter';
import {
  compressDeterministicGzip,
  decodeReplayContainerBytes,
  formatTelemetrySeriesCsv,
} from '../../runtime/wasm/replay-codec';
import { createDefaultSweepPoolFactory } from './sweep-runtime';
import {
  createDesktopFileSink,
  createDesktopNativeSweepRunnerFactory,
  createWorkstationEpisodeSolverHost,
} from './platform-ports';
import {
  PLAYBACK_RATES,
  RIG_DEFAULTS,
  createDefaultRigConfig,
} from '../../domain/persistence/defaults';
import {
  loadPersistedRigConfig,
  persistRigLayers,
  type PersistenceGroup,
  type StorageLike,
} from '../../domain/persistence/storage';
import {
  exportEngineeringPoster,
  type PosterExportResult,
  type PosterPalette,
} from '../../domain/export/poster';
import type { EpisodeSolverHost } from '../../domain/ports/episode-solver';
import type { PinnedBaselineA, ReplayImportResult } from '../../domain/replay/controller';
import { cyclePlaybackRate as cyclePlaybackRateValue } from '../../domain/rules/playback-rate';
import {
  createSweepController,
  type SweepController,
  type SweepControllerOptions,
} from '../../domain/sweep/controller';
import {
  DEFAULT_DYNAMIC_SOLVE_DEBOUNCE_MS,
  addCurveKeyframe,
  applyWheelDispatch,
  buildFrictionSnapshotFromCorners,
  cloneExcitationProgram,
  clonePiecewiseCurve,
  computeExperimentFingerprint,
  computeVehicleKeySummary,
  createSketchPlateFallbackState,
  deleteCurveKeyframe,
  deleteExcitationPreset,
  deleteVehiclePreset,
  diffModifiedSubsystems,
  diffSubsystemFields,
  estimateExcitationPreview,
  exportExcitationPresetJson,
  exportVehiclePresetJson,
  formatParametricExcitationSummary,
  getSketchPlate,
  hasActiveLegacyExcitation,
  importExcitationPresetJson,
  importVehiclePresetJson,
  invertPiecewiseCurve,
  isCornerEditableForDispatch,
  loadExcitationPresetLibrary,
  loadPersistedGraphicsSettings,
  loadVehiclePresetLibrary,
  markSketchPlateVideoError,
  moveCurveKeyframe,
  persistGraphicsSettings,
  reconcileDepartureKeypoints,
  resetSubsystemToBaseline,
  resolvePostSolveCursor,
  resolveTrackDepartureDiagnosis,
  saveExcitationPreset,
  saveVehiclePreset,
  tryConvertLegacyExcitationToProgram,
  updateCurveSegment,
  type BenchLeftMode,
  type CurveEditLimits,
  type CurveTargetRef,
  type ExcitationDimensionId,
  type ExcitationProgramPreset,
  type ExcitationTabsController,
  type GraphicsSettingsController,
  type OscilloscopeBottomWidgetMode,
  type OscilloscopeStackController,
  type ParametricExcitationSummary,
  type PhysicsEpisodeController,
  type PresetComparisonTrack,
  type PresetDeleteResult,
  type PresetSaveResult,
  type RigViewportController,
  type SetupTabsController,
  type SketchPlateDescriptor,
  type SketchPlatePlaybackState,
  type TimelineTransportController,
  type VehicleTuningPreset,
  type ViewportObserverController,
  type WorkstationCapabilities,
  type WorkstationStore,
  type WorkstationWorkspaceMode,
} from '../../domain/workstation';
import {
  isTauriDesktop,
  reportDesktopMilestone,
  startDesktopSmokeDriverIfConfigured,
  type WorkbenchSmokeHost,
} from '../../platform/desktop';
import {
  bindViewportInteractions,
  type ViewportCameraControllerLike,
} from '../../ui/stores/viewport-input';

export const LIVE_DERIVED_REFRESH_INTERVAL_MS = 100;

/**
 * Default camera projection per preset, mirroring `CAMERA_PRESETS` in `@fs01/renderer`
 * without statically importing `@fs01/renderer` into the initial shell chunk.
 */
export const CAMERA_PRESET_DEFAULT_PROJECTION: Readonly<Record<CameraPresetName, CameraProjection>> = Object.freeze({
  threeQuarter: 'perspective',
  side: 'orthographic',
  front: 'orthographic',
  rear: 'orthographic',
  top: 'orthographic',
  portrait: 'perspective',
  inspectSteering: 'perspective',
  inspectDrivetrain: 'perspective',
  inspectArb: 'perspective',
  inspectArbRear: 'perspective',
});

interface CameraPresetControllerLike {
  readonly projection?: CameraProjection;
  setPreset?: (preset: CameraPresetName, opts?: { immediate?: boolean }) => void;
  setProjection?: (projection: CameraProjection, opts?: { silent?: boolean }) => void;
}

function isCameraProjection(value: unknown): value is CameraProjection {
  return value === 'perspective' || value === 'orthographic';
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function createPosterPalette(palette: OscilloscopePalette = OSCILLOSCOPE_PALETTE): PosterPalette {
  return Object.freeze({
    backdropTop: palette.surface.backdropTop,
    backdropMid: palette.surface.backdropMid,
    backdropBottom: palette.surface.backdropBottom,
    vignetteInner: palette.surface.vignetteInner,
    vignetteOuter: palette.surface.vignetteOuter,
    titleText: palette.text.primary,
    accent: palette.semantic.accentStrong,
    subtitleText: palette.text.muted,
    cardBg: palette.surface.cardBg,
    cardBorder: palette.surface.cardBorder,
    bodyText: palette.text.body,
    loadsText: palette.text.secondary,
    footerText: palette.text.subtle,
  });
}

export function computeFpsCapIntervalMs(fpsCap: GraphicsSettingsV1['fpsCap']): number {
  if (fpsCap === 'uncapped' || fpsCap === 'vsync') return 0;
  const hz = Number(fpsCap);
  return Number.isFinite(hz) && hz > 0 ? 1000 / hz : 0;
}

export function shouldRenderRigFrame(
  nowMs: number,
  lastRigRenderMs: number,
  targetIntervalMs: number,
  forceRender: boolean,
): boolean {
  if (forceRender || !Number.isFinite(lastRigRenderMs)) return true;
  if (!Number.isFinite(targetIntervalMs) || targetIntervalMs <= 0) return true;
  return nowMs - lastRigRenderMs >= targetIntervalMs - 0.5;
}

function departureDiagnosisKey(d: DepartureDiagnosisV1): string {
  const t = d.triggerTimeS === null || !Number.isFinite(d.triggerTimeS)
    ? 'null'
    : d.triggerTimeS.toFixed(6);
  return `${d.kind}|${t}|${d.wheel ?? 'null'}|${d.reason}`;
}

export interface WorkstationSweepOptions extends SweepControllerOptions {
  readonly sweepClientFactory?: () => SweepPoolClient;
  readonly loadBindings?: () => Promise<WasmBindings>;
}

export interface WorkstationStoreOptions {
  readonly storage?: StorageLike | null;
  readonly clientFactory?: () => PhysicsWorkerClient;
  readonly episodeSolver?: EpisodeSolverHost;
  readonly episodeWorkerClient?: EpisodeWorkerClient;
  readonly episodeBindings?: WasmBindings;
  readonly loadEpisodeBindings?: () => Promise<WasmBindings>;
  readonly dynamicDebounceMs?: number;
  readonly rendererFactory?: (options: RendererInitOptions) => Promise<RendererEngine>;
  readonly presetCompareRunner?: (
    request: PresetCompareRequest,
    options?: PresetCompareOptions,
  ) => Promise<PresetCompareResult>;
  readonly presetCompareOptions?: PresetCompareOptions;
  readonly assetBaseUrl?: string;
  readonly basisTranscoderPath?: string;
  readonly autoStart?: boolean;
  readonly sweepOptions?: WorkstationSweepOptions;
  readonly posterPalette?: PosterPalette;
  readonly capabilities?: Partial<WorkstationCapabilities>;
  readonly initialLanes?: readonly OscilloscopeLaneSpec[];
  readonly sketchPlateOverrides?: Readonly<
    Partial<Record<SubsystemId, { readonly videoSrc?: string; readonly mode?: 'placeholder' | 'video-loop' }>>
  >;
}

function makeDefaultGraphicsTelemetry(settings: GraphicsSettingsV1): GraphicsTelemetryStats {
  const targetInterval = computeFpsCapIntervalMs(settings.fpsCap);
  return {
    backend: 'webgpu',
    adapterName: 'Initializing GPU Adapter',
    adapterVendor: '',
    adapterArchitecture: '',
    maxTextureDimension2D: 8192,
    effectiveRenderWidth: 0,
    effectiveRenderHeight: 0,
    effectiveRenderScalePct: settings.renderScalePct,
    clampedByHardwareLimit: false,
    shadowResolution: settings.shadowResolution,
    geometryTier: settings.geometryTier,
    antiAliasing: settings.antiAliasing,
    gtaoTier: settings.gtaoTier,
    bloomIntensity: settings.bloomIntensity,
    fpsCap: settings.fpsCap,
    targetFrameIntervalMs: targetInterval,
    fps: 0,
    cpuFrameMs: 0,
    gpuFrameMs: null,
  };
}

function getTargetYRange(target: CurveTargetRef): readonly [number, number] {
  switch (target.dimension) {
    case 'road':
      return EXCITATION_PROGRAM_LIMITS.roadMm;
    case 'grip':
      return EXCITATION_PROGRAM_LIMITS.gripScale;
    case 'aero':
      return target.channel === 'clScale'
        ? EXCITATION_PROGRAM_LIMITS.clScale
        : EXCITATION_PROGRAM_LIMITS.copDeltaPct;
    case 'driver':
      if (target.channel === 'steerDeg') return EXCITATION_PROGRAM_LIMITS.steerDeg;
      if (target.channel === 'throttle') return EXCITATION_PROGRAM_LIMITS.throttle;
      return EXCITATION_PROGRAM_LIMITS.brake;
  }
}

function defaultCurveForDimension(dimension: ExcitationDimensionId, span: number): PiecewiseCurveV1 {
  const s = Math.max(EXCITATION_PROGRAM_LIMITS.minSpan, span);
  switch (dimension) {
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
      return {
        keyframes: [
          { x: 0, y: 1.0 },
          { x: s * 0.25, y: 1.0 },
          { x: s * 0.35, y: 0.65 },
          { x: s * 0.75, y: 0.65 },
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
    case 'driver':
      return {
        keyframes: [
          { x: 0, y: 0 },
          { x: s * 0.15, y: 0 },
          { x: s * 0.25, y: 0.85 },
          { x: s * 0.85, y: 0.85 },
          { x: s, y: 0 },
        ],
        segments: [
          { kind: 'linear' },
          { kind: 'smooth' },
          { kind: 'linear' },
          { kind: 'smooth' },
        ],
        clampOutside: true,
      };
  }
}

function getOpenDimensionsForProgram(program: ExcitationProgramV1): ExcitationDimensionId[] {
  const open: ExcitationDimensionId[] = [];
  if (program.road && program.road.corners.some((c) => c !== null)) open.push('road');
  if (program.grip && program.grip.corners.some((c) => c !== null)) open.push('grip');
  if (program.aero && (program.aero.clScale !== null || program.aero.copDeltaPct !== null)) open.push('aero');
  if (program.driver && (program.driver.steerDeg !== null || program.driver.throttle !== null || program.driver.brake !== null)) {
    open.push('driver');
  }
  return open;
}

function rescalePiecewiseCurveSpan(
  curve: PiecewiseCurveV1,
  oldSpan: number,
  nextSpan: number,
): PiecewiseCurveV1 {
  const cloned = clonePiecewiseCurve(curve);
  const n = cloned.keyframes.length;
  if (n < 2) return cloned;
  const safeNextSpan = Math.max(
    EXCITATION_PROGRAM_LIMITS.minSpan,
    Math.min(EXCITATION_PROGRAM_LIMITS.maxSpan, nextSpan),
  );
  const safeOldSpan = Number.isFinite(oldSpan) && oldSpan > 0 ? oldSpan : safeNextSpan;
  const scale = safeNextSpan / safeOldSpan;
  const xs = cloned.keyframes.map((kf) => {
    if (Math.abs(kf.x) <= 1e-12) return 0;
    if (Math.abs(kf.x - safeOldSpan) <= 1e-12) return safeNextSpan;
    return Math.max(0, Math.min(safeNextSpan, kf.x * scale));
  });
  const minGap = Math.min(1e-4, safeNextSpan / Math.max(1, (n - 1) * 4));
  for (let i = 1; i < n; i += 1) {
    if (xs[i]! <= xs[i - 1]!) {
      xs[i] = xs[i - 1]! + minGap;
    }
  }
  if (xs[n - 1]! > safeNextSpan) {
    xs[n - 1] = safeNextSpan;
    for (let i = n - 2; i >= 0; i -= 1) {
      const maxAllowed = xs[i + 1]! - minGap;
      if (xs[i]! >= xs[i + 1]! || xs[i]! > maxAllowed) {
        xs[i] = Math.max(0, maxAllowed);
      }
    }
  }
  return {
    ...cloned,
    keyframes: cloned.keyframes.map((kf, idx) => ({
      x: xs[idx]!,
      y: kf.y,
    })),
  };
}

function rescaleProgramCurvesSpan(
  prog: ExcitationProgramV1,
  nextSpan: number,
): ExcitationProgramV1 {
  const next = cloneExcitationProgram(prog);
  const oldSpan = prog.span;
  const rescaleOpt = (curve: PiecewiseCurveV1 | null): PiecewiseCurveV1 | null =>
    curve ? rescalePiecewiseCurveSpan(curve, oldSpan, nextSpan) : null;

  if (next.road) {
    next.road = {
      ...(next.road.dispatchMode !== undefined ? { dispatchMode: next.road.dispatchMode } : {}),
      corners: [
        rescaleOpt(next.road.corners[0]),
        rescaleOpt(next.road.corners[1]),
        rescaleOpt(next.road.corners[2]),
        rescaleOpt(next.road.corners[3]),
      ],
    };
  }
  if (next.grip) {
    next.grip = {
      ...(next.grip.dispatchMode !== undefined ? { dispatchMode: next.grip.dispatchMode } : {}),
      corners: [
        rescaleOpt(next.grip.corners[0]),
        rescaleOpt(next.grip.corners[1]),
        rescaleOpt(next.grip.corners[2]),
        rescaleOpt(next.grip.corners[3]),
      ],
    };
  }
  if (next.aero) {
    next.aero = {
      clScale: rescaleOpt(next.aero.clScale),
      copDeltaPct: rescaleOpt(next.aero.copDeltaPct),
    };
  }
  if (next.driver) {
    next.driver = {
      steerDeg: rescaleOpt(next.driver.steerDeg),
      throttle: rescaleOpt(next.driver.throttle),
      brake: rescaleOpt(next.driver.brake),
    };
  }
  next.span = nextSpan;
  return next;
}

function measureCanvasSize(
  canvas: HTMLCanvasElement,
  fallbackWidth: number,
  fallbackHeight: number,
  minWidth: number,
  minHeight: number,
): { width: number; height: number; dpr: number } {
  const rect = typeof canvas.getBoundingClientRect === 'function'
    ? canvas.getBoundingClientRect()
    : { width: 0, height: 0 };
  const rawW = Number.isFinite(rect.width) && rect.width > 0
    ? rect.width
    : (canvas.clientWidth > 0 ? canvas.clientWidth : fallbackWidth);
  const rawH = Number.isFinite(rect.height) && rect.height > 0
    ? rect.height
    : (canvas.clientHeight > 0 ? canvas.clientHeight : fallbackHeight);
  const dpr = typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
    ? window.devicePixelRatio
    : 1;
  return {
    width: Math.max(minWidth, Math.round(rawW)),
    height: Math.max(minHeight, Math.round(rawH)),
    dpr,
  };
}

interface ProgressiveTrackBuffer {
  readonly id: string;
  readonly label: string;
  telemetryF64: Float64Array;
  framesF64: Float64Array;
  solvedSampleCount: number;
  totalSampleCount: number;
}

/**
 * Composition root for the v0.10.0 dual-state-machine workstation architecture.
 *
 * Orthogonal state machines bridged by a unified O(1) main-thread cursor:
 * - **State Machine A (`physicsEpisode`)**: deterministic `(SpecV3 + SetupV3, ConditionV3, ExcitationProgramV1 | null) -> EpisodeBundleV1`
 *   via Tauri native `rayon` (`fs01_solve_episode_bundle`) or Web Worker chunked `episodeSolve` (`episodeEpoch` preemption).
 * - **Unified Cursor Bridge (`transport`)**: main-thread zero-IPC `Float64Array(144 + 30)` frame evaluation,
 *   play/pause/±10ms/seek/loop/rate/focusTrackId, completely retiring Worker `openReplay / seekReplay / closeReplay` locks (`E_BUSY` eradicated).
 * - **State Machine B (`viewportObserver` / `rigViewport` / `graphicsSettings`)**: pure read-only 3D visual observer
 *   binding `TrackGeometrySnapshot` + `ViewportObserverState` with demand-driven idle hibernation (`renderer.isVisualSettled()`).
 */
export function createWorkstationStore(options: WorkstationStoreOptions = {}): WorkstationStore {
  const posterPalette = options.posterPalette ?? createPosterPalette(OSCILLOSCOPE_PALETTE);
  const desktop = isTauriDesktop();
  const dynamicDebounceMs = Math.max(
    0,
    options.dynamicDebounceMs ?? DEFAULT_DYNAMIC_SOLVE_DEBOUNCE_MS,
  );
  const [capabilities] = createSignal<WorkstationCapabilities>({
    nativeFileDialog: options.capabilities?.nativeFileDialog ?? desktop,
    nativeSweep: options.capabilities?.nativeSweep ?? desktop,
  });

  // Load persisted config and normalize legacy provingGround -> single rig view.
  const persisted = loadPersistedRigConfig(options.storage);
  const legacyHadProvingGround = persisted.config.condition.venue === 'provingGround';
  const baselineSpecVal: SpecV3 = { ...RIG_DEFAULTS.spec };
  const baselineSetupVal: SetupV3 = { ...RIG_DEFAULTS.setup };

  const [spec, setSpec] = createSignal<SpecV3>({ ...persisted.config.spec });
  const [setup, setSetup] = createSignal<SetupV3>({ ...persisted.config.setup });
  const [condition, setCondition] = createSignal<ConditionV3>({
    ...persisted.config.condition,
    venue: 'rig',
  });
  const [input, setInput] = createSignal<InputV3>({
    ...persisted.config.input,
    program: persisted.config.input.program ?? null,
  });
  const [view, setView] = createSignal<ViewV3>({
    ...persisted.config.view,
    cameraMode: 'preset',
  });

  // Preset libraries (dual independent libraries)
  const vehicleLibInit = loadVehiclePresetLibrary(options.storage);
  const excitationLibInit = loadExcitationPresetLibrary(options.storage);
  const [vehiclePresets, setVehiclePresets] = createSignal<readonly VehicleTuningPreset[]>(vehicleLibInit.presets);
  const [activeVehiclePresetId, setActiveVehiclePresetId] = createSignal<string | null>(
    diffModifiedSubsystems({ spec: persisted.config.spec, setup: persisted.config.setup }).length === 0
      ? vehicleLibInit.presets[0]?.id ?? null
      : null,
  );
  const [excitationPresets, setExcitationPresets] = createSignal<readonly ExcitationProgramPreset[]>(
    excitationLibInit.presets,
  );
  const [activeExcitationPresetId, setActiveExcitationPresetId] = createSignal<string | null>(null);
  const [migratedFromProvingGround, setMigratedFromProvingGround] = createSignal<boolean>(
    legacyHadProvingGround || excitationLibInit.migratedFromLegacy,
  );

  // Top-level workstation mode & session signals
  const [workspaceMode, setWorkspaceMode] = createSignal<WorkstationWorkspaceMode>('rig');
  const [leftBenchMode, setLeftBenchMode] = createSignal<BenchLeftMode>('setup');
  const [staticFeatures, setStaticFeatures] = createSignal<StaticFeatures | null>(null);
  const [revisions, setRevisions] = createSignal<RevisionToken>({ geometryRevision: 0, setupRevision: 0 });
  const [physicsConfigHash, setPhysicsConfigHash] = createSignal('');
  const [experimentConfigHash, setExperimentConfigHash] = createSignal('');
  const [warnings, setWarnings] = createSignal<readonly ConfigWarning[]>([
    ...persisted.warnings,
    ...vehicleLibInit.warnings,
    ...excitationLibInit.warnings,
  ]);
  const [shellReady, setShellReady] = createSignal(false);
  const [appReady, setAppReady] = createSignal(false);
  const [bootError, setBootError] = createSignal<string | null>(null);
  const [transportMode, setTransportMode] = createSignal<TransportMode | null>(null);
  const [selfTestOpen, setSelfTestOpen] = createSignal(false);
  const [selfTestLoading, setSelfTestLoading] = createSignal(false);
  const [selfTestReport, setSelfTestReport] = createSignal<SelfTestReport | null>(null);
  const [selfTestError, setSelfTestError] = createSignal<string | null>(null);
  const [toastMessage, setToastMessage] = createSignal<string | null>(null);

  // =========================================================================
  // Episode Solver Host (Dual-host: Tauri Rayon / Web Worker / WASM fallback)
  // =========================================================================

  const resolvedBindings = options.episodeBindings ?? options.presetCompareOptions?.bindings;
  const resolvedLoadBindings = options.loadEpisodeBindings ?? options.sweepOptions?.loadBindings;
  const hasExplicitEpisodeBackend = Boolean(
    options.episodeSolver
    || options.episodeWorkerClient
    || resolvedBindings
    || resolvedLoadBindings,
  );
  const canAutoRunEpisodeSolver =
    hasExplicitEpisodeBackend || desktop || typeof Worker !== 'undefined';

  const episodeSolverHost: EpisodeSolverHost =
    options.episodeSolver
    ?? createWorkstationEpisodeSolverHost({
      ...(options.episodeWorkerClient ? { workerClient: options.episodeWorkerClient } : {}),
      ...(resolvedBindings ? { bindings: resolvedBindings } : {}),
      ...(resolvedLoadBindings ? { loadBindings: resolvedLoadBindings } : {}),
      initConfig: persisted.config,
    });

  // Runtime handles & pre-allocated reusable frame evaluation buffers (zero per-frame alloc)
  let client: PhysicsWorkerClient | null = null;
  let renderer: RendererEngine | null = null;
  let viewportResizeObserver: ResizeObserver | null = null;
  let unbindViewportInteractions: (() => void) | null = null;
  const latestCore = new Float64Array(CORE_FRAME_WORD_COUNT);
  const latestExtension = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
  let latestFrameSeq = -1;
  let hasLatestFrame = false;
  let lastInputEventSeq = 0;
  let rafId = 0;
  let lastRafMs = 0;
  let lastRigRenderMs = Number.NEGATIVE_INFINITY;
  let rigRenderDirty = true;
  let playbackRenderDirty = false;
  let cameraDirty = false;
  let renderInFlight = false;
  let pendingSeekDiscontinuity = false;
  let accumulatedSimAdvanceS = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let configQueue: Promise<void> = Promise.resolve();
  let disposed = false;
  let mountGeneration = 0;
  let shellMounted = false;
  let workerReady = false;
  let resolveShellReady: (() => void) | null = null;
  const shellReadyPromise = new Promise<void>((resolve) => {
    resolveShellReady = resolve;
  });
  const SOFTWARE_GPU_RE = /swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;
  const bootMilestones: {
    shellReadyMs: number | null;
    appReadyMs: number | null;
    transport: TransportMode | null;
    backend: 'webgpu' | 'webgl2' | null;
    deferredNoHwGpu: boolean;
    gpuAdapterInfo: string | null;
  } = {
    shellReadyMs: null,
    appReadyMs: null,
    transport: null,
    backend: null,
    deferredNoHwGpu: false,
    gpuAdapterInfo: null,
  };

  function syncBootGlobal(): void {
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__FS01_BOOT__ = { ...bootMilestones };
    }
  }

  function emitBootMilestone(
    milestone: 'fs01-shell-ready' | 'fs01-app-ready',
    now: number,
  ): void {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark(milestone);
    }
    syncBootGlobal();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(milestone, { detail: { ...bootMilestones } }));
    }
    if (isTauriDesktop()) {
      void reportDesktopMilestone({
        milestone,
        webElapsedMs: now,
        transport: bootMilestones.transport,
        backend: bootMilestones.backend,
        deferredNoHwGpu: bootMilestones.deferredNoHwGpu,
        gpuAdapterInfo: bootMilestones.gpuAdapterInfo,
      });
    }
  }

  function maybeFireShellReady(): void {
    if (bootMilestones.shellReadyMs !== null || !shellMounted || !workerReady) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    bootMilestones.shellReadyMs = now;
    setShellReady(true);
    resolveShellReady?.();
    resolveShellReady = null;
    emitBootMilestone('fs01-shell-ready', now);
  }

  function maybeFireAppReady(): void {
    if (bootMilestones.appReadyMs !== null || !workerReady) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    bootMilestones.appReadyMs = now;
    setAppReady(true);
    emitBootMilestone('fs01-app-ready', now);
  }

  const fileSink = createDesktopFileSink();
  const customCompareRunner = options.presetCompareRunner ?? null;
  const hasExplicitLegacyCompareWorker = Boolean(
    options.presetCompareOptions?.worker || options.presetCompareOptions?.workerFactory,
  );
  let presetCompareWorkerClient: PresetCompareWorkerClient | null = null;

  function executeLegacyPresetComparison(request: PresetCompareRequest): Promise<PresetCompareResult> {
    if (customCompareRunner) {
      return customCompareRunner(request, options.presetCompareOptions);
    }
    const compareOpts = options.presetCompareOptions ?? {};
    const prefer = compareOpts.preferBackend ?? 'auto';
    const shouldUseManagedWorker =
      !compareOpts.worker
      && (
        prefer === 'worker'
        || (
          prefer === 'auto'
          && !compareOpts.bindings
          && !isTauriDesktopRuntime()
          && (compareOpts.workerFactory !== undefined || typeof Worker !== 'undefined')
        )
      );
    if (shouldUseManagedWorker) {
      if (!presetCompareWorkerClient) {
        presetCompareWorkerClient = createPresetCompareWorkerClient({
          ...(compareOpts.workerFactory ? { workerFactory: compareOpts.workerFactory } : {}),
          ...(compareOpts.timeoutMs !== undefined ? { timeoutMs: compareOpts.timeoutMs } : {}),
        });
      }
      return presetCompareWorkerClient.run(request, compareOpts.timeoutMs);
    }
    return runPresetComparison(request, compareOpts);
  }

  function showToast(message: string, durationMs = 2600): void {
    setToastMessage(message);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      setToastMessage(null);
      toastTimer = null;
    }, durationMs);
  }

  function dismissToast(): void {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    setToastMessage(null);
  }

  function getFullConfig(): RigConfigV3 {
    return {
      spec: spec(),
      setup: setup(),
      condition: { ...condition(), venue: 'rig' },
      input: input(),
      view: view(),
    };
  }

  function enqueueConfigTask<T>(fn: () => Promise<T>): Promise<T> {
    const task = configQueue.then(() => fn());
    configQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  /**
   * Fallback frame reader ONLY for legacy mock-client tests that supply
   * `clientFactory` without an episode solver/bindings.
   */
  function pullFallbackFrameFromClient(forceSync = false): boolean {
    if (episodeBundle() !== null) {
      return evaluateCurrentEpisodeFrame();
    }
    if (!client || !client.isReady || typeof client.readLatestFrame !== 'function') return false;
    const frame = client.readLatestFrame();
    if (frame) {
      try {
        frame.read((core, extension) => {
          latestCore.set(core);
          latestExtension.set(extension);
        });
        latestFrameSeq = frame.frameSeq;
        hasLatestFrame = true;
        if (forceSync) rigRenderDirty = true;
      } finally {
        frame.release();
      }
      const t = latestCore[CORE_FRAME_OFFSETS.sim_time];
      if (t !== undefined && Number.isFinite(t)) {
        setCursorTimeS(t);
      }
      return true;
    }
    if (forceSync && hasLatestFrame) {
      rigRenderDirty = true;
      return true;
    }
    return false;
  }

  // =========================================================================
  // Core Signals: Excitation Program, State Machine A, Transport, State Machine B
  // =========================================================================

  const [program, setProgram] = createSignal<ExcitationProgramV1>(
    persisted.config.input.program
      ? cloneExcitationProgram(persisted.config.input.program)
      : createEmptyExcitationProgram('time_t', 4),
  );
  const [openExcTabs, setOpenExcTabs] = createSignal<readonly ExcitationDimensionId[]>(
    getOpenDimensionsForProgram(program()),
  );
  const [activeExcTab, setActiveExcTab] = createSignal<ExcitationDimensionId | null>(
    openExcTabs()[0] ?? null,
  );

  // State Machine A (`PhysicsEpisodeController`) signals
  const [episodeMode, setEpisodeMode] = createSignal<EpisodeMode>(
    hasActiveExcitation(program()) || hasActiveLegacyExcitation(persisted.config.input) ? 'dynamic' : 'steady_trim',
  );
  const [episodeStatus, setEpisodeStatus] = createSignal<EpisodeStatus>('ready');
  const [episodeProgress, setEpisodeProgress] = createSignal<number>(1);
  const [solvedSampleCount, setSolvedSampleCount] = createSignal<number>(0);
  const [totalSampleCount, setTotalSampleCount] = createSignal<number>(0);
  const [episodeEpochSig, setEpisodeEpochSig] = createSignal<number>(0);
  const [failureReason, setFailureReason] = createSignal<string | null>(null);
  const [truncatedByStop, setTruncatedByStop] = createSignal<boolean>(false);
  const [truncatedDistanceM, setTruncatedDistanceM] = createSignal<number | null>(null);
  const [autoSolveSig, setAutoSolveSig] = createSignal<boolean>(true);
  const [isDirtySig, setIsDirtySig] = createSignal<boolean>(false);
  const [episodeBundle, setEpisodeBundle] = createSignal<EpisodeBundleV1 | null>(null);
  const [sourceKind, setSourceKind] = createSignal<EpisodeSourceKind>('live-experiment');
  const [importedFileName, setImportedFileName] = createSignal<string | null>(null);

  // Compare mode signals (tracks solved as part of State Machine A when active)
  const [comparePresetIdsSig, setComparePresetIdsSignal] = createSignal<readonly string[]>(
    vehiclePresets().slice(0, 2).map((p) => p.id),
  );
  const [compareActive, setCompareActive] = createSignal<boolean>(false);
  const [compareResults, setCompareResults] = createSignal<readonly PresetComparisonTrack[]>([]);
  const [compareBusy, setCompareBusy] = createSignal<boolean>(false);
  const [compareError, setCompareError] = createSignal<string | null>(null);

  // Unified Cursor Bridge (`TimelineTransportController`) signals
  const [playState, setPlayState] = createSignal<EpisodePlayState>('paused');
  const [cursorTimeS, setCursorTimeS] = createSignal<number>(0);
  const [cursorSampleIndex, setCursorSampleIndex] = createSignal<number>(0);
  const [durationS, setDurationS] = createSignal<number>(0);
  const [activeDurationS, setActiveDurationS] = createSignal<number>(0);
  const [loopSig, setLoopSig] = createSignal<boolean>(false);
  const [playbackRateSig, setPlaybackRateSig] = createSignal<PlaybackRate>(persisted.config.view.playbackRate);
  const [focusTrackIdSig, setFocusTrackIdSig] = createSignal<string | null>(null);

  // Episode scheduler & streaming state
  const EPISODE_STEP_HZ: StepHz = 500;
  const EPISODE_SEED = 0;
  let activeEpisodeStepHz: StepHz = EPISODE_STEP_HZ;
  let activeEpisodeSeed = EPISODE_SEED;
  let activeEpisodeDurationOverrideS: number | null = null;
  let episodeEpochCounter = 0;
  let activeSolveEpoch = 0;
  let inFlightSolveEpoch: number | null = null;
  let inFlightSolvePromise: Promise<EpisodeBundleV1 | null> | null = null;
  let progressivePreviewActive = false;
  let lastSolvedFingerprint: string | null = null;
  let lastSolvedTracksMeta = new Map<string, EpisodeTrackSpec>();
  let lastSolvedCondition: ConditionV3 = { ...condition(), venue: 'rig' };
  let lastSolvedProgram: ExcitationProgramV1 | null = hasActiveExcitation(program())
    ? cloneExcitationProgram(program())
    : null;
  let lastSolvedInput: InputV3 | null = null;
  let importedReplayRawBytes: Uint8Array | null = null;
  let steadyTrimRafId = 0;
  let steadyTrimRafPending = false;
  let steadyTrimRafGen = 0;
  let dynamicDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingResetCursor = false;
  let compareRequestSeq = 0;
  let ioInFlight = false;
  let inJumpToAnchor = false;
  let syncingCursorFromTransport = false;

  const IMPORTED_READONLY_TOAST = '当前处于文件回放（只读）模式，请先点击「克隆为当前调校」或「退出回放」';

  function guardImportedReadonly(actionLabel?: string): boolean {
    if (sourceKind() !== 'imported-file') return false;
    showToast(actionLabel ? `${actionLabel}已锁定：${IMPORTED_READONLY_TOAST}` : IMPORTED_READONLY_TOAST);
    return true;
  }

  function resolveActiveSolveExcitation(): {
    readonly effectiveProgram: ExcitationProgramV1 | null;
    readonly effectiveInput: InputV3 | null;
    readonly isDynamic: boolean;
    readonly durationS: number | null;
  } {
    const curProg = program();
    if (hasActiveExcitation(curProg)) {
      return {
        effectiveProgram: cloneExcitationProgram(curProg),
        effectiveInput: null,
        isDynamic: true,
        durationS: null,
      };
    }
    const curInput = input();
    if (hasActiveLegacyExcitation(curInput)) {
      return {
        effectiveProgram: null,
        effectiveInput: { ...curInput, program: null },
        isDynamic: true,
        durationS: activeEpisodeDurationOverrideS,
      };
    }
    return {
      effectiveProgram: null,
      effectiveInput: null,
      isDynamic: false,
      durationS: null,
    };
  }

  function clearLegacyExcitationOverrides(): void {
    activeEpisodeDurationOverrideS = null;
    activeEpisodeStepHz = EPISODE_STEP_HZ;
    activeEpisodeSeed = EPISODE_SEED;
    if (input().excitation !== null) {
      setInput((prev) => ({ ...prev, excitation: null }));
    }
  }

  // Synthetic/legacy fallback series for benchmark & legacy mock tests
  let syntheticFallbackSeries: OscilloscopeSeries | null = null;
  const [baselineASig, setBaselineASig] = createSignal<PinnedBaselineA | null>(null);
  const [busyIoSig, setBusyIoSig] = createSignal<boolean>(false);
  const [multiTrackReadoutSig, setMultiTrackReadoutSig] = createSignal<MultiTrackCursorReadout | null>(null);
  const [frictionStateSig, setFrictionStateSig] = createSignal<FrictionCirclesStateSnapshot | null>(null);

  // Helper: active track in solved EpisodeBundleV1
  function getFocusedTrack(bundleOverride?: EpisodeBundleV1 | null): EpisodeTrackDataV1 | null {
    const b = bundleOverride !== undefined ? bundleOverride : episodeBundle();
    if (!b || b.tracks.length === 0) return null;
    const fId = focusTrackIdSig();
    if (fId) {
      const found = b.tracks.find((t) => t.id === fId);
      if (found) return found;
    }
    return b.tracks[0] ?? null;
  }

  function getActiveSetupLabel(): string {
    const activeId = activeVehiclePresetId();
    const presetName = activeId ? vehiclePresets().find((p) => p.id === activeId)?.name : null;
    return presetName ?? `${spec().chassisPreset.toUpperCase()} · ${setup().tireCompound}`;
  }

  function buildCurrentEpisodeTracks(): EpisodeTrackSpec[] {
    if (compareActive()) {
      const allPresets = vehiclePresets();
      const ids = comparePresetIdsSig().slice(0, 4);
      const selected: EpisodeTrackSpec[] = [];
      for (const id of ids) {
        const found = allPresets.find((p) => p.id === id);
        if (found) {
          selected.push({
            id: found.id,
            label: found.name,
            spec: { ...found.spec },
            setup: { ...found.setup },
          });
        }
      }
      if (selected.length >= 2) {
        return selected;
      }
    }
    return [
      {
        id: 'primary',
        label: getActiveSetupLabel(),
        spec: { ...spec() },
        setup: { ...setup() },
      },
    ];
  }

  function computeCurrentFingerprint(tracksOverride?: readonly EpisodeTrackSpec[]): string {
    const curTracks = tracksOverride ?? buildCurrentEpisodeTracks();
    const { effectiveProgram, effectiveInput, durationS: effectiveDurationS } = resolveActiveSolveExcitation();
    return computeExperimentFingerprint({
      tracks: curTracks,
      condition: { ...condition(), venue: 'rig' },
      program: effectiveProgram,
      input: effectiveInput,
      durationS: effectiveDurationS,
      stepHz: activeEpisodeStepHz,
      seed: activeEpisodeSeed,
    });
  }

  function cancelPendingSolveTimers(): void {
    steadyTrimRafGen += 1;
    if (steadyTrimRafId !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(steadyTrimRafId);
      steadyTrimRafId = 0;
    }
    steadyTrimRafPending = false;
    if (dynamicDebounceTimer !== null) {
      clearTimeout(dynamicDebounceTimer);
      dynamicDebounceTimer = null;
    }
    pendingResetCursor = false;
  }

  /**
   * Zero-allocation O(1) main-thread frame evaluation into pre-allocated
   * `latestCore (144)` + `latestExtension (30)`.
   */
  function evaluateCurrentEpisodeFrame(snapOverride?: boolean): boolean {
    const b = episodeBundle();
    const track = getFocusedTrack(b);
    if (!b || !track || track.sampleCount <= 0) {
      return false;
    }
    const snap = snapOverride ?? (playState() === 'paused');
    const resolvedIdx = evaluateEpisodeFrameAtTime(
      track.framesF64,
      track.sampleCount,
      b.sampleHz,
      cursorTimeS(),
      snap,
      latestCore,
      latestExtension,
    );
    const seqWord = latestCore[CORE_FRAME_OFFSETS.frame_seq];
    latestFrameSeq = seqWord !== undefined && Number.isFinite(seqWord) && seqWord > 0
      ? Math.round(seqWord)
      : resolvedIdx + 1;
    hasLatestFrame = true;
    return true;
  }

  function applyTrackGeometryToRenderer(snapshot: TrackGeometrySnapshot | null): void {
    if (!renderer || !snapshot) return;
    if (typeof renderer.setTrackGeometry === 'function') {
      renderer.setTrackGeometry(snapshot);
    }
    rigRenderDirty = true;
  }

  // =========================================================================
  // Apply Draft Config Helper (syncs Spec/Setup/Condition & optional Sweep client)
  // =========================================================================

  async function applyConfigureNow(
    patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> },
    persistGroups: readonly PersistenceGroup[],
    scheduleOpts?: { readonly skipAutoSolve?: boolean; readonly immediate?: boolean; readonly resetCursor?: boolean },
  ): Promise<void> {
    const normalizedConditionPatch = patch.condition
      ? { ...patch.condition, venue: 'rig' as const }
      : undefined;
    if (patch.condition?.venue === 'provingGround') {
      setMigratedFromProvingGround(true);
    }
    const effectivePatch = {
      ...(patch.spec ? { spec: patch.spec } : {}),
      ...(patch.setup ? { setup: patch.setup } : {}),
      ...(normalizedConditionPatch ? { condition: normalizedConditionPatch } : {}),
    };

    const prevSpec = effectivePatch.spec ? { ...spec() } : null;
    const prevSetup = effectivePatch.setup ? { ...setup() } : null;
    const prevCondition = effectivePatch.condition ? { ...condition() } : null;

    batch(() => {
      if (effectivePatch.spec) setSpec((prev) => ({ ...prev, ...effectivePatch.spec }));
      if (effectivePatch.setup) setSetup((prev) => ({ ...prev, ...effectivePatch.setup }));
      if (effectivePatch.condition) {
        setCondition((prev) => ({ ...prev, ...effectivePatch.condition, venue: 'rig' }));
      }
      setSelfTestReport(null);
      setSelfTestError(null);
    });

    if (client && client.isReady && typeof client.configure === 'function') {
      try {
        const ack = await client.configure(effectivePatch, revisions());
        batch(() => {
          setSpec({ ...ack.config.spec });
          setSetup({ ...ack.config.setup });
          setCondition({ ...ack.config.condition, venue: 'rig' });
          setRevisions({ ...ack.revisions });
          setPhysicsConfigHash(ack.physicsConfigHash);
          setExperimentConfigHash(ack.experimentConfigHash);
          if (ack.staticFeatures && episodeBundle() === null) {
            setStaticFeatures(ack.staticFeatures);
          }
          setWarnings(ack.warnings);
        });
        sweep.notifyLiveConfigChanged();
      } catch (error) {
        batch(() => {
          if (prevSpec) setSpec(prevSpec);
          if (prevSetup) setSetup(prevSetup);
          if (prevCondition) setCondition(prevCondition);
        });
        const msg = error instanceof Error ? error.message : String(error);
        showToast(`配置更新失败：${msg}`);
        throw error;
      }
    } else {
      sweep.notifyLiveConfigChanged();
    }

    if (persistGroups.length > 0) {
      persistRigLayers(getFullConfig(), persistGroups, options.storage);
    }

    // Notice: NEVER push draft RigConfigV3 into renderer! State Machine B stays strictly locked
    // to the active solved track's TrackGeometrySnapshot until State Machine A commits a new bundle.
    if (!scheduleOpts?.skipAutoSolve) {
      notifyExperimentInputsChanged({
        immediate: Boolean(scheduleOpts?.immediate),
        resetCursor: Boolean(scheduleOpts?.resetCursor),
      });
    }
  }

  function enqueueConfigure(
    patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> },
    persistGroups: readonly PersistenceGroup[],
    scheduleOpts?: { readonly skipAutoSolve?: boolean; readonly immediate?: boolean; readonly resetCursor?: boolean },
  ): Promise<void> {
    return enqueueConfigTask(() => applyConfigureNow(patch, persistGroups, scheduleOpts));
  }

  // =========================================================================
  // 1. SetupTabsController (11 Subsystems + Sketch Plates + Vehicle Presets)
  // =========================================================================

  const resolvedPlates: Record<SubsystemId, SketchPlateDescriptor> = Object.fromEntries(
    SUBSYSTEM_IDS.map((id) => {
      const base = getSketchPlate(id);
      const ov = options.sketchPlateOverrides?.[id];
      if (!ov) return [id, base];
      const videoSrc = ov.videoSrc ?? base.videoSrc;
      const mode = ov.mode ?? (videoSrc ? 'video-loop' : base.mode);
      return [
        id,
        Object.freeze({
          ...base,
          mode,
          ...(videoSrc ? { videoSrc } : {}),
        }),
      ];
    }),
  ) as Record<SubsystemId, SketchPlateDescriptor>;

  const initialSketchStates: Record<SubsystemId, SketchPlatePlaybackState> = Object.fromEntries(
    SUBSYSTEM_IDS.map((id) => [id, createSketchPlateFallbackState(resolvedPlates[id])]),
  ) as Record<SubsystemId, SketchPlatePlaybackState>;

  const [sketchStates, setSketchStates] = createSignal<Readonly<Record<SubsystemId, SketchPlatePlaybackState>>>(
    initialSketchStates,
  );

  const initialModified = diffModifiedSubsystems(
    { spec: spec(), setup: setup() },
    { spec: baselineSpecVal, setup: baselineSetupVal },
  );
  const [openSetupTabs, setOpenSetupTabs] = createSignal<readonly SubsystemId[]>(initialModified);
  const [activeSetupTab, setActiveSetupTab] = createSignal<SubsystemId | null>(initialModified[0] ?? null);

  let cachedModifiedSpec: SpecV3 | null = null;
  let cachedModifiedSetup: SetupV3 | null = null;
  let cachedModifiedSubsystems: readonly SubsystemId[] | null = null;

  const modifiedSubsystems = (): readonly SubsystemId[] => {
    const curSpec = spec();
    const curSetup = setup();
    if (
      cachedModifiedSubsystems !== null
      && cachedModifiedSpec === curSpec
      && cachedModifiedSetup === curSetup
    ) {
      return cachedModifiedSubsystems;
    }
    cachedModifiedSpec = curSpec;
    cachedModifiedSetup = curSetup;
    cachedModifiedSubsystems = diffModifiedSubsystems(
      { spec: curSpec, setup: curSetup },
      { spec: baselineSpecVal, setup: baselineSetupVal },
    );
    return cachedModifiedSubsystems;
  };

  const activeSketchPlate = (): SketchPlateDescriptor | null => {
    const id = activeSetupTab();
    return id ? resolvedPlates[id] : null;
  };

  const activeSketchState = (): SketchPlatePlaybackState | null => {
    const id = activeSetupTab();
    return id ? sketchStates()[id] : null;
  };

  let cachedSummarySpec: SpecV3 | null = null;
  let cachedSummarySetup: SetupV3 | null = null;
  let cachedSummaryStatic: StaticFeatures | null | undefined = undefined;
  let cachedVehicleSummary: ReturnType<typeof computeVehicleKeySummary> | null = null;

  const vehicleSummary = () => {
    const curSpec = spec();
    const curSetup = setup();
    const curStatic = staticFeatures();
    if (
      cachedVehicleSummary !== null
      && cachedSummarySpec === curSpec
      && cachedSummarySetup === curSetup
      && cachedSummaryStatic === curStatic
    ) {
      return cachedVehicleSummary;
    }
    cachedSummarySpec = curSpec;
    cachedSummarySetup = curSetup;
    cachedSummaryStatic = curStatic;
    cachedVehicleSummary = computeVehicleKeySummary(curSpec, curSetup, curStatic, {
      spec: baselineSpecVal,
      setup: baselineSetupVal,
    });
    return cachedVehicleSummary;
  };

  function openSetupTab(subsystemId: SubsystemId): void {
    batch(() => {
      setOpenSetupTabs((prev) => (prev.includes(subsystemId) ? prev : [...prev, subsystemId]));
      setActiveSetupTab(subsystemId);
      setLeftBenchMode('setup');
    });
  }

  function activateSetupTab(subsystemId: SubsystemId | null): void {
    if (subsystemId === null) {
      setActiveSetupTab(null);
      return;
    }
    if (!openSetupTabs().includes(subsystemId)) {
      setOpenSetupTabs((prev) => [...prev, subsystemId]);
    }
    setActiveSetupTab(subsystemId);
  }

  async function resetSubsystemFields(subsystemId: SubsystemId): Promise<void> {
    if (guardImportedReadonly('重置参数')) return;
    const res = resetSubsystemToBaseline(
      subsystemId,
      { spec: spec(), setup: setup() },
      { spec: baselineSpecVal, setup: baselineSetupVal },
    );
    const hasSpec = Object.keys(res.specPatch).length > 0;
    const hasSetup = Object.keys(res.setupPatch).length > 0;
    if (!hasSpec && !hasSetup) return;
    const prevPresetId = activeVehiclePresetId();
    setActiveVehiclePresetId(null);
    try {
      await enqueueConfigure(
        {
          ...(hasSpec ? { spec: res.specPatch } : {}),
          ...(hasSetup ? { setup: res.setupPatch } : {}),
        },
        ['setup'],
      );
    } catch (error) {
      setActiveVehiclePresetId(prevPresetId);
      throw error;
    }
  }

  async function closeSetupTab(subsystemId: SubsystemId): Promise<void> {
    if (guardImportedReadonly('关闭并复位子系统')) return;
    const prevTabs = openSetupTabs();
    const prevActive = activeSetupTab();
    const idx = prevTabs.indexOf(subsystemId);
    const nextTabs = prevTabs.filter((id) => id !== subsystemId);
    batch(() => {
      setOpenSetupTabs(nextTabs);
      if (prevActive === subsystemId) {
        const fallback = nextTabs[Math.max(0, idx - 1)] ?? nextTabs[0] ?? null;
        setActiveSetupTab(fallback);
      }
    });
    try {
      await resetSubsystemFields(subsystemId);
    } catch (error) {
      batch(() => {
        setOpenSetupTabs(prevTabs);
        setActiveSetupTab(prevActive);
      });
      throw error;
    }
  }

  const setupTabs: SetupTabsController = {
    spec,
    setup,
    baselineSpec: () => baselineSpecVal,
    baselineSetup: () => baselineSetupVal,
    openTabs: openSetupTabs,
    activeTab: activeSetupTab,
    modifiedSubsystems,
    availableSubsystems: SUBSYSTEM_METADATA_LIST,
    activeSketchPlate,
    activeSketchState,
    vehicleSummary,
    presets: vehiclePresets,
    activePresetId: activeVehiclePresetId,

    openTab: openSetupTab,
    activateTab: activateSetupTab,
    closeTab: closeSetupTab,

    async updateSpecField<K extends keyof SpecV3>(key: K, value: SpecV3[K]): Promise<void> {
      if (guardImportedReadonly('调整整车规格')) return;
      const owner = SUBSYSTEM_IDS.find((id) => SUBSYSTEM_REGISTRY[id].specFields.includes(key));
      if (owner) openSetupTab(owner);
      setActiveVehiclePresetId(null);
      await enqueueConfigure({ spec: { [key]: value } as Partial<SpecV3> }, ['setup']);
    },

    async updateSetupField<K extends keyof SetupV3>(key: K, value: SetupV3[K]): Promise<void> {
      if (guardImportedReadonly('调整调校参数')) return;
      const owner = SUBSYSTEM_IDS.find((id) => SUBSYSTEM_REGISTRY[id].setupFields.includes(key));
      if (owner) openSetupTab(owner);
      setActiveVehiclePresetId(null);
      await enqueueConfigure({ setup: { [key]: value } as Partial<SetupV3> }, ['setup']);
    },

    async patchSubsystem(
      subsystemId: SubsystemId,
      patch: { readonly spec?: Partial<SpecV3>; readonly setup?: Partial<SetupV3> },
    ): Promise<void> {
      if (guardImportedReadonly('调整子系统参数')) return;
      openSetupTab(subsystemId);
      setActiveVehiclePresetId(null);
      await enqueueConfigure(
        {
          ...(patch.spec ? { spec: patch.spec } : {}),
          ...(patch.setup ? { setup: patch.setup } : {}),
        },
        ['setup'],
      );
    },

    resetSubsystem: resetSubsystemFields,

    async resetAllToBaseline(): Promise<void> {
      if (guardImportedReadonly('恢复基线')) return;
      batch(() => {
        setOpenSetupTabs([]);
        setActiveSetupTab(null);
        setActiveVehiclePresetId(vehiclePresets()[0]?.id ?? null);
      });
      await enqueueConfigure(
        { spec: { ...baselineSpecVal }, setup: { ...baselineSetupVal } },
        ['setup'],
      );
    },

    getSketchPlate(subsystemId: SubsystemId): SketchPlateDescriptor {
      return resolvedPlates[subsystemId];
    },

    getSketchState(subsystemId: SubsystemId): SketchPlatePlaybackState {
      return sketchStates()[subsystemId];
    },

    reportSketchVideoError(subsystemId: SubsystemId, reason = 'video_decode_error'): void {
      setSketchStates((prev) => ({
        ...prev,
        [subsystemId]: markSketchPlateVideoError(prev[subsystemId], reason),
      }));
    },

    getSubsystemDiffs(subsystemId: SubsystemId) {
      return diffSubsystemFields(
        subsystemId,
        { spec: spec(), setup: setup() },
        { spec: baselineSpecVal, setup: baselineSetupVal },
      );
    },

    async applyPreset(presetId: string): Promise<void> {
      if (guardImportedReadonly('载入调校预设')) return;
      const preset = vehiclePresets().find((p) => p.id === presetId);
      if (!preset) {
        throw new Error(`Unknown vehicle tuning preset: ${presetId}`);
      }
      const nextTabs = diffModifiedSubsystems(
        { spec: preset.spec, setup: preset.setup },
        { spec: baselineSpecVal, setup: baselineSetupVal },
      );
      batch(() => {
        setActiveVehiclePresetId(preset.id);
        setOpenSetupTabs(nextTabs);
        setActiveSetupTab(nextTabs[0] ?? null);
      });
      await enqueueConfigure(
        { spec: { ...preset.spec }, setup: { ...preset.setup } },
        ['setup'],
        { immediate: autoSolveSig(), resetCursor: false },
      );
      showToast(`已载入调校预设：${preset.name}`);
    },

    savePreset(
      name: string,
      saveOpts?: { readonly id?: string; readonly description?: string },
    ): PresetSaveResult<VehicleTuningPreset> {
      const result = saveVehiclePreset(
        vehiclePresets(),
        {
          ...(saveOpts?.id ? { id: saveOpts.id } : {}),
          name,
          ...(saveOpts?.description !== undefined ? { description: saveOpts.description } : {}),
          spec: spec(),
          setup: setup(),
        },
        options.storage,
      );
      batch(() => {
        setVehiclePresets(result.presets);
        setActiveVehiclePresetId(result.saved.id);
      });
      if (result.persisted) {
        showToast(`已保存调校预设：${result.saved.name}`);
      } else {
        showToast(
          `调校预设「${result.saved.name}」仅在当前会话可用：本地存储写入失败（配额不足或不可用），请清理空间后重试`,
        );
      }
      return { preset: result.saved, persisted: result.persisted };
    },

    deletePreset(presetId: string): PresetDeleteResult {
      const result = deleteVehiclePreset(vehiclePresets(), presetId, options.storage);
      if (!result.deleted) return { deleted: false, persisted: false };
      batch(() => {
        setVehiclePresets(result.presets);
        if (activeVehiclePresetId() === presetId) {
          setActiveVehiclePresetId(null);
        }
        setComparePresetIdsSignal((prev) => prev.filter((id) => id !== presetId));
      });
      if (!result.persisted) {
        showToast('已在当前会话移除调校预设，但本地存储同步失败（刷新后可能恢复）');
      }
      return { deleted: true, persisted: result.persisted };
    },

    exportPresetJson(presetId?: string): string {
      const target = presetId
        ? vehiclePresets().find((p) => p.id === presetId)
        : {
            id: 'current',
            name: activeVehiclePresetId()
              ? (vehiclePresets().find((p) => p.id === activeVehiclePresetId())?.name ?? '当前调校')
              : '当前调校',
            description: '导出的车辆调校预设',
            builtin: false,
            createdAtIso: new Date().toISOString(),
            updatedAtIso: new Date().toISOString(),
            spec: spec(),
            setup: setup(),
          };
      if (!target) {
        throw new Error(`Unknown vehicle tuning preset: ${presetId}`);
      }
      return exportVehiclePresetJson(target);
    },

    async importPresetJson(rawJson: string) {
      const imported = importVehiclePresetJson(rawJson);
      const saved = saveVehiclePreset(
        vehiclePresets(),
        {
          name: imported.preset.name,
          description: imported.preset.description,
          spec: imported.preset.spec,
          setup: imported.preset.setup,
        },
        options.storage,
      );
      setVehiclePresets(saved.presets);
      if (sourceKind() === 'live-experiment') {
        await setupTabs.applyPreset(saved.saved.id);
      }
      if (!saved.persisted) {
        showToast(`已导入调校预设「${saved.saved.name}」，但本地存储写入失败（仅本会话有效）`);
      }
      return {
        preset: saved.saved,
        warnings: imported.warnings,
        migratedProvingGround: false,
        persisted: saved.persisted,
      };
    },
  };

  // =========================================================================
  // 2. ExcitationTabsController (ConditionV3 Baseline + Fan-Curve + Presets)
  // =========================================================================

  const isProgramActive = (): boolean =>
    episodeMode() === 'dynamic' || hasActiveExcitation(program()) || hasActiveLegacyExcitation(input());

  const activeParametricExcitation = (): ParametricExcitationSummary | null => {
    if (hasActiveExcitation(program())) return null;
    return formatParametricExcitationSummary(input().excitation, activeEpisodeDurationOverrideS);
  };

  let cachedPreviewProgram: ExcitationProgramV1 | null = null;
  let cachedPreviewCondition: ConditionV3 | null = null;
  let cachedPreviewSpec: SpecV3 | null = null;
  let cachedPreviewSetup: SetupV3 | null = null;
  let cachedPreview: ReturnType<typeof estimateExcitationPreview> | null = null;

  const preview = () => {
    const curProgram = program();
    const curCondition = condition();
    const curSpec = spec();
    const curSetup = setup();
    if (
      cachedPreview !== null
      && cachedPreviewProgram === curProgram
      && cachedPreviewCondition === curCondition
      && cachedPreviewSpec === curSpec
      && cachedPreviewSetup === curSetup
    ) {
      return cachedPreview;
    }
    cachedPreviewProgram = curProgram;
    cachedPreviewCondition = curCondition;
    cachedPreviewSpec = curSpec;
    cachedPreviewSetup = curSetup;
    cachedPreview = estimateExcitationPreview(curProgram, curCondition, curSpec, curSetup);
    return cachedPreview;
  };

  function getCurveByTarget(prog: ExcitationProgramV1, target: CurveTargetRef): PiecewiseCurveV1 | null {
    switch (target.dimension) {
      case 'road':
        return prog.road?.corners[target.corner] ?? null;
      case 'grip':
        return prog.grip?.corners[target.corner] ?? null;
      case 'aero':
        return prog.aero?.[target.channel] ?? null;
      case 'driver':
        return prog.driver?.[target.channel] ?? null;
    }
  }

  function setCurveByTarget(
    prog: ExcitationProgramV1,
    target: CurveTargetRef,
    curve: PiecewiseCurveV1 | null,
  ): ExcitationProgramV1 {
    const next = cloneExcitationProgram(prog);
    const cloned = curve ? clonePiecewiseCurve(curve) : null;
    switch (target.dimension) {
      case 'road': {
        const mode = next.road?.dispatchMode ?? 'all';
        if (!isCornerEditableForDispatch(target.corner, mode)) {
          return prog;
        }
        if (mode === 'independent') {
          const corners = next.road
            ? [...next.road.corners] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null]
            : [null, null, null, null] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
          corners[target.corner] = cloned;
          next.road = { dispatchMode: 'independent', corners };
        } else if (mode === 'antiPhase') {
          const base =
            cloned && (target.corner === 1 || target.corner === 3)
              ? invertPiecewiseCurve(cloned, 0, EXCITATION_PROGRAM_LIMITS.roadMm)
              : cloned;
          next.road = {
            dispatchMode: mode,
            corners: applyWheelDispatch(base, mode, 0, EXCITATION_PROGRAM_LIMITS.roadMm),
          };
        } else {
          next.road = {
            dispatchMode: mode,
            corners: applyWheelDispatch(cloned, mode, 0, EXCITATION_PROGRAM_LIMITS.roadMm),
          };
        }
        break;
      }
      case 'grip': {
        const mode = next.grip?.dispatchMode ?? 'right';
        if (!isCornerEditableForDispatch(target.corner, mode)) {
          return prog;
        }
        if (mode === 'independent') {
          const corners = next.grip
            ? [...next.grip.corners] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null]
            : [null, null, null, null] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
          corners[target.corner] = cloned;
          next.grip = { dispatchMode: 'independent', corners };
        } else if (mode === 'antiPhase') {
          const base =
            cloned && (target.corner === 1 || target.corner === 3)
              ? invertPiecewiseCurve(cloned, 1.0, EXCITATION_PROGRAM_LIMITS.gripScale)
              : cloned;
          next.grip = {
            dispatchMode: mode,
            corners: applyWheelDispatch(base, mode, 1.0, EXCITATION_PROGRAM_LIMITS.gripScale),
          };
        } else {
          next.grip = {
            dispatchMode: mode,
            corners: applyWheelDispatch(cloned, mode, 1.0, EXCITATION_PROGRAM_LIMITS.gripScale),
          };
        }
        break;
      }
      case 'aero': {
        const aero = next.aero ?? { clScale: null, copDeltaPct: null };
        aero[target.channel] = cloned;
        next.aero = aero;
        break;
      }
      case 'driver': {
        const driver = next.driver ?? { steerDeg: null, throttle: null, brake: null };
        driver[target.channel] = cloned;
        next.driver = driver;
        break;
      }
    }
    return next;
  }

  function mutateTargetCurve(
    target: CurveTargetRef,
    mutator: (curve: PiecewiseCurveV1, limits: CurveEditLimits) => PiecewiseCurveV1,
  ): void {
    if (guardImportedReadonly('编辑激励曲线')) return;
    const current = program();
    if (target.dimension === 'road') {
      const mode = current.road?.dispatchMode ?? 'all';
      if (!isCornerEditableForDispatch(target.corner, mode)) return;
    } else if (target.dimension === 'grip') {
      const mode = current.grip?.dispatchMode ?? 'right';
      if (!isCornerEditableForDispatch(target.corner, mode)) return;
    }
    const yRange = getTargetYRange(target);
    const limits: CurveEditLimits = {
      minX: 0,
      maxX: current.span,
      minY: yRange[0],
      maxY: yRange[1],
    };
    const existing = getCurveByTarget(current, target) ?? defaultCurveForDimension(target.dimension, current.span);
    const updated = mutator(existing, limits);
    batch(() => {
      clearLegacyExcitationOverrides();
      setProgram(setCurveByTarget(current, target, updated));
      setActiveExcitationPresetId(null);
    });
    notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
  }

  function openDimension(dimension: ExcitationDimensionId): void {
    if (guardImportedReadonly('添加激励维度')) return;
    const cur = program();
    const next = cloneExcitationProgram(cur);
    if (dimension === 'road' && !next.road) {
      const curve = defaultCurveForDimension('road', next.span);
      next.road = {
        dispatchMode: 'all',
        corners: applyWheelDispatch(curve, 'all', 0, EXCITATION_PROGRAM_LIMITS.roadMm),
      };
    } else if (dimension === 'grip' && !next.grip) {
      const curve = defaultCurveForDimension('grip', next.span);
      next.grip = {
        dispatchMode: 'right',
        corners: applyWheelDispatch(curve, 'right', 1.0, EXCITATION_PROGRAM_LIMITS.gripScale),
      };
    } else if (dimension === 'aero' && !next.aero) {
      next.aero = {
        clScale: defaultCurveForDimension('aero', next.span),
        copDeltaPct: createLinearPiecewiseCurve(0, 0, next.span, 0, 'linear'),
      };
    } else if (dimension === 'driver' && !next.driver) {
      next.driver = {
        steerDeg: null,
        throttle: null,
        brake: defaultCurveForDimension('driver', next.span),
      };
    }
    batch(() => {
      clearLegacyExcitationOverrides();
      setProgram(next);
      setOpenExcTabs((prev) => (prev.includes(dimension) ? prev : [...prev, dimension]));
      setActiveExcTab(dimension);
      setLeftBenchMode('excitation');
    });
    notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
  }

  function closeDimension(dimension: ExcitationDimensionId): void {
    if (guardImportedReadonly('关闭激励维度')) return;
    const next = cloneExcitationProgram(program());
    next[dimension] = null;
    const prevTabs = openExcTabs();
    const idx = prevTabs.indexOf(dimension);
    const nextTabs = prevTabs.filter((d) => d !== dimension);
    batch(() => {
      setProgram(next);
      setOpenExcTabs(nextTabs);
      if (activeExcTab() === dimension) {
        setActiveExcTab(nextTabs[Math.max(0, idx - 1)] ?? nextTabs[0] ?? null);
      }
      setActiveExcitationPresetId(null);
    });
    notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
  }

  function injectProgram(injectOpts?: { readonly loop?: boolean }): Promise<void> {
    if (guardImportedReadonly('注入激励')) {
      return Promise.resolve();
    }
    const activeProgram = cloneExcitationProgram(program());
    const hasExc = hasActiveExcitation(activeProgram);
    const loop = injectOpts?.loop ?? loopSig();
    return enqueueConfigTask(async () => {
      if (disposed || guardImportedReadonly('注入激励')) return;
      clearLegacyExcitationOverrides();
      const nextInput: InputV3 = {
        ...input(),
        excitationLoop: loop,
        excitation: null,
        program: hasExc ? activeProgram : null,
      };
      batch(() => {
        setInput(nextInput);
        if (injectOpts?.loop !== undefined) {
          setLoopSig(injectOpts.loop);
        }
      });
      if (client && client.isReady) {
        await applyConfigureNow(
          { condition: { ...condition(), venue: 'rig' } },
          ['condition'],
          { skipAutoSolve: true },
        );
        if (disposed || !client || !client.isReady || sourceKind() === 'imported-file') return;
        if (typeof client.setInput === 'function') {
          const ack = await client.setInput({
            excitationLoop: loop,
            excitation: null,
            program: hasExc ? activeProgram : null,
          });
          if (disposed) return;
          lastInputEventSeq = ack.inputEventSeq;
          setInput({ ...ack.input });
        }
      }
      if (canAutoRunEpisodeSolver && sourceKind() === 'live-experiment') {
        await solveEpisodeNow({
          resetCursor: true,
          autoPlay: hasExc,
        });
      }
    });
  }

  function clearProgram(): Promise<void> {
    if (guardImportedReadonly('清空激励')) {
      return Promise.resolve();
    }
    return enqueueConfigTask(async () => {
      if (disposed || guardImportedReadonly('清空激励')) return;
      clearLegacyExcitationOverrides();
      const empty = createEmptyExcitationProgram(program().domain, program().span);
      batch(() => {
        setProgram(empty);
        setOpenExcTabs([]);
        setActiveExcTab(null);
        setActiveExcitationPresetId(null);
        setInput((prev) => ({ ...prev, excitation: null, program: null }));
        setEpisodeMode('steady_trim');
        setPlayState('paused');
      });
      if (client && client.isReady && typeof client.setInput === 'function') {
        const ack = await client.setInput({ excitation: null, program: null, excitationLoop: false });
        if (disposed) return;
        lastInputEventSeq = ack.inputEventSeq;
        setInput({ ...ack.input });
      }
      if (canAutoRunEpisodeSolver && sourceKind() === 'live-experiment') {
        await solveEpisodeNow({ resetCursor: true, autoPlay: false });
      }
    });
  }

  const excitationTabs: ExcitationTabsController = {
    condition,
    program,
    openTabs: openExcTabs,
    activeTab: activeExcTab,
    preview,
    presets: excitationPresets,
    activePresetId: activeExcitationPresetId,
    isProgramActive,
    activeParametricExcitation,
    migratedFromProvingGround,

    async updateCondition(patch: Partial<ConditionV3>): Promise<void> {
      if (guardImportedReadonly('调整初始工况')) return;
      setActiveExcitationPresetId(null);
      await enqueueConfigure({ condition: { ...patch, venue: 'rig' } }, ['condition']);
    },

    setDomain(domain: ExcitationDomain): void {
      if (guardImportedReadonly('切换激励域')) return;
      const cur = program();
      if (cur.domain === domain) return;
      const defaultSpan = domain === 'distance_x' ? 100 : 4;
      const rescaled = rescaleProgramCurvesSpan(cur, defaultSpan);
      batch(() => {
        setProgram({
          ...rescaled,
          domain,
          span: defaultSpan,
        });
        setActiveExcitationPresetId(null);
      });
      notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
    },

    setSpan(span: number): void {
      if (guardImportedReadonly('调整激励跨度')) return;
      if (!Number.isFinite(span)) return;
      const clamped = Math.max(
        EXCITATION_PROGRAM_LIMITS.minSpan,
        Math.min(EXCITATION_PROGRAM_LIMITS.maxSpan, span),
      );
      let changed = false;
      setProgram((prev) => {
        if (prev.span === clamped) return prev;
        changed = true;
        return rescaleProgramCurvesSpan(prev, clamped);
      });
      setActiveExcitationPresetId(null);
      if (changed) {
        notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
      }
    },

    setTailDuration(tailDurationS: number): void {
      if (guardImportedReadonly('调整激励尾段')) return;
      if (!Number.isFinite(tailDurationS)) return;
      const clamped = Math.max(0, Math.min(EXCITATION_PROGRAM_LIMITS.maxTailDurationS, tailDurationS));
      batch(() => {
        setProgram((prev) => ({ ...cloneExcitationProgram(prev), tailDurationS: clamped }));
        setActiveExcitationPresetId(null);
      });
      notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
    },

    openDimension,

    activateDimension(dimension: ExcitationDimensionId | null): void {
      if (dimension === null) {
        setActiveExcTab(null);
        return;
      }
      if (!openExcTabs().includes(dimension)) {
        openDimension(dimension);
        return;
      }
      setActiveExcTab(dimension);
    },

    closeDimension,

    setRoadDispatchMode(mode: WheelDispatchMode): void {
      if (guardImportedReadonly('切换路面分发模式')) return;
      const cur = cloneExcitationProgram(program());
      const seedCurve = cur.road?.corners.find((c) => c !== null) ?? defaultCurveForDimension('road', cur.span);
      cur.road = {
        dispatchMode: mode,
        corners: mode === 'independent' && cur.road
          ? cur.road.corners
          : applyWheelDispatch(seedCurve, mode, 0, EXCITATION_PROGRAM_LIMITS.roadMm),
      };
      batch(() => {
        clearLegacyExcitationOverrides();
        setProgram(cur);
        setActiveExcitationPresetId(null);
      });
      notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
    },

    setGripDispatchMode(mode: WheelDispatchMode): void {
      if (guardImportedReadonly('切换附着分发模式')) return;
      const cur = cloneExcitationProgram(program());
      const seedCurve = cur.grip?.corners.find((c) => c !== null) ?? defaultCurveForDimension('grip', cur.span);
      cur.grip = {
        dispatchMode: mode,
        corners: mode === 'independent' && cur.grip
          ? cur.grip.corners
          : applyWheelDispatch(seedCurve, mode, 1.0, EXCITATION_PROGRAM_LIMITS.gripScale),
      };
      batch(() => {
        clearLegacyExcitationOverrides();
        setProgram(cur);
        setActiveExcitationPresetId(null);
      });
      notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
    },

    getCurve(target: CurveTargetRef): PiecewiseCurveV1 | null {
      return getCurveByTarget(program(), target);
    },

    setCurve(target: CurveTargetRef, curve: PiecewiseCurveV1 | null): void {
      if (guardImportedReadonly('编辑激励曲线')) return;
      const current = program();
      if (target.dimension === 'road') {
        const mode = current.road?.dispatchMode ?? 'all';
        if (!isCornerEditableForDispatch(target.corner, mode)) return;
      } else if (target.dimension === 'grip') {
        const mode = current.grip?.dispatchMode ?? 'right';
        if (!isCornerEditableForDispatch(target.corner, mode)) return;
      }
      const updated = setCurveByTarget(current, target, curve);
      if (updated === current) return;
      batch(() => {
        clearLegacyExcitationOverrides();
        setProgram(updated);
        setActiveExcitationPresetId(null);
      });
      notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
    },

    addKeyframe(target: CurveTargetRef, x: number, y: number): void {
      mutateTargetCurve(target, (c, limits) => addCurveKeyframe(c, x, y, limits));
    },

    moveKeyframe(target: CurveTargetRef, index: number, x: number, y: number): void {
      mutateTargetCurve(target, (c, limits) => moveCurveKeyframe(c, index, x, y, limits));
    },

    deleteKeyframe(target: CurveTargetRef, index: number): void {
      mutateTargetCurve(target, (c) => deleteCurveKeyframe(c, index));
    },

    setSegment(target: CurveTargetRef, segmentIndex: number, patch: Partial<CurveSegmentV1>): void {
      mutateTargetCurve(target, (c) => updateCurveSegment(c, segmentIndex, patch));
    },

    async applyModalHammerPulse(axis: 'heave' | 'roll' | 'pitch' = 'heave', amplitudeMm = 22): Promise<void> {
      if (guardImportedReadonly('施加模态锤击脉冲')) return;
      const amp = Math.max(-100, Math.min(100, amplitudeMm));
      const pulse: PiecewiseCurveV1 = {
        keyframes: [
          { x: 0, y: 0 },
          { x: 0.2, y: 0 },
          { x: 0.35, y: 0 },
          { x: 3.0, y: 0 },
        ],
        segments: [
          { kind: 'linear' },
          { kind: 'bump', amplitude: amp },
          { kind: 'linear' },
        ],
        clampOutside: true,
      };
      const invPulse: PiecewiseCurveV1 = {
        keyframes: pulse.keyframes.map((k) => ({ ...k })),
        segments: [
          { kind: 'linear' },
          { kind: 'bump', amplitude: -amp },
          { kind: 'linear' },
        ],
        clampOutside: true,
      };
      const corners: [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null] =
        axis === 'heave'
          ? [clonePiecewiseCurve(pulse), clonePiecewiseCurve(pulse), clonePiecewiseCurve(pulse), clonePiecewiseCurve(pulse)]
          : axis === 'roll'
            ? [clonePiecewiseCurve(pulse), clonePiecewiseCurve(invPulse), clonePiecewiseCurve(pulse), clonePiecewiseCurve(invPulse)]
            : [clonePiecewiseCurve(pulse), clonePiecewiseCurve(pulse), clonePiecewiseCurve(invPulse), clonePiecewiseCurve(invPulse)];
      const nextProg: ExcitationProgramV1 = {
        version: 1,
        domain: 'time_t',
        startTime: null,
        span: 3.0,
        tailDurationS: 0.6,
        road: {
          dispatchMode: axis === 'heave' ? 'all' : axis === 'roll' ? 'antiPhase' : 'independent',
          corners,
        },
        grip: null,
        aero: null,
        driver: null,
      };
      batch(() => {
        clearLegacyExcitationOverrides();
        setProgram(nextProg);
        setOpenExcTabs(['road']);
        setActiveExcTab('road');
        setActiveExcitationPresetId(null);
      });
      await enqueueConfigure(
        {
          condition: {
            ...condition(),
            venue: 'rig',
            regime: 'static',
            speedKph: 0,
            speedHold: false,
          },
        },
        ['condition'],
        { skipAutoSolve: true },
      );
      await injectProgram({ loop: false });
    },

    injectProgram,
    clearProgram,

    async applyPreset(presetId: string, applyOpts?: { readonly autoInject?: boolean }): Promise<void> {
      if (guardImportedReadonly('载入激励预设')) return;
      const preset = excitationPresets().find((p) => p.id === presetId);
      if (!preset) {
        throw new Error(`Unknown excitation program preset: ${presetId}`);
      }
      const nextProg = cloneExcitationProgram(preset.program);
      const dims = getOpenDimensionsForProgram(nextProg);
      batch(() => {
        clearLegacyExcitationOverrides();
        setProgram(nextProg);
        setOpenExcTabs(dims);
        setActiveExcTab(dims[0] ?? null);
        setActiveExcitationPresetId(preset.id);
      });
      // Selecting a new excitation preset resets cursor to t = 0 per v0.10.0 §2.3.
      await enqueueConfigure(
        { condition: { ...preset.condition, venue: 'rig' } },
        ['condition'],
        { skipAutoSolve: Boolean(applyOpts?.autoInject), immediate: autoSolveSig(), resetCursor: true },
      );
      if (applyOpts?.autoInject) {
        await injectProgram({ loop: false });
      }
      showToast(`已载入激励预设：${preset.name}`);
    },

    savePreset(
      name: string,
      saveOpts?: { readonly id?: string; readonly description?: string },
    ): PresetSaveResult<ExcitationProgramPreset> {
      const result = saveExcitationPreset(
        excitationPresets(),
        {
          ...(saveOpts?.id ? { id: saveOpts.id } : {}),
          name,
          ...(saveOpts?.description !== undefined ? { description: saveOpts.description } : {}),
          condition: condition(),
          program: program(),
        },
        options.storage,
      );
      batch(() => {
        setExcitationPresets(result.presets);
        setActiveExcitationPresetId(result.saved.id);
      });
      if (result.persisted) {
        showToast(`已保存激励预设：${result.saved.name}`);
      } else {
        showToast(
          `激励预设「${result.saved.name}」仅在当前会话可用：本地存储写入失败（配额不足或不可用），请清理空间后重试`,
        );
      }
      return { preset: result.saved, persisted: result.persisted };
    },

    deletePreset(presetId: string): PresetDeleteResult {
      const result = deleteExcitationPreset(excitationPresets(), presetId, options.storage);
      if (!result.deleted) return { deleted: false, persisted: false };
      batch(() => {
        setExcitationPresets(result.presets);
        if (activeExcitationPresetId() === presetId) {
          setActiveExcitationPresetId(null);
        }
      });
      if (!result.persisted) {
        showToast('已在当前会话移除激励预设，但本地存储同步失败（刷新后可能恢复）');
      }
      return { deleted: true, persisted: result.persisted };
    },

    exportPresetJson(presetId?: string): string {
      const target = presetId
        ? excitationPresets().find((p) => p.id === presetId)
        : {
            id: 'current',
            name: activeExcitationPresetId()
              ? (excitationPresets().find((p) => p.id === activeExcitationPresetId())?.name ?? '当前激励编排')
              : '当前激励编排',
            description: '导出的激励编排预设',
            builtin: false,
            createdAtIso: new Date().toISOString(),
            updatedAtIso: new Date().toISOString(),
            condition: condition(),
            program: program(),
          };
      if (!target) {
        throw new Error(`Unknown excitation program preset: ${presetId}`);
      }
      return exportExcitationPresetJson(target);
    },

    async importPresetJson(rawJson: string) {
      const imported = importExcitationPresetJson(rawJson);
      if (imported.migratedProvingGround) {
        setMigratedFromProvingGround(true);
      }
      const saved = saveExcitationPreset(
        excitationPresets(),
        {
          name: imported.preset.name,
          description: imported.preset.description,
          condition: imported.preset.condition,
          program: imported.preset.program,
        },
        options.storage,
      );
      setExcitationPresets(saved.presets);
      if (sourceKind() === 'live-experiment') {
        await excitationTabs.applyPreset(saved.saved.id);
      }
      if (!saved.persisted) {
        showToast(`已导入激励预设「${saved.saved.name}」，但本地存储写入失败（仅本会话有效）`);
      }
      return {
        preset: saved.saved,
        warnings: imported.warnings,
        migratedProvingGround: imported.migratedProvingGround,
        persisted: saved.persisted,
      };
    },
  };

  // =========================================================================
  // 4 & 5. State Machine B: ViewportObserverController, RigViewport, Graphics
  // =========================================================================

  const [viewportMounted, setViewportMounted] = createSignal(false);
  const [hoveredSubsystem, setHoveredSubsystem] = createSignal<SubsystemId | null>(null);
  const [selectedSubsystem, setSelectedSubsystem] = createSignal<SubsystemId | null>(null);
  const [vehicleSummaryOpen, setVehicleSummaryOpen] = createSignal(false);
  const [layersPopoverOpen, setLayersPopoverOpen] = createSignal(false);
  const [forceLayers, setForceLayersSignal] = createSignal<ForceVisualizationLayers>({
    elasticLayer: false,
    linkageLayer: false,
  });
  const [overlayVisibility, setOverlayVisibilitySignal] = createSignal<RendererOverlayVisibility>({
    opaqueBody: !persisted.config.view.xray,
    elasticLayer: false,
    linkageLayer: false,
    showLabels: persisted.config.view.showLabels,
    showLoads: persisted.config.view.showLoads,
    showTireForces: persisted.config.view.showTireForces,
    showCG: persisted.config.view.showCG,
    showAeroCoP: persisted.config.view.showAeroCoP,
    showAeroFlow: persisted.config.view.showAeroFlow,
  });
  const [cameraPreset, setCameraPresetSignal] = createSignal<CameraPresetName>('threeQuarter');
  const [cameraProjection, setCameraProjectionSignal] = createSignal<CameraProjection>('perspective');
  let cameraProjectionManualOverride = false;
  let rendererCameraPresets: Readonly<
    Record<CameraPresetName, { readonly projection?: CameraProjection }>
  > | null = null;
  const [frozenAtFlag, setFrozenAtFlag] = createSignal<KeypointAnchor | null>(null);
  const [pickingStats, setPickingStats] = createSignal<PickingStats>({
    obbCount: 17,
    subsystemCount: 11,
    raycasterCalls: 0,
  });

  const initialGraphics = loadPersistedGraphicsSettings(options.storage);
  const [graphicsSettingsSig, setGraphicsSettingsSig] = createSignal<GraphicsSettingsV1>(initialGraphics);
  const [graphicsTelemetry, setGraphicsTelemetry] = createSignal<GraphicsTelemetryStats>(
    makeDefaultGraphicsTelemetry(initialGraphics),
  );
  const [graphicsPanelOpen, setGraphicsPanelOpen] = createSignal(false);
  const [activeBackend, setActiveBackend] = createSignal<'webgpu' | 'webgl2' | 'initializing'>('initializing');

  function buildViewportObserverState(): ViewportObserverState {
    const ov = overlayVisibility();
    const v = view();
    return {
      opaqueBody: ov.opaqueBody,
      elasticLayer: ov.elasticLayer,
      linkageLayer: ov.linkageLayer,
      showLabels: ov.showLabels,
      showLoads: ov.showLoads,
      showTireForces: ov.showTireForces,
      showCG: ov.showCG,
      showAeroCoP: ov.showAeroCoP,
      showAeroFlow: ov.showAeroFlow,
      cameraMode: v.cameraMode,
      cameraPreset: cameraPreset(),
      cameraProjection: cameraProjection(),
      showBrakeGlow: v.showBrakeGlow,
      showSparks: v.showSparks,
      showTireMarks: v.showTireMarks,
      units: v.units,
      graphics: { ...graphicsSettingsSig() },
    };
  }

  function pushViewportObserverToRenderer(nextOverlay: RendererOverlayVisibility, nextView: ViewV3): void {
    if (renderer) {
      if (typeof renderer.setViewportState === 'function') {
        renderer.setViewportState({
          opaqueBody: nextOverlay.opaqueBody,
          elasticLayer: nextOverlay.elasticLayer,
          linkageLayer: nextOverlay.linkageLayer,
          showLabels: nextOverlay.showLabels,
          showLoads: nextOverlay.showLoads,
          showTireForces: nextOverlay.showTireForces,
          showCG: nextOverlay.showCG,
          showAeroCoP: nextOverlay.showAeroCoP,
          showAeroFlow: nextOverlay.showAeroFlow,
          cameraMode: nextView.cameraMode,
          cameraPreset: cameraPreset(),
          cameraProjection: cameraProjection(),
          showBrakeGlow: nextView.showBrakeGlow,
          showSparks: nextView.showSparks,
          showTireMarks: nextView.showTireMarks,
          units: nextView.units,
          graphics: { ...graphicsSettingsSig() },
        });
      } else {
        renderer.setOverlayVisibility?.(nextOverlay);
        renderer.applyView?.(nextView);
      }
    }
    rigRenderDirty = true;
  }

  function pushOverlayVisibilityToRenderer(next: RendererOverlayVisibility): void {
    const nextView: ViewV3 = {
      ...view(),
      xray: !next.opaqueBody,
      showLabels: next.showLabels,
      showLoads: next.showLoads,
      showTireForces: next.showTireForces,
      showCG: next.showCG,
      showAeroCoP: next.showAeroCoP,
      showAeroFlow: next.showAeroFlow,
    };
    batch(() => {
      setForceLayersSignal({ elasticLayer: next.elasticLayer, linkageLayer: next.linkageLayer });
      setOverlayVisibilitySignal(next);
      setView(nextView);
    });
    pushViewportObserverToRenderer(next, nextView);
    persistRigLayers(getFullConfig(), ['view'], options.storage);
  }

  function applyGraphicsPatch(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1 {
    const merged = resolveGraphicsSettings({
      ...graphicsSettingsSig(),
      ...patch,
    });
    const applied = renderer ? renderer.applyGraphicsSettings(merged) : merged;
    rigRenderDirty = true;
    setGraphicsSettingsSig(applied);
    persistGraphicsSettings(applied, options.storage);
    if (renderer) {
      setGraphicsTelemetry(renderer.getGraphicsTelemetry());
    } else {
      setGraphicsTelemetry((prev) => ({
        ...prev,
        effectiveRenderScalePct: applied.renderScalePct,
        shadowResolution: applied.shadowResolution,
        geometryTier: applied.geometryTier,
        antiAliasing: applied.antiAliasing,
        gtaoTier: applied.gtaoTier,
        bloomIntensity: applied.bloomIntensity,
        fpsCap: applied.fpsCap,
        targetFrameIntervalMs: computeFpsCapIntervalMs(applied.fpsCap),
      }));
    }
    return applied;
  }

  const graphicsSettings: GraphicsSettingsController = {
    settings: graphicsSettingsSig,
    telemetry: graphicsTelemetry,
    panelOpen: graphicsPanelOpen,
    activeBackend,

    setPreset(tier: BuiltinGraphicsPresetTier): GraphicsSettingsV1 {
      return applyGraphicsPatch({ ...GRAPHICS_SETTINGS_PRESETS[tier] });
    },

    updateSettings(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1 {
      return applyGraphicsPatch(patch);
    },

    resetDefaults(): GraphicsSettingsV1 {
      return applyGraphicsPatch({ ...DEFAULT_GRAPHICS_SETTINGS });
    },

    setPanelOpen(open: boolean): void {
      setGraphicsPanelOpen(open);
    },

    togglePanel(): void {
      setGraphicsPanelOpen((v) => !v);
    },

    async setRenderBackend(backend: RenderBackend): Promise<'webgpu' | 'webgl2'> {
      setView((prev) => ({ ...prev, renderBackend: backend }));
      persistRigLayers(getFullConfig(), ['view'], options.storage);
      if (!renderer) {
        const fallback = backend === 'webgl2' ? 'webgl2' : 'webgpu';
        setActiveBackend(fallback);
        return fallback;
      }
      const resolved = await renderer.setRenderBackend(backend);
      rigRenderDirty = true;
      setActiveBackend(resolved);
      setGraphicsTelemetry(renderer.getGraphicsTelemetry());
      return resolved;
    },

    refreshTelemetry(): GraphicsTelemetryStats {
      if (renderer) {
        const stats = renderer.getGraphicsTelemetry();
        setGraphicsTelemetry(stats);
        return stats;
      }
      return graphicsTelemetry();
    },
  };

  function resolveCameraPresetController(
    target: RendererEngine | null = renderer,
  ): CameraPresetControllerLike | undefined {
    if (!target) return undefined;
    return (
      target.cameraController
      ?? (target.getCamera?.() as CameraPresetControllerLike | undefined)
    );
  }

  function resolveSyncedCameraProjection(
    preset: CameraPresetName,
    camCtrl?: CameraPresetControllerLike,
  ): CameraProjection {
    if (isCameraProjection(camCtrl?.projection)) {
      return camCtrl.projection;
    }
    const presetProjection = rendererCameraPresets?.[preset]?.projection;
    if (isCameraProjection(presetProjection)) {
      return presetProjection;
    }
    return CAMERA_PRESET_DEFAULT_PROJECTION[preset] ?? 'perspective';
  }

  function resolveViewportCameraController(): ViewportCameraControllerLike | null {
    if (!renderer) return null;
    const candidate =
      (renderer as { cameraController?: Partial<ViewportCameraControllerLike> }).cameraController
      ?? (renderer.getCamera?.() as Partial<ViewportCameraControllerLike> | undefined);
    if (
      candidate
      && typeof candidate.setDragging === 'function'
      && typeof candidate.panBy === 'function'
      && typeof candidate.orbitBy === 'function'
      && typeof candidate.zoomAt === 'function'
    ) {
      return candidate as ViewportCameraControllerLike;
    }
    return null;
  }

  function setCameraPresetInternal(preset: CameraPresetName): void {
    cameraProjectionManualOverride = false;
    const camCtrl = resolveCameraPresetController();
    camCtrl?.setPreset?.(preset);
    const nextProjection = resolveSyncedCameraProjection(preset, camCtrl);
    batch(() => {
      setCameraPresetSignal(preset);
      setCameraProjectionSignal(nextProjection);
    });
    rigRenderDirty = true;
    cameraDirty = true;
  }

  function setCameraProjectionInternal(projection: CameraProjection): void {
    cameraProjectionManualOverride = true;
    setCameraProjectionSignal(projection);
    const camCtrl = resolveCameraPresetController();
    camCtrl?.setProjection?.(projection);
    rigRenderDirty = true;
    cameraDirty = true;
  }

  const rigViewport: RigViewportController = {
    mounted: viewportMounted,
    hoveredSubsystem,
    selectedSubsystem,
    vehicleSummaryOpen,
    layersPopoverOpen,
    forceLayers,
    overlayVisibility,
    cameraPreset,
    cameraProjection,
    frozenAtFlag,
    pickingStats,

    async mountViewport(container: HTMLElement): Promise<void> {
      const gen = ++mountGeneration;
      if (!shellReady() && !options.rendererFactory) {
        await Promise.race([
          shellReadyPromise,
          new Promise<void>((resolve) => setTimeout(resolve, 200)),
        ]);
        if (disposed || gen !== mountGeneration) return;
      }
      const factory = options.rendererFactory ?? (async (initOpts: RendererInitOptions) => {
        const mod = await import('@fs01/renderer');
        rendererCameraPresets = mod.CAMERA_PRESETS;
        return mod.createRendererEngine(initOpts);
      });
      const cfg = getFullConfig();
      const focusedTrack = getFocusedTrack();
      const initialGeometry = focusedTrack?.geometrySnapshot ?? createTrackGeometrySnapshot(cfg);
      const initialViewportState = buildViewportObserverState();
      const initWidth = container.clientWidth || 1280;
      const initHeight = container.clientHeight || 720;
      const created = await factory({
        container,
        assetBaseUrl: options.assetBaseUrl ?? '/assets',
        basisTranscoderPath: options.basisTranscoderPath ?? '/assets/basis/',
        initialConfig: cfg,
        initialTrackGeometry: initialGeometry,
        initialViewportState,
        renderBackend: cfg.view.renderBackend,
        qualityPreset: cfg.view.qualityPreset,
        graphicsSettings: graphicsSettingsSig(),
        width: initWidth,
        height: initHeight,
      });
      if (disposed || gen !== mountGeneration) {
        created.dispose();
        return;
      }
      unbindViewportInteractions?.();
      unbindViewportInteractions = null;
      renderer = created;

      // VIEW-02: Re-read the LATEST committed focused track geometry and viewport observer state
      // after `await factory(...)` resolves so geometry/layer/focus updates committed during async
      // renderer initialization are never overwritten by stale pre-await snapshots.
      const latestCfg = getFullConfig();
      const latestFocusedTrack = getFocusedTrack();
      const latestGeometry = latestFocusedTrack?.geometrySnapshot ?? createTrackGeometrySnapshot(latestCfg);
      const latestViewportState = buildViewportObserverState();

      // Lock State Machine B to the latest active solved TrackGeometrySnapshot + pure ViewportObserverState.
      if (typeof created.setTrackGeometry === 'function') {
        created.setTrackGeometry(latestGeometry);
      } else {
        created.applyConfig?.(latestCfg);
      }
      if (typeof created.setViewportState === 'function') {
        created.setViewportState(latestViewportState, { immediateCamera: true });
      } else {
        created.applyView?.(view());
        created.setOverlayVisibility?.(overlayVisibility());
        created.applyGraphicsSettings?.(graphicsSettingsSig());
      }

      const camCtrl = resolveCameraPresetController(created);
      const activePreset = cameraPreset();
      camCtrl?.setPreset?.(activePreset, { immediate: true });
      if (cameraProjectionManualOverride) {
        camCtrl?.setProjection?.(cameraProjection());
      } else {
        setCameraProjectionSignal(resolveSyncedCameraProjection(activePreset, camCtrl));
      }

      const liveWidth = container.clientWidth || 0;
      const liveHeight = container.clientHeight || 0;
      if (
        liveWidth > 0
        && liveHeight > 0
        && (liveWidth !== initWidth || liveHeight !== initHeight)
        && typeof created.resize === 'function'
      ) {
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        created.resize(Math.max(1, Math.floor(liveWidth)), Math.max(1, Math.floor(liveHeight)), dpr);
      }

      const backend = created.getActiveBackend();
      const tel = created.getGraphicsTelemetry();
      const adapterName = tel.adapterName || null;
      bootMilestones.backend = backend;
      bootMilestones.gpuAdapterInfo = adapterName;
      bootMilestones.deferredNoHwGpu = Boolean(
        adapterName && SOFTWARE_GPU_RE.test(adapterName),
      );
      syncBootGlobal();
      setActiveBackend(backend);
      setGraphicsTelemetry(tel);
      setPickingStats(created.getPickingStats());
      setViewportMounted(true);
      rigRenderDirty = true;
      playbackRenderDirty = false;

      if (typeof container.addEventListener === 'function') {
        unbindViewportInteractions = bindViewportInteractions(
          container,
          resolveViewportCameraController,
          {
            onInteract: () => {
              rigRenderDirty = true;
              cameraDirty = true;
            },
          },
        );
      }

      if (typeof ResizeObserver !== 'undefined') {
        viewportResizeObserver?.disconnect();
        viewportResizeObserver = new ResizeObserver((entries) => {
          const rect = entries[0]?.contentRect;
          if (!rect || !renderer) return;
          const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
          renderer.resize(Math.max(1, Math.floor(rect.width)), Math.max(1, Math.floor(rect.height)), dpr);
          rigRenderDirty = true;
          setGraphicsTelemetry(renderer.getGraphicsTelemetry());
        });
        viewportResizeObserver.observe(container);
      }
      startLoop();
    },

    unmountViewport(): void {
      mountGeneration += 1;
      stopLoop();
      lastRigRenderMs = Number.NEGATIVE_INFINITY;
      rigRenderDirty = true;
      cameraDirty = false;
      unbindViewportInteractions?.();
      unbindViewportInteractions = null;
      viewportResizeObserver?.disconnect();
      viewportResizeObserver = null;
      if (renderer) {
        renderer.dispose();
        renderer = null;
      }
      setViewportMounted(false);
      setHoveredSubsystem(null);
    },

    hoverAt(clientX: number, clientY: number): SubsystemId | null {
      if (!renderer) return null;
      const hit = renderer.hoverSubsystem(clientX, clientY);
      setHoveredSubsystem(hit);
      setPickingStats(renderer.getPickingStats());
      rigRenderDirty = true;
      return hit;
    },

    pickAt(clientX: number, clientY: number): SubsystemId | null {
      if (!renderer) return null;
      const hit = renderer.pickSubsystem(clientX, clientY);
      setSelectedSubsystem(hit);
      setPickingStats(renderer.getPickingStats());
      rigRenderDirty = true;
      if (hit) {
        setupTabs.openTab(hit);
      }
      return hit;
    },

    clearHover(): void {
      setHoveredSubsystem(null);
      rigRenderDirty = true;
    },

    setVehicleSummaryOpen(open: boolean): void {
      batch(() => {
        setVehicleSummaryOpen(open);
        if (open) setLayersPopoverOpen(false);
      });
    },

    toggleVehicleSummary(): void {
      rigViewport.setVehicleSummaryOpen(!vehicleSummaryOpen());
    },

    setLayersPopoverOpen(open: boolean): void {
      batch(() => {
        setLayersPopoverOpen(open);
        if (open) setVehicleSummaryOpen(false);
      });
    },

    toggleLayersPopover(): void {
      rigViewport.setLayersPopoverOpen(!layersPopoverOpen());
    },

    setForceLayers(patch: Partial<ForceVisualizationLayers>): void {
      const current = overlayVisibility();
      const next: RendererOverlayVisibility = {
        ...current,
        elasticLayer: patch.elasticLayer ?? current.elasticLayer,
        linkageLayer: patch.linkageLayer ?? current.linkageLayer,
      };
      pushOverlayVisibilityToRenderer(next);
    },

    setOverlayVisibility(patch: Partial<RendererOverlayVisibility>): void {
      const next: RendererOverlayVisibility = {
        ...overlayVisibility(),
        ...patch,
      };
      pushOverlayVisibilityToRenderer(next);
    },

    highlightDualForceXray(enabled = true): void {
      rigViewport.setOverlayVisibility({
        elasticLayer: enabled,
        linkageLayer: enabled,
        opaqueBody: !enabled,
      });
    },

    setCameraPreset: setCameraPresetInternal,
    setCameraProjection: setCameraProjectionInternal,

    freezeAtFlag(flag: KeypointAnchor | null): void {
      setFrozenAtFlag(flag);
      rigRenderDirty = true;
    },
  };

  // Pure State Machine B facade (`ViewportObserverController`) — zero physics side effects!
  const viewportObserver: ViewportObserverController = {
    state: buildViewportObserverState,
    overlayVisibility,
    forceLayers,
    opaqueBody: () => overlayVisibility().opaqueBody,
    cameraPreset,
    cameraProjection,
    graphics: graphicsSettingsSig,
    graphicsTelemetry,
    activeBackend,
    mounted: viewportMounted,
    hoveredSubsystem,
    selectedSubsystem,
    pickingStats,

    setOverlayVisibility: (patch) => rigViewport.setOverlayVisibility(patch),
    setForceLayers: (patch) => rigViewport.setForceLayers(patch),
    setOpaqueBody(opaque: boolean): void {
      rigViewport.setOverlayVisibility({ opaqueBody: opaque });
    },
    toggleOpaqueBody(): void {
      rigViewport.setOverlayVisibility({ opaqueBody: !overlayVisibility().opaqueBody });
    },
    highlightDualForceXray: (enabled = true) => rigViewport.highlightDualForceXray(enabled),
    setCameraPreset: setCameraPresetInternal,
    setCameraProjection: setCameraProjectionInternal,

    setViewportState(patch: Partial<ViewportObserverState>): void {
      const curOv = overlayVisibility();
      const nextOv: RendererOverlayVisibility = {
        opaqueBody: patch.opaqueBody ?? curOv.opaqueBody,
        elasticLayer: patch.elasticLayer ?? curOv.elasticLayer,
        linkageLayer: patch.linkageLayer ?? curOv.linkageLayer,
        showLabels: patch.showLabels ?? curOv.showLabels,
        showLoads: patch.showLoads ?? curOv.showLoads,
        showTireForces: patch.showTireForces ?? curOv.showTireForces,
        showCG: patch.showCG ?? curOv.showCG,
        showAeroCoP: patch.showAeroCoP ?? curOv.showAeroCoP,
        showAeroFlow: patch.showAeroFlow ?? curOv.showAeroFlow,
      };
      const curView = view();
      const nextView: ViewV3 = {
        ...curView,
        xray: !nextOv.opaqueBody,
        showLabels: nextOv.showLabels,
        showLoads: nextOv.showLoads,
        showTireForces: nextOv.showTireForces,
        showCG: nextOv.showCG,
        showAeroCoP: nextOv.showAeroCoP,
        showAeroFlow: nextOv.showAeroFlow,
        cameraMode: patch.cameraMode ?? curView.cameraMode,
        showBrakeGlow: patch.showBrakeGlow ?? curView.showBrakeGlow,
        showSparks: patch.showSparks ?? curView.showSparks,
        showTireMarks: patch.showTireMarks ?? curView.showTireMarks,
        units: patch.units ?? curView.units,
      };
      batch(() => {
        setForceLayersSignal({ elasticLayer: nextOv.elasticLayer, linkageLayer: nextOv.linkageLayer });
        setOverlayVisibilitySignal(nextOv);
        setView(nextView);
      });
      if (patch.graphics) {
        applyGraphicsPatch(patch.graphics);
      }
      if (patch.cameraPreset !== undefined && patch.cameraPreset !== null) {
        setCameraPresetInternal(patch.cameraPreset);
      }
      if (patch.cameraProjection !== undefined) {
        setCameraProjectionInternal(patch.cameraProjection);
      }
      if (patch.units !== undefined) {
        multiLane.setUnits(patch.units);
        refreshLaneDerivedSignals();
      }
      pushViewportObserverToRenderer(nextOv, nextView);
      persistRigLayers(getFullConfig(), ['view'], options.storage);
    },

    setGraphicsPreset: (tier) => graphicsSettings.setPreset(tier),
    updateGraphicsSettings: (patch) => graphicsSettings.updateSettings(patch),
    resetGraphicsDefaults: () => graphicsSettings.resetDefaults(),
    setRenderBackend: (backend) => graphicsSettings.setRenderBackend(backend),
    setUnits(units: LoadUnit): void {
      oscilloscopeStack.setUnits(units);
    },
  };

  // =========================================================================
  // 3. OscilloscopeStackController (M3 EpisodeBundle + Multi-Track + G-G + Friction)
  // =========================================================================

  let frictionRenderer: FrictionCirclesRenderer | null = null;
  let ggRenderer: GgDiagramRenderer | null = null;
  const laneResizeObservers = new Map<string, ResizeObserver>();
  let frictionResizeObserver: ResizeObserver | null = null;
  let ggResizeObserver: ResizeObserver | null = null;
  let lastLiveDerivedRefreshMs = Number.NEGATIVE_INFINITY;
  let liveDerivedRefreshPending = false;

  const multiLane = new MultiLaneOscilloscope({
    capacity: OSCILLOSCOPE_CAPACITY,
    ...(options.initialLanes ? { initialLanes: options.initialLanes } : {}),
    units: view().units,
    onViewportChange: (vp) => {
      setSharedViewportSignal(vp);
      refreshLaneDerivedSignals();
    },
    onCursorChange: (idx, timeSec, source) => {
      batch(() => {
        setOscCursorIndex(idx);
        setOscCursorTimeSec(timeSec);
      });
      if (syncingCursorFromTransport) return;
      if (source === 'clear') {
        setFrozenAtFlag(null);
        return;
      }
      if ((source === 'pointer' || source === 'drag' || source === 'keyboard') && idx !== null) {
        const b = episodeBundle();
        if (b) {
          const sampleHz = b.sampleHz || 100;
          if (playState() === 'playing') {
            transport.pause();
          }
          transport.seekTime(idx / sampleHz, true);
        }
      }
    },
    onMultiTrackCursorReadout: (readout) => {
      setMultiTrackReadoutSig(readout);
      if (frictionRenderer) {
        setFrictionStateSig(frictionRenderer.getStateSnapshot());
      } else if (readout) {
        setFrictionStateSig(buildFrictionSnapshotFromCorners(readout.frictionCorners, readout.simTimeSec));
      } else {
        setFrictionStateSig(null);
      }
      if (ggRenderer) {
        setGgSnapshot(ggRenderer.getSnapshot());
      }
    },
    onJumpToFrame: (_sampleIndex, _simTimeSec, anchor) => {
      if (!inJumpToAnchor) {
        void jumpToFlag(anchor);
      }
    },
  });

  const [lanesSignal, setLanesSignal] = createSignal<readonly OscilloscopeLaneSpec[]>(
    multiLane.getLaneConfigs(),
  );
  const [laneSnapshots, setLaneSnapshots] = createSignal<readonly OscilloscopeLaneSnapshot[]>(
    multiLane.getLaneSnapshots(),
  );
  const [sharedViewportSignal, setSharedViewportSignal] = createSignal<TimeViewportState>(
    multiLane.getSharedViewport(),
  );
  const [oscCursorIndex, setOscCursorIndex] = createSignal<number | null>(null);
  const [oscCursorTimeSec, setOscCursorTimeSec] = createSignal<number | null>(null);
  const [caliperRangeSig, setCaliperRangeSig] = createSignal<CaliperRange | null>(null);
  const [caliperStatsByLane, setCaliperStatsByLane] = createSignal<Readonly<Record<string, CaliperIntervalStats | null>>>({});
  const [alignToTriggerSig, setAlignToTriggerSig] = createSignal<boolean>(false);
  const [deltaModeSig, setDeltaModeSig] = createSignal<DeltaModeConfig>(multiLane.getDeltaModeConfig());
  const [keypointsSig, setKeypointsSig] = createSignal<readonly KeypointAnchor[]>([]);
  const [departureDiagnosisSig, setDepartureDiagnosisSig] = createSignal<DepartureDiagnosisV1>(
    DEFAULT_DEPARTURE_DIAGNOSIS,
  );
  const [bottomWidgetMode, setBottomWidgetMode] = createSignal<OscilloscopeBottomWidgetMode>('frictionCircles');
  const [ggSnapshot, setGgSnapshot] = createSignal<GgDiagramSnapshot | null>(null);

  const oscSourceMode = (): 'live' | 'file' | 'compare' => {
    if (sourceKind() === 'imported-file') return 'file';
    if (compareActive() && compareResults().length > 0) return 'compare';
    return 'live';
  };

  function getPrimaryDisplaySeries(): OscilloscopeSeries | null {
    const epTracks = multiLane.getEpisodeTracks();
    if (epTracks.length > 0) {
      const focused = epTracks.find((t) => t.isFocused) ?? epTracks[0];
      return focused?.series ?? null;
    }
    if (oscSourceMode() === 'compare') {
      const fId = focusTrackIdSig();
      const tracks = compareResults();
      const focused = (fId ? tracks.find((t) => t.presetId === fId) : null) ?? tracks[0];
      return focused?.series ?? null;
    }
    return syntheticFallbackSeries;
  }

  function refreshLaneDerivedSignals(liveNowMs?: number): void {
    if (liveNowMs !== undefined) {
      lastLiveDerivedRefreshMs = liveNowMs;
    }
    liveDerivedRefreshPending = false;
    const snapshots = multiLane.getLaneSnapshots();
    const primarySeries = getPrimaryDisplaySeries();
    const range = multiLane.getCaliperRange();
    const aligned = alignToTriggerSig();
    const u = view().units;

    const statsMap: Record<string, CaliperIntervalStats | null> = {};
    if (range && primarySeries && primarySeries.count > 0) {
      for (const lane of multiLane.getLaneConfigs()) {
        statsMap[lane.id] = computeCaliperIntervalStats(primarySeries, lane.channelGroup, range.t1, range.t2, {
          units: u,
          aligned,
        });
      }
    }

    const anchorPool: KeypointAnchor[] = [];
    for (const snap of snapshots) {
      for (const a of snap.annotations.anchors) {
        anchorPool.push(a);
      }
    }
    anchorPool.sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.sampleIndex - b.sampleIndex));
    const deduped: KeypointAnchor[] = [];
    const seenKeys = new Set<string>();
    for (const anchor of anchorPool) {
      const key = `${anchor.kind}:${anchor.sampleIndex}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      deduped.push(anchor);
      if (deduped.length >= MAX_KEYPOINT_ANCHORS) break;
    }

    const focusedTrack = getFocusedTrack();
    const curStatus = episodeStatus();
    const departure = resolveTrackDepartureDiagnosis({
      status: curStatus,
      focusedTrack,
      primarySeries,
    });
    const reconciledKeypoints =
      curStatus !== 'solving' && focusedTrack?.summary
        ? reconcileDepartureKeypoints(deduped, departure, primarySeries, aligned)
        : deduped;
    const prevDeparture = departureDiagnosisSig();
    const departureChanged = departureDiagnosisKey(departure) !== departureDiagnosisKey(prevDeparture);

    const nextLanes = multiLane.getLaneConfigs();
    const prevLanes = lanesSignal();
    const lanesChanged =
      nextLanes.length !== prevLanes.length
      || nextLanes.some(
        (l, idx) =>
          l.id !== prevLanes[idx]?.id
          || l.channelGroup !== prevLanes[idx]?.channelGroup
          || l.heightWeight !== prevLanes[idx]?.heightWeight,
      );

    const nextViewport = multiLane.getSharedViewport();
    const prevViewport = sharedViewportSignal();
    const viewportChanged =
      Math.abs(nextViewport.viewStartSec - prevViewport.viewStartSec) > 1e-6
      || Math.abs(nextViewport.viewWindowSec - prevViewport.viewWindowSec) > 1e-6
      || nextViewport.autoFollow !== prevViewport.autoFollow;

    const prevCaliper = caliperRangeSig();
    const caliperChanged =
      (range === null) !== (prevCaliper === null)
      || (range !== null && prevCaliper !== null && (
        Math.abs(range.t1 - prevCaliper.t1) > 1e-6 || Math.abs(range.t2 - prevCaliper.t2) > 1e-6
      ));

    const readout = multiLane.getMultiTrackCursorReadout();

    batch(() => {
      if (lanesChanged) setLanesSignal(nextLanes);
      if (viewportChanged) setSharedViewportSignal(nextViewport);
      if (caliperChanged) setCaliperRangeSig(range);
      setLaneSnapshots(snapshots);
      setCaliperStatsByLane(statsMap);
      setKeypointsSig(reconciledKeypoints);
      if (departureChanged) setDepartureDiagnosisSig(departure);
      setMultiTrackReadoutSig(readout);
      if (frictionRenderer) {
        setFrictionStateSig(frictionRenderer.getStateSnapshot());
      } else if (readout) {
        setFrictionStateSig(buildFrictionSnapshotFromCorners(readout.frictionCorners, readout.simTimeSec));
      }
      if (ggRenderer) {
        setGgSnapshot(ggRenderer.getSnapshot());
      }
    });
  }

  function syncMultiLaneDerivedThrottled(nowMs: number): void {
    if (
      !Number.isFinite(lastLiveDerivedRefreshMs)
      || nowMs < lastLiveDerivedRefreshMs
      || nowMs - lastLiveDerivedRefreshMs >= LIVE_DERIVED_REFRESH_INTERVAL_MS
    ) {
      refreshLaneDerivedSignals(nowMs);
    } else {
      liveDerivedRefreshPending = true;
    }
  }

  function syncOscilloscopeCursorFromTransport(sampleIdx: number, pinned: boolean): void {
    syncingCursorFromTransport = true;
    try {
      multiLane.setCursorSample(sampleIdx, { pinned, source: 'programmatic' });
    } finally {
      syncingCursorFromTransport = false;
    }
  }

  function buildPresetComparisonTracksFromBundle(bundle: EpisodeBundleV1): PresetComparisonTrack[] {
    const epTracks = multiLane.getEpisodeTracks();
    const seriesById = new Map(epTracks.map((t) => [t.id, t.series]));
    return bundle.tracks.map((track, idx) => {
      const palette = PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!;
      const series =
        seriesById.get(track.id)
        ?? OscilloscopeSeries.fromFlatWords(track.telemetryF64, track.sampleCount, {
          totalSampleCount: track.sampleCount,
          sampleHz: bundle.sampleHz,
          totalDurationS: track.totalDurationS,
          activeDurationS: track.activeDurationS,
        });
      return {
        presetId: track.id,
        label: track.label,
        color: palette.color,
        lineStyle: palette.lineStyle,
        sampleCount: track.sampleCount,
        durationS: track.totalDurationS,
        truncatedByStop: track.truncatedByStop,
        totalDistanceM: track.truncatedDistanceM ?? track.summary?.brakeDistM ?? 0,
        summary: track.summary,
        seriesSummary: computeSeriesSummary(series),
        departure: resolveTrackDepartureDiagnosis({
          status: 'ready',
          focusedTrack: track,
          primarySeries: series,
        }),
        series,
      };
    });
  }

  // =========================================================================
  // State Machine A: Commit, Streaming Progress, Scheduler, Cancel, File Modes
  // =========================================================================

  /**
   * STATE-01: Atomically restores `multiLane` tracks, focus, solved/total counts,
   * baseline A, 3D geometry, and cursor back to the committed `episodeBundle()`
   * (or clears progressive preview buffers when no bundle has been committed yet).
   */
  function restoreCommittedEpisodeToOscilloscope(): void {
    const committed = episodeBundle();
    progressivePreviewActive = false;

    if (committed && committed.tracks.length > 0) {
      const focused = getFocusedTrack(committed);
      const resolvedFocusId = focused?.id ?? committed.tracks[0]?.id ?? null;
      const sampleCount = focused?.sampleCount ?? 0;
      const restoredCursorIdx = sampleCount > 0
        ? clamp(cursorSampleIndex(), 0, sampleCount - 1)
        : 0;
      const singleBaselineA = committed.tracks.length <= 1
        ? (baselineASig()?.series ?? null)
        : null;

      batch(() => {
        setEpisodeEpochSig(committed.episodeEpoch);
        setEpisodeMode(committed.mode);
        setEpisodeProgress(1);
        setSolvedSampleCount(sampleCount);
        setTotalSampleCount(sampleCount);
        setFocusTrackIdSig(resolvedFocusId);
        setDurationS(focused?.totalDurationS ?? 0);
        setActiveDurationS(focused?.activeDurationS ?? 0);
        setTruncatedByStop(Boolean(focused?.truncatedByStop));
        setTruncatedDistanceM(focused?.truncatedDistanceM ?? null);
      });

      syncingCursorFromTransport = true;
      try {
        multiLane.setEpisodeBundle(committed, {
          focusTrackId: resolvedFocusId,
          baselineA: singleBaselineA,
          preserveCursor: false,
        });
        if (focused && focused.sampleCount > 0) {
          multiLane.setCursorSample(restoredCursorIdx, {
            pinned: playState() === 'paused',
            source: 'programmatic',
          });
        }
      } finally {
        syncingCursorFromTransport = false;
      }

      applyTrackGeometryToRenderer(focused?.geometrySnapshot ?? null);
      evaluateCurrentEpisodeFrame(playState() === 'paused');
      rigRenderDirty = true;
    } else {
      batch(() => {
        setEpisodeProgress(0);
        setSolvedSampleCount(0);
        setTotalSampleCount(0);
        setFocusTrackIdSig(null);
        setDurationS(0);
        setActiveDurationS(0);
        setTruncatedByStop(false);
        setTruncatedDistanceM(null);
      });

      syncingCursorFromTransport = true;
      try {
        multiLane.setEpisodeTracks([], {
          focusTrackId: null,
          baselineA: baselineASig()?.series ?? null,
          preserveCursor: false,
        });
        multiLane.setCursorSample(null, { pinned: false, source: 'programmatic' });
      } finally {
        syncingCursorFromTransport = false;
      }
    }

    multiLane.renderAll();
    frictionRenderer?.render();
    ggRenderer?.render();
    refreshLaneDerivedSignals();
  }

  function commitSolvedBundle(
    bundle: EpisodeBundleV1,
    commitOpts: {
      readonly fingerprint: string | null;
      readonly trackSpecs?: readonly EpisodeTrackSpec[];
      readonly solvedCondition?: ConditionV3;
      readonly solvedProgram?: ExcitationProgramV1 | null;
      readonly solvedInput?: InputV3 | null;
      readonly resetCursor: boolean;
      readonly autoPlay?: boolean;
      readonly preferredFocusTrackId?: string | null;
      readonly alignToTrigger?: boolean;
      readonly resetViewport?: boolean;
    },
  ): void {
    progressivePreviewActive = false;
    const prevPlayState = playState();
    const prevCursorT = cursorTimeS();
    const tracks = bundle.tracks;

    if (commitOpts.trackSpecs) {
      lastSolvedTracksMeta = new Map(commitOpts.trackSpecs.map((t) => [t.id, t]));
    }
    if (commitOpts.solvedCondition) {
      lastSolvedCondition = { ...commitOpts.solvedCondition, venue: 'rig' };
    }
    if (commitOpts.solvedProgram !== undefined) {
      lastSolvedProgram = commitOpts.solvedProgram ? cloneExcitationProgram(commitOpts.solvedProgram) : null;
    }
    if (commitOpts.solvedInput !== undefined) {
      lastSolvedInput = commitOpts.solvedInput ? { ...commitOpts.solvedInput } : null;
    } else if (commitOpts.solvedProgram !== undefined) {
      lastSolvedInput = commitOpts.solvedProgram
        ? { ...RIG_DEFAULTS.input, excitation: null, program: cloneExcitationProgram(commitOpts.solvedProgram) }
        : null;
    }
    if (commitOpts.fingerprint !== null) {
      lastSolvedFingerprint = commitOpts.fingerprint;
    }

    // IO-03: Attach complete immutable `{ spec, setup, condition, input }` onto each track's
    // `TrackGeometrySnapshot.configSnapshot` on normal solve commit so poster export and
    // downstream snapshots read strictly from the solved focused track, never uncommitted drafts.
    if (bundle.sourceKind === 'live-experiment') {
      const committedCondition: ConditionV3 = commitOpts.solvedCondition
        ? { ...commitOpts.solvedCondition, venue: 'rig' }
        : { ...lastSolvedCondition, venue: 'rig' };
      const committedInput: InputV3 | null =
        lastSolvedInput !== null
          ? { ...lastSolvedInput }
          : lastSolvedProgram !== null
            ? { ...RIG_DEFAULTS.input, excitation: null, program: cloneExcitationProgram(lastSolvedProgram) }
            : null;
      for (const track of tracks) {
        if (!track.geometrySnapshot.configSnapshot) {
          const trackSpec =
            commitOpts.trackSpecs?.find((ts) => ts.id === track.id)
            ?? lastSolvedTracksMeta.get(track.id);
          if (trackSpec) {
            track.geometrySnapshot = {
              ...track.geometrySnapshot,
              configSnapshot: {
                spec: { ...trackSpec.spec },
                setup: { ...trackSpec.setup },
                condition: { ...committedCondition },
                ...(committedInput !== null ? { input: { ...committedInput } } : {}),
              },
            };
          }
        }
      }
    }

    const preferredFocus = commitOpts.preferredFocusTrackId ?? focusTrackIdSig();
    const focusedTrack =
      (preferredFocus ? tracks.find((t) => t.id === preferredFocus) : null)
      ?? tracks[0]
      ?? null;
    const resolvedFocusId = focusedTrack?.id ?? null;

    const anyDiverged = tracks.some((t) => t.divergedAtSample !== null);
    const firstDivergedTrack = tracks.find((t) => t.divergedAtSample !== null) ?? null;
    const nextFailureReason = focusedTrack?.failureReason ?? firstDivergedTrack?.failureReason ?? null;

    const currentFp = bundle.sourceKind === 'live-experiment' ? computeCurrentFingerprint() : null;
    const stillDirty =
      bundle.sourceKind === 'live-experiment'
      && lastSolvedFingerprint !== null
      && currentFp !== null
      && currentFp !== lastSolvedFingerprint;

    const nextStatus: EpisodeStatus = stillDirty
      ? 'dirty'
      : anyDiverged
        ? 'partial_diverged'
        : 'ready';

    const cursorRes = resolvePostSolveCursor({
      mode: bundle.mode,
      sampleCount: focusedTrack?.sampleCount ?? 0,
      sampleHz: bundle.sampleHz,
      totalDurationS: focusedTrack?.totalDurationS ?? 0,
      prevPlayState,
      prevCursorTimeS: prevCursorT,
      loop: loopSig(),
      resetCursor: commitOpts.resetCursor,
      autoPlay: Boolean(commitOpts.autoPlay),
    });

    const totalSamplesAll = tracks.reduce((acc, t) => acc + t.sampleCount, 0);

    batch(() => {
      setEpisodeBundle(bundle);
      setSourceKind(bundle.sourceKind);
      setEpisodeMode(bundle.mode);
      setEpisodeStatus(nextStatus);
      setEpisodeProgress(1);
      setSolvedSampleCount(focusedTrack?.sampleCount ?? totalSamplesAll);
      setTotalSampleCount(focusedTrack?.sampleCount ?? totalSamplesAll);
      setEpisodeEpochSig(bundle.episodeEpoch);
      setFailureReason(nextFailureReason);
      setTruncatedByStop(Boolean(focusedTrack?.truncatedByStop));
      setTruncatedDistanceM(focusedTrack?.truncatedDistanceM ?? null);
      setIsDirtySig(stillDirty);
      setFocusTrackIdSig(resolvedFocusId);
      setDurationS(focusedTrack?.totalDurationS ?? 0);
      setActiveDurationS(focusedTrack?.activeDurationS ?? 0);
      setCursorTimeS(cursorRes.cursorTimeS);
      setCursorSampleIndex(cursorRes.cursorSampleIndex);
      setPlayState(cursorRes.playState);
      if (focusedTrack?.staticFeatures) {
        setStaticFeatures(focusedTrack.staticFeatures);
      }
    });

    // Clear synthetic fallback when a real EpisodeBundle commits.
    syntheticFallbackSeries = null;

    // Load zero-copy bundle into M3 MultiLaneOscilloscope (handles viewport & caliper clamping).
    const singleBaselineA = bundle.tracks.length <= 1 ? (baselineASig()?.series ?? null) : null;
    syncingCursorFromTransport = true;
    try {
      multiLane.setEpisodeBundle(bundle, {
        focusTrackId: resolvedFocusId,
        baselineA: singleBaselineA,
        preserveCursor: !commitOpts.resetCursor,
        ...(commitOpts.resetViewport !== undefined ? { resetViewport: commitOpts.resetViewport } : {}),
        ...(commitOpts.alignToTrigger !== undefined
          ? { alignToExcitationTrigger: commitOpts.alignToTrigger }
          : {}),
      });
      if (focusedTrack && focusedTrack.sampleCount > 0) {
        multiLane.setCursorSample(cursorRes.cursorSampleIndex, { pinned: true, source: 'programmatic' });
      }
    } finally {
      syncingCursorFromTransport = false;
    }

    // Reconcile or clear stale frozenAtFlag after duration shrink / truncation / mode change.
    const existingFlag = frozenAtFlag();
    if (existingFlag) {
      const maxDur = focusedTrack?.totalDurationS ?? 0;
      if (bundle.mode === 'steady_trim' || !focusedTrack || existingFlag.simTimeSec > maxDur + 1e-6) {
        setFrozenAtFlag(null);
      } else {
        const reconciled = multiLane.normalizeAnchor(existingFlag, { dropOutOfBounds: true });
        setFrozenAtFlag(reconciled);
      }
    }

    // Update compareResults if in multi-track compare mode.
    if (compareActive() && bundle.tracks.length >= 2 && bundle.sourceKind === 'live-experiment') {
      setCompareResults(buildPresetComparisonTracksFromBundle(bundle));
    } else if (!compareActive()) {
      setCompareResults([]);
    }

    // Lock State Machine B 3D geometry to the solved focused track snapshot & evaluate frame!
    applyTrackGeometryToRenderer(focusedTrack?.geometrySnapshot ?? null);
    pendingSeekDiscontinuity = true;
    accumulatedSimAdvanceS = 0;
    evaluateCurrentEpisodeFrame(cursorRes.playState === 'paused');
    rigRenderDirty = true;

    multiLane.renderAll();
    frictionRenderer?.render();
    ggRenderer?.render();
    refreshLaneDerivedSignals();
  }

  async function triggerEpisodeSolve(solveOpts: {
    readonly resetCursor: boolean;
    readonly autoPlay?: boolean;
    readonly tracksOverride?: readonly EpisodeTrackSpec[];
    readonly preferredFocusTrackId?: string | null;
    readonly alignToTrigger?: boolean;
    readonly resetViewport?: boolean;
  }): Promise<EpisodeBundleV1 | null> {
    if (disposed) return null;
    cancelPendingSolveTimers();

    const tracksSpec = solveOpts.tracksOverride
      ? [...solveOpts.tracksOverride]
      : buildCurrentEpisodeTracks();
    const curCondition: ConditionV3 = { ...condition(), venue: 'rig' };
    const {
      effectiveProgram,
      effectiveInput,
      isDynamic,
      durationS: effectiveDurationS,
    } = resolveActiveSolveExcitation();
    const solveStepHz = activeEpisodeStepHz;
    const solveSeed = activeEpisodeSeed;
    const fingerprint = computeCurrentFingerprint(tracksSpec);

    const prevEpoch = inFlightSolveEpoch;
    const myEpoch = ++episodeEpochCounter;
    activeSolveEpoch = myEpoch;
    inFlightSolveEpoch = myEpoch;

    if (prevEpoch !== null && prevEpoch !== myEpoch) {
      void episodeSolverHost.cancel(prevEpoch).catch(() => undefined);
    }
    if (progressivePreviewActive) {
      // Clear superseded progressive preview before launching the new epoch.
      restoreCommittedEpisodeToOscilloscope();
    }

    batch(() => {
      setEpisodeEpochSig(myEpoch);
      setEpisodeMode(isDynamic ? 'dynamic' : 'steady_trim');
      setEpisodeStatus('solving');
      setEpisodeProgress(0);
      setSolvedSampleCount(0);
      setFailureReason(null);
      setIsDirtySig(false);
    });

    const request: EpisodeSolveRequest = {
      episodeEpoch: myEpoch,
      tracks: tracksSpec,
      condition: curCondition,
      program: effectiveProgram,
      input: effectiveInput,
      durationS: effectiveDurationS,
      stepHz: solveStepHz,
      seed: solveSeed,
      chunkSamples: 64,
    };

    // Progressive streaming buffers for dynamic multi-chunk Web Worker solves
    const progressiveBuffers = new Map<string, ProgressiveTrackBuffer>();
    let progressiveInitialized = false;

    const handleProgressChunk = (chunk: EpisodeProgressChunk): void => {
      if (disposed || chunk.episodeEpoch !== activeSolveEpoch) return;

      const trackSpec = tracksSpec[chunk.trackIndex] ?? tracksSpec.find((t) => t.id === chunk.trackId);
      const trackId = chunk.trackId;
      const trackLabel = trackSpec?.label ?? trackId;
      const totalForTrack = Math.max(chunk.totalSampleCount, chunk.solvedSampleCount, 1);

      let buf = progressiveBuffers.get(trackId);
      if (!buf) {
        buf = {
          id: trackId,
          label: trackLabel,
          telemetryF64: new Float64Array(totalForTrack * TELEMETRY_SAMPLE_V6_WORD_COUNT),
          framesF64: new Float64Array(totalForTrack * FRAME_PAIR_WORD_COUNT),
          solvedSampleCount: 0,
          totalSampleCount: totalForTrack,
        };
        progressiveBuffers.set(trackId, buf);
      } else if (totalForTrack > buf.totalSampleCount) {
        const nextTel = new Float64Array(totalForTrack * TELEMETRY_SAMPLE_V6_WORD_COUNT);
        nextTel.set(buf.telemetryF64);
        buf.telemetryF64 = nextTel;
        const nextFrames = new Float64Array(totalForTrack * FRAME_PAIR_WORD_COUNT);
        nextFrames.set(buf.framesF64);
        buf.framesF64 = nextFrames;
        buf.totalSampleCount = totalForTrack;
      }

      if (chunk.telemetryBuffer) {
        const src = new Float64Array(chunk.telemetryBuffer);
        const dstOffset = chunk.startSampleIndex * TELEMETRY_SAMPLE_V6_WORD_COUNT;
        if (dstOffset + src.length <= buf.telemetryF64.length) {
          buf.telemetryF64.set(src, dstOffset);
        }
      }
      if (chunk.framesBuffer) {
        const src = new Float64Array(chunk.framesBuffer);
        const dstOffset = chunk.startSampleIndex * FRAME_PAIR_WORD_COUNT;
        if (dstOffset + src.length <= buf.framesF64.length) {
          buf.framesF64.set(src, dstOffset);
        }
      }
      buf.solvedSampleCount = Math.max(buf.solvedSampleCount, chunk.solvedSampleCount);
      buf.totalSampleCount = Math.max(buf.totalSampleCount, chunk.totalSampleCount);

      batch(() => {
        setEpisodeProgress(clamp(chunk.progress, 0, 1));
        setSolvedSampleCount(chunk.solvedSampleCount);
        setTotalSampleCount(chunk.totalSampleCount);
      });

      if (!progressiveInitialized) {
        progressiveInitialized = true;
        progressivePreviewActive = true;
        const inputs: EpisodeOscilloscopeTrackInput[] = tracksSpec.map((ts) => {
          const pb = progressiveBuffers.get(ts.id);
          return {
            id: ts.id,
            label: ts.label,
            telemetryF64: pb?.telemetryF64 ?? new Float64Array(0),
            solvedSampleCount: pb?.solvedSampleCount ?? 0,
            totalSampleCount: pb?.totalSampleCount ?? chunk.totalSampleCount,
            sampleHz: 100,
          };
        });
        const singleBaselineA = tracksSpec.length <= 1 ? (baselineASig()?.series ?? null) : null;
        multiLane.setEpisodeTracks(inputs, {
          focusTrackId: solveOpts.preferredFocusTrackId ?? focusTrackIdSig() ?? tracksSpec[0]?.id ?? null,
          baselineA: singleBaselineA,
          preserveCursor: !solveOpts.resetCursor,
        });
      } else {
        multiLane.updateEpisodeTrackProgress(trackId, {
          telemetryF64: buf.telemetryF64,
          solvedSampleCount: buf.solvedSampleCount,
          totalSampleCount: buf.totalSampleCount,
        });
      }

      multiLane.renderAll();
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      syncMultiLaneDerivedThrottled(now);
    };

    let solvePromise: Promise<EpisodeBundleV1 | null> | null = null;
    solvePromise = (async (): Promise<EpisodeBundleV1 | null> => {
      try {
        const result = await episodeSolverHost.solve(request, {
          onProgress: handleProgressChunk,
        });
        if (disposed || myEpoch !== activeSolveEpoch) {
          return null;
        }
        if (inFlightSolveEpoch === myEpoch) {
          inFlightSolveEpoch = null;
        }
        if (result.cancelled) {
          const curDirty = lastSolvedFingerprint !== null && computeCurrentFingerprint() !== lastSolvedFingerprint;
          const prevBundle = episodeBundle();
          const prevFocused = getFocusedTrack(prevBundle);
          const prevDiverged = prevBundle?.tracks.some((t) => t.divergedAtSample !== null) ?? false;
          batch(() => {
            setIsDirtySig(curDirty);
            setFailureReason(prevFocused?.failureReason ?? null);
            setEpisodeStatus(curDirty ? 'dirty' : (prevDiverged ? 'partial_diverged' : 'ready'));
          });
          restoreCommittedEpisodeToOscilloscope();
          return null;
        }
        commitSolvedBundle(result.bundle, {
          fingerprint,
          trackSpecs: tracksSpec,
          solvedCondition: curCondition,
          solvedProgram: effectiveProgram,
          solvedInput: effectiveInput,
          resetCursor: solveOpts.resetCursor,
          autoPlay: Boolean(solveOpts.autoPlay),
          preferredFocusTrackId: solveOpts.preferredFocusTrackId ?? null,
          ...(solveOpts.alignToTrigger !== undefined ? { alignToTrigger: solveOpts.alignToTrigger } : {}),
          ...(solveOpts.resetViewport !== undefined ? { resetViewport: solveOpts.resetViewport } : {}),
        });
        return result.bundle;
      } catch (error) {
        if (disposed || myEpoch !== activeSolveEpoch) {
          return null;
        }
        if (inFlightSolveEpoch === myEpoch) {
          inFlightSolveEpoch = null;
        }
        const msg = error instanceof Error
          ? error.message
          : (typeof error === 'object' && error !== null && 'message' in error && typeof (error as { message?: unknown }).message === 'string')
            ? (error as { message: string }).message
            : String(error);
        const curDirty = lastSolvedFingerprint !== null && computeCurrentFingerprint() !== lastSolvedFingerprint;
        batch(() => {
          setIsDirtySig(curDirty);
          setEpisodeStatus('error');
          setFailureReason(msg);
        });
        restoreCommittedEpisodeToOscilloscope();
        showToast(`物理周期求解失败：${msg}`);
        throw error;
      } finally {
        if (inFlightSolvePromise === solvePromise) {
          inFlightSolvePromise = null;
        }
      }
    })();

    inFlightSolvePromise = solvePromise;
    return solvePromise;
  }

  function solveEpisodeNow(opts?: {
    readonly resetCursor?: boolean;
    readonly autoPlay?: boolean;
  }): Promise<EpisodeBundleV1 | null> {
    if (sourceKind() === 'imported-file') {
      return Promise.resolve(episodeBundle());
    }
    return triggerEpisodeSolve({
      resetCursor: Boolean(opts?.resetCursor),
      autoPlay: Boolean(opts?.autoPlay),
    });
  }

  function notifyExperimentInputsChanged(opts: {
    readonly immediate?: boolean;
    readonly resetCursor?: boolean;
    readonly autoPlay?: boolean;
    readonly force?: boolean;
  } = {}): void {
    if (disposed) return;
    // In read-only imported-file mode, left-pane draft edits do NOT silently overwrite
    // the imported replay bundle; user explicitly chooses cloneImportedToEditable() or exitImportedFile().
    if (sourceKind() === 'imported-file') {
      return;
    }

    const curFp = computeCurrentFingerprint();
    const { isDynamic } = resolveActiveSolveExcitation();

    if (!opts.force && lastSolvedFingerprint !== null && curFp === lastSolvedFingerprint && inFlightSolveEpoch === null) {
      batch(() => {
        setIsDirtySig(false);
        setEpisodeMode(isDynamic ? 'dynamic' : 'steady_trim');
        if (episodeStatus() === 'dirty') {
          const prevDiverged = episodeBundle()?.tracks.some((t) => t.divergedAtSample !== null) ?? false;
          setEpisodeStatus(prevDiverged ? 'partial_diverged' : 'ready');
        }
      });
      return;
    }

    if (!canAutoRunEpisodeSolver) {
      batch(() => {
        setEpisodeMode(isDynamic ? 'dynamic' : 'steady_trim');
        setIsDirtySig(lastSolvedFingerprint !== null && curFp !== lastSolvedFingerprint);
      });
      return;
    }

    // Manual mode (`autoSolve === false`): mark dirty without launching a solve until solveNow().
    if (!autoSolveSig() && !opts.immediate) {
      cancelPendingSolveTimers();
      batch(() => {
        setIsDirtySig(true);
        if (episodeStatus() !== 'solving') {
          setEpisodeStatus('dirty');
        }
      });
      return;
    }

    if (opts.immediate) {
      cancelPendingSolveTimers();
      void triggerEpisodeSolve({
        resetCursor: Boolean(opts.resetCursor),
        autoPlay: Boolean(opts.autoPlay),
      }).catch(() => undefined);
      return;
    }

    setIsDirtySig(true);

    if (!isDynamic) {
      // SteadyTrim (`N = 1, T = 0`): RAF-throttled immediate re-solve (< 1ms).
      if (dynamicDebounceTimer !== null) {
        clearTimeout(dynamicDebounceTimer);
        dynamicDebounceTimer = null;
      }
      pendingResetCursor = pendingResetCursor || Boolean(opts.resetCursor);
      if (steadyTrimRafPending) return;
      steadyTrimRafPending = true;
      const myRafGen = ++steadyTrimRafGen;
      const runSteady = () => {
        if (myRafGen !== steadyTrimRafGen) return;
        steadyTrimRafId = 0;
        steadyTrimRafPending = false;
        const rc = pendingResetCursor;
        pendingResetCursor = false;
        if (!disposed && autoSolveSig() === true && sourceKind() === 'live-experiment') {
          void triggerEpisodeSolve({ resetCursor: rc, autoPlay: false }).catch(() => undefined);
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        steadyTrimRafId = requestAnimationFrame(runSteady);
      } else {
        queueMicrotask(runSteady);
      }
      return;
    }

    // DynamicEpisode (`autoSolve = true`): 150ms trailing debounce with monotonic epoch preemption.
    steadyTrimRafGen += 1;
    if (steadyTrimRafId !== 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(steadyTrimRafId);
      steadyTrimRafId = 0;
    }
    steadyTrimRafPending = false;
    if (dynamicDebounceTimer !== null) {
      clearTimeout(dynamicDebounceTimer);
      dynamicDebounceTimer = null;
    }
    pendingResetCursor = pendingResetCursor || Boolean(opts.resetCursor);
    dynamicDebounceTimer = setTimeout(() => {
      dynamicDebounceTimer = null;
      const rc = pendingResetCursor;
      pendingResetCursor = false;
      if (!disposed && autoSolveSig() === true && sourceKind() === 'live-experiment') {
        void triggerEpisodeSolve({ resetCursor: rc, autoPlay: false }).catch(() => undefined);
      }
    }, dynamicDebounceMs);
  }

  async function cancelEpisodeSolve(): Promise<void> {
    cancelPendingSolveTimers();
    const targetEpoch = inFlightSolveEpoch;
    const cancelEpoch = ++episodeEpochCounter;
    activeSolveEpoch = cancelEpoch;
    inFlightSolveEpoch = null;
    if (targetEpoch !== null) {
      await episodeSolverHost.cancel(targetEpoch).catch(() => undefined);
    }
    if (disposed || activeSolveEpoch !== cancelEpoch) {
      return;
    }
    const curDirty =
      sourceKind() === 'live-experiment'
      && lastSolvedFingerprint !== null
      && computeCurrentFingerprint() !== lastSolvedFingerprint;
    const prevBundle = episodeBundle();
    const prevFocused = getFocusedTrack(prevBundle);
    const prevDiverged = prevBundle?.tracks.some((t) => t.divergedAtSample !== null) ?? false;
    batch(() => {
      setIsDirtySig(curDirty);
      setFailureReason(prevFocused?.failureReason ?? null);
      setEpisodeStatus(curDirty ? 'dirty' : (prevDiverged ? 'partial_diverged' : 'ready'));
    });
    restoreCommittedEpisodeToOscilloscope();
  }

  async function cloneImportedToEditable(): Promise<EpisodeBundleV1 | null> {
    const b = episodeBundle();
    const track = getFocusedTrack(b);
    if (!b || !track || sourceKind() !== 'imported-file') {
      return episodeBundle();
    }
    const snap = track.geometrySnapshot.configSnapshot;
    const nextSpec: SpecV3 = snap ? { ...snap.spec } : { ...track.geometrySnapshot.spec };
    const nextSetup: SetupV3 = snap
      ? { ...snap.setup }
      : {
          ...setup(),
          fuelMass: track.geometrySnapshot.setup.fuelMass,
          frontWeightPct: track.geometrySnapshot.setup.frontWeightPct,
          cgHeight: track.geometrySnapshot.setup.cgHeight,
          cgLateral: track.geometrySnapshot.setup.cgLateral,
          arbFront: track.geometrySnapshot.setup.arbFront,
          arbRear: track.geometrySnapshot.setup.arbRear,
          tireCompound: track.geometrySnapshot.setup.tireCompound,
        };
    const nextCondition: ConditionV3 = snap
      ? { ...snap.condition, venue: 'rig' }
      : {
          ...condition(),
          venue: 'rig',
          slope: track.geometrySnapshot.slope,
          bank: track.geometrySnapshot.bank,
        };

    // SIM-03: Preserve either ExcitationProgramV1 or legacy InputV3.excitation cleanly.
    let nextProgram: ExcitationProgramV1;
    let nextInput: InputV3;
    let nextDurationOverride: number | null = null;
    const clonedStepHz: StepHz = b.stepHz ?? EPISODE_STEP_HZ;

    if (snap?.input?.program && hasActiveExcitation(snap.input.program)) {
      nextProgram = cloneExcitationProgram(snap.input.program);
      nextInput = {
        ...input(),
        ...snap.input,
        excitation: null,
        program: nextProgram,
      };
    } else if (snap?.input && hasActiveLegacyExcitation(snap.input)) {
      const importedDurationS = track.totalDurationS > 0 ? track.totalDurationS : null;
      const converted = tryConvertLegacyExcitationToProgram(snap.input, {
        durationOverrideS: importedDurationS,
      });
      if (converted) {
        nextProgram = converted;
        nextInput = {
          ...input(),
          ...snap.input,
          excitation: null,
          program: nextProgram,
        };
      } else {
        nextProgram = createEmptyExcitationProgram('time_t', 4);
        nextInput = {
          ...input(),
          ...snap.input,
          program: null,
        };
        nextDurationOverride = importedDurationS;
      }
    } else {
      nextProgram = createEmptyExcitationProgram('time_t', 4);
      nextInput = {
        ...input(),
        ...(snap?.input ? { ...snap.input } : {}),
        excitation: null,
        program: null,
      };
    }

    const nextOpenSetupTabs = diffModifiedSubsystems(
      { spec: nextSpec, setup: nextSetup },
      { spec: baselineSpecVal, setup: baselineSetupVal },
    );
    const nextOpenExcTabs = getOpenDimensionsForProgram(nextProgram);

    activeEpisodeDurationOverrideS = nextDurationOverride;
    activeEpisodeStepHz = clonedStepHz;
    activeEpisodeSeed = EPISODE_SEED;

    importedReplayRawBytes = null;
    batch(() => {
      setCompareActive(false);
      setCompareResults([]);
      setSourceKind('live-experiment');
      setImportedFileName(null);
      setSpec(nextSpec);
      setSetup(nextSetup);
      setCondition(nextCondition);
      setProgram(nextProgram);
      setInput(nextInput);
      setOpenSetupTabs(nextOpenSetupTabs);
      setActiveSetupTab(nextOpenSetupTabs[0] ?? null);
      setActiveVehiclePresetId(null);
      setOpenExcTabs(nextOpenExcTabs);
      setActiveExcTab(nextOpenExcTabs[0] ?? null);
      setActiveExcitationPresetId(null);
    });

    await enqueueConfigure(
      { spec: nextSpec, setup: nextSetup, condition: nextCondition },
      ['setup', 'condition'],
      { skipAutoSolve: true },
    );

    const solved = canAutoRunEpisodeSolver
      ? await triggerEpisodeSolve({ resetCursor: false, autoPlay: false })
      : episodeBundle();
    showToast('已将导入回放配置克隆为可编辑实验');
    return solved;
  }

  async function exitImportedFile(): Promise<EpisodeBundleV1 | null> {
    if (sourceKind() !== 'imported-file') {
      return episodeBundle();
    }
    importedReplayRawBytes = null;
    batch(() => {
      setSourceKind('live-experiment');
      setImportedFileName(null);
      setFrozenAtFlag(null);
    });
    if (!canAutoRunEpisodeSolver) {
      return episodeBundle();
    }
    const solved = await triggerEpisodeSolve({ resetCursor: true, autoPlay: false, resetViewport: true });
    showToast('已退出外部文件回放');
    return solved;
  }

  const physicsEpisode: PhysicsEpisodeController = {
    mode: episodeMode,
    status: episodeStatus,
    progress: episodeProgress,
    solvedSampleCount,
    totalSampleCount,
    episodeEpoch: episodeEpochSig,
    failureReason,
    truncatedByStop,
    truncatedDistanceM,
    autoSolve: autoSolveSig,
    isDirty: isDirtySig,
    tracks: () => episodeBundle()?.tracks ?? [],
    bundle: episodeBundle,
    sourceKind,
    importedFileName,

    setAutoSolve(enabled: boolean): void {
      const next = Boolean(enabled);
      setAutoSolveSig(next);
      if (!next) {
        const hadPendingTimer = steadyTrimRafPending || dynamicDebounceTimer !== null;
        cancelPendingSolveTimers();
        if (hadPendingTimer && sourceKind() === 'live-experiment') {
          const curDirty =
            lastSolvedFingerprint !== null && computeCurrentFingerprint() !== lastSolvedFingerprint;
          if (curDirty) {
            batch(() => {
              setIsDirtySig(true);
              if (episodeStatus() !== 'solving') {
                setEpisodeStatus('dirty');
              }
            });
          }
        }
        return;
      }
      if (isDirtySig() && sourceKind() === 'live-experiment') {
        notifyExperimentInputsChanged({ immediate: false, resetCursor: false });
      }
    },

    solveNow: solveEpisodeNow,
    cancelSolve: cancelEpisodeSolve,
    cloneImportedToEditable,
    exitImportedFile,
  };

  // =========================================================================
  // Unified Main-Thread O(1) Transport Controller (`TimelineTransportController`)
  // =========================================================================

  const transport: TimelineTransportController = {
    playState,
    cursorTimeS,
    cursorSampleIndex,
    durationS,
    activeDurationS,
    loop: loopSig,
    playbackRate: playbackRateSig,
    focusTrackId: focusTrackIdSig,

    play(): void {
      const b = episodeBundle();
      const track = getFocusedTrack(b);
      if (!b || !track || b.mode === 'steady_trim' || track.sampleCount <= 1 || track.totalDurationS <= 0) {
        // SteadyTrim (N=1, T=0) cannot play — strictly remains paused!
        setPlayState('paused');
        return;
      }
      const maxDur = track.totalDurationS;
      let nextTime = cursorTimeS();
      let nextIdx = cursorSampleIndex();
      if (!loopSig() && nextTime >= maxDur - 1e-9) {
        // Single-shot finished at end -> restart cleanly from t = 0.
        nextTime = 0;
        nextIdx = 0;
        pendingSeekDiscontinuity = true;
      }
      batch(() => {
        setFrozenAtFlag(null);
        setCursorTimeS(nextTime);
        setCursorSampleIndex(nextIdx);
        setPlayState('playing');
      });
      evaluateCurrentEpisodeFrame(false);
      syncOscilloscopeCursorFromTransport(nextIdx, false);
      rigRenderDirty = true;
      startLoop();
    },

    pause(): void {
      const b = episodeBundle();
      const track = getFocusedTrack(b);
      if (b && track && track.sampleCount > 0) {
        const sampleHz = b.sampleHz || 100;
        const maxDur = track.totalDurationS;
        const snappedIdx = clamp(Math.round(cursorTimeS() * sampleHz), 0, track.sampleCount - 1);
        const snappedTime = track.sampleCount > 1 ? clamp(snappedIdx / sampleHz, 0, maxDur) : 0;
        batch(() => {
          setPlayState('paused');
          setCursorSampleIndex(snappedIdx);
          setCursorTimeS(snappedTime);
        });
        evaluateCurrentEpisodeFrame(true);
        syncOscilloscopeCursorFromTransport(snappedIdx, true);
      } else {
        setPlayState('paused');
      }
      accumulatedSimAdvanceS = 0;
      rigRenderDirty = true;
      multiLane.renderAll();
      frictionRenderer?.render();
      ggRenderer?.render();
      refreshLaneDerivedSignals();
    },

    togglePlay(): void {
      if (playState() === 'playing') {
        transport.pause();
      } else {
        transport.play();
      }
    },

    resetToStart(): void {
      const b = episodeBundle();
      const track = getFocusedTrack(b);
      pendingSeekDiscontinuity = true;
      accumulatedSimAdvanceS = 0;
      batch(() => {
        setPlayState('paused');
        setFrozenAtFlag(null);
        setCursorTimeS(0);
        setCursorSampleIndex(0);
      });
      if (b && track && track.sampleCount > 0) {
        evaluateCurrentEpisodeFrame(true);
        syncOscilloscopeCursorFromTransport(0, true);
      }
      rigRenderDirty = true;
      multiLane.renderAll();
      frictionRenderer?.render();
      ggRenderer?.render();
      refreshLaneDerivedSignals();
    },

    step(deltaSamples: number): void {
      const b = episodeBundle();
      const track = getFocusedTrack(b);
      if (!b || !track || track.sampleCount <= 0) {
        setPlayState('paused');
        return;
      }
      const delta = Math.trunc(deltaSamples);
      const sampleHz = b.sampleHz || 100;
      const prevIdx = cursorSampleIndex();
      const nextIdx = clamp(prevIdx + delta, 0, track.sampleCount - 1);
      const nextTime = track.sampleCount > 1 ? clamp(nextIdx / sampleHz, 0, track.totalDurationS) : 0;
      if (delta < 0 || Math.abs(delta) > 1) {
        pendingSeekDiscontinuity = true;
      }
      accumulatedSimAdvanceS = 0;
      batch(() => {
        setPlayState('paused');
        setCursorSampleIndex(nextIdx);
        setCursorTimeS(nextTime);
        const curFlag = frozenAtFlag();
        if (curFlag && curFlag.sampleIndex !== nextIdx) {
          setFrozenAtFlag(null);
        }
      });
      evaluateCurrentEpisodeFrame(true);
      syncOscilloscopeCursorFromTransport(nextIdx, true);
      rigRenderDirty = true;
      multiLane.renderAll();
      frictionRenderer?.render();
      ggRenderer?.render();
      refreshLaneDerivedSignals();
    },

    seekTime(tSec: number, snap = true): void {
      const b = episodeBundle();
      const track = getFocusedTrack(b);
      if (!b || !track || track.sampleCount <= 0) {
        // Fallback when legacy compare series exists without EpisodeBundle.
        const primary = getPrimaryDisplaySeries();
        if (primary && primary.count > 0) {
          const safeT = Number.isFinite(tSec) ? Math.max(0, tSec) : 0;
          const idx = clamp(Math.round(safeT * 100), 0, primary.count - 1);
          const resolvedT = snap ? idx / 100 : safeT;
          batch(() => {
            setCursorSampleIndex(idx);
            setCursorTimeS(resolvedT);
          });
          syncOscilloscopeCursorFromTransport(idx, true);
          multiLane.renderAll();
          refreshLaneDerivedSignals();
        }
        return;
      }
      const sampleHz = b.sampleHz || 100;
      const maxDur = track.totalDurationS;
      const safeT = Number.isFinite(tSec) ? clamp(tSec, 0, maxDur) : 0;
      const idx = clamp(Math.round(safeT * sampleHz), 0, track.sampleCount - 1);
      const resolvedT = snap
        ? (track.sampleCount > 1 ? clamp(idx / sampleHz, 0, maxDur) : 0)
        : safeT;
      pendingSeekDiscontinuity = true;
      accumulatedSimAdvanceS = 0;
      batch(() => {
        setCursorSampleIndex(idx);
        setCursorTimeS(resolvedT);
      });
      evaluateCurrentEpisodeFrame(snap || playState() === 'paused');
      syncOscilloscopeCursorFromTransport(idx, true);
      rigRenderDirty = true;
      multiLane.renderAll();
      frictionRenderer?.render();
      ggRenderer?.render();
      refreshLaneDerivedSignals();
    },

    setLoop(enabled: boolean): void {
      setLoopSig(Boolean(enabled));
    },

    setPlaybackRate(rate: PlaybackRate): void {
      setPlaybackRateSig(rate);
      setView((prev) => ({ ...prev, playbackRate: rate }));
      persistRigLayers(getFullConfig(), ['view'], options.storage);
    },

    cyclePlaybackRate(): PlaybackRate {
      const next = cyclePlaybackRateValue(PLAYBACK_RATES, playbackRateSig());
      transport.setPlaybackRate(next);
      return next;
    },

    setFocusTrack(trackId: string): void {
      const b = episodeBundle();
      if (!b) return;
      const target = b.tracks.find((t) => t.id === trackId);
      if (!target) return;

      const sampleHz = b.sampleHz || 100;
      const maxDur = target.totalDurationS;
      const clampedT = clamp(cursorTimeS(), 0, maxDur);
      const nextIdx = target.sampleCount > 0
        ? clamp(Math.round(clampedT * sampleHz), 0, target.sampleCount - 1)
        : 0;
      const resolvedT = playState() === 'paused' && target.sampleCount > 1
        ? clamp(nextIdx / sampleHz, 0, maxDur)
        : clampedT;

      pendingSeekDiscontinuity = true;
      accumulatedSimAdvanceS = 0;

      batch(() => {
        setFocusTrackIdSig(target.id);
        setDurationS(target.totalDurationS);
        setActiveDurationS(target.activeDurationS);
        setCursorTimeS(resolvedT);
        setCursorSampleIndex(nextIdx);
        setTruncatedByStop(target.truncatedByStop);
        setTruncatedDistanceM(target.truncatedDistanceM);
        setFailureReason(target.failureReason);
        setSolvedSampleCount(target.sampleCount);
        setTotalSampleCount(target.sampleCount);
        if (target.staticFeatures) {
          setStaticFeatures(target.staticFeatures);
        }
      });

      // Zero Worker IPC: immediately lock 3D rig geometry to the focused track snapshot & evaluate frame!
      applyTrackGeometryToRenderer(target.geometrySnapshot);
      evaluateCurrentEpisodeFrame(playState() === 'paused');

      // Synchronously switch M3 oscilloscope focus track (bold primary trace + friction circles + G-G highlight dot).
      syncingCursorFromTransport = true;
      try {
        const readout = multiLane.setFocusTrack(target.id);
        setMultiTrackReadoutSig(readout);
        if (target.sampleCount > 0) {
          multiLane.setCursorSample(nextIdx, { pinned: playState() === 'paused', source: 'programmatic' });
        }
      } finally {
        syncingCursorFromTransport = false;
      }

      rigRenderDirty = true;
      multiLane.renderAll();
      frictionRenderer?.render();
      ggRenderer?.render();
      refreshLaneDerivedSignals();
    },
  };

  // =========================================================================
  // Flag Jump, Multi-Preset Compare (via EpisodeBundle), and Replay I/O
  // =========================================================================

  async function jumpToFlag(flag: KeypointAnchor): Promise<void> {
    const normalized = multiLane.normalizeAnchor(flag) ?? flag;
    inJumpToAnchor = true;
    try {
      multiLane.jumpToAnchor(normalized);
    } finally {
      inJumpToAnchor = false;
    }
    const b = episodeBundle();
    const targetEpisodeTime =
      b && Number.isFinite(normalized.sampleIndex) && normalized.sampleIndex >= 0
        ? clamp(normalized.sampleIndex / (b.sampleHz || 100), 0, durationS())
        : normalized.simTimeSec;
    transport.pause();
    transport.seekTime(targetEpisodeTime, true);
    batch(() => {
      setOscCursorIndex(normalized.sampleIndex);
      setOscCursorTimeSec(normalized.simTimeSec);
      setFrozenAtFlag(normalized);
    });
    // Enable dual-layer force X-ray on the 3D rig via State Machine B (zero physics side effects!).
    viewportObserver.highlightDualForceXray(true);
    rigRenderDirty = true;
    refreshLaneDerivedSignals();
    showToast(`已定格至 ${normalized.symbol} ${normalized.label} (t=${normalized.simTimeSec.toFixed(3)}s)`);
  }

  async function runPresetCompare(presetIdsInput?: readonly string[]): Promise<readonly PresetComparisonTrack[]> {
    if (guardImportedReadonly('预设对比')) {
      setCompareError('文件回放只读模式下无法启动预设对比，请先克隆或退出回放');
      return [];
    }
    const requestedIds = (presetIdsInput ?? comparePresetIdsSig()).slice(0, 4);
    const allPresets = vehiclePresets();
    const selectedPresets: VehicleTuningPreset[] = [];
    for (const id of requestedIds) {
      const found = allPresets.find((p) => p.id === id);
      if (found) selectedPresets.push(found);
    }
    if (selectedPresets.length < 2) {
      const msg = '至少选择 2 套车辆调校预设进行同工况对比';
      setCompareError(msg);
      throw new ProtocolException('E_BAD_MESSAGE', msg);
    }
    if (disposed) {
      return [];
    }

    const seq = ++compareRequestSeq;
    setCompareBusy(true);
    setCompareError(null);

    try {
      // Legacy custom runner / explicit presetCompareOptions.worker compatibility path
      if (customCompareRunner || hasExplicitLegacyCompareWorker) {
        const cond: ConditionV3 = { ...condition(), venue: 'rig' };
        const prog = cloneExcitationProgram(program());
        const hasAnyChannel = hasActiveExcitation(prog);
        const req: PresetCompareRequest = {
          presets: selectedPresets.map((p) => ({
            id: p.id,
            label: p.name,
            config: {
              ...createDefaultRigConfig(),
              spec: { ...p.spec },
              setup: { ...p.setup },
              condition: cond,
            },
          })),
          condition: cond,
          program: hasAnyChannel ? prog : null,
          durationS: hasAnyChannel ? preview().totalDurationS : 2.0,
          stepHz: EPISODE_STEP_HZ,
          seed: 1,
        };
        const res = await executeLegacyPresetComparison(req);
        if (disposed || seq !== compareRequestSeq) {
          return [];
        }
        const tracks: PresetComparisonTrack[] = res.items.map((item, idx) => {
          const palette = PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!;
          const series = new OscilloscopeSeries(Math.max(OSCILLOSCOPE_CAPACITY, item.sampleCount), res.stride);
          if (item.sampleCount > 0) {
            series.appendBatch(item.words, item.sampleCount, true);
          }
          return {
            presetId: item.id,
            label: item.label,
            color: palette.color,
            lineStyle: palette.lineStyle,
            sampleCount: item.sampleCount,
            durationS: item.durationS,
            truncatedByStop: item.truncatedByStop,
            totalDistanceM: item.totalDistanceM,
            summary: item.summary,
            seriesSummary: computeSeriesSummary(series),
            departure: resolveTrackDepartureDiagnosis({
              status: 'ready',
              focusedTrack: { summary: item.summary },
              primarySeries: series,
            }),
            series,
          };
        });
        batch(() => {
          setComparePresetIdsSignal(selectedPresets.map((p) => p.id));
          setCompareActive(true);
          setCompareResults(tracks);
          setAlignToTriggerSig(true);
          setFocusTrackIdSig(tracks[0]?.presetId ?? null);
          setDurationS(tracks[0]?.durationS ?? 0);
        });
        const entries: PresetSeriesEntry[] = tracks.map((t, idx) => ({
          id: t.presetId,
          label: t.label,
          series: t.series,
          color: t.color,
          lineStyle: t.lineStyle,
          visible: true,
          isFocused: idx === 0,
        }));
        multiLane.setAlignToExcitationTrigger(true);
        multiLane.setPresetSeries(entries);
        multiLane.renderAll();
        ggRenderer?.render();
        refreshLaneDerivedSignals();
        showToast(`多预设对比完成：${tracks.map((t) => t.label).join(' vs ')}`);
        return tracks;
      }

      // Unified v0.10.0 EpisodeBundle multi-track compare path (full 174-f64 3D frames + 84-f64 telemetry!)
      const trackSpecs: EpisodeTrackSpec[] = selectedPresets.map((p) => ({
        id: p.id,
        label: p.name,
        spec: { ...p.spec },
        setup: { ...p.setup },
      }));

      batch(() => {
        setComparePresetIdsSignal(selectedPresets.map((p) => p.id));
        setCompareActive(true);
        setAlignToTriggerSig(true);
      });

      const bundle = await triggerEpisodeSolve({
        resetCursor: true,
        autoPlay: false,
        tracksOverride: trackSpecs,
        preferredFocusTrackId: selectedPresets[0]!.id,
        alignToTrigger: true,
        resetViewport: true,
      });

      if (disposed || seq !== compareRequestSeq || !bundle) {
        return [];
      }

      const tracks = buildPresetComparisonTracksFromBundle(bundle);
      setCompareResults(tracks);
      showToast(`多预设对比完成：${tracks.map((t) => t.label).join(' vs ')}`);
      return tracks;
    } catch (error) {
      if (disposed || seq !== compareRequestSeq) {
        return [];
      }
      const msg = error instanceof Error ? error.message : String(error);
      setCompareError(msg);
      throw error;
    } finally {
      if (!disposed && seq === compareRequestSeq) {
        setCompareBusy(false);
      }
    }
  }

  async function resolveBindingsForExport(): Promise<WasmBindings | null> {
    if (resolvedBindings) return resolvedBindings;
    if (resolvedLoadBindings) return resolvedLoadBindings();
    if (typeof window !== 'undefined' || typeof Worker !== 'undefined') {
      try {
        return await getProductionBindings();
      } catch {
        return null;
      }
    }
    return null;
  }

  async function triggerExportDownload(
    format: ReplayExportFormat,
    result: ReplayExportResult,
  ): Promise<boolean> {
    if (fileSink.hasNativeDialog) {
      const saved = await fileSink.saveBinary(format, result.data, result.suggestedFileName);
      if (!saved.saved) {
        showToast('已取消保存');
        return false;
      }
      return true;
    }
    if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
      const blob = new Blob([result.data], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      try {
        const link = document.createElement('a');
        link.href = url;
        link.download = result.suggestedFileName;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }
    return true;
  }

  async function exportReplayFile(
    format: ReplayExportFormat = 'fs01replay',
    compression: ReplayCompression = format === 'csv' ? 'none' : 'gzip',
    download = true,
  ): Promise<ReplayExportResult> {
    if (ioInFlight) {
      throw new ProtocolException('E_BUSY', '回放导入/导出正在进行中，请稍候');
    }
    if (format === 'csv' && compression !== 'none') {
      throw new ProtocolException('E_BAD_MESSAGE', 'CSV 导出不支持 gzip 压缩');
    }

    ioInFlight = true;
    setBusyIoSig(true);
    try {
      const b = episodeBundle();
      const track = getFocusedTrack(b);

      if (format === 'csv') {
        let words: Float64Array;
        let sampleCount: number;
        if (track && track.sampleCount > 0) {
          words = track.telemetryF64;
          sampleCount = track.sampleCount;
        } else {
          const fallbackSeries = getPrimaryDisplaySeries();
          if (!fallbackSeries || fallbackSeries.count === 0) {
            throw new ProtocolException('E_NOT_READY', '当前无可导出的遥测样本');
          }
          sampleCount = fallbackSeries.count;
          words = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
          const cap = fallbackSeries.capacity;
          const head = fallbackSeries.head;
          const stride = fallbackSeries.sampleStride;
          for (let i = 0; i < sampleCount; i += 1) {
            const slot = (head + i) % cap;
            words.set(
              fallbackSeries.words.subarray(slot * stride, slot * stride + TELEMETRY_SAMPLE_V6_WORD_COUNT),
              i * TELEMETRY_SAMPLE_V6_WORD_COUNT,
            );
          }
        }
        const data = formatTelemetrySeriesCsv(words, sampleCount);
        const result: ReplayExportResult = {
          format: 'csv',
          compression: 'none',
          mimeType: 'text/csv;charset=utf-8',
          suggestedFileName: 'fs01-replay.csv',
          byteLength: data.byteLength,
          sampleCount,
          physicsConfigHash: physicsConfigHash(),
          experimentConfigHash: experimentConfigHash(),
          data,
        };
        if (download) {
          const saved = await triggerExportDownload(format, result);
          if (!saved) return result;
        }
        const kb = (result.byteLength / 1024).toFixed(1);
        showToast(`已导出 ${result.suggestedFileName}（${result.sampleCount} 帧 · ${kb} KiB）`);
        return result;
      }

      // `.fs01replay` export:
      // 1) Imported file re-export directly from cached validated raw FS01RPL5 bytes.
      if (sourceKind() === 'imported-file' && importedReplayRawBytes) {
        const data = compression === 'gzip'
          ? await compressDeterministicGzip(importedReplayRawBytes)
          : importedReplayRawBytes.slice().buffer;
        const result: ReplayExportResult = {
          format: 'fs01replay',
          compression,
          mimeType: 'application/octet-stream',
          suggestedFileName: 'fs01-replay.fs01replay',
          byteLength: data.byteLength,
          sampleCount: track?.sampleCount ?? 0,
          physicsConfigHash: physicsConfigHash(),
          experimentConfigHash: experimentConfigHash(),
          data,
        };
        if (download) {
          const saved = await triggerExportDownload(format, result);
          if (!saved) return result;
        }
        const kb = (result.byteLength / 1024).toFixed(1);
        showToast(`已导出 ${result.suggestedFileName}（${result.sampleCount} 帧 · ${kb} KiB）`);
        return result;
      }

      // 2) Live-experiment active track deterministic FS01RPL5 v1.1 encode off the UI main thread
      //    via background Episode Worker (or injected WASM bindings in Node/test fallback).
      if (b && track) {
        const trackMeta = lastSolvedTracksMeta.get(track.id);
        const cfgSnap = track.geometrySnapshot.configSnapshot ?? null;
        const trackSpec: SpecV3 = cfgSnap
          ? { ...cfgSnap.spec }
          : (trackMeta ? { ...trackMeta.spec } : { ...track.geometrySnapshot.spec });
        const trackSetup: SetupV3 = cfgSnap
          ? { ...cfgSnap.setup }
          : (trackMeta ? { ...trackMeta.setup } : { ...setup() });
        const trackCondition: ConditionV3 = cfgSnap
          ? { ...cfgSnap.condition }
          : { ...lastSolvedCondition, venue: 'rig' };
        const trackInput: InputV3 = cfgSnap?.input
          ? {
              ...cfgSnap.input,
              program: cfgSnap.input.program ? cloneExcitationProgram(cfgSnap.input.program) : null,
            }
          : {
              ...RIG_DEFAULTS.input,
              program: lastSolvedProgram ? cloneExcitationProgram(lastSolvedProgram) : null,
            };
        const exportCfg: RigConfigV3 = {
          spec: trackSpec,
          setup: trackSetup,
          condition: trackCondition,
          input: trackInput,
          view: view(),
        };
        const hasExplicitBindings = Boolean(resolvedBindings || resolvedLoadBindings);
        const bindingsForFallback = !options.episodeWorkerClient && hasExplicitBindings
          ? await resolveBindingsForExport()
          : null;
        const canUseWorker = Boolean(options.episodeWorkerClient)
          || (!hasExplicitBindings && typeof Worker !== 'undefined');
        if (canUseWorker || bindingsForFallback) {
          const result = await exportEpisodeReplay(
            {
              config: exportCfg,
              stepHz: b.stepHz,
              seed: EPISODE_SEED,
              sampleCount: Math.max(1, track.sampleCount),
              compression,
              appVersion: '0.10.0',
              createdAt: new Date().toISOString(),
            },
            {
              ...(options.episodeWorkerClient ? { workerClient: options.episodeWorkerClient } : {}),
              ...(bindingsForFallback ? { bindings: bindingsForFallback } : {}),
            },
          );
          if (download) {
            const saved = await triggerExportDownload(format, result);
            if (!saved) return result;
          }
          const kb = (result.byteLength / 1024).toFixed(1);
          showToast(`已导出 ${result.suggestedFileName}（${result.sampleCount} 帧 · ${kb} KiB）`);
          return result;
        }
      }

      // 3) Fallback to lock-free live-ring export on legacy client when WASM bindings are not directly available.
      if (client && client.isReady && typeof client.exportReplay === 'function') {
        const result = await client.exportReplay({
          format,
          compression,
          source: 'live-ring',
          replaySessionId: null,
        });
        if (download) {
          const saved = await triggerExportDownload(format, result);
          if (!saved) return result;
        }
        const kb = (result.byteLength / 1024).toFixed(1);
        showToast(`已导出 ${result.suggestedFileName}（${result.sampleCount} 帧 · ${kb} KiB）`);
        return result;
      }

      throw new ProtocolException('E_NOT_READY', '物理引擎尚未就绪，无法导出 .fs01replay');
    } finally {
      ioInFlight = false;
      setBusyIoSig(false);
    }
  }

  async function importReplayFile(
    inputData: ArrayBuffer | Uint8Array | File,
    fileName?: string,
  ): Promise<ReplayImportResult> {
    if (ioInFlight) {
      throw new ProtocolException('E_BUSY', '回放导入/导出正在进行中，请稍候');
    }

    const declaredBytes = inputData instanceof ArrayBuffer
      ? inputData.byteLength
      : inputData instanceof Uint8Array
        ? inputData.byteLength
        : inputData.size;
    if (!Number.isFinite(declaredBytes) || declaredBytes <= 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', '回放文件为空，无法导入');
    }
    if (declaredBytes > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
      const limitMiB = Math.round(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES / (1024 * 1024));
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', `回放文件超过 ${limitMiB} MiB 上限`);
    }

    ioInFlight = true;
    setBusyIoSig(true);
    let myEpoch: number | null = null;
    try {
      let transferBuffer: ArrayBuffer;
      if (inputData instanceof ArrayBuffer) {
        transferBuffer = inputData.slice(0);
      } else if (inputData instanceof Uint8Array) {
        const copy = new Uint8Array(inputData.byteLength);
        copy.set(inputData);
        transferBuffer = copy.buffer;
      } else {
        transferBuffer = await inputData.arrayBuffer();
      }
      if (transferBuffer.byteLength === 0 || transferBuffer.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
        throw new ProtocolException('E_REPLAY_INCOMPATIBLE', '回放文件大小不合法');
      }
      const containerFormat = detectReplayContainerFormat(
        new Uint8Array(transferBuffer, 0, Math.min(8, transferBuffer.byteLength)),
      );
      if (containerFormat === 'unknown') {
        throw new ProtocolException(
          'E_REPLAY_INCOMPATIBLE',
          '非法 .fs01replay 文件头（需为 FS01RPL5 或 gzip 封装）',
        );
      }

      // Cancel any pending live solve cleanly and claim monotonic epoch BEFORE async decode steps (STATE-02).
      cancelPendingSolveTimers();
      const prevInFlight = inFlightSolveEpoch;
      myEpoch = ++episodeEpochCounter;
      activeSolveEpoch = myEpoch;
      inFlightSolveEpoch = null;
      if (prevInFlight !== null) {
        void episodeSolverHost.cancel(prevInFlight).catch(() => undefined);
      }

      // Preserve uncompressed raw FS01RPL5 copy for re-export before transferring buffer to Worker.
      const cachedRawBytes = await decodeReplayContainerBytes(transferBuffer.slice(0));
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during replay import');
      }
      if (myEpoch !== activeSolveEpoch) {
        showToast('回放导入已过期，保留当前最新求解结果');
        throw new ProtocolException('E_CANCELLED', '回放导入已被更新的求解操作取代');
      }

      const resolvedFileName =
        fileName
        ?? (typeof File !== 'undefined' && inputData instanceof File ? inputData.name : null)
        ?? 'Imported Replay';

      const decoded = await episodeSolverHost.decodeReplay({
        episodeEpoch: myEpoch,
        data: transferBuffer,
        fileName: resolvedFileName,
      });
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during replay import');
      }
      // STATE-02: Re-verify epoch fence after async decodeReplay before mutating any state.
      if (myEpoch !== activeSolveEpoch) {
        showToast('回放导入已过期，保留当前最新求解结果');
        throw new ProtocolException('E_CANCELLED', '回放导入已被更新的求解操作取代');
      }

      importedReplayRawBytes = cachedRawBytes;
      batch(() => {
        setCompareActive(false);
        setCompareResults([]);
        setImportedFileName(resolvedFileName);
      });

      commitSolvedBundle(decoded.bundle, {
        fingerprint: null,
        resetCursor: true,
        autoPlay: false,
        preferredFocusTrackId: decoded.bundle.tracks[0]?.id ?? null,
        resetViewport: true,
      });

      const importedTrack = decoded.bundle.tracks[0]!;
      const syntheticId = `episode-file-${myEpoch}`;
      const session: ReplaySessionInfo = {
        replaySessionId: syntheticId,
        sessionId: 'episode',
        source: 'fs01replay',
        active: false,
        sampleIndex: 0,
        sampleCount: importedTrack.sampleCount,
        segment: 0,
        t: 0,
        liveTime: 0,
        stepCount: 0,
        inputEventSeq: 0,
        revisions: revisions(),
        physicsConfigHash: physicsConfigHash(),
        experimentConfigHash: experimentConfigHash(),
      };
      const series: ReplaySeriesData = {
        replaySessionId: syntheticId,
        source: 'fs01replay',
        stepHz: decoded.bundle.stepHz,
        sampleHz: decoded.bundle.sampleHz,
        sampleCount: importedTrack.sampleCount,
        stride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
        physicsConfigHash: physicsConfigHash(),
        experimentConfigHash: experimentConfigHash(),
        initialInput: importedTrack.geometrySnapshot.configSnapshot?.input ?? input(),
        inputEvents: [],
        summary: importedTrack.summary,
        words: importedTrack.telemetryF64.slice().buffer,
      };
      showToast(`已载入回放文件（${importedTrack.sampleCount} 帧 · ${importedTrack.totalDurationS.toFixed(2)} s）`);
      return { session, series };
    } catch (error) {
      if (!disposed && myEpoch !== null && myEpoch === activeSolveEpoch) {
        if (episodeStatus() === 'solving' || progressivePreviewActive) {
          const curDirty =
            sourceKind() === 'live-experiment'
            && lastSolvedFingerprint !== null
            && computeCurrentFingerprint() !== lastSolvedFingerprint;
          const prevBundle = episodeBundle();
          const prevDiverged = prevBundle?.tracks.some((t) => t.divergedAtSample !== null) ?? false;
          batch(() => {
            setIsDirtySig(curDirty);
            setEpisodeStatus(curDirty ? 'dirty' : (prevDiverged ? 'partial_diverged' : 'ready'));
          });
          restoreCommittedEpisodeToOscilloscope();
        }
      }
      throw error;
    } finally {
      ioInFlight = false;
      setBusyIoSig(false);
    }
  }

  async function openNativeReplayFile(directPath?: string): Promise<ReplayImportResult | null> {
    if (!fileSink.openReplayFile) {
      throw new ProtocolException('E_UNSUPPORTED', '原生回放文件打开对话框不可用');
    }
    const opened = await fileSink.openReplayFile(directPath);
    if (opened.cancelled || !opened.data) return null;
    return importReplayFile(opened.data, opened.fileName ?? undefined);
  }

  const oscilloscopeStack: OscilloscopeStackController = {
    lanes: lanesSignal,
    laneSnapshots,
    sharedViewport: sharedViewportSignal,
    sampleCount: () => {
      const track = getFocusedTrack();
      if (track) return track.sampleCount;
      if (oscSourceMode() === 'compare') {
        return compareResults()[0]?.sampleCount ?? 0;
      }
      return syntheticFallbackSeries?.count ?? 0;
    },
    durationSec: () => {
      const track = getFocusedTrack();
      if (track) return track.totalDurationS;
      if (oscSourceMode() === 'compare') {
        return compareResults()[0]?.durationS ?? 0;
      }
      return syntheticFallbackSeries?.durationSec ?? 0;
    },
    totalDropped: () => 0,
    sourceMode: oscSourceMode,
    cursorIndex: oscCursorIndex,
    cursorTimeSec: oscCursorTimeSec,
    caliperRange: caliperRangeSig,
    caliperStatsByLane,
    alignToTrigger: alignToTriggerSig,
    deltaMode: deltaModeSig,
    comparePresetIds: comparePresetIdsSig,
    compareResults,
    compareBusy,
    compareError,
    keypoints: keypointsSig,
    departureDiagnosis: departureDiagnosisSig,
    bottomWidgetMode,
    frictionState: frictionStateSig,
    ggSnapshot,
    baselineA: baselineASig,
    busyIo: busyIoSig,
    units: () => view().units,
    focusTrackId: focusTrackIdSig,
    multiTrackReadout: multiTrackReadoutSig,

    addLane(channelGroup?: OscilloscopeChannelGroupId): string | null {
      const existing = new Set(multiLane.getLaneConfigs().map((l) => l.channelGroup));
      const fallback =
        channelGroup
        ?? OSCILLOSCOPE_CHANNEL_GROUP_IDS.find((g) => !existing.has(g))
        ?? 'loads';
      const id = multiLane.addLane(fallback);
      if (id) {
        refreshLaneDerivedSignals();
      }
      return id;
    },

    removeLane(laneId: string): boolean {
      const existingObs = laneResizeObservers.get(laneId);
      if (existingObs) {
        existingObs.disconnect();
        laneResizeObservers.delete(laneId);
      }
      const ok = multiLane.removeLane(laneId);
      if (ok) refreshLaneDerivedSignals();
      return ok;
    },

    setLaneChannelGroup(laneId: string, channelGroup: OscilloscopeChannelGroupId): boolean {
      const ok = multiLane.setLaneChannelGroup(laneId, channelGroup);
      if (ok) {
        multiLane.renderAll();
        refreshLaneDerivedSignals();
      }
      return ok;
    },

    setLaneVisibleTraceKeys(laneId: string, keys: readonly string[] | null): boolean {
      const ok = multiLane.setLaneVisibleTraceKeys(laneId, keys);
      if (ok) {
        multiLane.renderAll();
        refreshLaneDerivedSignals();
      }
      return ok;
    },

    reorderLanes(orderedIds: readonly string[]): void {
      multiLane.reorderLanes(orderedIds);
      refreshLaneDerivedSignals();
    },

    mountLaneCanvas(laneId: string, canvas: HTMLCanvasElement, mountOpts?: { readonly attachInteraction?: boolean }): () => void {
      const prevObs = laneResizeObservers.get(laneId);
      if (prevObs) {
        prevObs.disconnect();
        laneResizeObservers.delete(laneId);
      }
      const unmount = multiLane.mountLaneCanvas(laneId, canvas, {
        attachInteraction: mountOpts?.attachInteraction ?? true,
      });
      const initialSize = measureCanvasSize(canvas, 640, 160, 120, 64);
      multiLane.resizeLane(laneId, initialSize.width, initialSize.height, initialSize.dpr);
      multiLane.renderAll();
      refreshLaneDerivedSignals();

      let observer: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver((entries) => {
          if (disposed) return;
          const entry = entries[0];
          const contentW = entry?.contentRect?.width ?? 0;
          const contentH = entry?.contentRect?.height ?? 0;
          const measured = contentW > 0 && contentH > 0
            ? {
                width: Math.max(120, Math.round(contentW)),
                height: Math.max(64, Math.round(contentH)),
                dpr: typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
                  ? window.devicePixelRatio
                  : 1,
              }
            : measureCanvasSize(canvas, 640, 160, 120, 64);
          multiLane.resizeLane(laneId, measured.width, measured.height, measured.dpr);
          multiLane.renderAll();
          refreshLaneDerivedSignals();
        });
        observer.observe(canvas);
        laneResizeObservers.set(laneId, observer);
      }

      return () => {
        if (observer) {
          observer.disconnect();
          if (laneResizeObservers.get(laneId) === observer) {
            laneResizeObservers.delete(laneId);
          }
          observer = null;
        }
        unmount();
        if (!disposed) {
          refreshLaneDerivedSignals();
        }
      };
    },

    mountFrictionCanvas(canvas: HTMLCanvasElement): () => void {
      frictionResizeObserver?.disconnect();
      frictionResizeObserver = null;
      frictionRenderer?.dispose();
      const rendererInstance = new FrictionCirclesRenderer(canvas);
      frictionRenderer = rendererInstance;
      const initialSize = measureCanvasSize(canvas, 220, 180, 100, 100);
      rendererInstance.resize(initialSize.width, initialSize.height, initialSize.dpr);
      multiLane.attachFrictionCirclesRenderer(rendererInstance);
      rendererInstance.render();
      setFrictionStateSig(rendererInstance.getStateSnapshot());

      let observer: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver((entries) => {
          if (disposed || frictionRenderer !== rendererInstance) return;
          const entry = entries[0];
          const contentW = entry?.contentRect?.width ?? 0;
          const contentH = entry?.contentRect?.height ?? 0;
          const measured = contentW > 0 && contentH > 0
            ? {
                width: Math.max(100, Math.round(contentW)),
                height: Math.max(100, Math.round(contentH)),
                dpr: typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
                  ? window.devicePixelRatio
                  : 1,
              }
            : measureCanvasSize(canvas, 220, 180, 100, 100);
          rendererInstance.resize(measured.width, measured.height, measured.dpr);
          rendererInstance.render();
          setFrictionStateSig(rendererInstance.getStateSnapshot());
        });
        observer.observe(canvas);
        frictionResizeObserver = observer;
      }

      return () => {
        if (observer) {
          observer.disconnect();
          if (frictionResizeObserver === observer) {
            frictionResizeObserver = null;
          }
          observer = null;
        }
        if (frictionRenderer === rendererInstance) {
          multiLane.attachFrictionCirclesRenderer(null);
          frictionRenderer.dispose();
          frictionRenderer = null;
        }
      };
    },

    mountGgCanvas(canvas: HTMLCanvasElement): () => void {
      ggResizeObserver?.disconnect();
      ggResizeObserver = null;
      ggRenderer?.dispose();
      const rendererInstance = new GgDiagramRenderer(canvas);
      ggRenderer = rendererInstance;
      const initialSize = measureCanvasSize(canvas, 240, 240, 80, 80);
      rendererInstance.resize(initialSize.width, initialSize.height, initialSize.dpr);
      multiLane.attachGgDiagramRenderer(rendererInstance);
      rendererInstance.render();
      setGgSnapshot(rendererInstance.getSnapshot());

      let observer: ResizeObserver | null = null;
      if (typeof ResizeObserver !== 'undefined') {
        observer = new ResizeObserver((entries) => {
          if (disposed || ggRenderer !== rendererInstance) return;
          const entry = entries[0];
          const contentW = entry?.contentRect?.width ?? 0;
          const contentH = entry?.contentRect?.height ?? 0;
          const measured = contentW > 0 && contentH > 0
            ? {
                width: Math.max(80, Math.round(contentW)),
                height: Math.max(80, Math.round(contentH)),
                dpr: typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
                  ? window.devicePixelRatio
                  : 1,
              }
            : measureCanvasSize(canvas, 240, 240, 80, 80);
          rendererInstance.resize(measured.width, measured.height, measured.dpr);
          rendererInstance.render();
          setGgSnapshot(rendererInstance.getSnapshot());
        });
        observer.observe(canvas);
        ggResizeObserver = observer;
      }

      return () => {
        if (observer) {
          observer.disconnect();
          if (ggResizeObserver === observer) {
            ggResizeObserver = null;
          }
          observer = null;
        }
        if (ggRenderer === rendererInstance) {
          multiLane.attachGgDiagramRenderer(null);
          ggRenderer.dispose();
          ggRenderer = null;
        }
      };
    },

    setBottomWidgetMode(mode: OscilloscopeBottomWidgetMode): void {
      setBottomWidgetMode(mode);
    },

    toggleBottomWidgetMode(): void {
      setBottomWidgetMode((m) => (m === 'frictionCircles' ? 'ggDiagram' : 'frictionCircles'));
    },

    setAlignToTrigger(enabled: boolean): void {
      setAlignToTriggerSig(enabled);
      multiLane.setAlignToExcitationTrigger(enabled);
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    setDeltaMode(enabled: boolean, deltaOpts?: { readonly presetAIndex?: number; readonly presetBIndex?: number }): void {
      multiLane.setDeltaMode(enabled, deltaOpts);
      setDeltaModeSig(multiLane.getDeltaModeConfig());
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    setCaliperRange(t1: number | null, t2: number | null): void {
      multiLane.setCaliperRange(t1, t2);
      setCaliperRangeSig(multiLane.getCaliperRange());
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    clearCaliper(): void {
      oscilloscopeStack.setCaliperRange(null, null);
    },

    scrubToIndex(sampleIndex: number, pinned = true): void {
      const b = episodeBundle();
      if (b) {
        const sampleHz = b.sampleHz || 100;
        if (pinned && playState() === 'playing') {
          transport.pause();
        }
        transport.seekTime(sampleIndex / sampleHz, true);
        return;
      }
      multiLane.setCursorIndex(sampleIndex, pinned, 'programmatic');
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    clearCursor(): void {
      setFrozenAtFlag(null);
      syncingCursorFromTransport = true;
      try {
        multiLane.setCursorIndex(null, false, 'programmatic');
      } finally {
        syncingCursorFromTransport = false;
      }
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    jumpToFlag,

    toggleComparePreset(presetId: string): void {
      if (guardImportedReadonly('预设对比')) return;
      setComparePresetIdsSignal((prev) => {
        if (prev.includes(presetId)) {
          return prev.filter((id) => id !== presetId);
        }
        if (prev.length >= 4) {
          return [...prev.slice(1), presetId];
        }
        return [...prev, presetId];
      });
    },

    setComparePresetIds(presetIds: readonly string[]): void {
      if (guardImportedReadonly('预设对比')) return;
      setComparePresetIdsSignal(presetIds.slice(0, 4));
    },

    runPresetCompare,

    clearPresetCompare(): void {
      compareRequestSeq += 1;
      const wasCompare = compareActive();
      batch(() => {
        setCompareBusy(false);
        setCompareActive(false);
        setCompareResults([]);
        setCompareError(null);
      });
      if (wasCompare && canAutoRunEpisodeSolver && sourceKind() === 'live-experiment') {
        void triggerEpisodeSolve({ resetCursor: false, autoPlay: false, alignToTrigger: false }).catch(() => undefined);
      } else {
        const b = episodeBundle();
        if (b && b.tracks.length <= 1) {
          multiLane.setEpisodeBundle(b, {
            focusTrackId: b.tracks[0]?.id ?? null,
            baselineA: baselineASig()?.series ?? null,
            preserveCursor: true,
          });
        } else if (syntheticFallbackSeries) {
          multiLane.setSeries(syntheticFallbackSeries, baselineASig()?.series ?? null);
        }
        multiLane.renderAll();
        refreshLaneDerivedSignals();
      }
    },

    pinBaselineA(label?: string): PinnedBaselineA | null {
      const series = getPrimaryDisplaySeries();
      if (!series || series.count === 0) {
        showToast('当前示波缓冲为空，无法固定基线 A');
        return null;
      }
      const snapshot = series.cloneSnapshot();
      const summary = computeSeriesSummary(snapshot);
      const pinned: PinnedBaselineA = {
        label: label ?? getActiveSetupLabel(),
        pinnedAtIso: new Date().toISOString(),
        sampleCount: snapshot.count,
        durationSec: snapshot.durationSec,
        series: snapshot,
        summary,
      };
      setBaselineASig(pinned);
      const b = episodeBundle();
      if (b && b.tracks.length <= 1) {
        syncingCursorFromTransport = true;
        try {
          multiLane.setEpisodeBundle(b, {
            focusTrackId: focusTrackIdSig(),
            baselineA: snapshot,
            preserveCursor: true,
          });
        } finally {
          syncingCursorFromTransport = false;
        }
      } else if (!b && syntheticFallbackSeries) {
        multiLane.setSeries(syntheticFallbackSeries, snapshot);
      }
      multiLane.renderAll();
      refreshLaneDerivedSignals();
      showToast(`已固定基线 A（${snapshot.count} 帧）`);
      return pinned;
    },

    clearBaselineA(): void {
      setBaselineASig(null);
      const b = episodeBundle();
      if (b && b.tracks.length <= 1) {
        syncingCursorFromTransport = true;
        try {
          multiLane.setEpisodeBundle(b, {
            focusTrackId: focusTrackIdSig(),
            baselineA: null,
            preserveCursor: true,
          });
        } finally {
          syncingCursorFromTransport = false;
        }
      } else if (!b && syntheticFallbackSeries) {
        multiLane.setSeries(syntheticFallbackSeries, null);
      }
      multiLane.renderAll();
      refreshLaneDerivedSignals();
      showToast('已清除基线 A');
    },

    drainFromBackend(): number {
      return 0;
    },

    renderFrame(): void {
      multiLane.renderAll();
      if (bottomWidgetMode() === 'ggDiagram') {
        ggRenderer?.render();
      } else {
        frictionRenderer?.render();
      }
    },

    async returnToLive(): Promise<void> {
      compareRequestSeq += 1;
      batch(() => {
        setCompareBusy(false);
        setFrozenAtFlag(null);
      });
      if (sourceKind() === 'imported-file') {
        await exitImportedFile();
        return;
      }
      if (compareActive()) {
        batch(() => {
          setCompareActive(false);
          setCompareResults([]);
          setCompareError(null);
        });
        if (canAutoRunEpisodeSolver) {
          await triggerEpisodeSolve({ resetCursor: false, autoPlay: false, alignToTrigger: false });
          return;
        }
      }
      syncingCursorFromTransport = true;
      try {
        multiLane.setCursorIndex(null, false, 'programmatic');
      } finally {
        syncingCursorFromTransport = false;
      }
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    exportReplayFile,
    importReplayFile,
    openNativeReplayFile,

    setUnits(units: LoadUnit): void {
      setView((prev) => ({ ...prev, units }));
      multiLane.setUnits(units);
      if (renderer && typeof renderer.setViewportState === 'function') {
        renderer.setViewportState({ units });
      }
      persistRigLayers(getFullConfig(), ['view'], options.storage);
      refreshLaneDerivedSignals();
    },

    setFocusTrack(trackId: string): void {
      transport.setFocusTrack(trackId);
    },

    zoomIn(): void {
      setSharedViewportSignal(multiLane.zoomIn());
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    zoomOut(): void {
      setSharedViewportSignal(multiLane.zoomOut());
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    resetView(): void {
      setSharedViewportSignal(multiLane.resetView());
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },
  };

  // =========================================================================
  // SweepController integration (lock-free dual-parameter heatmap room)
  // =========================================================================

  const resolveSweepOptions = (raw?: WorkstationSweepOptions): SweepControllerOptions => {
    const { sweepClientFactory, loadBindings, poolFactory, ...rest } = raw ?? {};
    const hasCustomPoolOverride = Boolean(poolFactory || sweepClientFactory || loadBindings);
    const resolvedPoolFactory =
      poolFactory ??
      createDefaultSweepPoolFactory({
        ...(sweepClientFactory ? { sweepClientFactory } : {}),
        ...(loadBindings ? { loadBindings } : {}),
      });
    const shouldUseDesktopNative =
      !rest.nativeSweepRunner && !rest.nativeSweepRunnerFactory && !hasCustomPoolOverride && desktop;
    return {
      ...rest,
      poolFactory: resolvedPoolFactory,
      ...(shouldUseDesktopNative ? { nativeSweepRunnerFactory: createDesktopNativeSweepRunnerFactory() } : {}),
    };
  };

  const sweep: SweepController = createSweepController(
    {
      getClient: () => client,
      getSpec: () => spec(),
      getSetup: () => setup(),
      getCondition: () => ({ ...condition(), venue: 'rig' }),
      getView: () => view(),
      getRevisions: () => revisions(),
      getPhysicsConfigHash: () => physicsConfigHash(),
      getInputEventSeq: () => lastInputEventSeq,
      enqueueConfigTask,
      onSweepApplied: (update) => {
        if (guardImportedReadonly('套用扫参格点')) return;
        lastInputEventSeq = update.inputEventSeq;
        const completedReq = sweep.getCompletedRequest();
        const sweepCondition: ConditionV3 | null = completedReq?.base.condition
          ? { ...completedReq.base.condition, venue: 'rig' }
          : null;
        const sweepDurationS = completedReq?.durationS ?? null;
        const sweepStepHz: StepHz = completedReq?.stepHz ?? EPISODE_STEP_HZ;
        const sweepSeed = completedReq?.seed ?? EPISODE_SEED;

        const rawInput: InputV3 = { ...update.input };
        let nextProgram: ExcitationProgramV1;
        let nextInput: InputV3;
        let nextOpenExcTabs: readonly ExcitationDimensionId[];
        let nextDurationOverride: number | null = null;

        if (rawInput.program && hasActiveExcitation(rawInput.program)) {
          nextProgram = cloneExcitationProgram(rawInput.program);
          nextOpenExcTabs = getOpenDimensionsForProgram(nextProgram);
          nextInput = { ...rawInput, excitation: null, program: nextProgram };
        } else if (hasActiveLegacyExcitation(rawInput)) {
          const converted = tryConvertLegacyExcitationToProgram(rawInput, {
            durationOverrideS: sweepDurationS,
          });
          if (converted) {
            nextProgram = converted;
            nextOpenExcTabs = getOpenDimensionsForProgram(nextProgram);
            nextInput = { ...rawInput, excitation: null, program: nextProgram };
          } else {
            nextProgram = createEmptyExcitationProgram('time_t', 4);
            nextOpenExcTabs = [];
            nextInput = { ...rawInput, program: null };
            nextDurationOverride = sweepDurationS;
          }
        } else {
          nextProgram = createEmptyExcitationProgram('time_t', 4);
          nextOpenExcTabs = [];
          nextInput = { ...rawInput, excitation: null, program: null };
        }

        activeEpisodeDurationOverrideS = nextDurationOverride;
        activeEpisodeStepHz = sweepStepHz;
        activeEpisodeSeed = sweepSeed;

        const nextSetup: SetupV3 = { ...setup(), ...update.setupPatch };
        const nextOpenSetupTabs = diffModifiedSubsystems(
          { spec: spec(), setup: nextSetup },
          { spec: baselineSpecVal, setup: baselineSetupVal },
        );

        batch(() => {
          setSetup(nextSetup);
          if (sweepCondition) {
            setCondition(sweepCondition);
          }
          setProgram(nextProgram);
          setOpenExcTabs(nextOpenExcTabs);
          setActiveExcTab(nextOpenExcTabs[0] ?? null);
          setActiveExcitationPresetId(null);
          setActiveVehiclePresetId(null);
          setOpenSetupTabs(nextOpenSetupTabs);
          setActiveSetupTab(nextOpenSetupTabs[0] ?? activeSetupTab());
          setInput(nextInput);
          setRevisions({ ...update.revisions });
          setPhysicsConfigHash(update.physicsConfigHash);
          setExperimentConfigHash(update.experimentConfigHash);
          if (update.staticFeatures) setStaticFeatures(update.staticFeatures);
          setSelfTestReport(null);
          setSelfTestError(null);
        });
        persistRigLayers(
          getFullConfig(),
          sweepCondition ? ['setup', 'condition'] : ['setup'],
          options.storage,
        );
        notifyExperimentInputsChanged({ immediate: autoSolveSig(), resetCursor: true });
      },
      showToast,
    },
    resolveSweepOptions(options.sweepOptions),
  );

  // =========================================================================
  // Main-thread Render Loop (O(1) Transport + Demand-Driven Idle Hibernation)
  // =========================================================================

  function getRendererTargetFrameIntervalMs(activeRenderer: RendererEngine): number {
    if (typeof activeRenderer.getTargetFrameIntervalMs === 'function') {
      const interval = activeRenderer.getTargetFrameIntervalMs();
      if (Number.isFinite(interval) && interval >= 0) return interval;
    }
    const telInterval = activeRenderer.getGraphicsTelemetry?.()?.targetFrameIntervalMs;
    if (typeof telInterval === 'number' && Number.isFinite(telInterval) && telInterval >= 0) {
      return telInterval;
    }
    return computeFpsCapIntervalMs(graphicsSettingsSig().fpsCap);
  }

  function stepRenderLoop(nowMs: number): void {
    if (disposed) return;
    rafId = requestAnimationFrame(stepRenderLoop);
    const wallDtS = lastRafMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastRafMs) / 1000)) : 1 / 60;
    lastRafMs = nowMs;

    const b = episodeBundle();
    const track = getFocusedTrack(b);
    let playbackAdvanced = false;

    if (playState() === 'playing' && b && track && track.sampleCount > 1 && track.totalDurationS > 0) {
      const maxDur = track.totalDurationS;
      const sampleHz = b.sampleHz || 100;
      const prevT = cursorTimeS();
      const dtSim = wallDtS * playbackRateSig();
      let nextT = prevT + dtSim;
      let hitEndPause = false;

      if (nextT >= maxDur) {
        if (loopSig()) {
          nextT = maxDur > 0 ? nextT % maxDur : 0;
          pendingSeekDiscontinuity = true;
          accumulatedSimAdvanceS = 0;
        } else {
          nextT = maxDur;
          accumulatedSimAdvanceS += Math.max(0, maxDur - prevT);
          hitEndPause = true;
        }
      } else {
        accumulatedSimAdvanceS += dtSim;
      }

      const nextIdx = clamp(Math.round(nextT * sampleHz), 0, track.sampleCount - 1);
      batch(() => {
        setCursorTimeS(nextT);
        setCursorSampleIndex(nextIdx);
        if (hitEndPause) {
          setPlayState('paused');
        }
      });

      evaluateCurrentEpisodeFrame(hitEndPause);
      syncOscilloscopeCursorFromTransport(nextIdx, hitEndPause);
      multiLane.renderAll();
      if (bottomWidgetMode() === 'ggDiagram') {
        ggRenderer?.render();
      } else {
        frictionRenderer?.render();
      }
      if (hitEndPause) {
        refreshLaneDerivedSignals(nowMs);
      } else {
        syncMultiLaneDerivedThrottled(nowMs);
      }
      // VIEW-03: Continuous playback marks throttled `playbackRenderDirty` instead of
      // forcing an unthrottled render on every rAF tick, keeping `fpsCap` strictly enforced.
      playbackRenderDirty = true;
      playbackAdvanced = true;
    } else if (
      liveDerivedRefreshPending
      && (
        !Number.isFinite(lastLiveDerivedRefreshMs)
        || nowMs < lastLiveDerivedRefreshMs
        || nowMs - lastLiveDerivedRefreshMs >= LIVE_DERIVED_REFRESH_INTERVAL_MS
      )
    ) {
      refreshLaneDerivedSignals(nowMs);
    }

    // Fallback frame read for legacy mock-client tests that do not supply an EpisodeBundle.
    if (!b && !hasLatestFrame) {
      pullFallbackFrameFromClient(false);
    }

    if (renderer && (hasLatestFrame || cameraDirty) && !renderInFlight) {
      const steadyTrimFlowPreview =
        episodeMode() === 'steady_trim'
        && overlayVisibility().showAeroFlow
        && Math.abs(condition().speedKph) > 1;
      const isPlayingNow = playState() === 'playing' || playbackAdvanced;
      const hasVisualSettledCheck = typeof renderer.isVisualSettled === 'function';
      const isSettled = hasVisualSettledCheck ? renderer.isVisualSettled() : false;
      const needsRender =
        isPlayingNow
        || playbackRenderDirty
        || rigRenderDirty
        || cameraDirty
        || steadyTrimFlowPreview
        || !isSettled;

      if (needsRender) {
        const targetIntervalMs = getRendererTargetFrameIntervalMs(renderer);
        // Only discrete interactive changes (`rigRenderDirty`, `cameraDirty`) bypass `fpsCap`.
        const forceRender = rigRenderDirty || cameraDirty;
        if (shouldRenderRigFrame(nowMs, lastRigRenderMs, targetIntervalMs, forceRender)) {
          const rigDtS = Number.isFinite(lastRigRenderMs)
            ? Math.min(0.1, Math.max(0.001, (nowMs - lastRigRenderMs) / 1000))
            : wallDtS;
          const simAdvanceS =
            (isPlayingNow || playbackRenderDirty) && !pendingSeekDiscontinuity
              ? accumulatedSimAdvanceS
              : 0;
          const seekDiscontinuity = pendingSeekDiscontinuity;
          lastRigRenderMs = nowMs;
          rigRenderDirty = false;
          playbackRenderDirty = false;
          cameraDirty = false;
          pendingSeekDiscontinuity = false;
          accumulatedSimAdvanceS = 0;
          renderInFlight = true;

          const framePayload = hasLatestFrame
            ? {
                core: latestCore,
                extension: latestExtension,
                frameSeq: latestFrameSeq,
                simTime: cursorTimeS(),
              }
            : null;
          const renderOpts: RenderFrameOptions = {
            simAdvanceS,
            seekDiscontinuity,
            steadyTrimFlowPreview,
          };
          void renderer.renderFrame(framePayload, rigDtS, renderOpts).then(
            () => {
              if (renderer) {
                setGraphicsTelemetry(renderer.getGraphicsTelemetry());
              }
              if (hasLatestFrame && workerReady && !appReady()) {
                maybeFireAppReady();
              }
            },
            () => {
              // Ignore transient per-frame render failure.
            },
          ).finally(() => {
            renderInFlight = false;
          });
        }
      }
    }
  }

  function startLoop(): void {
    if (rafId !== 0 || typeof requestAnimationFrame === 'undefined') return;
    lastRafMs = 0;
    lastRigRenderMs = Number.NEGATIVE_INFINITY;
    rigRenderDirty = true;
    lastLiveDerivedRefreshMs = Number.NEGATIVE_INFINITY;
    liveDerivedRefreshPending = false;
    rafId = requestAnimationFrame(stepRenderLoop);
  }

  function stopLoop(): void {
    if (rafId !== 0 && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  // =========================================================================
  // Worker Boot, Backward-Compatible Transport Facades, Self-Tests, Poster, Dispose
  // =========================================================================

  async function bootWorker(): Promise<BackendReady> {
    if (disposed) {
      throw new ProtocolException('E_DISPOSED', 'Workstation store has been disposed');
    }
    setBootError(null);

    const shouldBootLegacySweepClient =
      Boolean(options.clientFactory)
      || (!hasExplicitEpisodeBackend && typeof Worker !== 'undefined');

    if (shouldBootLegacySweepClient) {
      const activeClient = options.clientFactory
        ? options.clientFactory()
        : createPhysicsWorkerClient({ requestTimeoutMs: 20_000, disposeTimeoutMs: 5_000 });
      client = activeClient;
      try {
        const cfg = getFullConfig();
        const ready = await activeClient.init({
          protocolVersion: 5,
          sessionId: `workstation-${Date.now()}`,
          epoch: 1,
          config: cfg,
          stepHz: EPISODE_STEP_HZ,
          seed: EPISODE_SEED,
          transport: 'auto',
          recordReplay: true,
        });
        if (disposed) {
          if (client === activeClient) client = null;
          try {
            await activeClient.dispose();
          } catch {
            // Ignore disposal errors after store teardown.
          }
          throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during worker boot');
        }
        // Always keep legacy Sweep client paused — v0.10.0 never runs an infinite 60Hz live clock!
        if (typeof activeClient.control === 'function') {
          await activeClient.control('pause');
          if (disposed) {
            if (client === activeClient) client = null;
            try {
              await activeClient.dispose();
            } catch {
              // Ignore disposal errors after store teardown.
            }
            throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during worker pause');
          }
        }
        workerReady = true;
        bootMilestones.transport = ready.transport;
        syncBootGlobal();
        batch(() => {
          setSpec({ ...ready.config.spec });
          setSetup({ ...ready.config.setup });
          setCondition({ ...ready.config.condition, venue: 'rig' });
          setInput({ ...ready.config.input });
          setRevisions({ ...ready.revisions });
          setPhysicsConfigHash(ready.physicsConfigHash);
          setExperimentConfigHash(ready.experimentConfigHash);
          setStaticFeatures(ready.staticFeatures);
          setTransportMode(ready.transport);
          setWarnings(ready.warnings);
          setPlayState('paused');
        });
        maybeFireShellReady();

        if (canAutoRunEpisodeSolver) {
          try {
            await triggerEpisodeSolve({
              resetCursor: true,
              autoPlay: false,
              resetViewport: true,
            });
          } catch {
            // Pure mock-client tests without WASM bindings fall back cleanly to client frame reads.
            pullFallbackFrameFromClient(true);
          }
        } else {
          pullFallbackFrameFromClient(true);
        }
        return ready;
      } catch (error) {
        if (client === activeClient) {
          client = null;
        }
        try {
          await activeClient.dispose();
        } catch {
          // Ignore cleanup errors on failed boot.
        }
        if (!disposed) {
          const msg = error instanceof Error ? error.message : String(error);
          setBootError(msg);
        }
        throw error;
      }
    }

    // Standalone Episode-only boot (e.g. Node/Tauri/test store with episodeSolver/episodeWorkerClient/episodeBindings)
    try {
      const solved = await triggerEpisodeSolve({
        resetCursor: true,
        autoPlay: false,
        resetViewport: true,
      });
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during episode boot');
      }
      const focused = getFocusedTrack(solved);
      const cfg = getFullConfig();
      const mode: TransportMode = 'transferable';
      workerReady = true;
      bootMilestones.transport = mode;
      syncBootGlobal();
      batch(() => {
        setTransportMode(mode);
        if (focused?.staticFeatures) {
          setStaticFeatures(focused.staticFeatures);
        }
        setPlayState('paused');
      });
      maybeFireShellReady();
      return {
        protocolVersion: 5,
        sessionId: `episode-workstation-${Date.now()}`,
        epoch: 1,
        backend: desktop ? 'tauri-hybrid' : 'wasm-worker',
        transport: mode,
        capabilities: {
          sharedTransport: false,
          transferableTransport: true,
          nativeSweep: desktop,
          workerPoolSweep: !desktop,
          maxSweepWorkers: 4,
        },
        config: cfg,
        revisions: revisions(),
        physicsConfigHash: physicsConfigHash(),
        experimentConfigHash: experimentConfigHash(),
        effectiveStep: 0,
        inputEventSeq: 0,
        staticFeatures: focused?.staticFeatures ?? staticFeatures()!,
        warnings: [...warnings()],
      };
    } catch (error) {
      if (!disposed) {
        const msg = error instanceof Error ? error.message : String(error);
        setBootError(msg);
      }
      throw error;
    }
  }

  async function play(): Promise<void> {
    transport.play();
  }

  async function pause(): Promise<void> {
    transport.pause();
  }

  async function toggleRunning(): Promise<void> {
    transport.togglePlay();
  }

  async function stepFrame(direction: 'forward' | 'backward'): Promise<void> {
    transport.step(direction === 'forward' ? 1 : -1);
  }

  async function setPlaybackRate(rate: PlaybackRate): Promise<void> {
    transport.setPlaybackRate(rate);
    if (client && client.isReady && typeof client.setPlaybackRate === 'function') {
      await client.setPlaybackRate(rate);
    }
  }

  async function resetDynamics(): Promise<void> {
    transport.resetToStart();
  }

  async function runSelfTests(): Promise<SelfTestReport | null> {
    setSelfTestOpen(true);
    setSelfTestLoading(true);
    setSelfTestError(null);
    try {
      let report: SelfTestReport | null = null;
      if (canAutoRunEpisodeSolver && typeof episodeSolverHost.runSelfTests === 'function') {
        try {
          report = await episodeSolverHost.runSelfTests(getFullConfig());
        } catch (episodeErr) {
          if (client && client.isReady && typeof client.runSelfTests === 'function') {
            report = await client.runSelfTests({
              revisions: revisions(),
              physicsConfigHash: physicsConfigHash(),
            });
          } else {
            throw episodeErr;
          }
        }
      } else if (client && client.isReady && typeof client.runSelfTests === 'function') {
        report = await client.runSelfTests({
          revisions: revisions(),
          physicsConfigHash: physicsConfigHash(),
        });
      } else {
        setSelfTestLoading(false);
        return null;
      }
      setSelfTestReport(report);
      return report;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setSelfTestError(msg);
      return null;
    } finally {
      setSelfTestLoading(false);
    }
  }

  function buildPosterConfigForTrack(
    focusedTrack: EpisodeTrackDataV1 | null,
    units: LoadUnit,
  ): RigConfigV3 {
    const posterView: ViewV3 = { ...RIG_DEFAULTS.view, units };
    if (focusedTrack) {
      const snap = focusedTrack.geometrySnapshot.configSnapshot;
      if (snap) {
        return {
          spec: { ...snap.spec },
          setup: { ...snap.setup },
          condition: { ...snap.condition },
          input: snap.input ? { ...snap.input } : { ...RIG_DEFAULTS.input },
          view: posterView,
        };
      }
      const meta = lastSolvedTracksMeta.get(focusedTrack.id);
      const geom = focusedTrack.geometrySnapshot;
      const baseSetup: SetupV3 = meta ? { ...meta.setup } : { ...RIG_DEFAULTS.setup };
      return {
        spec: { ...geom.spec },
        setup: {
          ...baseSetup,
          fuelMass: geom.setup.fuelMass,
          frontWeightPct: geom.setup.frontWeightPct,
          cgHeight: geom.setup.cgHeight,
          cgLateral: geom.setup.cgLateral,
          arbFront: geom.setup.arbFront,
          arbRear: geom.setup.arbRear,
          tireCompound: geom.setup.tireCompound,
        },
        condition: {
          ...lastSolvedCondition,
          slope: geom.slope,
          bank: geom.bank,
          venue: geom.venue,
        },
        input: lastSolvedInput ? { ...lastSolvedInput } : { ...RIG_DEFAULTS.input },
        view: posterView,
      };
    }
    return {
      ...getFullConfig(),
      view: posterView,
    };
  }

  async function exportPoster(posterOpts?: { readonly download?: boolean }): Promise<PosterExportResult | null> {
    if (!renderer) {
      showToast('3D 视口尚未就绪，无法导出海报');
      return null;
    }
    const b = episodeBundle();
    const focusedTrack = getFocusedTrack(b);
    const capturedSimTime = cursorTimeS();
    const units = view().units;

    // IO-03: Capture solved focused-track config & exact same-frame core snapshot synchronously
    // so uncommitted left-pane drafts or playback ticks cannot mix mismatched parameters.
    let frameCore: Float64Array | null = null;
    if (b && focusedTrack && focusedTrack.sampleCount > 0) {
      const evalCore = new Float64Array(CORE_FRAME_WORD_COUNT);
      const evalExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
      evaluateEpisodeFrameAtTime(
        focusedTrack.framesF64,
        focusedTrack.sampleCount,
        b.sampleHz,
        capturedSimTime,
        playState() === 'paused',
        evalCore,
        evalExt,
      );
      frameCore = evalCore;
    } else if (hasLatestFrame) {
      frameCore = latestCore.slice();
    }

    const posterConfig = buildPosterConfigForTrack(focusedTrack, units);
    const posterStaticFeatures = focusedTrack ? focusedTrack.staticFeatures : staticFeatures();

    const captured = await renderer.captureFrameCanvas();
    const core = frameCore;
    const vx = core ? (core[CORE_FRAME_OFFSETS.vel_road + 0] ?? 0) : 0;
    const vz = core ? (core[CORE_FRAME_OFFSETS.vel_road + 2] ?? 0) : 0;
    const speedKph = Math.hypot(vx, vz) * 3.6;
    const res = await exportEngineeringPoster({
      source: captured,
      sourceWidth: captured.width,
      sourceHeight: captured.height,
      config: posterConfig,
      units,
      staticFeatures: posterStaticFeatures,
      telemetry: {
        simTime: capturedSimTime,
        speedKph,
        rideHeightFrontMm: core
          ? (core[CORE_FRAME_OFFSETS.ride_height_mm + 0] ?? posterConfig.setup.rideHeightF)
          : posterConfig.setup.rideHeightF,
        rideHeightRearMm: core
          ? (core[CORE_FRAME_OFFSETS.ride_height_mm + 1] ?? posterConfig.setup.rideHeightR)
          : posterConfig.setup.rideHeightR,
        downforceN: core ? (core[CORE_FRAME_OFFSETS.aero_downforce_n] ?? 0) : 0,
        dragN: core ? (core[CORE_FRAME_OFFSETS.aero_drag_n] ?? 0) : 0,
        normalLoads: core
          ? [
              core[CORE_FRAME_OFFSETS.normal_load + 0] ?? 0,
              core[CORE_FRAME_OFFSETS.normal_load + 1] ?? 0,
              core[CORE_FRAME_OFFSETS.normal_load + 2] ?? 0,
              core[CORE_FRAME_OFFSETS.normal_load + 3] ?? 0,
            ]
          : [0, 0, 0, 0],
        accelLongG: core ? (core[CORE_FRAME_OFFSETS.accel_g + 0] ?? 0) : 0,
        accelLatG: core ? (core[CORE_FRAME_OFFSETS.accel_g + 1] ?? 0) : 0,
      },
      palette: posterPalette,
      fileSink,
      triggerDownload: posterOpts?.download ?? true,
    });
    if (res.saved === false) {
      showToast('已取消导出工程海报');
    } else {
      showToast(`工程海报已导出：${res.fileName}`);
    }
    return res;
  }

  function loadSyntheticSeriesForBenchmark(count: number = OSCILLOSCOPE_CAPACITY, pinBaseline = false): number {
    const n = Math.max(1, Math.min(OSCILLOSCOPE_CAPACITY, Math.trunc(count)));
    const words = new Float64Array(n * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < n; i += 1) {
      const off = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      const t = i * 0.01;
      const w1 = Math.sin(t * 2.4);
      const w2 = Math.cos(t * 1.7);
      const w3 = Math.sin(t * 5.2) * 0.35;
      words[off + 0] = i + 1;
      words[off + 1] = t;
      words[off + 2] = i * 5;
      words[off + 3] = 0;
      words[off + 4] = (i % 400 >= 120 && i % 400 < 126) ? 1 : 0;
      words[off + 5] = -4.5 + w1 * 3.8 + w3;
      words[off + 6] = -0.35 + w2 * 0.85;
      words[off + 7] = w1 * 1.45;
      words[off + 8] = 27.0 + w2 * 4.2;
      words[off + 9] = 42.0 - w2 * 4.5;
      words[off + 10] = i * 0.55;
      words[off + 11] = Math.sin(t * 0.35) * 4.0;
      for (let c = 0; c < 4; c += 1) {
        const side = c % 2 === 0 ? -1 : 1;
        const front = c < 2 ? 1 : -1;
        const fz = 2250 + front * w2 * 480 + side * w1 * 620 + w3 * 120;
        const fMax = fz * 1.48;
        const fx = front * w2 * 950;
        const fy = w1 * 1450;
        const usage = fMax > 1 ? Math.hypot(fx, fy) / fMax : 0;
        words[off + 12 + c] = fz;
        words[off + 16 + c] = w3 * 8;
        words[off + 20 + c] = 8 + w1 * 5 * side;
        words[off + 24 + c] = Math.max(2, 24 - Math.abs(w1 * 12));
        words[off + 28 + c] = fz * 0.78;
        words[off + 32 + c] = w3 * 420;
        words[off + 36 + c] = side * w1 * 360;
        words[off + 40 + c] = 0;
        words[off + 44 + c] = 200 + w2 * 45;
        words[off + 48 + c] = fx;
        words[off + 52 + c] = fy;
        words[off + 56 + c] = fMax;
        words[off + 60 + c] = usage;
      }
      words[off + 64] = 200 + w2 * 45;
      words[off + 65] = w2 * 1.8;
      words[off + 66] = w1 * 2.4;
      words[off + 67] = w1 * 18;
      words[off + 68] = w1 * 0.8;
      words[off + 69] = w1 * 3.5;
      words[off + 70] = 4800 + w2 * 1400;
      words[off + 71] = 1550 + w2 * 420;
    }

    const synthSeries = OscilloscopeSeries.fromFlatWords(words, n, {
      totalSampleCount: n,
      sampleHz: 100,
      totalDurationS: (n - 1) / 100,
    });
    syntheticFallbackSeries = synthSeries;

    let baseSeries: OscilloscopeSeries | null = null;
    if (pinBaseline) {
      const baseWords = new Float64Array(words);
      for (let i = 0; i < n; i += 1) {
        const off = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
        baseWords[off + 8] = words[off + 8]! + 1.5;
        for (let c = 0; c < 4; c += 1) {
          baseWords[off + 12 + c] = words[off + 12 + c]! * 0.96;
        }
      }
      baseSeries = OscilloscopeSeries.fromFlatWords(baseWords, n, {
        totalSampleCount: n,
        sampleHz: 100,
        totalDurationS: (n - 1) / 100,
      });
      setBaselineASig({
        label: 'Benchmark Baseline A',
        pinnedAtIso: new Date().toISOString(),
        sampleCount: baseSeries.count,
        durationSec: baseSeries.durationSec,
        series: baseSeries,
        summary: computeSeriesSummary(baseSeries),
      });
    }

    multiLane.setSeries(synthSeries, baseSeries);
    multiLane.resetView();
    multiLane.setCursorIndex(n - 1, false, 'programmatic');
    multiLane.renderAll();
    frictionRenderer?.render();
    ggRenderer?.render();
    refreshLaneDerivedSignals();
    return n;
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    compareRequestSeq += 1;
    activeSolveEpoch = ++episodeEpochCounter;
    const cancelTarget = inFlightSolveEpoch;
    inFlightSolveEpoch = null;
    cancelPendingSolveTimers();
    stopLoop();
    dismissToast();
    rigViewport.unmountViewport();
    for (const obs of laneResizeObservers.values()) {
      obs.disconnect();
    }
    laneResizeObservers.clear();
    frictionResizeObserver?.disconnect();
    frictionResizeObserver = null;
    ggResizeObserver?.disconnect();
    ggResizeObserver = null;
    presetCompareWorkerClient?.dispose();
    presetCompareWorkerClient = null;
    multiLane.dispose();
    frictionRenderer?.dispose();
    frictionRenderer = null;
    ggRenderer?.dispose();
    ggRenderer = null;
    await sweep.dispose();
    if (cancelTarget !== null) {
      await episodeSolverHost.cancel(cancelTarget).catch(() => undefined);
    }
    if (!options.episodeSolver && typeof episodeSolverHost.dispose === 'function') {
      await episodeSolverHost.dispose().catch(() => undefined);
    }
    if (client) {
      const c = client;
      client = null;
      try {
        await c.dispose();
      } catch {
        // Ignore already-disposed client.
      }
    }
  }

  const store: WorkstationStore = {
    physicsEpisode,
    transport,
    viewportObserver,
    setupTabs,
    excitationTabs,
    oscilloscopeStack,
    rigViewport,
    graphicsSettings,
    sweep,

    workspaceMode,
    leftBenchMode,
    // Backward-compatible facades delegating strictly to TimelineTransportController
    running: () => playState() === 'playing',
    playbackRate: playbackRateSig,
    simTime: cursorTimeS,
    // Worker replay lock permanently retired in v0.10.0 (`E_BUSY` eradicated)
    replaySession: () => null,
    staticFeatures,
    revisions,
    physicsConfigHash,
    experimentConfigHash,
    warnings,
    shellReady,
    appReady,
    bootError,
    transportMode,
    capabilities,

    selfTestOpen,
    selfTestLoading,
    selfTestReport,
    selfTestError,
    toastMessage,

    setWorkspaceMode,
    setLeftBenchMode,
    markShellMounted(): void {
      shellMounted = true;
      maybeFireShellReady();
    },
    bootWorker,
    play,
    pause,
    toggleRunning,
    stepFrame,
    setPlaybackRate,
    resetDynamics,
    runSelfTests,
    setSelfTestOpen,
    exportPoster,
    showToast,
    dismissToast,
    dispose,
  };

  workstationDiagnostics.set(store, {
    getBootMilestones: () => ({ ...bootMilestones }),
    getLatestFrameBuffers: () => (
      hasLatestFrame
        ? {
            core: latestCore,
            extension: latestExtension,
            frameSeq: latestFrameSeq,
            simTime: cursorTimeS(),
          }
        : null
    ),
    getRendererStats: () => (renderer ? renderer.getStats() : null),
    getGraphicsTelemetry: () => (renderer ? renderer.getGraphicsTelemetry() : graphicsTelemetry()),
    getPickingStats: () => (renderer ? renderer.getPickingStats() : pickingStats()),
    getOscPerfStats: () => ({
      multiLane: multiLane.getPerfStats(),
      friction: frictionRenderer ? frictionRenderer.getPerfStats() : null,
      gg: ggRenderer ? ggRenderer.getPerfStats() : null,
    }),
    resetOscPerfStats: () => {
      for (const lane of multiLane.getLaneConfigs()) {
        multiLane.getLaneRenderer(lane.id)?.resetPerfStats();
      }
      frictionRenderer?.resetPerfStats();
    },
    getLiveSeries: () => getPrimaryDisplaySeries() ?? new OscilloscopeSeries(1),
    getActiveSeries: () => getPrimaryDisplaySeries() ?? new OscilloscopeSeries(1),
    loadSyntheticSeries: loadSyntheticSeriesForBenchmark,
    captureSnapshot: async () => (client && client.isReady ? client.captureSnapshot() : null),
    pullLatestFrame: (forceSync = true) => pullFallbackFrameFromClient(forceSync),
    getMultiLane: () => multiLane,
    getFrictionRenderer: () => frictionRenderer,
    getGgRenderer: () => ggRenderer,
  });

  return store;
}

interface WorkstationDiagnostics {
  readonly getBootMilestones: () => {
    readonly shellReadyMs: number | null;
    readonly appReadyMs: number | null;
    readonly transport: TransportMode | null;
    readonly backend: 'webgpu' | 'webgl2' | null;
    readonly deferredNoHwGpu: boolean;
    readonly gpuAdapterInfo: string | null;
  };
  readonly getLatestFrameBuffers: () => {
    readonly core: Float64Array;
    readonly extension: Float64Array;
    readonly frameSeq: number;
    readonly simTime: number;
  } | null;
  readonly getRendererStats: () => ReturnType<RendererEngine['getStats']> | null;
  readonly getGraphicsTelemetry: () => GraphicsTelemetryStats;
  readonly getPickingStats: () => PickingStats;
  readonly getOscPerfStats: () => {
    readonly multiLane: ReturnType<MultiLaneOscilloscope['getPerfStats']>;
    readonly friction: ReturnType<FrictionCirclesRenderer['getPerfStats']> | null;
    readonly gg: ReturnType<GgDiagramRenderer['getPerfStats']> | null;
  };
  readonly resetOscPerfStats: () => void;
  readonly getLiveSeries: () => OscilloscopeSeries;
  readonly getActiveSeries: () => OscilloscopeSeries;
  readonly loadSyntheticSeries: (count?: number, pinBaseline?: boolean) => number;
  readonly captureSnapshot: () => Promise<unknown>;
  readonly pullLatestFrame: (forceSync?: boolean) => boolean;
  readonly getMultiLane: () => MultiLaneOscilloscope;
  readonly getFrictionRenderer: () => FrictionCirclesRenderer | null;
  readonly getGgRenderer: () => GgDiagramRenderer | null;
}

const workstationDiagnostics = new WeakMap<WorkstationStore, WorkstationDiagnostics>();

let singletonWorkstationStore: WorkstationStore | null = null;

function createWorkstationSmokeAdapter(store: WorkstationStore): WorkbenchSmokeHost {
  const diag = workstationDiagnostics.get(store);
  return {
    shellReady: () => store.shellReady(),
    appReady: () => store.appReady(),
    bootError: () => store.bootError(),
    activeBackend: () => store.graphicsSettings.activeBackend(),
    getBootMilestones: () => {
      if (diag) return diag.getBootMilestones();
      const tel = store.graphicsSettings.telemetry();
      const backend = store.graphicsSettings.activeBackend();
      return {
        shellReadyMs: store.shellReady() ? performance.now() : null,
        appReadyMs: store.appReady() ? performance.now() : null,
        transport: store.transportMode(),
        backend: backend === 'initializing' ? null : backend,
        deferredNoHwGpu: false,
        gpuAdapterInfo: tel.adapterName || null,
      };
    },
    exportSetupJson: () => store.setupTabs.exportPresetJson(),
    importSetupJson: async (jsonText: string) => {
      await store.setupTabs.importPresetJson(jsonText);
    },
    runPresetCompare: async () => {
      const ids = store.setupTabs.presets().slice(0, 2).map((p) => p.id);
      const tracks = await store.oscilloscopeStack.runPresetCompare(ids);
      return tracks.map((t) => ({ presetId: t.presetId, sampleCount: t.sampleCount }));
    },
    applyGraphicsPreset: (tier) => {
      const applied = store.graphicsSettings.setPreset(tier);
      return { preset: applied.preset, shadowResolution: applied.shadowResolution };
    },
    sweep: {
      setGridSize: (id) => store.sweep.setGridSize(id),
      setManeuver: (id) => store.sweep.setManeuver(id),
      startSweep: () => store.sweep.startSweep(),
      applyCell: (ix, iy) => store.sweep.applyCell(ix, iy),
      isNativeBackend: () => store.sweep.isNativeBackend(),
    },
    oscilloscope: {
      loadSyntheticSeriesForBenchmark: (count = 6_000, pinBaseline = false) =>
        diag ? diag.loadSyntheticSeries(count, pinBaseline) : count,
      exportReplayFile: (
        format: ReplayExportFormat = 'fs01replay',
        compression: ReplayCompression = 'none',
        triggerDownload = false,
      ) =>
        store.oscilloscopeStack.exportReplayFile(format, compression, triggerDownload),
      importReplayFile: (input: File | ArrayBuffer | Uint8Array) =>
        store.oscilloscopeStack.importReplayFile(input),
      returnToLive: () => store.oscilloscopeStack.returnToLive(),
    },
  };
}

export function getWorkstationStore(): WorkstationStore {
  if (!singletonWorkstationStore) {
    singletonWorkstationStore = createWorkstationStore();
    const diag = workstationDiagnostics.get(singletonWorkstationStore);
    if (typeof window !== 'undefined' && diag) {
      const win = window as unknown as Record<string, unknown>;
      win.__FS01_WORKSTATION__ = {
        store: singletonWorkstationStore,
        getBootMilestones: diag.getBootMilestones,
        getLatestFrameBuffers: diag.getLatestFrameBuffers,
        getRendererStats: diag.getRendererStats,
        getGraphicsTelemetry: diag.getGraphicsTelemetry,
        getPickingStats: diag.getPickingStats,
        captureSnapshot: diag.captureSnapshot,
        pullLatestFrame: diag.pullLatestFrame,
        exportPoster: (download = false) => singletonWorkstationStore!.exportPoster({ download }),
      };
      win.__FS01_OSC__ = {
        controller: singletonWorkstationStore.oscilloscopeStack,
        getMultiLane: diag.getMultiLane,
        getFrictionRenderer: diag.getFrictionRenderer,
        getGgRenderer: diag.getGgRenderer,
        getPerfStats: diag.getOscPerfStats,
        resetPerfStats: diag.resetOscPerfStats,
        getLiveSeries: diag.getLiveSeries,
        getActiveSeries: diag.getActiveSeries,
        loadSyntheticSeries: diag.loadSyntheticSeries,
        exportReplayFile: (
          format: ReplayExportFormat = 'fs01replay',
          compression: ReplayCompression = 'none',
          download = false,
        ) => singletonWorkstationStore!.oscilloscopeStack.exportReplayFile(format, compression, download),
        importReplayFile: (data: File | ArrayBuffer | Uint8Array) =>
          singletonWorkstationStore!.oscilloscopeStack.importReplayFile(data),
        captureSnapshot: diag.captureSnapshot,
      };
      win.__FS01_SWEEP__ = {
        controller: singletonWorkstationStore.sweep,
        getPerfStats: () => singletonWorkstationStore!.sweep.getPerfStats(),
        getCompletedResult: () => singletonWorkstationStore!.sweep.getCompletedResult(),
        getCompletedRequest: () => singletonWorkstationStore!.sweep.getCompletedRequest(),
      };
    }
    if (isTauriDesktop()) {
      startDesktopSmokeDriverIfConfigured(createWorkstationSmokeAdapter(singletonWorkstationStore));
    }
  }
  return singletonWorkstationStore;
}
