import { batch, createSignal } from 'solid-js';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEFAULT_DEPARTURE_DIAGNOSIS,
  DEFAULT_GRAPHICS_SETTINGS,
  EXCITATION_PROGRAM_LIMITS,
  FRAME_EXTENSION_WORD_COUNT,
  GRAPHICS_SETTINGS_PRESETS,
  ProtocolException,
  SUBSYSTEM_IDS,
  SUBSYSTEM_METADATA_LIST,
  SUBSYSTEM_REGISTRY,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  createEmptyExcitationProgram,
  createLinearPiecewiseCurve,
  createNoDepartureDiagnosis,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  resolveGraphicsSettings,
  type BackendReady,
  type BuiltinGraphicsPresetTier,
  type ConditionV3,
  type ConfigWarning,
  type CurveSegmentV1,
  type DepartureDiagnosisV1,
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
  type ReplaySessionInfo,
  type RevisionToken,
  type RigConfigV3,
  type SelfTestReport,
  type SetupV3,
  type SpecV3,
  type StaticFeatures,
  type SubsystemId,
  type TransportMode,
  type ViewV3,
  type WheelDispatchMode,
} from '@fs01/protocol';
import {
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
  formatDepartureReason,
  type CaliperIntervalStats,
  type CaliperRange,
  type DeltaModeConfig,
  type FrictionCirclesRenderer,
  type GgDiagramSnapshot,
  type KeypointAnchor,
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
  RendererEngine,
  RendererInitOptions,
  RendererOverlayVisibility,
} from '@fs01/renderer';
import { createPhysicsWorkerClient } from '../../runtime/worker-client';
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
import type { WasmBindings } from '../../runtime/wasm/adapter';
import { createDefaultSweepPoolFactory } from './sweep-runtime';
import {
  createDesktopFileSink,
  createDesktopNativeSweepRunnerFactory,
} from './platform-ports';
import {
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
import {
  createReplayOscilloscopeController,
  type PinnedBaselineA,
  type ReplayImportResult,
  type ReplayOscilloscopeController,
} from '../../domain/replay/controller';
import {
  createSweepController,
  type SweepController,
  type SweepControllerOptions,
} from '../../domain/sweep/controller';
import {
  addCurveKeyframe,
  applyWheelDispatch,
  cloneExcitationProgram,
  clonePiecewiseCurve,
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
  getSketchPlate,
  importExcitationPresetJson,
  importVehiclePresetJson,
  loadExcitationPresetLibrary,
  loadPersistedGraphicsSettings,
  loadVehiclePresetLibrary,
  markSketchPlateVideoError,
  moveCurveKeyframe,
  persistGraphicsSettings,
  resetSubsystemToBaseline,
  saveExcitationPreset,
  saveVehiclePreset,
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
  type PresetComparisonTrack,
  type RigViewportController,
  type SetupTabsController,
  type SketchPlateDescriptor,
  type SketchPlatePlaybackState,
  type VehicleTuningPreset,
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

function extractDepartureFromSeries(series: OscilloscopeSeries | null): DepartureDiagnosisV1 {
  if (!series || series.count === 0) return createNoDepartureDiagnosis();
  const O = TELEMETRY_SAMPLE_V6_OFFSETS;
  const stride = series.sampleStride;
  const cap = series.capacity;
  const head = series.head;
  const words = series.words;

  for (let i = 0; i < series.count; i += 1) {
    const slot = head + i;
    const base = (slot >= cap ? slot - cap : slot) * stride;
    const flags = words[base + O.flags]!;
    const kind = decodeTelemetrySampleDepartureKind(flags);
    if (kind !== 'none') {
      const wheel = decodeTelemetrySampleLockWheel(flags);
      const t = series.getRelativeTimeAt(i);
      const x = words[base + O.pos_x_m]!;
      return {
        kind,
        triggerTimeS: Number.isFinite(t) ? t : null,
        triggerDistanceM: Number.isFinite(x) ? x : null,
        wheel,
        reason: formatDepartureReason(kind, wheel),
        detail: `t=${t.toFixed(2)}s`,
      };
    }
  }
  return createNoDepartureDiagnosis();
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

/**
 * Composition root for the v0.9.0 desktop workstation architecture.
 * Wires all 5 orthogonal domain controllers (`setupTabs`, `excitationTabs`,
 * `oscilloscopeStack`, `rigViewport`, `graphicsSettings`) against M1 physics/comparison,
 * M2 renderer/17-OBB/force-layers/graphics, M3 multi-lane oscilloscope/G-G/keypoints,
 * plus replay, sweep, self-test, poster, and desktop bridges.
 */
export function createWorkstationStore(options: WorkstationStoreOptions = {}): WorkstationStore {
  const posterPalette = options.posterPalette ?? createPosterPalette(OSCILLOSCOPE_PALETTE);
  const desktop = isTauriDesktop();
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
  const [running, setRunning] = createSignal(true);
  const [playbackRate, setPlaybackRateSignal] = createSignal<PlaybackRate>(persisted.config.view.playbackRate);
  const [simTime, setSimTime] = createSignal(0);
  const [replaySession, setReplaySession] = createSignal<ReplaySessionInfo | null>(null);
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

  // Runtime handles & latest frame snapshot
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
  let cameraDirty = false;
  let renderInFlight = false;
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
  let presetCompareWorkerClient: PresetCompareWorkerClient | null = null;

  function executePresetComparison(request: PresetCompareRequest): Promise<PresetCompareResult> {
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

  function pullLatestFrame(forceSync = false): boolean {
    if (!client || !client.isReady) return false;
    const frame = client.readLatestFrame();
    if (frame) {
      try {
        frame.read((core, extension) => {
          latestCore.set(core);
          latestExtension.set(extension);
        });
        latestFrameSeq = frame.frameSeq;
        hasLatestFrame = true;
        if (forceSync) {
          rigRenderDirty = true;
        }
      } finally {
        frame.release();
      }
      const t = latestCore[CORE_FRAME_OFFSETS.sim_time];
      if (t !== undefined && Number.isFinite(t)) {
        setSimTime(t);
      }
      return true;
    }
    if (forceSync && hasLatestFrame) {
      rigRenderDirty = true;
      const t = latestCore[CORE_FRAME_OFFSETS.sim_time];
      if (t !== undefined && Number.isFinite(t)) {
        setSimTime(t);
      }
      return true;
    }
    return false;
  }

  async function applyConfigureNow(
    patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> },
    persistGroups: readonly PersistenceGroup[],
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

    if (client && client.isReady) {
      try {
        const ack = await client.configure(effectivePatch, revisions());
        batch(() => {
          setSpec({ ...ack.config.spec });
          setSetup({ ...ack.config.setup });
          setCondition({ ...ack.config.condition, venue: 'rig' });
          setRevisions({ ...ack.revisions });
          setPhysicsConfigHash(ack.physicsConfigHash);
          setExperimentConfigHash(ack.experimentConfigHash);
          setStaticFeatures(ack.staticFeatures);
          setWarnings(ack.warnings);
        });
        renderer?.applyConfig(getFullConfig());
        rigRenderDirty = true;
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
      renderer?.applyConfig(getFullConfig());
      rigRenderDirty = true;
    }

    if (persistGroups.length > 0) {
      persistRigLayers(getFullConfig(), persistGroups, options.storage);
    }
  }

  function enqueueConfigure(
    patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> },
    persistGroups: readonly PersistenceGroup[],
  ): Promise<void> {
    return enqueueConfigTask(() => applyConfigureNow(patch, persistGroups));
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
    // Closing a `+` tuning tab resets all fields of that subsystem back to factory baseline.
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
      const owner = SUBSYSTEM_IDS.find((id) => SUBSYSTEM_REGISTRY[id].specFields.includes(key));
      if (owner) openSetupTab(owner);
      setActiveVehiclePresetId(null);
      await enqueueConfigure({ spec: { [key]: value } as Partial<SpecV3> }, ['setup']);
    },

    async updateSetupField<K extends keyof SetupV3>(key: K, value: SetupV3[K]): Promise<void> {
      const owner = SUBSYSTEM_IDS.find((id) => SUBSYSTEM_REGISTRY[id].setupFields.includes(key));
      if (owner) openSetupTab(owner);
      setActiveVehiclePresetId(null);
      await enqueueConfigure({ setup: { [key]: value } as Partial<SetupV3> }, ['setup']);
    },

    async patchSubsystem(
      subsystemId: SubsystemId,
      patch: { readonly spec?: Partial<SpecV3>; readonly setup?: Partial<SetupV3> },
    ): Promise<void> {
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
      );
      showToast(`已载入调校预设：${preset.name}`);
    },

    savePreset(name: string, saveOpts?: { readonly id?: string; readonly description?: string }): VehicleTuningPreset {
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
      showToast(`已保存调校预设：${result.saved.name}`);
      return result.saved;
    },

    deletePreset(presetId: string): boolean {
      const result = deleteVehiclePreset(vehiclePresets(), presetId, options.storage);
      if (!result.deleted) return false;
      batch(() => {
        setVehiclePresets(result.presets);
        if (activeVehiclePresetId() === presetId) {
          setActiveVehiclePresetId(null);
        }
        setComparePresetIdsSignal((prev) => prev.filter((id) => id !== presetId));
      });
      return true;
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
      await setupTabs.applyPreset(saved.saved.id);
      return {
        preset: saved.saved,
        warnings: imported.warnings,
        migratedProvingGround: false,
      };
    },
  };

  // =========================================================================
  // 2. ExcitationTabsController (ConditionV3 Baseline + Fan-Curve + Presets)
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
  const [isProgramActive, setIsProgramActive] = createSignal<boolean>(
    persisted.config.input.program != null || persisted.config.input.excitation != null,
  );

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
        if (mode === 'independent') {
          const corners = next.road ? [...next.road.corners] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null] : [null, null, null, null] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
          corners[target.corner] = cloned;
          next.road = { dispatchMode: 'independent', corners };
        } else {
          next.road = {
            dispatchMode: mode,
            corners: applyWheelDispatch(cloned, mode, 0),
          };
        }
        break;
      }
      case 'grip': {
        const mode = next.grip?.dispatchMode ?? 'right';
        if (mode === 'independent') {
          const corners = next.grip ? [...next.grip.corners] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null] : [null, null, null, null] as [PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null, PiecewiseCurveV1 | null];
          corners[target.corner] = cloned;
          next.grip = { dispatchMode: 'independent', corners };
        } else {
          next.grip = {
            dispatchMode: mode,
            corners: applyWheelDispatch(cloned, mode, 1.0),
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
    const current = program();
    const yRange = getTargetYRange(target);
    const limits: CurveEditLimits = {
      minX: 0,
      maxX: current.span,
      minY: yRange[0],
      maxY: yRange[1],
    };
    const existing = getCurveByTarget(current, target) ?? defaultCurveForDimension(target.dimension, current.span);
    const updated = mutator(existing, limits);
    setProgram(setCurveByTarget(current, target, updated));
    setActiveExcitationPresetId(null);
  }

  function openDimension(dimension: ExcitationDimensionId): void {
    const cur = program();
    const next = cloneExcitationProgram(cur);
    if (dimension === 'road' && !next.road) {
      const curve = defaultCurveForDimension('road', next.span);
      next.road = { dispatchMode: 'all', corners: applyWheelDispatch(curve, 'all', 0) };
    } else if (dimension === 'grip' && !next.grip) {
      const curve = defaultCurveForDimension('grip', next.span);
      next.grip = { dispatchMode: 'right', corners: applyWheelDispatch(curve, 'right', 1.0) };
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
      setProgram(next);
      setOpenExcTabs((prev) => (prev.includes(dimension) ? prev : [...prev, dimension]));
      setActiveExcTab(dimension);
      setLeftBenchMode('excitation');
    });
  }

  function closeDimension(dimension: ExcitationDimensionId): void {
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
  }

  function injectProgram(injectOpts?: { readonly loop?: boolean }): Promise<void> {
    const activeProgram = cloneExcitationProgram(program());
    const loop = injectOpts?.loop ?? false;
    return enqueueConfigTask(async () => {
      if (disposed) return;
      const nextInput: InputV3 = {
        ...input(),
        excitationLoop: loop,
        excitation: null,
        program: activeProgram,
      };
      batch(() => {
        setInput(nextInput);
        setIsProgramActive(true);
      });
      if (client && client.isReady) {
        await applyConfigureNow({ condition: { ...condition(), venue: 'rig' } }, ['condition']);
        if (disposed || !client || !client.isReady) return;
        const ack = await client.setInput({
          excitationLoop: loop,
          excitation: null,
          program: activeProgram,
        });
        if (disposed) return;
        lastInputEventSeq = ack.inputEventSeq;
        setInput({ ...ack.input });
        if (!running() && client && client.isReady) {
          await client.control('play');
          if (!disposed) {
            setRunning(true);
          }
        }
      }
    });
  }

  function clearProgram(): Promise<void> {
    return enqueueConfigTask(async () => {
      if (disposed) return;
      const empty = createEmptyExcitationProgram(program().domain, program().span);
      batch(() => {
        setProgram(empty);
        setOpenExcTabs([]);
        setActiveExcTab(null);
        setActiveExcitationPresetId(null);
        setIsProgramActive(false);
        setInput((prev) => ({ ...prev, excitation: null, program: null }));
      });
      if (client && client.isReady) {
        const ack = await client.setInput({ excitation: null, program: null, excitationLoop: false });
        if (disposed) return;
        lastInputEventSeq = ack.inputEventSeq;
        setInput({ ...ack.input });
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
    migratedFromProvingGround,

    async updateCondition(patch: Partial<ConditionV3>): Promise<void> {
      setActiveExcitationPresetId(null);
      await enqueueConfigure({ condition: { ...patch, venue: 'rig' } }, ['condition']);
    },

    setDomain(domain: ExcitationDomain): void {
      const cur = program();
      if (cur.domain === domain) return;
      const defaultSpan = domain === 'distance_x' ? 100 : 4;
      const rescaled = rescaleProgramCurvesSpan(cur, defaultSpan);
      setProgram({
        ...rescaled,
        domain,
        span: defaultSpan,
      });
      setActiveExcitationPresetId(null);
    },

    setSpan(span: number): void {
      if (!Number.isFinite(span)) return;
      const clamped = Math.max(
        EXCITATION_PROGRAM_LIMITS.minSpan,
        Math.min(EXCITATION_PROGRAM_LIMITS.maxSpan, span),
      );
      setProgram((prev) => (prev.span === clamped ? prev : rescaleProgramCurvesSpan(prev, clamped)));
      setActiveExcitationPresetId(null);
    },

    setTailDuration(tailDurationS: number): void {
      if (!Number.isFinite(tailDurationS)) return;
      const clamped = Math.max(0, Math.min(EXCITATION_PROGRAM_LIMITS.maxTailDurationS, tailDurationS));
      setProgram((prev) => ({ ...cloneExcitationProgram(prev), tailDurationS: clamped }));
      setActiveExcitationPresetId(null);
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
      const cur = cloneExcitationProgram(program());
      const seedCurve = cur.road?.corners.find((c) => c !== null) ?? defaultCurveForDimension('road', cur.span);
      cur.road = {
        dispatchMode: mode,
        corners: mode === 'independent' && cur.road
          ? cur.road.corners
          : applyWheelDispatch(seedCurve, mode, 0),
      };
      setProgram(cur);
      setActiveExcitationPresetId(null);
    },

    setGripDispatchMode(mode: WheelDispatchMode): void {
      const cur = cloneExcitationProgram(program());
      const seedCurve = cur.grip?.corners.find((c) => c !== null) ?? defaultCurveForDimension('grip', cur.span);
      cur.grip = {
        dispatchMode: mode,
        corners: mode === 'independent' && cur.grip
          ? cur.grip.corners
          : applyWheelDispatch(seedCurve, mode, 1.0),
      };
      setProgram(cur);
      setActiveExcitationPresetId(null);
    },

    getCurve(target: CurveTargetRef): PiecewiseCurveV1 | null {
      return getCurveByTarget(program(), target);
    },

    setCurve(target: CurveTargetRef, curve: PiecewiseCurveV1 | null): void {
      setProgram(setCurveByTarget(program(), target, curve));
      setActiveExcitationPresetId(null);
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
      );
      await injectProgram({ loop: false });
    },

    injectProgram,
    clearProgram,

    async applyPreset(presetId: string, applyOpts?: { readonly autoInject?: boolean }): Promise<void> {
      const preset = excitationPresets().find((p) => p.id === presetId);
      if (!preset) {
        throw new Error(`Unknown excitation program preset: ${presetId}`);
      }
      const nextProg = cloneExcitationProgram(preset.program);
      const dims = getOpenDimensionsForProgram(nextProg);
      batch(() => {
        setProgram(nextProg);
        setOpenExcTabs(dims);
        setActiveExcTab(dims[0] ?? null);
        setActiveExcitationPresetId(preset.id);
      });
      await enqueueConfigure({ condition: { ...preset.condition, venue: 'rig' } }, ['condition']);
      if (applyOpts?.autoInject) {
        await injectProgram({ loop: false });
      }
      showToast(`已载入激励预设：${preset.name}`);
    },

    savePreset(name: string, saveOpts?: { readonly id?: string; readonly description?: string }): ExcitationProgramPreset {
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
      showToast(`已保存激励预设：${result.saved.name}`);
      return result.saved;
    },

    deletePreset(presetId: string): boolean {
      const result = deleteExcitationPreset(excitationPresets(), presetId, options.storage);
      if (!result.deleted) return false;
      batch(() => {
        setExcitationPresets(result.presets);
        if (activeExcitationPresetId() === presetId) {
          setActiveExcitationPresetId(null);
        }
      });
      return true;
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
      await excitationTabs.applyPreset(saved.saved.id);
      return {
        preset: saved.saved,
        warnings: imported.warnings,
        migratedProvingGround: imported.migratedProvingGround,
      };
    },
  };

  // =========================================================================
  // 4. RigViewportController (Declared before OscilloscopeStack for jumpToFlag)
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
    renderer?.setOverlayVisibility(next);
    renderer?.applyView(nextView);
    rigRenderDirty = true;
    persistRigLayers(getFullConfig(), ['view'], options.storage);
  }

  // =========================================================================
  // 5. GraphicsSettingsController
  // =========================================================================

  const initialGraphics = loadPersistedGraphicsSettings(options.storage);
  const [graphicsSettingsSig, setGraphicsSettingsSig] = createSignal<GraphicsSettingsV1>(initialGraphics);
  const [graphicsTelemetry, setGraphicsTelemetry] = createSignal<GraphicsTelemetryStats>(
    makeDefaultGraphicsTelemetry(initialGraphics),
  );
  const [graphicsPanelOpen, setGraphicsPanelOpen] = createSignal(false);
  const [activeBackend, setActiveBackend] = createSignal<'webgpu' | 'webgl2' | 'initializing'>('initializing');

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

  // =========================================================================
  // 4 (cont.) RigViewportController methods
  // =========================================================================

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
      // Yield 3D chunk evaluation until fs01-shell-ready fires so Three.js never blocks shell TTI.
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
      const created = await factory({
        container,
        assetBaseUrl: options.assetBaseUrl ?? '/assets',
        basisTranscoderPath: options.basisTranscoderPath ?? '/assets/basis/',
        initialConfig: cfg,
        renderBackend: cfg.view.renderBackend,
        qualityPreset: cfg.view.qualityPreset,
        graphicsSettings: graphicsSettingsSig(),
        width: container.clientWidth || 1280,
        height: container.clientHeight || 720,
      });
      if (disposed || gen !== mountGeneration) {
        created.dispose();
        return;
      }
      unbindViewportInteractions?.();
      unbindViewportInteractions = null;
      renderer = created;
      const backend = created.getActiveBackend();
      const tel = created.getGraphicsTelemetry();
      const adapterName = tel.adapterName || null;
      bootMilestones.backend = backend;
      bootMilestones.gpuAdapterInfo = adapterName;
      bootMilestones.deferredNoHwGpu = Boolean(
        adapterName && SOFTWARE_GPU_RE.test(adapterName),
      );
      syncBootGlobal();
      setViewportMounted(true);
      setActiveBackend(backend);
      created.applyConfig(getFullConfig());
      created.applyView(view());
      created.setOverlayVisibility(overlayVisibility());
      created.applyGraphicsSettings(graphicsSettingsSig());
      const camCtrl = resolveCameraPresetController(created);
      const activePreset = cameraPreset();
      camCtrl?.setPreset?.(activePreset, { immediate: true });
      if (cameraProjectionManualOverride) {
        camCtrl?.setProjection?.(cameraProjection());
      } else {
        setCameraProjectionSignal(resolveSyncedCameraProjection(activePreset, camCtrl));
      }
      setGraphicsTelemetry(tel);
      setPickingStats(created.getPickingStats());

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

    setCameraPreset(preset: CameraPresetName): void {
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
    },

    setCameraProjection(projection: CameraProjection): void {
      cameraProjectionManualOverride = true;
      setCameraProjectionSignal(projection);
      const camCtrl = resolveCameraPresetController();
      camCtrl?.setProjection?.(projection);
      rigRenderDirty = true;
      cameraDirty = true;
    },

    freezeAtFlag(flag: KeypointAnchor | null): void {
      setFrozenAtFlag(flag);
      rigRenderDirty = true;
    },
  };

  // =========================================================================
  // 3. OscilloscopeStackController (MultiLane + Preset Compare + Keypoints + G-G)
  // =========================================================================

  const replayCtrl: ReplayOscilloscopeController = createReplayOscilloscopeController({
    getClient: () => client,
    getUnits: () => view().units,
    getSetupLabel: () => {
      const activeId = activeVehiclePresetId();
      const presetName = activeId ? vehiclePresets().find((p) => p.id === activeId)?.name : null;
      return presetName ?? `${spec().chassisPreset.toUpperCase()} · ${setup().tireCompound}`;
    },
    getReplaySession: () => replaySession(),
    setReplaySession,
    getRunning: () => running(),
    setRunning,
    pullLatestFrame,
    showToast,
    fileSink,
  });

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
      ggRenderer?.setCursorIndex(idx);
      if (source === 'pointer' && idx !== null && oscSourceMode() !== 'compare') {
        replayCtrl.scrubToIndex(idx, true);
      }
    },
  });

  let ggRenderer: GgDiagramRenderer | null = null;
  const laneResizeObservers = new Map<string, ResizeObserver>();
  let ggResizeObserver: ResizeObserver | null = null;
  let compareRequestSeq = 0;
  let lastLiveDerivedRefreshMs = Number.NEGATIVE_INFINITY;
  let liveDerivedRefreshPending = false;

  const [lanesSignal, setLanesSignal] = createSignal<readonly OscilloscopeLaneSpec[]>(
    multiLane.getLaneConfigs(),
  );
  const [laneSnapshots, setLaneSnapshots] = createSignal<readonly OscilloscopeLaneSnapshot[]>(
    multiLane.getLaneSnapshots(),
  );
  const [sharedViewportSignal, setSharedViewportSignal] = createSignal<TimeViewportState>(
    multiLane.getSharedViewport(),
  );
  const [oscSourceMode, setOscSourceMode] = createSignal<'live' | 'file' | 'compare'>('live');
  const [oscCursorIndex, setOscCursorIndex] = createSignal<number | null>(null);
  const [oscCursorTimeSec, setOscCursorTimeSec] = createSignal<number | null>(null);
  const [caliperRangeSig, setCaliperRangeSig] = createSignal<CaliperRange | null>(null);
  const [caliperStatsByLane, setCaliperStatsByLane] = createSignal<Readonly<Record<string, CaliperIntervalStats | null>>>({});
  const [alignToTriggerSig, setAlignToTriggerSig] = createSignal<boolean>(false);
  const [deltaModeSig, setDeltaModeSig] = createSignal<DeltaModeConfig>(multiLane.getDeltaModeConfig());
  const [comparePresetIdsSig, setComparePresetIdsSignal] = createSignal<readonly string[]>(
    vehiclePresets().slice(0, 2).map((p) => p.id),
  );
  const [compareResults, setCompareResults] = createSignal<readonly PresetComparisonTrack[]>([]);
  const [compareBusy, setCompareBusy] = createSignal(false);
  const [compareError, setCompareError] = createSignal<string | null>(null);
  const [keypointsSig, setKeypointsSig] = createSignal<readonly KeypointAnchor[]>([]);
  const [departureDiagnosisSig, setDepartureDiagnosisSig] = createSignal<DepartureDiagnosisV1>(
    DEFAULT_DEPARTURE_DIAGNOSIS,
  );
  const [bottomWidgetMode, setBottomWidgetMode] = createSignal<OscilloscopeBottomWidgetMode>('frictionCircles');
  const [ggSnapshot, setGgSnapshot] = createSignal<GgDiagramSnapshot | null>(null);

  function getPrimaryDisplaySeries(): OscilloscopeSeries | null {
    if (oscSourceMode() === 'compare') {
      return compareResults()[0]?.series ?? null;
    }
    return replayCtrl.getActiveSeries();
  }

  function refreshLaneDerivedSignals(liveNowMs?: number): void {
    if (liveNowMs !== undefined) {
      lastLiveDerivedRefreshMs = liveNowMs;
    }
    liveDerivedRefreshPending = false;
    const snapshots = multiLane.getLaneSnapshots();
    const primarySeries = getPrimaryDisplaySeries();
    const range = caliperRangeSig();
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

    // Collect highest-priority deduplicated keypoint anchors (<= 5) across visible lanes.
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

    const departure = extractDepartureFromSeries(primarySeries);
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

    batch(() => {
      if (lanesChanged) setLanesSignal(nextLanes);
      if (viewportChanged) setSharedViewportSignal(nextViewport);
      setLaneSnapshots(snapshots);
      setCaliperStatsByLane(statsMap);
      setKeypointsSig(deduped);
      if (departureChanged) setDepartureDiagnosisSig(departure);
      if (ggRenderer) {
        setGgSnapshot(ggRenderer.getSnapshot());
      }
    });
  }

  function syncMultiLaneWithActiveSource(syncOpts?: {
    readonly throttleDerived?: boolean;
    readonly nowMs?: number;
  }): void {
    const mode = oscSourceMode();
    if (mode === 'compare' && compareResults().length > 0) {
      const tracks = compareResults();
      const entries: PresetSeriesEntry[] = tracks.map((t) => ({
        id: t.presetId,
        label: t.label,
        series: t.series,
        color: t.color,
        lineStyle: t.lineStyle,
        visible: true,
      }));
      multiLane.setPresetSeries(entries);
      ggRenderer?.setPresetOverlays(
        tracks.map((t) => ({
          id: t.presetId,
          label: t.label,
          series: t.series,
          color: t.color,
          lineStyle: t.lineStyle,
          visible: true,
        })),
      );
    } else {
      const primary = replayCtrl.getActiveSeries();
      const baseA = replayCtrl.baselineA()?.series ?? null;
      multiLane.setSeries(primary, baseA);
      ggRenderer?.setSeries(primary, baseA);
    }

    if (syncOpts?.throttleDerived && mode === 'live') {
      const nowMs = syncOpts.nowMs ?? (typeof performance !== 'undefined' ? performance.now() : Date.now());
      if (
        !Number.isFinite(lastLiveDerivedRefreshMs)
        || nowMs < lastLiveDerivedRefreshMs
        || nowMs - lastLiveDerivedRefreshMs >= LIVE_DERIVED_REFRESH_INTERVAL_MS
      ) {
        refreshLaneDerivedSignals(nowMs);
      } else {
        liveDerivedRefreshPending = true;
      }
      return;
    }
    refreshLaneDerivedSignals();
  }

  function drainFromBackendInternal(throttleLive: boolean, nowMs?: number): number {
    const added = replayCtrl.drainFromBackend();
    if (added > 0 && oscSourceMode() !== 'compare') {
      syncMultiLaneWithActiveSource(
        throttleLive
          ? { throttleDerived: true, ...(nowMs !== undefined ? { nowMs } : {}) }
          : undefined,
      );
    } else if (
      throttleLive
      && liveDerivedRefreshPending
      && oscSourceMode() === 'live'
      && nowMs !== undefined
      && (
        !Number.isFinite(lastLiveDerivedRefreshMs)
        || nowMs < lastLiveDerivedRefreshMs
        || nowMs - lastLiveDerivedRefreshMs >= LIVE_DERIVED_REFRESH_INTERVAL_MS
      )
    ) {
      refreshLaneDerivedSignals(nowMs);
    }
    return added;
  }

  async function jumpToFlag(flag: KeypointAnchor): Promise<void> {
    multiLane.jumpToAnchor(flag);
    batch(() => {
      setOscCursorIndex(flag.sampleIndex);
      setOscCursorTimeSec(flag.simTimeSec);
      setFrozenAtFlag(flag);
    });
    // Pause & seek 3D rig to the exact millisecond of the keypoint/departure event.
    if (running()) {
      await pause();
    }
    if (oscSourceMode() !== 'compare') {
      replayCtrl.scrubToIndex(flag.sampleIndex, true);
    }
    setSimTime(flag.simTimeSec);
    rigRenderDirty = true;
    // Automatically highlight dual-layer force X-ray on the 3D rig so the engineer sees root cause.
    rigViewport.highlightDualForceXray(true);
    refreshLaneDerivedSignals();
    showToast(`已定格至 ${flag.symbol} ${flag.label} (t=${flag.simTimeSec.toFixed(3)}s)`);
  }

  async function runPresetCompare(presetIdsInput?: readonly string[]): Promise<readonly PresetComparisonTrack[]> {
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
      const cond: ConditionV3 = { ...condition(), venue: 'rig' };
      const prog = cloneExcitationProgram(program());
      const hasAnyChannel = getOpenDimensionsForProgram(prog).length > 0;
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
        stepHz: 500,
        seed: 1,
      };
      const res = await executePresetComparison(req);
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
          departure: extractDepartureFromSeries(series),
          series,
        };
      });

      batch(() => {
        setComparePresetIdsSignal(selectedPresets.map((p) => p.id));
        setCompareResults(tracks);
        setOscSourceMode('compare');
        setAlignToTriggerSig(true);
      });
      multiLane.setAlignToExcitationTrigger(true);
      syncMultiLaneWithActiveSource();
      multiLane.renderAll();
      ggRenderer?.render();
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

  const oscilloscopeStack: OscilloscopeStackController = {
    lanes: lanesSignal,
    laneSnapshots,
    sharedViewport: sharedViewportSignal,
    sampleCount: () =>
      oscSourceMode() === 'compare'
        ? (compareResults()[0]?.sampleCount ?? 0)
        : replayCtrl.sampleCount(),
    durationSec: () =>
      oscSourceMode() === 'compare'
        ? (compareResults()[0]?.durationS ?? 0)
        : replayCtrl.durationSec(),
    totalDropped: replayCtrl.totalDropped,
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
    frictionState: replayCtrl.frictionState,
    ggSnapshot,
    baselineA: replayCtrl.baselineA,
    busyIo: replayCtrl.busyIo,
    units: () => view().units,

    addLane(channelGroup?: OscilloscopeChannelGroupId): string | null {
      const existing = new Set(multiLane.getLaneConfigs().map((l) => l.channelGroup));
      const fallback =
        channelGroup
        ?? OSCILLOSCOPE_CHANNEL_GROUP_IDS.find((g) => !existing.has(g))
        ?? 'loads';
      const id = multiLane.addLane(fallback);
      if (id) {
        syncMultiLaneWithActiveSource();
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
      syncMultiLaneWithActiveSource();
      multiLane.renderAll();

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
      const detachReplay = replayCtrl.mountFrictionCanvas(canvas);
      return () => {
        detachReplay();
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
      syncMultiLaneWithActiveSource();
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
      multiLane.setCursorIndex(sampleIndex, pinned, 'programmatic');
      if (oscSourceMode() !== 'compare') {
        replayCtrl.scrubToIndex(sampleIndex, pinned);
      }
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    clearCursor(): void {
      multiLane.setCursorIndex(null, false, 'programmatic');
      replayCtrl.clearCursor();
      setFrozenAtFlag(null);
      multiLane.renderAll();
      refreshLaneDerivedSignals();
    },

    jumpToFlag,

    toggleComparePreset(presetId: string): void {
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
      setComparePresetIdsSignal(presetIds.slice(0, 4));
    },

    runPresetCompare,

    clearPresetCompare(): void {
      compareRequestSeq += 1;
      batch(() => {
        setCompareBusy(false);
        setCompareResults([]);
        setCompareError(null);
        setOscSourceMode(replayCtrl.sourceMode());
      });
      syncMultiLaneWithActiveSource();
      multiLane.renderAll();
    },

    pinBaselineA(label?: string): PinnedBaselineA | null {
      const pinned = replayCtrl.pinBaselineA(label);
      syncMultiLaneWithActiveSource();
      return pinned;
    },

    clearBaselineA(): void {
      replayCtrl.clearBaselineA();
      syncMultiLaneWithActiveSource();
    },

    drainFromBackend(): number {
      return drainFromBackendInternal(false);
    },

    renderFrame(): void {
      multiLane.renderAll();
      if (bottomWidgetMode() === 'ggDiagram') {
        ggRenderer?.render();
      } else {
        replayCtrl.renderFrame();
      }
    },

    async returnToLive(): Promise<void> {
      compareRequestSeq += 1;
      batch(() => {
        setCompareBusy(false);
        setFrozenAtFlag(null);
      });
      await replayCtrl.returnToLive();
      if (disposed) return;
      multiLane.setCursorIndex(null, false, 'programmatic');
      setOscSourceMode('live');
      syncMultiLaneWithActiveSource();
    },

    async exportReplayFile(
      format: ReplayExportFormat,
      compression: ReplayCompression = 'gzip',
      download = true,
    ): Promise<ReplayExportResult> {
      return replayCtrl.exportReplayFile(format, compression, download);
    },

    async importReplayFile(inputData: ArrayBuffer | Uint8Array | File, _fileName?: string): Promise<ReplayImportResult> {
      const res = await replayCtrl.importReplayFile(inputData);
      setOscSourceMode('file');
      syncMultiLaneWithActiveSource();
      return res;
    },

    async openNativeReplayFile(directPath?: string): Promise<ReplayImportResult | null> {
      const res = await replayCtrl.openReplayFromNativeDialog(directPath);
      if (res) {
        setOscSourceMode('file');
        syncMultiLaneWithActiveSource();
      }
      return res;
    },

    setUnits(units: LoadUnit): void {
      setView((prev) => ({ ...prev, units }));
      multiLane.setUnits(units);
      replayCtrl.syncUnits(units);
      persistRigLayers(getFullConfig(), ['view'], options.storage);
      refreshLaneDerivedSignals();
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
  // SweepController integration (dual-parameter heatmap room)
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
        lastInputEventSeq = update.inputEventSeq;
        batch(() => {
          setSetup((prev) => ({ ...prev, ...update.setupPatch }));
          setInput({ ...update.input });
          setRevisions({ ...update.revisions });
          setPhysicsConfigHash(update.physicsConfigHash);
          setExperimentConfigHash(update.experimentConfigHash);
          if (update.staticFeatures) setStaticFeatures(update.staticFeatures);
          setSelfTestReport(null);
          setSelfTestError(null);
        });
        persistRigLayers(getFullConfig(), ['setup'], options.storage);
        renderer?.applyConfig(getFullConfig());
        pullLatestFrame(true);
        oscilloscopeStack.drainFromBackend();
      },
      showToast,
    },
    resolveSweepOptions(options.sweepOptions),
  );

  // =========================================================================
  // Render loop, transport, worker boot, self-test, poster, dispose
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
    const dtS = lastRafMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastRafMs) / 1000)) : 1 / 60;
    lastRafMs = nowMs;

    pullLatestFrame(false);
    drainFromBackendInternal(true, nowMs);
    oscilloscopeStack.renderFrame();

    if (renderer && (hasLatestFrame || cameraDirty) && !renderInFlight) {
      const targetIntervalMs = getRendererTargetFrameIntervalMs(renderer);
      const forceRender = rigRenderDirty || cameraDirty;
      if (shouldRenderRigFrame(nowMs, lastRigRenderMs, targetIntervalMs, forceRender)) {
        const rigDtS = Number.isFinite(lastRigRenderMs)
          ? Math.min(0.1, Math.max(0.001, (nowMs - lastRigRenderMs) / 1000))
          : dtS;
        lastRigRenderMs = nowMs;
        rigRenderDirty = false;
        cameraDirty = false;
        renderInFlight = true;
        const cfg = getFullConfig();
        const framePayload = hasLatestFrame
          ? {
              core: latestCore,
              extension: latestExtension,
              frameSeq: latestFrameSeq,
              simTime: simTime(),
            }
          : null;
        void renderer.renderFrame(framePayload, rigDtS, cfg).then(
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

  async function bootWorker(): Promise<BackendReady> {
    if (disposed) {
      throw new ProtocolException('E_DISPOSED', 'Workstation store has been disposed');
    }
    setBootError(null);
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
        stepHz: 500,
        seed: 0,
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
      });
      maybeFireShellReady();
      pullLatestFrame(true);
      oscilloscopeStack.drainFromBackend();
      if (options.autoStart !== false) {
        await activeClient.control('play');
        if (disposed) {
          if (client === activeClient) client = null;
          try {
            await activeClient.dispose();
          } catch {
            // Ignore disposal errors after store teardown.
          }
          throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during worker start');
        }
        setRunning(true);
      } else {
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
        setRunning(false);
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

  async function play(): Promise<void> {
    setFrozenAtFlag(null);
    if (replaySession() !== null) {
      await oscilloscopeStack.returnToLive();
    }
    if (client && client.isReady) {
      await client.control('play');
    }
    setRunning(true);
  }

  async function pause(): Promise<void> {
    if (client && client.isReady) {
      await client.control('pause');
    }
    setRunning(false);
    rigRenderDirty = true;
    refreshLaneDerivedSignals();
  }

  async function toggleRunning(): Promise<void> {
    if (running()) {
      await pause();
    } else {
      await play();
    }
  }

  async function stepFrame(direction: 'forward' | 'backward'): Promise<void> {
    if (!client || !client.isReady) return;
    if (direction === 'forward') {
      const session = replaySession();
      if (session) {
        if (session.sampleIndex < session.sampleCount - 1) {
          const sought = await client.seekReplay(session.replaySessionId, session.sampleIndex + 1);
          setReplaySession(sought);
          pullLatestFrame(true);
          oscilloscopeStack.scrubToIndex(sought.sampleIndex, true);
        }
        return;
      }
      if (running()) await pause();
      await client.control('stepForward');
      pullLatestFrame(true);
      oscilloscopeStack.drainFromBackend();
      return;
    }

    // Backward step (-10 ms) uses isolated live-ring replay session per Contract §9.3.
    let activeReplay = replaySession();
    if (!activeReplay) {
      if (running()) await pause();
      oscilloscopeStack.drainFromBackend();
      activeReplay = await client.openReplay({ source: 'live-ring', initialSampleIndex: null });
      setReplaySession(activeReplay);
    }
    if (activeReplay.sampleIndex > 0) {
      const sought = await client.seekReplay(activeReplay.replaySessionId, activeReplay.sampleIndex - 1);
      setReplaySession(sought);
      pullLatestFrame(true);
      oscilloscopeStack.scrubToIndex(sought.sampleIndex, true);
    } else {
      pullLatestFrame(true);
      oscilloscopeStack.scrubToIndex(activeReplay.sampleIndex, true);
    }
  }

  async function setPlaybackRate(rate: PlaybackRate): Promise<void> {
    setPlaybackRateSignal(rate);
    setView((prev) => ({ ...prev, playbackRate: rate }));
    if (client && client.isReady) {
      await client.setPlaybackRate(rate);
    }
    persistRigLayers(getFullConfig(), ['view'], options.storage);
  }

  async function resetDynamics(): Promise<void> {
    setFrozenAtFlag(null);
    if (replaySession() !== null) {
      await oscilloscopeStack.returnToLive();
    }
    if (client && client.isReady) {
      await client.control('resetDynamics');
      pullLatestFrame(true);
      oscilloscopeStack.drainFromBackend();
    }
    replayCtrl.syncCursorFromWorkbench(null);
  }

  async function runSelfTests(): Promise<SelfTestReport | null> {
    if (!client || !client.isReady) return null;
    setSelfTestOpen(true);
    setSelfTestLoading(true);
    setSelfTestError(null);
    try {
      const report = await client.runSelfTests({
        revisions: revisions(),
        physicsConfigHash: physicsConfigHash(),
      });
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

  async function exportPoster(posterOpts?: { readonly download?: boolean }): Promise<PosterExportResult | null> {
    if (!renderer) {
      showToast('3D 视口尚未就绪，无法导出海报');
      return null;
    }
    const captured = await renderer.captureFrameCanvas();
    const core = hasLatestFrame ? latestCore : null;
    const vx = core ? (core[CORE_FRAME_OFFSETS.vel_road + 0] ?? 0) : 0;
    const vz = core ? (core[CORE_FRAME_OFFSETS.vel_road + 2] ?? 0) : 0;
    const speedKph = Math.hypot(vx, vz) * 3.6;
    const res = await exportEngineeringPoster({
      source: captured,
      sourceWidth: captured.width,
      sourceHeight: captured.height,
      config: getFullConfig(),
      staticFeatures: staticFeatures(),
      telemetry: {
        simTime: simTime(),
        speedKph,
        rideHeightFrontMm: core ? (core[CORE_FRAME_OFFSETS.ride_height_mm + 0] ?? setup().rideHeightF) : setup().rideHeightF,
        rideHeightRearMm: core ? (core[CORE_FRAME_OFFSETS.ride_height_mm + 1] ?? setup().rideHeightR) : setup().rideHeightR,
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
    showToast(`工程海报已导出：${res.fileName}`);
    return res;
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    compareRequestSeq += 1;
    stopLoop();
    dismissToast();
    rigViewport.unmountViewport();
    for (const obs of laneResizeObservers.values()) {
      obs.disconnect();
    }
    laneResizeObservers.clear();
    ggResizeObserver?.disconnect();
    ggResizeObserver = null;
    presetCompareWorkerClient?.dispose();
    presetCompareWorkerClient = null;
    multiLane.dispose();
    ggRenderer?.dispose();
    ggRenderer = null;
    replayCtrl.dispose();
    await sweep.dispose();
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
    setupTabs,
    excitationTabs,
    oscilloscopeStack,
    rigViewport,
    graphicsSettings,
    sweep,

    workspaceMode,
    leftBenchMode,
    running,
    playbackRate,
    simTime,
    replaySession,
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
            simTime: simTime(),
          }
        : null
    ),
    getRendererStats: () => (renderer ? renderer.getStats() : null),
    getGraphicsTelemetry: () => (renderer ? renderer.getGraphicsTelemetry() : graphicsTelemetry()),
    getPickingStats: () => (renderer ? renderer.getPickingStats() : pickingStats()),
    getOscPerfStats: () => ({
      multiLane: multiLane.getPerfStats(),
      friction: replayCtrl.getFrictionRenderer()?.getPerfStats() ?? null,
      gg: ggRenderer ? ggRenderer.getPerfStats() : null,
    }),
    resetOscPerfStats: () => {
      for (const lane of multiLane.getLaneConfigs()) {
        multiLane.getLaneRenderer(lane.id)?.resetPerfStats();
      }
      replayCtrl.getFrictionRenderer()?.resetPerfStats();
    },
    getLiveSeries: () => replayCtrl.getLiveSeries(),
    getActiveSeries: () => getPrimaryDisplaySeries() ?? replayCtrl.getActiveSeries(),
    loadSyntheticSeries: (count = 6_000, pinBaseline = false) => {
      const n = replayCtrl.loadSyntheticSeriesForBenchmark(count, pinBaseline);
      syncMultiLaneWithActiveSource();
      oscilloscopeStack.renderFrame();
      return n;
    },
    captureSnapshot: async () => (client && client.isReady ? client.captureSnapshot() : null),
    pullLatestFrame: (forceSync = true) => pullLatestFrame(forceSync),
    getMultiLane: () => multiLane,
    getFrictionRenderer: () => replayCtrl.getFrictionRenderer(),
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
