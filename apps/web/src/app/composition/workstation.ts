import { batch, createRoot, createSignal } from 'solid-js';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEFAULT_GRAPHICS_SETTINGS,
  EPISODE_BUNDLE_SAMPLE_HZ,
  FRAME_EXTENSION_WORD_COUNT,
  PROTOCOL_VERSION,
  ProtocolException,
  SUBSYSTEM_METADATA_LIST,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  computeFpsCapIntervalMs,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  createNoDepartureDiagnosis,
  evaluateEpisodeFrameAtTime,
  hasActiveExcitation,
  resolveGraphicsSettings,
  validateFeasibilityReport,
  type BackendReady,
  type BoundaryConditionV1,
  type BuiltinGraphicsPresetTier,
  type CurveSegmentV1,
  type DepartureDiagnosisV1,
  type DisplayPreferencesV1,
  type EpisodeBundleV2,
  type EpisodeProgressChunk,
  type EpisodeTrackSpec,
  type ExcitationDomain,
  type ExcitationFunctionsV1,
  type FeasibilityEvalRequest,
  type GraphicsSettingsV1,
  type LoadUnit,
  type PhysicsInputV1,
  type PiecewiseCurveV1,
  type RenderBackend,
  type SelfTestReport,
  type SetupV1,
  type SimTimeSec,
  type SubsystemId,
  type SweepMetric,
  type TransportMode,
  type VehicleSpecV1,
  type WheelDispatchMode,
} from '@fs01/protocol';
import {
  CarpetPlotRenderer,
  FrictionCirclesRenderer,
  GgDiagramRenderer,
  MultiLaneOscilloscope,
  OSCILLOSCOPE_PALETTE,
  OscilloscopeSeries,
  PRESET_OVERLAY_PALETTE,
  type CaliperIntervalStats,
  type ChannelCursorReadout as OscChannelCursorReadout,
  type GgDiagramSnapshot as OscGgDiagramSnapshot,
  type OscilloscopePalette,
  type TimeViewportState as OscTimeViewportState,
} from '@fs01/oscilloscope';
import type {
  RendererEngine,
  RendererInitOptions,
} from '@fs01/renderer';
import {
  applyRoadOnlyModalHammerPulse,
  createCameraMachine,
  createDefaultExcitationCurve,
  createNeutralExcitationCurve,
  createPhysicsMachine,
  createPlaybackMachine,
  createSceneOverlaysStore,
  EXCITATION_ENVELOPE_LIMITS,
  clonePhysicsInput,
  getExcitationTargetYRange,
  switchExcitationDomain,
  type CameraExecutorPort,
  type SynchronousFeasibilityEvaluator,
  type SynchronousInputHashEvaluator,
  type VehicleNumericKey,
} from '../../domain/machines';
import {
  exportEngineeringPoster,
  type PosterExportResult,
  type PosterPalette,
} from '../../domain/export/poster';
import {
  exportSetupSheetJson,
  importSetupSheetJson,
  loadPersistedWorkstationState,
  persistPhysicsInput,
  persistWorkstationState,
  type StorageLike,
} from '../../domain/persistence/storage';
import type { EpisodeSolverHost } from '../../domain/ports/episode-solver';
import type {
  CaliperIntervalStatsSnapshot,
  CaliperRange,
  CarpetRendererPort,
  ChannelCursorReadout,
  DeltaModeConfig,
  FrictionCirclesStateSnapshot,
  GgDiagramSnapshot,
  GraphicsTelemetrySnapshot,
  KeypointFlagSnapshot,
  MultiTrackCursorReadoutSnapshot,
  OscilloscopeChannelGroupId,
  OscilloscopeLaneSnapshot,
  OscilloscopeLaneSpec,
  TimeViewportState,
  ViewportPickingStats,
} from '../../domain/ports/viewport';
import { createReplayIoController } from '../../domain/replay/controller';
import {
  createSweepController,
  type SweepControllerOptions,
} from '../../domain/sweep/controller';
import {
  addCurveKeyframe,
  applyWheelDispatch,
  cloneExcitationProgram,
  clonePiecewiseCurve,
  computeVehicleKeySummary,
  createSketchPlateFallbackState,
  createWorkstationSourceModeMachine,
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
  invertPiecewiseCurve,
  loadExcitationPresetLibrary,
  loadVehiclePresetLibrary,
  markSketchPlateVideoError,
  moveCurveKeyframe,
  reconcileDepartureKeypoints,
  resetSubsystemToBaseline,
  resolveTrackDepartureDiagnosis,
  saveExcitationPreset,
  saveVehiclePreset,
  updateCurveSegment,
  type BenchLeftMode,
  type CameraController,
  type CurveEditLimits,
  type CurveTargetRef,
  type ExcitationDimensionId,
  type ExcitationProgramPreset,
  type ExcitationTabsController,
  type OscilloscopeBottomWidgetMode,
  type OscilloscopeStackController,
  type PhysicsController,
  type PlaybackController,
  type PresetComparisonTrack,
  type SceneOverlaysController,
  type SetupTabsController,
  type SketchPlateDescriptor,
  type SketchPlatePlaybackState,
  type VehicleTuningPreset,
  type ViewportController,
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
import type { EpisodeWorkerClient } from '../../runtime/episode-client';
import type { SweepPoolClient } from '../../runtime/sweep-worker-pool';
import {
  formatWasmErrorMessage,
  getProductionBindings,
  type WasmBindings,
} from '../../runtime/wasm/adapter';
import {
  bindViewportInteractions,
  type ViewportCameraControllerLike,
} from '../../ui/stores/viewport-input';
import {
  createDesktopFileSink,
  createDesktopNativeSweepRunnerFactory,
  createWorkstationEpisodeSolverHost,
} from './platform-ports';
import { createDefaultSweepPoolFactory } from './sweep-runtime';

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

export { computeFpsCapIntervalMs };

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

export interface WorkstationSweepOptions extends SweepControllerOptions {
  readonly sweepClientFactory?: () => SweepPoolClient;
  readonly loadBindings?: () => Promise<WasmBindings>;
}

export interface WorkstationStoreOptions {
  readonly storage?: StorageLike | null;
  readonly episodeSolver?: EpisodeSolverHost;
  readonly episodeWorkerClient?: EpisodeWorkerClient;
  readonly episodeBindings?: WasmBindings;
  readonly loadEpisodeBindings?: () => Promise<WasmBindings>;
  readonly evaluateFeasibility?: SynchronousFeasibilityEvaluator | null;
  readonly computeInputHash?: SynchronousInputHashEvaluator | null;
  readonly rendererFactory?: (options: RendererInitOptions) => Promise<RendererEngine>;
  readonly assetBaseUrl?: string;
  readonly basisTranscoderPath?: string;
  readonly autoStart?: boolean;
  readonly attachGlobals?: boolean;
  readonly sweepOptions?: WorkstationSweepOptions;
  readonly posterPalette?: PosterPalette;
  readonly capabilities?: Partial<WorkstationCapabilities>;
  readonly initialLanes?: readonly OscilloscopeLaneSpec[];
  readonly sketchPlateOverrides?: Readonly<
    Partial<Record<SubsystemId, { readonly videoSrc?: string; readonly mode?: 'placeholder' | 'video-loop' }>>
  >;
}

function makeDefaultGraphicsTelemetry(settings: GraphicsSettingsV1): GraphicsTelemetrySnapshot {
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

function adaptCursorReadout(ro: OscChannelCursorReadout | null): ChannelCursorReadout | null {
  if (!ro) return null;
  return {
    sampleIndex: ro.sampleIndex,
    timeSec: ro.tRel,
    simTimeSec: ro.t,
    channelGroup: ro.groupId,
    unit: ro.traces[0]?.unit ?? '',
    traces: ro.traces.map((t) => ({
      key: t.key,
      label: t.label,
      color: t.color,
      value: t.valueB,
      baselineValue: t.valueA,
      deltaValue: t.delta,
      unit: t.unit,
    })),
  };
}

function adaptTimeViewport(
  vp: OscTimeViewportState,
  alignToExcitationTrigger: boolean,
): TimeViewportState {
  return {
    viewStartSec: vp.viewStartSec,
    viewWindowSec: vp.viewWindowSec,
    followTail: vp.autoFollow,
    alignToExcitationTrigger,
  };
}

function adaptCaliperStats(stats: CaliperIntervalStats | null): CaliperIntervalStatsSnapshot | null {
  if (!stats) return null;
  return {
    t1Sec: stats.tStart,
    t2Sec: stats.tEnd,
    dtSec: stats.durationSec,
    sampleCount: stats.sampleCount,
    traces: stats.traces.map((t) => ({
      key: t.key,
      label: t.label,
      color: t.color,
      min: t.min,
      max: t.max,
      avg: t.mean,
      delta: t.deltaEndStart,
      unit: t.unit,
    })),
  };
}

function adaptGgSnapshot(snap: OscGgDiagramSnapshot | null): GgDiagramSnapshot | null {
  if (!snap) return null;
  const focusedPreset = snap.presets.find((p) => p.isFocused) ?? snap.presets[0] ?? null;
  const cur = snap.cursorPoint;
  return {
    current: cur
      ? {
          axG: cur.axG,
          ayG: cur.ayG,
          totalG: Math.hypot(cur.axG, cur.ayG),
          speedKph: cur.speedKph,
          timeSec: cur.tRel,
        }
      : null,
    peakLatG: focusedPreset?.peakLatG ?? 0,
    peakAccelG: focusedPreset?.peakAccelG ?? 0,
    peakBrakeG: focusedPreset?.peakDecelG ?? 0,
    sampleCount: focusedPreset?.sampleCount ?? 0,
    suspended: snap.suspended,
  };
}

function adaptCarpetPlotRenderer(canvas: HTMLCanvasElement): CarpetRendererPort {
  const inner = new CarpetPlotRenderer(canvas);
  let activeMetricId: SweepMetric = 'cplvN';
  return {
    setMetric: (metricId) => {
      activeMetricId = metricId;
      inner.setMetric(metricId);
    },
    setColormap: (colormap) => inner.setColormap(colormap),
    setShowContours: (show) => inner.setShowContours(show),
    setCallbacks: (callbacks) => {
      const mapHover = (hit: {
        readonly ix: number;
        readonly iy: number;
        readonly cellIndex: number;
        readonly xValue: number;
        readonly yValue: number;
        readonly metricValue: number;
        readonly status: 'pending' | 'ok' | 'trim' | 'numerics' | 'cancelled' | 'invalid' | 'internal';
        readonly metrics: Readonly<Partial<Record<import('@fs01/protocol').SweepMetric, number>>>;
      }) => ({
        ix: hit.ix,
        iy: hit.iy,
        cellIndex: hit.cellIndex,
        xValue: hit.xValue,
        yValue: hit.yValue,
        value: hit.metricValue,
        status: hit.status,
        metrics: hit.metrics,
      });
      inner.setCallbacks({
        ...(callbacks.onHoverChange
          ? { onHoverChange: (hit) => callbacks.onHoverChange!(hit ? mapHover(hit) : null) }
          : {}),
        ...(callbacks.onCellClick
          ? { onCellClick: (hit) => callbacks.onCellClick!(mapHover(hit)) }
          : {}),
      });
    },
    attachInteraction: (targetCanvas) => inner.attachInteraction(targetCanvas),
    setGrid: (spec) => {
      const nextMetric: SweepMetric = spec.metricOrder.includes(activeMetricId)
        ? activeMetricId
        : (spec.metricOrder[0] ?? 'cplvN');
      activeMetricId = nextMetric;
      inner.setGridConfig({
        xAxis: {
          path: (spec.xPath ?? 'setup.torsionRateF') as 'setup.torsionRateF',
          label: spec.xLabel,
          unit: spec.xUnit,
        },
        yAxis: {
          path: (spec.yPath ?? 'setup.torsionRateR') as 'setup.torsionRateR',
          label: spec.yLabel,
          unit: spec.yUnit,
        },
        xValues: spec.xValues,
        yValues: spec.yValues,
        metricId: nextMetric,
        metricOrder: spec.metricOrder,
      });
    },
    setCell: (cellIndex, metrics, status) => inner.setCellByIndex(cellIndex, metrics, status),
    setSelectedCell: (ix, iy) => inner.setSelectedCell(ix, iy),
    setHoveredCell: (ix, iy) => inner.setHoveredCell(ix, iy),
    resize: (width, height, dpr) => inner.resize(width, height, dpr),
    render: () => inner.render(),
    getViewportSnapshot: () => {
      const snap = inner.getViewportSnapshot();
      return {
        width: snap.cssWidth,
        height: snap.cssHeight,
        nx: snap.nx,
        ny: snap.ny,
        metricId: snap.metricId,
        colormap: snap.colormap,
        minVal: snap.valueMin,
        maxVal: snap.valueMax,
        validCount: snap.validCount,
      };
    },
    getPerfStats: () => inner.getPerfStats(),
    resetPerfStats: () => inner.resetPerfStats(),
    dispose: () => inner.dispose(),
  };
}

function defaultCurveLimitsFor(target: CurveTargetRef, span: number): CurveEditLimits {
  const [minY, maxY] = getExcitationTargetYRange(target);
  return {
    minX: 0,
    maxX: Math.max(EXCITATION_ENVELOPE_LIMITS.minSpan, span),
    minY,
    maxY,
  };
}

function getCurveFromExcitation(
  exc: ExcitationFunctionsV1 | null,
  target: CurveTargetRef,
): PiecewiseCurveV1 | null {
  if (!exc) return null;
  switch (target.dimension) {
    case 'road':
      return exc.road?.corners[target.corner] ?? null;
    case 'grip':
      return exc.grip?.corners[target.corner] ?? null;
    case 'aero':
      return exc.aero ? exc.aero[target.channel] : null;
    case 'driver':
      return exc.driver ? exc.driver[target.channel] : null;
  }
}

function setCurveInExcitation(
  exc: ExcitationFunctionsV1,
  target: CurveTargetRef,
  curve: PiecewiseCurveV1 | null,
): ExcitationFunctionsV1 {
  const next = cloneExcitationProgram(exc);
  switch (target.dimension) {
    case 'road': {
      const dispatch = next.road?.dispatchMode ?? 'all';
      if (dispatch === 'independent') {
        const corners: [
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
        ] = next.road
          ? [
              next.road.corners[0] ? clonePiecewiseCurve(next.road.corners[0]) : null,
              next.road.corners[1] ? clonePiecewiseCurve(next.road.corners[1]) : null,
              next.road.corners[2] ? clonePiecewiseCurve(next.road.corners[2]) : null,
              next.road.corners[3] ? clonePiecewiseCurve(next.road.corners[3]) : null,
            ]
          : [null, null, null, null];
        corners[target.corner] = curve ? clonePiecewiseCurve(curve) : null;
        next.road = { dispatchMode: dispatch, corners };
      } else if (dispatch === 'antiPhase' && curve !== null && (target.corner === 1 || target.corner === 3)) {
        const leftCurve = invertPiecewiseCurve(curve, 0, EXCITATION_ENVELOPE_LIMITS.roadMm);
        next.road = {
          dispatchMode: dispatch,
          corners: [
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
          ],
        };
      } else {
        next.road = {
          dispatchMode: dispatch,
          corners: applyWheelDispatch(curve, dispatch, 0, EXCITATION_ENVELOPE_LIMITS.roadMm),
        };
      }
      break;
    }
    case 'grip': {
      const dispatch = next.grip?.dispatchMode ?? 'all';
      if (dispatch === 'independent') {
        const corners: [
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
          PiecewiseCurveV1 | null,
        ] = next.grip
          ? [
              next.grip.corners[0] ? clonePiecewiseCurve(next.grip.corners[0]) : null,
              next.grip.corners[1] ? clonePiecewiseCurve(next.grip.corners[1]) : null,
              next.grip.corners[2] ? clonePiecewiseCurve(next.grip.corners[2]) : null,
              next.grip.corners[3] ? clonePiecewiseCurve(next.grip.corners[3]) : null,
            ]
          : [null, null, null, null];
        corners[target.corner] = curve ? clonePiecewiseCurve(curve) : null;
        next.grip = { dispatchMode: dispatch, corners };
      } else if (dispatch === 'antiPhase' && curve !== null && (target.corner === 1 || target.corner === 3)) {
        const leftCurve = invertPiecewiseCurve(curve, 1.0, EXCITATION_ENVELOPE_LIMITS.gripScale);
        next.grip = {
          dispatchMode: dispatch,
          corners: [
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
            clonePiecewiseCurve(leftCurve),
            clonePiecewiseCurve(curve),
          ],
        };
      } else {
        next.grip = {
          dispatchMode: dispatch,
          corners: applyWheelDispatch(curve, dispatch, 1.0, EXCITATION_ENVELOPE_LIMITS.gripScale),
        };
      }
      break;
    }
    case 'aero': {
      const cur = next.aero ?? { clScale: null, copDeltaPct: null };
      next.aero = {
        clScale: target.channel === 'clScale'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.clScale ? clonePiecewiseCurve(cur.clScale) : null),
        copDeltaPct: target.channel === 'copDeltaPct'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.copDeltaPct ? clonePiecewiseCurve(cur.copDeltaPct) : null),
      };
      break;
    }
    case 'driver': {
      const cur = next.driver ?? { steerDeg: null, throttle: null, brake: null };
      next.driver = {
        steerDeg: target.channel === 'steerDeg'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.steerDeg ? clonePiecewiseCurve(cur.steerDeg) : null),
        throttle: target.channel === 'throttle'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.throttle ? clonePiecewiseCurve(cur.throttle) : null),
        brake: target.channel === 'brake'
          ? (curve ? clonePiecewiseCurve(curve) : null)
          : (cur.brake ? clonePiecewiseCurve(cur.brake) : null),
      };
      break;
    }
  }
  return next;
}

export function createWorkstationStore(options: WorkstationStoreOptions = {}): WorkstationStore {
  const storage = options.storage ?? null;
  const persisted = loadPersistedWorkstationState(storage);
  const loadedVehiclePresets = loadVehiclePresetLibrary(storage);
  const loadedExcitationPresets = loadExcitationPresetLibrary(storage);

  const fileSink = createDesktopFileSink();
  const isNativeHost = isTauriDesktop();
  const capabilitiesValue: WorkstationCapabilities = {
    nativeFileDialog: options.capabilities?.nativeFileDialog ?? fileSink.hasNativeDialog,
    nativeSweep: options.capabilities?.nativeSweep ?? isNativeHost,
  };

  const ownsEpisodeSolver = options.episodeSolver === undefined;
  const episodeHost: EpisodeSolverHost =
    options.episodeSolver
    ?? createWorkstationEpisodeSolverHost({
      ...(options.episodeWorkerClient ? { workerClient: options.episodeWorkerClient } : {}),
      ...(options.episodeBindings ? { bindings: options.episodeBindings } : {}),
      ...(options.loadEpisodeBindings ? { loadBindings: options.loadEpisodeBindings } : {}),
    });

  const [workspaceMode, setWorkspaceModeSignal] = createSignal<WorkstationWorkspaceMode>(
    persisted.state.uiLayout.workspaceMode,
  );
  const [leftBenchMode, setLeftBenchModeSignal] = createSignal<BenchLeftMode>(
    persisted.state.uiLayout.leftBenchMode,
  );
  const [shellReady, setShellReady] = createSignal(false);
  const [appReady, setAppReady] = createSignal(false);
  const [bootError, setBootError] = createSignal<string | null>(null);
  const [transportMode, setTransportMode] = createSignal<TransportMode | null>(null);
  const [capabilities] = createSignal<WorkstationCapabilities>(capabilitiesValue);

  const [selfTestOpen, setSelfTestOpenSignal] = createSignal(false);
  const [selfTestLoading, setSelfTestLoading] = createSignal(false);
  const [selfTestReport, setSelfTestReport] = createSignal<SelfTestReport | null>(null);
  const [selfTestError, setSelfTestError] = createSignal<string | null>(null);
  const [toastMessage, setToastMessage] = createSignal<string | null>(null);

  const [displayPreferences, setDisplayPreferencesSignal] = createSignal<DisplayPreferencesV1>(
    persisted.state.displayPreferences,
  );
  const [graphicsTelemetry, setGraphicsTelemetry] = createSignal<GraphicsTelemetrySnapshot>(
    makeDefaultGraphicsTelemetry(persisted.state.displayPreferences.graphics),
  );
  const [graphicsPanelOpen, setGraphicsPanelOpenSignal] = createSignal(false);
  const [activeBackend, setActiveBackend] = createSignal<'webgpu' | 'webgl2' | 'initializing'>('initializing');
  const [viewportMounted, setViewportMounted] = createSignal(false);
  const [hoveredSubsystem, setHoveredSubsystem] = createSignal<SubsystemId | null>(null);
  const [selectedSubsystem, setSelectedSubsystem] = createSignal<SubsystemId | null>(null);
  const [vehicleSummaryOpen, setVehicleSummaryOpenSignal] = createSignal(false);
  const [layersPopoverOpen, setLayersPopoverOpenSignal] = createSignal(false);
  const [pickingStats, setPickingStats] = createSignal<ViewportPickingStats>({
    obbCount: 17,
    subsystemCount: 11,
    raycasterCalls: 0,
  });

  const [vehiclePresets, setVehiclePresets] = createSignal<readonly VehicleTuningPreset[]>(
    loadedVehiclePresets.presets,
  );
  const [excitationPresets, setExcitationPresets] = createSignal<readonly ExcitationProgramPreset[]>(
    loadedExcitationPresets.presets,
  );
  const [openSetupTabs, setOpenSetupTabs] = createSignal<readonly SubsystemId[]>(
    persisted.state.uiLayout.activeSetupTab ? [persisted.state.uiLayout.activeSetupTab] : [],
  );
  const [activeSetupTab, setActiveSetupTab] = createSignal<SubsystemId | null>(
    persisted.state.uiLayout.activeSetupTab,
  );
  const [openExcitationTabs, setOpenExcitationTabs] = createSignal<readonly ExcitationDimensionId[]>(
    persisted.state.uiLayout.activeExcitationTab ? [persisted.state.uiLayout.activeExcitationTab] : [],
  );
  const [activeExcitationTab, setActiveExcitationTab] = createSignal<ExcitationDimensionId | null>(
    persisted.state.uiLayout.activeExcitationTab,
  );

  const [bottomWidgetMode, setBottomWidgetModeSignal] = createSignal<OscilloscopeBottomWidgetMode>(
    persisted.state.uiLayout.oscilloscopeBottomWidgetMode,
  );
  const [comparePresetIds, setComparePresetIdsSignal] = createSignal<readonly string[]>([]);
  const [compareResults, setCompareResults] = createSignal<readonly PresetComparisonTrack[]>([]);
  const [compareBusy, setCompareBusy] = createSignal(false);
  const [compareError, setCompareError] = createSignal<string | null>(null);
  const [keypoints, setKeypoints] = createSignal<readonly KeypointFlagSnapshot[]>([]);
  const [departureDiagnosis, setDepartureDiagnosis] = createSignal<DepartureDiagnosisV1>(
    createNoDepartureDiagnosis(),
  );
  const [frictionState, setFrictionState] = createSignal<FrictionCirclesStateSnapshot | null>(null);
  const [ggSnapshot, setGgSnapshot] = createSignal<GgDiagramSnapshot | null>(null);
  const [multiTrackReadout, setMultiTrackReadout] = createSignal<MultiTrackCursorReadoutSnapshot | null>(null);
  const [laneSnapshots, setLaneSnapshots] = createSignal<readonly OscilloscopeLaneSnapshot[]>([]);
  const [lanes, setLanes] = createSignal<readonly OscilloscopeLaneSpec[]>([]);
  const [sharedViewport, setSharedViewport] = createSignal<TimeViewportState>({
    viewStartSec: 0,
    viewWindowSec: 5,
    followTail: false,
    alignToExcitationTrigger: false,
  });
  const [caliperRange, setCaliperRangeSignal] = createSignal<CaliperRange | null>(null);
  const [caliperStatsByLane, setCaliperStatsByLane] = createSignal<
    Readonly<Record<string, CaliperIntervalStatsSnapshot | null>>
  >({});
  const [alignToTrigger, setAlignToTriggerSignal] = createSignal(false);
  const [deltaMode, setDeltaModeSignal] = createSignal<DeltaModeConfig>({
    enabled: false,
    presetAIndex: 0,
    presetBIndex: 1,
  });

  const resolveSketchPlateDescriptor = (subsystemId: SubsystemId): SketchPlateDescriptor => {
    const base = getSketchPlate(subsystemId);
    const override = options.sketchPlateOverrides?.[subsystemId];
    if (!override) return base;
    const videoSrc = override.videoSrc ?? base.videoSrc;
    const mode = override.mode ?? (videoSrc ? 'video-loop' : base.mode);
    return {
      ...base,
      mode,
      ...(videoSrc ? { videoSrc } : {}),
    };
  };

  const sketchStates = new Map<SubsystemId, SketchPlatePlaybackState>();
  const [sketchVersion, setSketchVersion] = createSignal(0);

  const getOrCreateSketchState = (subsystemId: SubsystemId): SketchPlatePlaybackState => {
    let state = sketchStates.get(subsystemId);
    if (!state) {
      state = createSketchPlateFallbackState(resolveSketchPlateDescriptor(subsystemId));
      sketchStates.set(subsystemId, state);
    }
    return state;
  };

  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let selfTestPromise: Promise<SelfTestReport | null> | null = null;
  let selfTestRunSeq = 0;
  let renderer: RendererEngine | null = null;
  let viewportContainer: HTMLElement | null = null;
  let viewportMountGen = 0;
  let viewportResizeObserver: ResizeObserver | null = null;
  let detachViewportInputs: (() => void) | null = null;
  let detachCameraExecutor: (() => void) | null = null;
  let rafHandle: number | null = null;
  let lastRafMs = Number.NaN;
  let lastRigRenderMs = Number.NaN;
  let forceRigRender = true;
  let isAdvancingPlayback = false;
  let shellReadyMs: number | null = null;
  let appReadyMs: number | null = null;
  let firstEpisodeReady = false;
  let viewportMountStarted = false;
  let viewportBootError: string | null = null;
  let bootPromise: Promise<BackendReady> | null = null;
  let bootFallbackEligible = persisted.sources.physicsInput === 'storage';
  let lastFeasibleInput: PhysicsInputV1 = createDefaultPhysicsInputV1();
  let syncInputHashFn: SynchronousInputHashEvaluator | null =
    options.computeInputHash ?? episodeHost.computeInputHashSync ?? null;
  let frictionRenderer: FrictionCirclesRenderer | null = null;
  let ggRenderer: GgDiagramRenderer | null = null;
  let activeGeometryTrackId: string | null = null;
  let activeGeometryEpoch = -1;
  let lastAbortedEpoch = -1;
  let lastAbortedReason: 'cancelled' | 'error' | 'infeasible' | 'preempted' | null = null;

  const SOFTWARE_GPU_RE = /swiftshader|llvmpipe|softpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;

  const getBootMilestonesSnapshot = () => {
    const backend = activeBackend();
    const adapter = graphicsTelemetry().adapterName || null;
    const isRealAdapter = adapter !== null && adapter !== 'Initializing GPU Adapter';
    const resolvedAdapter = isRealAdapter ? adapter : null;
    return {
      shellReadyMs,
      appReadyMs,
      transport: transportMode(),
      backend: backend === 'initializing' ? null : backend,
      deferredNoHwGpu: Boolean(resolvedAdapter && SOFTWARE_GPU_RE.test(resolvedAdapter)),
      gpuAdapterInfo: resolvedAdapter,
    };
  };

  const syncBootGlobal = (): void => {
    if (!options.attachGlobals || typeof window === 'undefined') return;
    (window as unknown as Record<string, unknown>).__FS01_BOOT__ = getBootMilestonesSnapshot();
  };

  const emitBootMilestone = (
    milestone: 'fs01-shell-ready' | 'fs01-app-ready',
    elapsedMs: number,
  ): void => {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      try {
        performance.mark(milestone);
      } catch {
      }
    }
    syncBootGlobal();
    if (
      options.attachGlobals
      && typeof window !== 'undefined'
      && typeof window.dispatchEvent === 'function'
      && typeof CustomEvent === 'function'
    ) {
      window.dispatchEvent(new CustomEvent(milestone, { detail: getBootMilestonesSnapshot() }));
    }
    const snap = getBootMilestonesSnapshot();
    void reportDesktopMilestone({
      milestone,
      webElapsedMs: elapsedMs,
      transport: snap.transport,
      backend: snap.backend,
      deferredNoHwGpu: snap.deferredNoHwGpu,
      gpuAdapterInfo: snap.gpuAdapterInfo,
    });
  };

  const maybeFireAppReady = (): void => {
    if (appReady() || !firstEpisodeReady) return;
    if (viewportMountStarted && !viewportMounted()) return;
    setAppReady(true);
    appReadyMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    emitBootMilestone('fs01-app-ready', appReadyMs);
  };

  const evalCore = new Float64Array(CORE_FRAME_WORD_COUNT);
  const evalExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

  const baselineVehicle = (): VehicleSpecV1 => loadedVehiclePresets.presets[0]!.vehicle;
  const baselineSetup = (): SetupV1 => loadedVehiclePresets.presets[0]!.setup;

  const showToast = (message: string, durationMs = 3200): void => {
    setToastMessage(message);
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (durationMs > 0) {
      toastTimer = setTimeout(() => {
        toastTimer = null;
        setToastMessage(null);
      }, durationMs);
    }
  };

  const dismissToast = (): void => {
    if (toastTimer !== null) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    setToastMessage(null);
  };

  const persistUiState = (): void => {
    const status = physicsMachine.status();
    const canPersistPhysics =
      physicsMachine.sourceKind() === 'live-experiment'
      && physicsMachine.feasibilityReport().feasible
      && !physicsMachine.suspended()
      && (status === 'ready' || status === 'partial_diverged');
    if (canPersistPhysics) {
      lastFeasibleInput = clonePhysicsInput(physicsMachine.input());
    }
    persistWorkstationState(
      {
        ...(canPersistPhysics ? { physicsInput: physicsMachine.input() } : {}),
        sceneOverlays: overlaysStore.getSnapshot(),
        displayPreferences: displayPreferences(),
        uiLayout: {
          workspaceMode: workspaceMode(),
          leftBenchMode: leftBenchMode(),
          oscilloscopeBottomWidgetMode: bottomWidgetMode(),
          activeSetupTab: activeSetupTab(),
          activeExcitationTab: activeExcitationTab(),
        },
      },
      storage,
    );
  };

  const cameraMachine = createCameraMachine();
  const playbackMachine = createPlaybackMachine({ initialLoop: false, initialRate: 1 });
  const overlaysStore = createSceneOverlaysStore({
    initialOverlays: persisted.state.sceneOverlays,
    storage,
  });

  const oscilloscope = new MultiLaneOscilloscope({
    ...(options.initialLanes ? { initialLanes: options.initialLanes } : {}),
    units: persisted.state.displayPreferences.units,
    onCursorChange: (_sampleIndex, timeSec, source) => {
      if (
        (source === 'pointer' || source === 'drag' || source === 'keyboard')
        && timeSec !== null
        && Number.isFinite(timeSec)
      ) {
        playbackMachine.seekTime(asSimTimeSec(timeSec));
      }
    },
    onSeekFlag: (timeSec) => {
      playbackMachine.seekAndPause(timeSec);
    },
    onFocusTrackChange: (trackId) => {
      if (playbackMachine.focusTrackId() !== trackId) {
        playbackMachine.setFocusTrack(trackId);
      }
    },
    onMultiTrackCursorReadout: (readout) => {
      setMultiTrackReadout(readout as unknown as MultiTrackCursorReadoutSnapshot | null);
    },
  });

  const syncOscilloscopeSnapshots = (): void => {
    const snaps = oscilloscope.getLaneSnapshots();
    setLanes(oscilloscope.getLaneConfigs());
    setLaneSnapshots(
      snaps.map((s) => ({
        id: s.id,
        index: s.index,
        channelGroup: s.channelGroup,
        mounted: s.mounted,
        suspended: s.suspended,
        heightWeight: s.heightWeight,
        cursorReadout: adaptCursorReadout(s.cursorReadout),
        ...(s.focusTrackId !== undefined ? { focusTrackId: s.focusTrackId } : {}),
      })),
    );
    setSharedViewport(adaptTimeViewport(oscilloscope.getSharedViewport(), alignToTrigger()));
    const cr = oscilloscope.getCaliperRange();
    setCaliperRangeSignal(cr ? { t1Sec: cr.t1, t2Sec: cr.t2 } : null);
    const statsMap: Record<string, CaliperIntervalStatsSnapshot | null> = {};
    for (const lane of snaps) {
      statsMap[lane.id] = adaptCaliperStats(oscilloscope.getLaneCaliperStats(lane.id));
    }
    setCaliperStatsByLane(statsMap);
    const oscDelta = oscilloscope.getDeltaModeConfig();
    if (oscDelta.enabled !== deltaMode().enabled) {
      setDeltaModeSignal({
        enabled: oscDelta.enabled,
        presetAIndex: oscDelta.presetAIndex,
        presetBIndex: oscDelta.presetBIndex,
      });
    }
    const firstAnnotations = snaps[0]?.annotations;
    const rawFlags: KeypointFlagSnapshot[] = firstAnnotations
      ? firstAnnotations.anchors.map((a) => ({
          id: a.id,
          kind: a.kind,
          priority: a.priority,
          sampleIndex: a.sampleIndex,
          timeSec: a.timeSec,
          simTimeSec: a.simTimeSec,
          value: a.value,
          unit: a.unit,
          symbol: a.symbol,
          label: a.label,
          detail: a.detail,
          color: a.color,
          departureKind: a.departureKind,
          wheel: a.wheel,
          active: playbackMachine.isFlagAligned(a.simTimeSec),
        }))
      : [];
    const activeBundle = physicsMachine.bundle();
    const focusedTrack = activeBundle
      ? (activeBundle.tracks.find((t) => t.id === playbackMachine.focusTrackId()) ?? activeBundle.tracks[0] ?? null)
      : null;
    const sampleHz = activeBundle?.sampleHz ?? 100;
    const diag = resolveTrackDepartureDiagnosis({
      status: physicsMachine.status(),
      focusedTrack,
      sampleHz,
    });
    const oscTracks = oscilloscope.getEpisodeTracks();
    const focusedOscTrack = oscTracks.find(
      (t) => t.id === (focusedTrack?.id ?? playbackMachine.focusTrackId()),
    ) ?? oscTracks[0] ?? null;
    const excitationStartTimeS = focusedOscTrack
      ? focusedOscTrack.series.getExcitationStartTime()
      : 0;
    setDepartureDiagnosis(diag);
    setKeypoints(
      reconcileDepartureKeypoints(rawFlags, diag, focusedTrack?.sampleCount ?? 0, sampleHz, {
        alignToExcitationTrigger: alignToTrigger(),
        excitationStartTimeS,
        isFlagAligned: (simTime) => playbackMachine.isFlagAligned(simTime),
      }),
    );
    setFrictionState(frictionRenderer ? (frictionRenderer.getStateSnapshot() as FrictionCirclesStateSnapshot) : null);
    setGgSnapshot(adaptGgSnapshot(ggRenderer ? ggRenderer.getSnapshot() : null));
  };

  const syncRendererTrackGeometry = (bundle: EpisodeBundleV2 | null, focusTrackId: string | null): void => {
    if (!renderer || !bundle || bundle.tracks.length === 0) return;
    const track = bundle.tracks.find((t) => t.id === focusTrackId) ?? bundle.tracks[0]!;
    if (activeGeometryEpoch === bundle.episodeEpoch && activeGeometryTrackId === track.id) {
      return;
    }
    activeGeometryEpoch = bundle.episodeEpoch;
    activeGeometryTrackId = track.id;
    renderer.setTrackGeometry(track.geometrySnapshot);
    forceRigRender = true;
  };

  const sampleCurrentFrameIntoBuffers = (): boolean => {
    const bundle = physicsMachine.bundle();
    if (!bundle || bundle.tracks.length === 0) {
      return false;
    }
    const focusId = playbackMachine.focusTrackId();
    const track = bundle.tracks.find((t) => t.id === focusId) ?? bundle.tracks[0]!;
    if (track.sampleCount <= 0) {
      return false;
    }
    const tSec = playbackMachine.cursorTimeS();
    const snap = playbackMachine.mode() === 'paused';
    evaluateEpisodeFrameAtTime(
      track.framesF64,
      track.sampleCount,
      bundle.sampleHz,
      tSec,
      snap,
      evalCore,
      evalExt,
    );
    return true;
  };

  const renderRigNow = (wallDtS: number, nowMs: number): void => {
    if (!renderer || disposed) return;
    const targetInterval = computeFpsCapIntervalMs(displayPreferences().graphics.fpsCap);
    if (!shouldRenderRigFrame(nowMs, lastRigRenderMs, targetInterval, forceRigRender)) {
      return;
    }
    lastRigRenderMs = nowMs;
    forceRigRender = false;
    const bundle = physicsMachine.bundle();
    syncRendererTrackGeometry(bundle, playbackMachine.focusTrackId());
    const hasFrame = sampleCurrentFrameIntoBuffers();
    const frameArg = hasFrame
      ? {
          frameSeq: evalCore[CORE_FRAME_OFFSETS.frame_seq] ?? 1,
          simTime: evalCore[CORE_FRAME_OFFSETS.sim_time] ?? 0,
          core: evalCore,
          extension: evalExt,
        }
      : null;
    renderer.renderFrame(frameArg, wallDtS);
    setGraphicsTelemetry(renderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
  };

  const handleEpisodeReady = (
    bundle: EpisodeBundleV2,
    meta: { readonly fromCache: boolean; readonly resetCursor: boolean; readonly autoPlay: boolean },
  ): void => {
    playbackMachine.bindEpisodeBundle(bundle, {
      resetCursor: meta.resetCursor,
      autoPlay: meta.autoPlay,
    });
    const pinned = replayIo.baselineA();
    const baselineSeries = pinned
      ? OscilloscopeSeries.fromFlatWords(pinned.telemetryF64, pinned.sampleCount, {
          sampleHz: bundle.sampleHz,
        })
      : null;
    oscilloscope.setEpisodeBundle(bundle, {
      episodeEpoch: Math.max(bundle.episodeEpoch, physicsMachine.episodeEpoch()),
      focusTrackId: playbackMachine.focusTrackId(),
      baselineA: baselineSeries,
      preserveCursor: !meta.resetCursor,
    });
    oscilloscope.syncPlaybackState(playbackMachine.getSnapshot());
    if (bundle.tracks.length > 1) {
      setCompareResults(
        bundle.tracks.map((tr, idx) => ({
          presetId: tr.id,
          label: tr.label,
          color: PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!.color,
          lineStyle: idx === 0 ? 'solid' : idx === 1 ? 'dashed' : 'dotted',
          sampleCount: tr.sampleCount,
          durationS: tr.totalDurationS,
          settlingTimeS: tr.settlingTimeS,
          summary: tr.summary,
          departure: resolveTrackDepartureDiagnosis({
            status: physicsMachine.status(),
            focusedTrack: tr,
            sampleHz: bundle.sampleHz,
          }),
        })),
      );
    } else {
      setCompareResults([]);
      if (deltaMode().enabled && !pinned) {
        const nextDelta: DeltaModeConfig = {
          ...deltaMode(),
          enabled: false,
        };
        setDeltaModeSignal(nextDelta);
        oscilloscope.setDeltaMode(false, {
          presetAIndex: nextDelta.presetAIndex,
          presetBIndex: nextDelta.presetBIndex,
        });
      }
    }
    syncRendererTrackGeometry(bundle, playbackMachine.focusTrackId());
    sampleCurrentFrameIntoBuffers();
    forceRigRender = true;
    syncOscilloscopeSnapshots();
    oscilloscope.renderAll();
    firstEpisodeReady = true;
    maybeFireAppReady();
  };

  const restoreCommittedEpisodeToOscilloscope = (abortedEpoch?: number): void => {
    if (abortedEpoch !== undefined) {
      oscilloscope.discardEpisodePreview(abortedEpoch);
    } else {
      oscilloscope.discardEpisodePreview();
    }
    oscilloscope.restoreCommittedEpisode();
    if (physicsMachine.bundle()) {
      oscilloscope.syncPlaybackState(playbackMachine.getSnapshot());
    }
    syncOscilloscopeSnapshots();
    oscilloscope.renderAll();
  };

  const handleEpisodeProgress = (chunk: EpisodeProgressChunk): void => {
    if (chunk.telemetryBuffer) {
      const words = new Float64Array(chunk.telemetryBuffer);
      oscilloscope.updateEpisodeTrackProgress(chunk.trackId, {
        episodeEpoch: chunk.episodeEpoch,
        trackIndex: chunk.trackIndex,
        telemetryF64: words,
        startSampleIndex: chunk.startSampleIndex,
        chunkSampleCount: chunk.chunkSampleCount,
        solvedSampleCount: chunk.solvedSampleCount,
        totalSampleCount: chunk.totalSampleCount,
        sampleHz: EPISODE_BUNDLE_SAMPLE_HZ,
      });
      syncOscilloscopeSnapshots();
    }
  };

  const initialSyncEvaluator =
    options.evaluateFeasibility ?? episodeHost.evaluateFeasibilitySync ?? null;
  let resolvedInitialInput = persisted.state.physicsInput;
  if (initialSyncEvaluator && persisted.sources.physicsInput === 'storage') {
    try {
      const check = initialSyncEvaluator({
        input: persisted.state.physicsInput,
        parameterRanges: [],
      });
      if (!check.feasible) {
        resolvedInitialInput = createDefaultPhysicsInputV1();
        persistPhysicsInput(resolvedInitialInput, storage);
        bootFallbackEligible = false;
      }
    } catch {
      resolvedInitialInput = createDefaultPhysicsInputV1();
      persistPhysicsInput(resolvedInitialInput, storage);
      bootFallbackEligible = false;
    }
  }

  const physicsMachine = createPhysicsMachine({
    initialInput: resolvedInitialInput,
    episodeHost,
    evaluateFeasibility: initialSyncEvaluator,
    computeInputHash: syncInputHashFn,
    setupPresets: loadedVehiclePresets.presets,
    excitationPresets: loadedExcitationPresets.presets,
    onSuspendedChange: (isSuspended) => {
      if (isSuspended) {
        oscilloscope.discardEpisodePreview();
        oscilloscope.restoreCommittedEpisode();
      }
      playbackMachine.setSuspended(isSuspended);
      oscilloscope.setSuspended(isSuspended);
      forceRigRender = true;
      syncOscilloscopeSnapshots();
    },
    onEpisodeReady: handleEpisodeReady,
    onEpisodeAborted: ({ episodeEpoch, reason }) => {
      lastAbortedEpoch = episodeEpoch;
      lastAbortedReason = reason;
      if (reason === 'cancelled' && comparePresetIds().length >= 2 && physicsMachine.compareTrackCount() === 0) {
        compareSyncGen += 1;
        setComparePresetIdsSignal([]);
        setCompareResults([]);
        setCompareBusy(false);
        setCompareError(null);
      }
      restoreCommittedEpisodeToOscilloscope(episodeEpoch);
    },
    onProgress: handleEpisodeProgress,
  });
  if (physicsMachine.feasibilityReport().feasible && !physicsMachine.suspended()) {
    lastFeasibleInput = clonePhysicsInput(physicsMachine.input());
  }

  let compareSyncGen = 0;
  let disposeSourceModeRoot: (() => void) | null = null;
  const sourceModeMachine = createRoot((dispose) => {
    disposeSourceModeRoot = dispose;
    return createWorkstationSourceModeMachine({
      sourceKind: physicsMachine.sourceKind,
      suspended: () => physicsMachine.suspended() || playbackMachine.suspended(),
      compareTrackCount: () =>
        Math.max(
          physicsMachine.compareTrackCount(),
          comparePresetIds().length >= 2 ? comparePresetIds().length : 0,
        ),
      surface: workspaceMode,
    });
  });

  overlaysStore.subscribe((nextOverlays) => {
    renderer?.setSceneOverlays(nextOverlays);
    forceRigRender = true;
  });

  playbackMachine.subscribe((pState) => {
    oscilloscope.syncPlaybackState(pState);
    if (pState.focusTrackId && oscilloscope.getFocusTrackId() !== pState.focusTrackId) {
      const nextReadout = oscilloscope.setFocusTrack(pState.focusTrackId);
      if (
        alignToTrigger()
        && nextReadout
        && Number.isFinite(nextReadout.simTimeSec)
        && Math.abs(nextReadout.simTimeSec - pState.cursorTimeS) > 1e-6
      ) {
        playbackMachine.seekTime(asSimTimeSec(nextReadout.simTimeSec));
      }
    }
    syncRendererTrackGeometry(physicsMachine.bundle(), pState.focusTrackId);
    sampleCurrentFrameIntoBuffers();
    if (!isAdvancingPlayback || pState.mode !== 'playing') {
      forceRigRender = true;
    }
    syncOscilloscopeSnapshots();
  });

  cameraMachine.subscribe(() => {
    forceRigRender = true;
  });

  physicsMachine.subscribe(() => {
    if (physicsMachine.sourceKind() === 'live-experiment') {
      if (!sweep.applyingCell()) {
        sweep.markConfigChanged(physicsMachine.input());
      }
      persistUiState();
    }
  });

  const replayIo = createReplayIoController({
    getSolverHost: () => episodeHost,
    getPhysicsInput: () => physicsMachine.input(),
    getActiveBundle: () => physicsMachine.bundle(),
    getFocusTrackId: () => playbackMachine.focusTrackId(),
    getSourceKind: () => physicsMachine.sourceKind(),
    getCommittedFocusInput: () =>
      physicsMachine.getCommittedInputForTrack(playbackMachine.focusTrackId()),
    getEpisodeEpoch: () => physicsMachine.episodeEpoch(),
    computeInputHash: (inp) => (syncInputHashFn ? syncInputHashFn(inp) : ''),
    onImportedBundle: (result) => {
      compareSyncGen += 1;
      setComparePresetIdsSignal([]);
      setCompareBusy(false);
      setCompareError(null);
      physicsMachine.loadImportedEpisode(result.bundle, {
        fileName: result.fileName,
        input: result.inputSnapshot,
      });
    },
    onExitImported: () => {
      compareSyncGen += 1;
      setComparePresetIdsSignal([]);
      setCompareBusy(false);
      setCompareError(null);
      const res = physicsMachine.exitImportedFile();
      if (!res.feasible) {
        setCompareResults([]);
      }
      return res;
    },
    onCloneImportedToEditable: () => {
      compareSyncGen += 1;
      setComparePresetIdsSignal([]);
      setCompareResults([]);
      setCompareBusy(false);
      setCompareError(null);
      return physicsMachine.cloneImportedToEditable();
    },
    showToast,
    fileSink,
  });

  const sweep = createSweepController(
    {
      getPhysicsInput: () => physicsMachine.input(),
      isReadonly: () => !sourceModeMachine.permissions().canEditSetup,
      applySetupPatch: async (patch) => {
        const res = physicsMachine.patchSetup(patch);
        if (!res.accepted || !res.feasible) return false;
        if (res.solvePromise) {
          const solved = await res.solvePromise;
          if (!solved) return false;
        }
        return !physicsMachine.suspended() && physicsMachine.status() !== 'error';
      },
      showToast,
    },
    {
      ...options.sweepOptions,
      poolFactory:
        options.sweepOptions?.poolFactory
        ?? createDefaultSweepPoolFactory({
          ...(options.sweepOptions?.sweepClientFactory
            ? { sweepClientFactory: options.sweepOptions.sweepClientFactory }
            : {}),
          ...(options.sweepOptions?.loadBindings
            ? { loadBindings: options.sweepOptions.loadBindings }
            : {}),
          onStaleVersionDetected: (prompt) => showToast(prompt, 6000),
        }),
      ...(capabilitiesValue.nativeSweep && !options.sweepOptions?.nativeSweepRunner
        ? {
            nativeSweepRunnerFactory:
              options.sweepOptions?.nativeSweepRunnerFactory
              ?? createDesktopNativeSweepRunnerFactory(),
          }
        : {}),
      carpetRendererFactory:
        options.sweepOptions?.carpetRendererFactory
        ?? ((canvas: HTMLCanvasElement) => adaptCarpetPlotRenderer(canvas)),
    },
  );

  const stopRafLoop = (): void => {
    if (rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafHandle);
    }
    rafHandle = null;
    lastRafMs = Number.NaN;
  };

  const tickRaf = (nowMs: number): void => {
    if (disposed || workspaceMode() !== 'rig') {
      rafHandle = null;
      lastRafMs = Number.NaN;
      return;
    }
    const wallDtS = Number.isFinite(lastRafMs)
      ? Math.max(0, Math.min(0.1, (nowMs - lastRafMs) / 1000))
      : 1 / 60;
    lastRafMs = nowMs;

    if (playbackMachine.mode() === 'playing' && !playbackMachine.suspended()) {
      isAdvancingPlayback = true;
      try {
        playbackMachine.advanceWallTime(wallDtS);
      } finally {
        isAdvancingPlayback = false;
      }
    }
    if (renderer) {
      renderRigNow(wallDtS, nowMs);
    }
    oscilloscope.renderAll();

    if (typeof requestAnimationFrame === 'function') {
      rafHandle = requestAnimationFrame(tickRaf);
    } else {
      rafHandle = null;
    }
  };

  const startRafLoop = (): void => {
    if (
      disposed
      || rafHandle !== null
      || workspaceMode() !== 'rig'
      || typeof requestAnimationFrame !== 'function'
    ) {
      return;
    }
    rafHandle = requestAnimationFrame(tickRaf);
  };

  const syncCompareTracksToPhysics = (
    presetIds: readonly string[],
    allowWhenSuspended = false,
  ): void => {
    if (physicsMachine.sourceKind() === 'imported-file') return;
    if (!allowWhenSuspended && !sourceModeMachine.permissions().canManageCompare) return;
    const gen = ++compareSyncGen;
    const unique = [...new Set(presetIds)].slice(0, 4);
    setComparePresetIdsSignal(unique);
    const catalog = vehiclePresets();
    const extraTracks: EpisodeTrackSpec[] = [];
    for (const id of unique) {
      const preset = catalog.find((p) => p.id === id);
      if (!preset) continue;
      extraTracks.push({
        id: preset.id,
        label: preset.name,
        vehicle: preset.vehicle,
        setup: preset.setup,
      });
    }
    if (extraTracks.length < 2) {
      setCompareResults([]);
      setCompareError(null);
      setCompareBusy(false);
      if (deltaMode().enabled && replayIo.baselineA() === null) {
        const nextDelta: DeltaModeConfig = {
          ...deltaMode(),
          enabled: false,
        };
        setDeltaModeSignal(nextDelta);
        oscilloscope.setDeltaMode(false, {
          presetAIndex: nextDelta.presetAIndex,
          presetBIndex: nextDelta.presetBIndex,
        });
      }
      physicsMachine.setCompareTracks(extraTracks);
      return;
    }
    setCompareBusy(true);
    setCompareError(null);
    let res: ReturnType<typeof physicsMachine.setCompareTracks>;
    try {
      res = physicsMachine.setCompareTracks(extraTracks);
    } catch (error) {
      if (gen === compareSyncGen) {
        const message = error instanceof Error ? error.message : String(error);
        setCompareError(message);
        setCompareBusy(false);
      }
      return;
    }
    if (!res.feasible) {
      if (gen === compareSyncGen) {
        setCompareError(res.report.violations[0]?.message ?? '预设对比工况不可行');
        setCompareBusy(false);
      }
      return;
    }
    if (res.solvePromise) {
      void res.solvePromise
        .then((solvedBundle) => {
          if (gen !== compareSyncGen) return;
          if (!solvedBundle && physicsMachine.status() === 'error') {
            setCompareError(physicsMachine.failureReason() ?? '预设对比求解失败');
          } else if (solvedBundle) {
            setCompareError(null);
          }
        })
        .catch((error: unknown) => {
          if (gen !== compareSyncGen) return;
          const message = error instanceof Error ? error.message : String(error);
          setCompareError(message);
        })
        .finally(() => {
          if (gen === compareSyncGen) {
            setCompareBusy(false);
          }
        });
    } else if (gen === compareSyncGen) {
      setCompareBusy(false);
    }
  };

  const physicsController: PhysicsController = {
    input: physicsMachine.input,
    vehicle: physicsMachine.vehicle,
    setup: physicsMachine.setup,
    boundary: physicsMachine.boundary,
    excitation: physicsMachine.excitation,
    feasibilityReport: physicsMachine.feasibilityReport,
    suspended: physicsMachine.suspended,
    mode: physicsMachine.mode,
    status: physicsMachine.status,
    progress: physicsMachine.progress,
    solvedSampleCount: physicsMachine.solvedSampleCount,
    totalSampleCount: physicsMachine.totalSampleCount,
    episodeEpoch: physicsMachine.episodeEpoch,
    failureReason: physicsMachine.failureReason,
    tracks: physicsMachine.tracks,
    bundle: physicsMachine.bundle,
    staticFeatures: physicsMachine.staticFeatures,
    sourceKind: physicsMachine.sourceKind,
    importedFileName: physicsMachine.importedFileName,
    alignedSetupPresetId: physicsMachine.alignedSetupPresetId,
    alignedExcitationPresetId: physicsMachine.alignedExcitationPresetId,
    cacheStats: physicsMachine.cacheStats,
    compareTrackCount: physicsMachine.compareTrackCount,
    lastCommittedInput: physicsMachine.lastCommittedInput,
    getSliceForPath: (path) => physicsMachine.getSliceForPath(path),
    commitInput: (input, opts) => physicsMachine.commitInput(input, opts),
    patchVehicle: (patch, opts) => physicsMachine.patchVehicle(patch, opts),
    patchSetup: (patch, opts) => physicsMachine.patchSetup(patch, opts),
    patchBoundary: (patch, opts) => physicsMachine.patchBoundary(patch, opts),
    patchExcitation: (exc, opts) => physicsMachine.patchExcitation(exc, opts),
    applyPreset: (preset, opts) => physicsMachine.applyPreset(preset, opts),
    cancelSolve: () => physicsMachine.cancelActiveSolve(),
    cloneImportedToEditable: () => replayIo.cloneToEditable(),
    exitImportedFile: () => replayIo.returnToLive(),
  };

  const playbackController: PlaybackController = {
    state: playbackMachine.state,
    mode: playbackMachine.mode,
    cursorTimeS: playbackMachine.cursorTimeS,
    cursorSampleIndex: playbackMachine.cursorSampleIndex,
    durationS: playbackMachine.durationS,
    activeExcitationDurationS: playbackMachine.activeExcitationDurationS,
    sampleCount: playbackMachine.sampleCount,
    loop: playbackMachine.loop,
    rate: playbackMachine.rate,
    focusTrackId: playbackMachine.focusTrackId,
    focusedTrackDurationS: playbackMachine.focusedTrackDurationS,
    focusedTrackActiveDurationS: playbackMachine.focusedTrackActiveDurationS,
    focusedTrackSampleCount: playbackMachine.focusedTrackSampleCount,
    isCursorPastFocusedTrackEnd: playbackMachine.isCursorPastFocusedTrackEnd,
    suspended: playbackMachine.suspended,
    isStartAligned: () => playbackMachine.isStartAligned(),
    isFlagAligned: (flagTimeS, tol) => playbackMachine.isFlagAligned(flagTimeS, tol),
    play: () => playbackMachine.play(),
    pause: () => playbackMachine.pause(),
    togglePlay: () => playbackMachine.togglePlay(),
    resetToStart: () => playbackMachine.resetToStart(),
    step: (delta) => playbackMachine.step(delta),
    seekTime: (tSec, opts) => playbackMachine.seekTime(tSec, opts),
    seekSample: (idx) => playbackMachine.seekSample(idx),
    seekAndPause: (flagTimeS) => playbackMachine.seekAndPause(flagTimeS),
    setLoop: (enabled) => playbackMachine.setLoop(enabled),
    setRate: (rate) => playbackMachine.setRate(rate),
    setFocusTrack: (trackId) => playbackMachine.setFocusTrack(trackId),
  };

  const cameraController: CameraController = {
    poseSnapshot: cameraMachine.poseSnapshot,
    projection: cameraMachine.projection,
    goalProjection: cameraMachine.goalProjection,
    anchorStates: cameraMachine.anchorStates,
    alignedAnchorId: cameraMachine.alignedAnchorId,
    transitioningAnchorId: cameraMachine.transitioningAnchorId,
    dragging: cameraMachine.dragging,
    transitioning: cameraMachine.transitioning,
    getAnchorState: (id) => cameraMachine.getAnchorState(id),
    resolveAnchorPose: (id) => cameraMachine.resolveAnchorPose(id),
    driveToAnchor: (id, opts) => cameraMachine.driveToAnchor(id, opts),
    setProjection: (mode) => cameraMachine.setProjection(mode),
    reset: (immediate) => cameraMachine.reset(immediate),
  };

  const overlaysController: SceneOverlaysController = {
    overlays: overlaysStore.overlays,
    setOverlay: (key, value) => overlaysStore.setOverlay(key, value),
    toggleOverlay: (key) => overlaysStore.toggleOverlay(key),
    patchOverlays: (patch) => overlaysStore.patchOverlays(patch),
    resetOverlays: () => overlaysStore.resetOverlays(),
  };

  const setupTabsController: SetupTabsController = {
    vehicle: physicsMachine.vehicle,
    setup: physicsMachine.setup,
    baselineVehicle,
    baselineSetup,
    openTabs: openSetupTabs,
    activeTab: activeSetupTab,
    modifiedSubsystems: () =>
      diffModifiedSubsystems(
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      ),
    availableSubsystems: SUBSYSTEM_METADATA_LIST,
    activeSketchPlate: () => {
      const id = activeSetupTab();
      return id ? resolveSketchPlateDescriptor(id) : null;
    },
    activeSketchState: () => {
      sketchVersion();
      const id = activeSetupTab();
      return id ? getOrCreateSketchState(id) : null;
    },
    vehicleSummary: () =>
      computeVehicleKeySummary(
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        physicsMachine.staticFeatures(),
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      ),
    presets: vehiclePresets,
    alignedPresetId: physicsMachine.alignedSetupPresetId,

    openTab(subsystemId: SubsystemId): void {
      batch(() => {
        setOpenSetupTabs((prev) => (prev.includes(subsystemId) ? prev : [...prev, subsystemId]));
        setActiveSetupTab(subsystemId);
        setLeftBenchModeSignal('setup');
      });
      persistUiState();
    },

    activateTab(subsystemId: SubsystemId | null): void {
      if (subsystemId !== null && !openSetupTabs().includes(subsystemId)) {
        setOpenSetupTabs((prev) => [...prev, subsystemId]);
      }
      setActiveSetupTab(subsystemId);
      persistUiState();
    },

    closeTab(subsystemId: SubsystemId): void {
      const next = openSetupTabs().filter((id) => id !== subsystemId);
      batch(() => {
        setOpenSetupTabs(next);
        if (activeSetupTab() === subsystemId) {
          setActiveSetupTab(next[next.length - 1] ?? null);
        }
      });
      if (sourceModeMachine.permissions().canEditSetup) {
        const nextSlice = resetSubsystemToBaseline(
          subsystemId,
          { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
          { vehicle: baselineVehicle(), setup: baselineSetup() },
        );
        physicsMachine.applyPreset({ vehicle: nextSlice.vehicle, setup: nextSlice.setup });
      }
      persistUiState();
    },

    updateVehicleField<K extends VehicleNumericKey>(key: K, value: VehicleSpecV1[K]): void {
      physicsMachine.patchVehicle({ [key]: value } as Partial<Pick<VehicleSpecV1, VehicleNumericKey>>);
    },

    updateSetupField<K extends keyof SetupV1>(key: K, value: SetupV1[K]): void {
      physicsMachine.patchSetup({ [key]: value } as Partial<SetupV1>);
    },

    patchSubsystem(
      _subsystemId: SubsystemId,
      patch: {
        readonly vehicle?: Partial<Pick<VehicleSpecV1, VehicleNumericKey>>;
        readonly setup?: Partial<SetupV1>;
      },
    ): void {
      if (patch.vehicle) physicsMachine.patchVehicle(patch.vehicle);
      if (patch.setup) physicsMachine.patchSetup(patch.setup);
    },

    resetSubsystem(subsystemId: SubsystemId): void {
      const nextSlice = resetSubsystemToBaseline(
        subsystemId,
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      );
      physicsMachine.applyPreset({ vehicle: nextSlice.vehicle, setup: nextSlice.setup });
    },

    resetAllToBaseline(): void {
      physicsMachine.applyPreset({ vehicle: baselineVehicle(), setup: baselineSetup() });
    },

    getSketchPlate(subsystemId: SubsystemId): SketchPlateDescriptor {
      return resolveSketchPlateDescriptor(subsystemId);
    },

    getSketchState(subsystemId: SubsystemId): SketchPlatePlaybackState {
      sketchVersion();
      return getOrCreateSketchState(subsystemId);
    },

    reportSketchVideoError(subsystemId: SubsystemId, reason?: string): void {
      const current = getOrCreateSketchState(subsystemId);
      sketchStates.set(subsystemId, markSketchPlateVideoError(current, reason));
      setSketchVersion((v) => v + 1);
    },

    getSubsystemDiffs(subsystemId: SubsystemId) {
      return diffSubsystemFields(
        subsystemId,
        { vehicle: physicsMachine.vehicle(), setup: physicsMachine.setup() },
        { vehicle: baselineVehicle(), setup: baselineSetup() },
      );
    },

    applyPreset(presetId: string): void {
      const preset = vehiclePresets().find((p) => p.id === presetId);
      if (!preset) return;
      physicsMachine.applyPreset({ vehicle: preset.vehicle, setup: preset.setup });
    },

    savePreset(name: string, opts?: { readonly id?: string; readonly description?: string }) {
      const saved = saveVehiclePreset(
        vehiclePresets(),
        {
          name,
          ...(opts?.id ? { id: opts.id } : {}),
          ...(opts?.description ? { description: opts.description } : {}),
          vehicle: physicsMachine.vehicle(),
          setup: physicsMachine.setup(),
        },
        storage,
      );
      setVehiclePresets(saved.presets);
      physicsMachine.setPresetCatalogs({ setupPresets: saved.presets });
      return saved.result;
    },

    deletePreset(presetId: string) {
      const removed = deleteVehiclePreset(vehiclePresets(), presetId, storage);
      setVehiclePresets(removed.presets);
      physicsMachine.setPresetCatalogs({ setupPresets: removed.presets });
      if (removed.result.deleted && comparePresetIds().includes(presetId)) {
        syncCompareTracksToPhysics(
          comparePresetIds().filter((id) => id !== presetId),
          true,
        );
      }
      return removed.result;
    },

    exportPresetJson(presetId?: string): string {
      const preset = presetId
        ? vehiclePresets().find((p) => p.id === presetId)
        : undefined;
      if (preset) return exportVehiclePresetJson(preset);
      return exportSetupSheetJson(physicsMachine.input());
    },

    importPresetJson(rawJson: string) {
      const imported = importVehiclePresetJson(vehiclePresets(), rawJson, storage);
      setVehiclePresets(imported.presets);
      physicsMachine.setPresetCatalogs({ setupPresets: imported.presets });
      return imported.result;
    },
  };

  const ensureEditableExcitation = (): ExcitationFunctionsV1 => {
    const existing = physicsMachine.excitation();
    return existing ? cloneExcitationProgram(existing) : createEmptyExcitationFunctions('time_t', 2.5);
  };

  const excitationTabsController: ExcitationTabsController = {
    boundary: physicsMachine.boundary,
    excitation: physicsMachine.excitation,
    openTabs: openExcitationTabs,
    activeTab: activeExcitationTab,
    preview: () => {
      const exc = physicsMachine.excitation();
      if (!exc || !hasActiveExcitation(exc)) return null;
      return estimateExcitationPreview(
        exc,
        physicsMachine.boundary(),
        physicsMachine.vehicle(),
        physicsMachine.setup(),
      );
    },
    presets: excitationPresets,
    alignedPresetId: physicsMachine.alignedExcitationPresetId,
    isExcitationActive: () => hasActiveExcitation(physicsMachine.excitation()),

    updateBoundary(patch: Partial<BoundaryConditionV1>): void {
      physicsMachine.patchBoundary(patch);
    },

    setDomain(domain: ExcitationDomain): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const existing = physicsMachine.excitation();
      if (!existing) {
        if (domain === 'time_t') return;
        physicsMachine.patchExcitation(createEmptyExcitationFunctions('distance_x', 100));
        return;
      }
      if (existing.domain === domain) return;
      physicsMachine.patchExcitation(
        switchExcitationDomain(existing, domain, physicsMachine.boundary().speedKph),
      );
    },

    setSpan(span: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const cur = ensureEditableExcitation();
      const maxSpan = cur.domain === 'distance_x'
        ? EXCITATION_ENVELOPE_LIMITS.maxDistanceSpanM
        : EXCITATION_ENVELOPE_LIMITS.maxTimeSpanS;
      cur.span = Math.max(EXCITATION_ENVELOPE_LIMITS.minSpan, Math.min(maxSpan, span));
      physicsMachine.patchExcitation(cur);
    },

    openDimension(dimension: ExcitationDimensionId): void {
      if (sourceModeMachine.permissions().canEditSetup) {
        const cur = ensureEditableExcitation();
        if (dimension === 'road' && !cur.road) {
          const c = createDefaultExcitationCurve({ dimension: 'road', corner: 0 }, cur.span);
          cur.road = { dispatchMode: 'all', corners: [c, clonePiecewiseCurve(c), clonePiecewiseCurve(c), clonePiecewiseCurve(c)] };
          physicsMachine.patchExcitation(cur);
        } else if (dimension === 'grip' && !cur.grip) {
          const c = createDefaultExcitationCurve({ dimension: 'grip', corner: 0 }, cur.span);
          cur.grip = { dispatchMode: 'all', corners: [c, clonePiecewiseCurve(c), clonePiecewiseCurve(c), clonePiecewiseCurve(c)] };
          physicsMachine.patchExcitation(cur);
        } else if (dimension === 'aero' && !cur.aero) {
          cur.aero = {
            clScale: createDefaultExcitationCurve({ dimension: 'aero', channel: 'clScale' }, cur.span),
            copDeltaPct: null,
          };
          physicsMachine.patchExcitation(cur);
        } else if (dimension === 'driver' && !cur.driver) {
          cur.driver = {
            steerDeg: createDefaultExcitationCurve({ dimension: 'driver', channel: 'steerDeg' }, cur.span),
            throttle: null,
            brake: null,
          };
          physicsMachine.patchExcitation(cur);
        }
      }
      batch(() => {
        setOpenExcitationTabs((prev) => (prev.includes(dimension) ? prev : [...prev, dimension]));
        setActiveExcitationTab(dimension);
        setLeftBenchModeSignal('excitation');
      });
      persistUiState();
    },

    activateDimension(dimension: ExcitationDimensionId | null): void {
      if (dimension !== null && !openExcitationTabs().includes(dimension)) {
        setOpenExcitationTabs((prev) => [...prev, dimension]);
      }
      setActiveExcitationTab(dimension);
      persistUiState();
    },

    closeDimension(dimension: ExcitationDimensionId): void {
      if (sourceModeMachine.permissions().canEditSetup) {
        const cur = physicsMachine.excitation();
        if (cur) {
          const next = cloneExcitationProgram(cur);
          next[dimension] = null;
          physicsMachine.patchExcitation(hasActiveExcitation(next) ? next : null);
        }
      }
      const nextTabs = openExcitationTabs().filter((d) => d !== dimension);
      batch(() => {
        setOpenExcitationTabs(nextTabs);
        if (activeExcitationTab() === dimension) {
          setActiveExcitationTab(nextTabs[nextTabs.length - 1] ?? null);
        }
      });
      persistUiState();
    },

    setRoadDispatchMode(mode: WheelDispatchMode): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const cur = ensureEditableExcitation();
      const existingCorners = cur.road?.corners ?? [null, null, null, null];
      const baseCurve = existingCorners[0] ?? existingCorners.find((c) => c !== null) ?? null;
      cur.road = {
        dispatchMode: mode,
        corners:
          mode === 'independent'
            ? [
                existingCorners[0] ? clonePiecewiseCurve(existingCorners[0]) : null,
                existingCorners[1] ? clonePiecewiseCurve(existingCorners[1]) : null,
                existingCorners[2] ? clonePiecewiseCurve(existingCorners[2]) : null,
                existingCorners[3] ? clonePiecewiseCurve(existingCorners[3]) : null,
              ]
            : applyWheelDispatch(baseCurve, mode, 0, EXCITATION_ENVELOPE_LIMITS.roadMm),
      };
      physicsMachine.patchExcitation(cur);
    },

    setGripDispatchMode(mode: WheelDispatchMode): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const cur = ensureEditableExcitation();
      const existingCorners = cur.grip?.corners ?? [null, null, null, null];
      const baseCurve = existingCorners[0] ?? existingCorners.find((c) => c !== null) ?? null;
      cur.grip = {
        dispatchMode: mode,
        corners:
          mode === 'independent'
            ? [
                existingCorners[0] ? clonePiecewiseCurve(existingCorners[0]) : null,
                existingCorners[1] ? clonePiecewiseCurve(existingCorners[1]) : null,
                existingCorners[2] ? clonePiecewiseCurve(existingCorners[2]) : null,
                existingCorners[3] ? clonePiecewiseCurve(existingCorners[3]) : null,
              ]
            : applyWheelDispatch(baseCurve, mode, 1.0, EXCITATION_ENVELOPE_LIMITS.gripScale),
      };
      physicsMachine.patchExcitation(cur);
    },

    getCurve(target: CurveTargetRef): PiecewiseCurveV1 | null {
      return getCurveFromExcitation(physicsMachine.excitation(), target);
    },

    setCurve(target: CurveTargetRef, curve: PiecewiseCurveV1 | null): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const next = setCurveInExcitation(ensureEditableExcitation(), target, curve);
      physicsMachine.patchExcitation(hasActiveExcitation(next) ? next : null);
    },

    addKeyframe(target: CurveTargetRef, x: number, y: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target) ?? createNeutralExcitationCurve(target, base.span);
      const updated = addCurveKeyframe(existing, x, y, defaultCurveLimitsFor(target, base.span));
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    moveKeyframe(target: CurveTargetRef, index: number, x: number, y: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target);
      if (!existing) return;
      const updated = moveCurveKeyframe(existing, index, x, y, defaultCurveLimitsFor(target, base.span));
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    deleteKeyframe(target: CurveTargetRef, index: number): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target);
      if (!existing) return;
      const updated = deleteCurveKeyframe(existing, index);
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    setSegment(target: CurveTargetRef, segmentIndex: number, patch: Partial<CurveSegmentV1>): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const base = ensureEditableExcitation();
      const existing = getCurveFromExcitation(base, target);
      if (!existing) return;
      const updated = updateCurveSegment(existing, segmentIndex, patch);
      physicsMachine.patchExcitation(setCurveInExcitation(base, target, updated));
    },

    applyModalHammerPulse(axis: 'heave' | 'roll' | 'pitch' = 'heave', amplitudeMm = 20): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      const next = applyRoadOnlyModalHammerPulse(physicsMachine.excitation(), axis, amplitudeMm);
      physicsMachine.patchExcitation(next, { resetCursor: true, autoPlay: true });
    },

    clearExcitation(): void {
      if (!sourceModeMachine.permissions().canEditSetup) return;
      physicsMachine.patchExcitation(null, { resetCursor: true });
      batch(() => {
        setOpenExcitationTabs([]);
        setActiveExcitationTab(null);
      });
      persistUiState();
    },

    applyPreset(presetId: string): void {
      const preset = excitationPresets().find((p) => p.id === presetId);
      if (!preset) return;
      physicsMachine.applyPreset(
        { boundary: preset.boundary, excitation: preset.excitation },
        { resetCursor: true, autoPlay: true },
      );
    },

    savePreset(name: string, opts?: { readonly id?: string; readonly description?: string }) {
      const exc = ensureEditableExcitation();
      const saved = saveExcitationPreset(
        excitationPresets(),
        {
          name,
          ...(opts?.id ? { id: opts.id } : {}),
          ...(opts?.description ? { description: opts.description } : {}),
          boundary: physicsMachine.boundary(),
          excitation: exc,
        },
        storage,
      );
      setExcitationPresets(saved.presets);
      physicsMachine.setPresetCatalogs({ excitationPresets: saved.presets });
      return saved.result;
    },

    deletePreset(presetId: string) {
      const removed = deleteExcitationPreset(excitationPresets(), presetId, storage);
      setExcitationPresets(removed.presets);
      physicsMachine.setPresetCatalogs({ excitationPresets: removed.presets });
      return removed.result;
    },

    exportPresetJson(presetId?: string): string {
      const preset = presetId
        ? excitationPresets().find((p) => p.id === presetId)
        : excitationPresets()[0];
      if (!preset) {
        return JSON.stringify({ boundary: physicsMachine.boundary(), excitation: physicsMachine.excitation() });
      }
      return exportExcitationPresetJson(preset);
    },

    importPresetJson(rawJson: string) {
      const imported = importExcitationPresetJson(excitationPresets(), rawJson, storage);
      setExcitationPresets(imported.presets);
      physicsMachine.setPresetCatalogs({ excitationPresets: imported.presets });
      return imported.result;
    },
  };

  const oscilloscopeStackController: OscilloscopeStackController = {
    lanes,
    laneSnapshots,
    sharedViewport,
    sampleCount: playbackMachine.sampleCount,
    durationSec: playbackMachine.durationS,
    suspended: physicsMachine.suspended,
    cursorIndex: () => (playbackMachine.sampleCount() > 0 ? playbackMachine.cursorSampleIndex() : null),
    cursorTimeSec: () => (playbackMachine.sampleCount() > 0 ? playbackMachine.cursorTimeS() : null),
    caliperRange,
    caliperStatsByLane,
    alignToTrigger,
    deltaMode,
    comparePresetIds,
    compareResults,
    compareBusy,
    compareError,
    keypoints,
    departureDiagnosis,
    bottomWidgetMode,
    frictionState,
    ggSnapshot,
    baselineA: replayIo.baselineA,
    busyIo: replayIo.busyIo,
    units: () => displayPreferences().units,
    focusTrackId: playbackMachine.focusTrackId,
    multiTrackReadout,

    addLane(channelGroup?: OscilloscopeChannelGroupId): string | null {
      if (sourceModeMachine.sourceMode() === 'live-suspended') return null;
      const id = oscilloscope.addLane(channelGroup ?? 'loads');
      syncOscilloscopeSnapshots();
      return id;
    },

    removeLane(laneId: string): boolean {
      const removed = oscilloscope.removeLane(laneId);
      syncOscilloscopeSnapshots();
      return removed;
    },

    setLaneChannelGroup(laneId: string, channelGroup: OscilloscopeChannelGroupId): boolean {
      const ok = oscilloscope.setLaneChannelGroup(laneId, channelGroup);
      syncOscilloscopeSnapshots();
      return ok;
    },

    setLaneVisibleTraceKeys(laneId: string, keys: readonly string[] | null): boolean {
      const ok = oscilloscope.setLaneVisibleTraceKeys(laneId, keys);
      syncOscilloscopeSnapshots();
      return ok;
    },

    reorderLanes(orderedIds: readonly string[]): void {
      oscilloscope.reorderLanes(orderedIds);
      syncOscilloscopeSnapshots();
    },

    mountLaneCanvas(
      laneId: string,
      canvas: HTMLCanvasElement,
      opts?: { readonly attachInteraction?: boolean },
    ): () => void {
      oscilloscope.mountLaneCanvas(laneId, canvas, opts);
      oscilloscope.setSuspended(physicsMachine.suspended());
      syncOscilloscopeSnapshots();
      return () => {
        oscilloscope.unmountLaneCanvas(laneId);
        syncOscilloscopeSnapshots();
      };
    },

    mountFrictionCanvas(canvas: HTMLCanvasElement): () => void {
      frictionRenderer?.dispose();
      const instance = new FrictionCirclesRenderer(canvas);
      frictionRenderer = instance;
      oscilloscope.attachFrictionCirclesRenderer(instance);
      syncOscilloscopeSnapshots();
      return () => {
        if (frictionRenderer !== instance) return;
        oscilloscope.attachFrictionCirclesRenderer(null);
        instance.dispose();
        frictionRenderer = null;
        setFrictionState(null);
      };
    },

    mountGgCanvas(canvas: HTMLCanvasElement): () => void {
      ggRenderer?.dispose();
      const instance = new GgDiagramRenderer(canvas);
      ggRenderer = instance;
      oscilloscope.attachGgDiagramRenderer(instance);
      syncOscilloscopeSnapshots();
      return () => {
        if (ggRenderer !== instance) return;
        oscilloscope.attachGgDiagramRenderer(null);
        instance.dispose();
        ggRenderer = null;
        setGgSnapshot(null);
      };
    },

    resizeLane(laneId: string, width: number, height: number, dpr?: number): void {
      oscilloscope.resizeLane(laneId, width, height, dpr);
      oscilloscope.getLaneRenderer(laneId)?.render();
    },

    resizeFrictionCanvas(width: number, height: number, dpr?: number): void {
      oscilloscope.resizeFrictionCircles(width, height, dpr);
      frictionRenderer?.render();
    },

    resizeGgCanvas(width: number, height: number, dpr?: number): void {
      oscilloscope.resizeGgDiagram(width, height, dpr);
      ggRenderer?.render();
    },

    setBottomWidgetMode(mode: OscilloscopeBottomWidgetMode): void {
      setBottomWidgetModeSignal(mode);
      persistUiState();
    },

    toggleBottomWidgetMode(): void {
      setBottomWidgetModeSignal((prev) => (prev === 'frictionCircles' ? 'ggDiagram' : 'frictionCircles'));
      persistUiState();
    },

    setAlignToTrigger(enabled: boolean): void {
      setAlignToTriggerSignal(Boolean(enabled));
      oscilloscope.setAlignToExcitationTrigger(Boolean(enabled));
      syncOscilloscopeSnapshots();
    },

    setDeltaMode(
      enabled: boolean,
      opts?: { readonly presetAIndex?: number; readonly presetBIndex?: number },
    ): void {
      const next: DeltaModeConfig = {
        enabled: Boolean(enabled),
        presetAIndex: opts?.presetAIndex ?? deltaMode().presetAIndex,
        presetBIndex: opts?.presetBIndex ?? deltaMode().presetBIndex,
      };
      setDeltaModeSignal(next);
      oscilloscope.setDeltaMode(next.enabled, {
        presetAIndex: next.presetAIndex,
        presetBIndex: next.presetBIndex,
      });
      syncOscilloscopeSnapshots();
    },

    setCaliperRange(t1: number | null, t2: number | null): void {
      oscilloscope.setCaliperRange(t1, t2);
      syncOscilloscopeSnapshots();
    },

    clearCaliper(): void {
      oscilloscope.setCaliperRange(null, null);
      syncOscilloscopeSnapshots();
    },

    scrubToIndex(sampleIndex: number): void {
      playbackMachine.seekSample(sampleIndex);
    },

    jumpToFlag(flagTimeS: SimTimeSec): void {
      playbackMachine.seekAndPause(flagTimeS);
    },

    toggleComparePreset(presetId: string): void {
      const cur = comparePresetIds();
      const next = cur.includes(presetId)
        ? cur.filter((id) => id !== presetId)
        : [...cur, presetId].slice(0, 4);
      syncCompareTracksToPhysics(next);
    },

    setComparePresetIds(presetIds: readonly string[]): void {
      syncCompareTracksToPhysics(presetIds);
    },

    clearPresetCompare(): void {
      syncCompareTracksToPhysics([]);
    },

    pinBaselineA(label?: string) {
      const pinned = replayIo.pinBaselineA(label);
      const bundle = physicsMachine.bundle();
      if (pinned && bundle) {
        oscilloscope.setEpisodeBundle(bundle, {
          focusTrackId: playbackMachine.focusTrackId(),
          baselineA: OscilloscopeSeries.fromFlatWords(pinned.telemetryF64, pinned.sampleCount, {
            sampleHz: bundle.sampleHz,
          }),
          preserveCursor: true,
        });
        syncOscilloscopeSnapshots();
      }
      return pinned;
    },

    clearBaselineA(): void {
      replayIo.clearBaselineA();
      const bundle = physicsMachine.bundle();
      if (deltaMode().enabled && (bundle ? bundle.tracks.length < 2 : physicsMachine.tracks().length < 2)) {
        const nextDelta: DeltaModeConfig = {
          ...deltaMode(),
          enabled: false,
        };
        setDeltaModeSignal(nextDelta);
        oscilloscope.setDeltaMode(false, {
          presetAIndex: nextDelta.presetAIndex,
          presetBIndex: nextDelta.presetBIndex,
        });
      }
      if (bundle) {
        oscilloscope.setEpisodeBundle(bundle, {
          focusTrackId: playbackMachine.focusTrackId(),
          baselineA: null,
          preserveCursor: true,
        });
        syncOscilloscopeSnapshots();
      }
    },

    renderFrame(): void {
      oscilloscope.renderAll();
    },

    exportReplayFile: async (format, compression, download) => {
      if (!sourceModeMachine.permissions().canExportTrajectory) {
        throw new ProtocolException(
          'E_INFEASIBLE',
          '物理未闭合挂起态禁止导出轨迹或遥测数据，请先修复冲突参数',
        );
      }
      return replayIo.exportReplayFile(format, compression, download);
    },
    importReplayFile: (input, fileName) => replayIo.importReplayFile(input, fileName),
    openNativeReplayFile: (directPath) => replayIo.openNativeReplayFile(directPath),

    setUnits(units: LoadUnit): void {
      viewportController.setUnits(units);
    },

    setFocusTrack(trackId: string): void {
      if (sourceModeMachine.sourceMode() === 'live-suspended') return;
      playbackMachine.setFocusTrack(trackId);
    },

    zoomIn(): void {
      oscilloscope.zoomIn();
      syncOscilloscopeSnapshots();
    },

    zoomOut(): void {
      oscilloscope.zoomOut();
      syncOscilloscopeSnapshots();
    },

    resetView(): void {
      oscilloscope.resetView();
      syncOscilloscopeSnapshots();
    },
  };

  const clientToViewportLocal = (clientX: number, clientY: number): readonly [number, number] | null => {
    if (!viewportContainer) return null;
    const rect = viewportContainer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [clientX - rect.left, clientY - rect.top];
  };

  const applyDisplayPreferences = (next: DisplayPreferencesV1): DisplayPreferencesV1 => {
    setDisplayPreferencesSignal(next);
    renderer?.setDisplayPreferences(next);
    oscilloscope.setUnits(next.units);
    if (renderer) {
      setGraphicsTelemetry(renderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
    }
    forceRigRender = true;
    persistUiState();
    return next;
  };

  const unmountViewport = (): void => {
    viewportMountGen += 1;
    stopRafLoop();
    detachViewportInputs?.();
    detachViewportInputs = null;
    detachCameraExecutor?.();
    detachCameraExecutor = null;
    viewportResizeObserver?.disconnect();
    viewportResizeObserver = null;
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }
    viewportContainer = null;
    viewportMountStarted = false;
    viewportBootError = null;
    activeGeometryTrackId = null;
    activeGeometryEpoch = -1;
    setViewportMounted(false);
    setHoveredSubsystem(null);
  };

  const viewportController: ViewportController = {
    camera: cameraController,
    overlays: overlaysController,
    displayPreferences,
    graphics: () => displayPreferences().graphics,
    graphicsTelemetry,
    graphicsPanelOpen,
    activeBackend,
    mounted: viewportMounted,
    suspended: physicsMachine.suspended,
    hoveredSubsystem,
    selectedSubsystem,
    vehicleSummaryOpen,
    layersPopoverOpen,
    pickingStats,

    async mountViewport(container: HTMLElement): Promise<void> {
      unmountViewport();
      viewportMountStarted = true;
      const myGen = viewportMountGen;
      viewportContainer = container;
      setActiveBackend('initializing');

      const width = Math.max(1, container.clientWidth || 800);
      const height = Math.max(1, container.clientHeight || 500);
      const prefs = displayPreferences();
      const initOpts: RendererInitOptions = {
        container,
        width,
        height,
        graphicsSettings: prefs.graphics,
        initialSceneOverlays: overlaysStore.getSnapshot(),
        initialDisplayPreferences: prefs,
        ...(options.assetBaseUrl ? { assetBaseUrl: options.assetBaseUrl } : {}),
        ...(options.basisTranscoderPath ? { basisTranscoderPath: options.basisTranscoderPath } : {}),
      };

      let engine: RendererEngine;
      try {
        if (options.rendererFactory) {
          engine = await options.rendererFactory(initOpts);
        } else {
          const mod = await import('@fs01/renderer');
          engine = await mod.createRendererEngine(initOpts);
        }
      } catch (error) {
        if (!disposed && viewportMountGen === myGen && viewportContainer === container) {
          const message = error instanceof Error ? error.message : String(error);
          viewportMountStarted = false;
          viewportContainer = null;
          viewportBootError = message;
          setViewportMounted(false);
          setBootError(message);
          syncBootGlobal();
        }
        return;
      }
      if (disposed || viewportMountGen !== myGen || viewportContainer !== container) {
        engine.dispose();
        return;
      }
      viewportBootError = null;

      renderer = engine;
      setActiveBackend(engine.getActiveBackend());
      setViewportMounted(true);
      setPickingStats(engine.getPickingStats());
      setGraphicsTelemetry(engine.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);

      const executor: CameraExecutorPort = {
        driveToAnchor: (id, opts) => {
          engine.driveToAnchor(id, opts);
        },
        setProjection: (mode) => {
          engine.setCameraProjection(mode);
        },
        resolveAnchorPose: (id) => engine.resolveCameraAnchorPose(id),
        getSnapshot: () => engine.getCameraPoseSnapshot(),
        onPoseChange: (listener) => engine.onCameraPoseChange(listener),
        reset: (immediate) => {
          engine.resetCamera(immediate);
        },
      };
      detachCameraExecutor = cameraMachine.attachExecutor(executor);
      engine.setSceneOverlays(overlaysStore.getSnapshot());
      engine.setDisplayPreferences(displayPreferences());

      detachViewportInputs = bindViewportInteractions(
        container,
        () => (engine.cameraController as unknown as ViewportCameraControllerLike | undefined),
        {
          onInteract: () => {
            forceRigRender = true;
          },
        },
      );

      if (typeof ResizeObserver !== 'undefined') {
        viewportResizeObserver = new ResizeObserver((entries) => {
          const entry = entries[0];
          if (!entry || !renderer) return;
          const w = Math.round(entry.contentRect.width);
          const h = Math.round(entry.contentRect.height);
          if (w > 0 && h > 0) {
            renderer.resize(w, h);
            forceRigRender = true;
          }
        });
        viewportResizeObserver.observe(container);
      }

      syncRendererTrackGeometry(physicsMachine.bundle(), playbackMachine.focusTrackId());
      renderRigNow(0, typeof performance !== 'undefined' ? performance.now() : Date.now());
      startRafLoop();
      syncBootGlobal();
      maybeFireAppReady();
    },

    unmountViewport,

    hoverAt(clientX: number, clientY: number): SubsystemId | null {
      if (!renderer) return null;
      const local = clientToViewportLocal(clientX, clientY);
      if (!local) return null;
      const hit = renderer.hoverSubsystem(local[0], local[1]);
      setHoveredSubsystem(hit);
      setPickingStats(renderer.getPickingStats());
      return hit;
    },

    pickAt(clientX: number, clientY: number): SubsystemId | null {
      if (!renderer) return null;
      const local = clientToViewportLocal(clientX, clientY);
      if (!local) return null;
      const hit = renderer.pickSubsystem(local[0], local[1]);
      setSelectedSubsystem(hit);
      setPickingStats(renderer.getPickingStats());
      if (hit) {
        setupTabsController.openTab(hit);
      }
      return hit;
    },

    clearHover(): void {
      setHoveredSubsystem(null);
    },

    setVehicleSummaryOpen(open: boolean): void {
      const next = Boolean(open);
      setVehicleSummaryOpenSignal(next);
      if (next) setLayersPopoverOpenSignal(false);
    },

    toggleVehicleSummary(): void {
      const next = !vehicleSummaryOpen();
      setVehicleSummaryOpenSignal(next);
      if (next) setLayersPopoverOpenSignal(false);
    },

    setLayersPopoverOpen(open: boolean): void {
      const next = Boolean(open);
      setLayersPopoverOpenSignal(next);
      if (next) setVehicleSummaryOpenSignal(false);
    },

    toggleLayersPopover(): void {
      const next = !layersPopoverOpen();
      setLayersPopoverOpenSignal(next);
      if (next) setVehicleSummaryOpenSignal(false);
    },

    setGraphicsPanelOpen(open: boolean): void {
      setGraphicsPanelOpenSignal(Boolean(open));
    },

    toggleGraphicsPanel(): void {
      setGraphicsPanelOpenSignal((prev) => !prev);
    },

    setUnits(units: LoadUnit): void {
      const cur = displayPreferences();
      if (cur.units === units) return;
      applyDisplayPreferences({ ...cur, units });
    },

    updateDisplayPreferences(patch: Partial<DisplayPreferencesV1>): DisplayPreferencesV1 {
      const cur = displayPreferences();
      const nextGraphics = patch.graphics
        ? resolveGraphicsSettings(patch.graphics)
        : cur.graphics;
      return applyDisplayPreferences({
        ...cur,
        ...patch,
        graphics: nextGraphics,
      });
    },

    setGraphicsPreset(tier: BuiltinGraphicsPresetTier): GraphicsSettingsV1 {
      const nextGraphics = resolveGraphicsSettings({ preset: tier });
      applyDisplayPreferences({ ...displayPreferences(), graphics: nextGraphics });
      return nextGraphics;
    },

    updateGraphicsSettings(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1 {
      const cur = displayPreferences();
      const nextGraphics = resolveGraphicsSettings({ ...cur.graphics, ...patch });
      applyDisplayPreferences({ ...cur, graphics: nextGraphics });
      return nextGraphics;
    },

    resetGraphicsDefaults(): GraphicsSettingsV1 {
      const defaults = createDefaultDisplayPreferences().graphics;
      applyDisplayPreferences({ ...displayPreferences(), graphics: { ...defaults } });
      return { ...DEFAULT_GRAPHICS_SETTINGS };
    },

    async setRenderBackend(backend: RenderBackend): Promise<'webgpu' | 'webgl2'> {
      const currentRenderer = renderer;
      if (!currentRenderer) {
        return backend === 'webgl2' ? 'webgl2' : 'webgpu';
      }
      const next = await currentRenderer.setRenderBackend(backend);
      if (disposed || renderer !== currentRenderer) {
        return next;
      }
      setActiveBackend(next);
      setGraphicsTelemetry(currentRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
      return next;
    },

    refreshTelemetry(): GraphicsTelemetrySnapshot {
      if (!renderer) return graphicsTelemetry();
      const snap = renderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot;
      setGraphicsTelemetry(snap);
      return snap;
    },
  };

  const bootWorker = async (): Promise<BackendReady> => {
    if (bootPromise) return bootPromise;
    bootPromise = (async (): Promise<BackendReady> => {
      try {
        if (disposed) {
          throw new ProtocolException('E_DISPOSED', 'Workstation store has been disposed');
        }
        const needsSyncFeasibility = !options.evaluateFeasibility && !episodeHost.evaluateFeasibilitySync;
        const shouldLoadBindings =
          needsSyncFeasibility
          && (
            options.episodeBindings !== undefined
            || options.loadEpisodeBindings !== undefined
            || episodeHost.backendKind !== 'custom'
          );
        if (shouldLoadBindings) {
          let bindings: WasmBindings;
          try {
            bindings = options.episodeBindings
              ? options.episodeBindings
              : await (options.loadEpisodeBindings ? options.loadEpisodeBindings() : getProductionBindings());
          } catch (loadError) {
            const loadMsg = formatWasmErrorMessage(loadError);
            if (!disposed) {
              physicsMachine.setFeasibilityEvaluator(() => ({
                feasible: false,
                violations: [
                  {
                    id: 'runtime.feasibility_evaluator_unavailable',
                    margin: 1,
                    unit: '',
                    message: `可行域评估器加载失败：${loadMsg}`,
                    involvedPaths: [],
                  },
                ],
                slices: [],
                evalDurationMs: 0,
              }), { reevaluate: false });
            }
            throw loadError;
          }
          if (disposed) {
            throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
          }
          syncInputHashFn = (u: PhysicsInputV1) =>
            bindings.compute_input_hash(JSON.stringify(u), 500, 0);
          physicsMachine.setFeasibilityEvaluator((req: FeasibilityEvalRequest) => {
            const raw = bindings.evaluate_feasibility_and_slices(JSON.stringify(req));
            return validateFeasibilityReport(JSON.parse(raw));
          }, { reevaluate: false });
          physicsMachine.setInputHashEvaluator(syncInputHashFn);
        }
        if (disposed) {
          throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
        }
        const transport: TransportMode =
          typeof SharedArrayBuffer !== 'undefined' && globalThis.crossOriginIsolated === true
            ? 'shared'
            : 'transferable';
        setTransportMode(transport);
        let bootCommitEpoch: number | null = null;
        if (physicsMachine.sourceKind() !== 'imported-file') {
          const preBootEpoch = physicsMachine.episodeEpoch();
          let commit = physicsMachine.commitInput(physicsMachine.input(), {
            forceSolve: true,
            forceFeasibilityReeval: true,
          });
          if (
            !commit.feasible
            && bootFallbackEligible
            && preBootEpoch === 0
            && !disposed
            && physicsMachine.sourceKind() !== 'imported-file'
          ) {
            bootFallbackEligible = false;
            const fallbackCandidate = clonePhysicsInput(lastFeasibleInput);
            commit = physicsMachine.commitInput(fallbackCandidate, {
              forceSolve: true,
              forceFeasibilityReeval: true,
            });
            if (!commit.feasible) {
              const canonicalBaseline = createDefaultPhysicsInputV1();
              commit = physicsMachine.commitInput(canonicalBaseline, {
                forceSolve: true,
                forceFeasibilityReeval: true,
              });
            }
            if (commit.feasible) {
              persistPhysicsInput(commit.input, storage);
              showToast('检测到不可行缓存参数，已自动回退至可行基准配置', 3600);
            }
          }
          bootCommitEpoch = commit.episodeEpoch;
          bootFallbackEligible = false;
          if (commit.solvePromise) {
            await commit.solvePromise;
          }
          if (disposed) {
            throw new ProtocolException('E_DISPOSED', 'Workstation store disposed during boot');
          }
        }
        if (physicsMachine.status() === 'error') {
          const code =
            bootCommitEpoch !== null
            && lastAbortedEpoch === bootCommitEpoch
            && lastAbortedReason === 'cancelled'
              ? 'E_CANCELLED'
              : 'E_INTERNAL';
          throw new ProtocolException(
            code,
            physicsMachine.failureReason() ?? 'Initial episode solve failed',
          );
        }
        const isLegalInfeasibleSuspend =
          physicsMachine.suspended() && !physicsMachine.feasibilityReport().feasible;
        if (physicsMachine.bundle() === null && !isLegalInfeasibleSuspend) {
          throw new ProtocolException(
            'E_CANCELLED',
            physicsMachine.failureReason() ?? 'Initial episode solve did not produce a ready bundle',
          );
        }
        firstEpisodeReady = true;
        maybeFireAppReady();
        if (viewportBootError === null) {
          setBootError(null);
        }
        return {
          protocolVersion: PROTOCOL_VERSION,
          sessionId: 'workstation-main',
          epoch: 1,
          backend: episodeHost.backendKind === 'tauri' ? 'tauri-hybrid' : 'wasm-worker',
          capabilities: {
            sharedTransport: transport === 'shared',
            transferableTransport: true,
            nativeSweep: capabilitiesValue.nativeSweep,
            workerPoolSweep: true,
            maxSweepWorkers: 4,
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!disposed) {
          setBootError(message);
        }
        bootPromise = null;
        throw error;
      }
    })();
    return bootPromise;
  };

  const store: WorkstationStore = {
    physics: physicsController,
    playback: playbackController,
    camera: cameraController,
    overlays: overlaysController,
    viewport: viewportController,
    setupTabs: setupTabsController,
    excitationTabs: excitationTabsController,
    oscilloscopeStack: oscilloscopeStackController,
    sweep,

    workspaceMode,
    sourceMode: sourceModeMachine.sourceMode,
    permissions: sourceModeMachine.permissions,
    leftBenchMode,
    staticFeatures: physicsMachine.staticFeatures,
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

    setWorkspaceMode(mode: WorkstationWorkspaceMode): void {
      setWorkspaceModeSignal(mode);
      if (mode === 'rig') {
        forceRigRender = true;
        lastRafMs = Number.NaN;
        if (renderer && viewportContainer) {
          const w = Math.round(viewportContainer.clientWidth);
          const h = Math.round(viewportContainer.clientHeight);
          if (w > 0 && h > 0) {
            renderer.resize(w, h);
          }
        }
        if (renderer) {
          startRafLoop();
        }
      } else {
        stopRafLoop();
      }
      persistUiState();
    },

    setLeftBenchMode(mode: BenchLeftMode): void {
      setLeftBenchModeSignal(mode);
      persistUiState();
    },

    markShellMounted(): void {
      if (shellReady()) return;
      setShellReady(true);
      shellReadyMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      emitBootMilestone('fs01-shell-ready', shellReadyMs);
    },

    bootWorker,

    runSelfTests(): Promise<SelfTestReport | null> {
      if (disposed) return Promise.resolve(null);
      if (selfTestPromise) {
        setSelfTestOpenSignal(true);
        return selfTestPromise;
      }
      if (!episodeHost.runSelfTests) {
        setSelfTestError('Active solver host does not support self-tests');
        return Promise.resolve(null);
      }
      const runner = episodeHost.runSelfTests;
      const runSeq = ++selfTestRunSeq;
      setSelfTestLoading(true);
      setSelfTestError(null);
      setSelfTestOpenSignal(true);
      const task = (async (): Promise<SelfTestReport | null> => {
        try {
          const report = await runner(physicsMachine.input());
          if (disposed) return null;
          setSelfTestReport(report);
          return report;
        } catch (error) {
          if (disposed) return null;
          setSelfTestError(formatWasmErrorMessage(error));
          return null;
        } finally {
          if (!disposed) {
            setSelfTestLoading(false);
          }
          if (selfTestRunSeq === runSeq) {
            selfTestPromise = null;
          }
        }
      })();
      selfTestPromise = task;
      return task;
    },

    setSelfTestOpen(open: boolean): void {
      setSelfTestOpenSignal(Boolean(open));
    },

    async exportPoster(opts?: { readonly download?: boolean }): Promise<PosterExportResult | null> {
      if (!sourceModeMachine.permissions().canExportPoster || !renderer) return null;
      const captured = await renderer.captureFrameCanvas();
      const sourceWidth = Math.max(320, captured.width || 1280);
      const sourceHeight = Math.max(240, captured.height || 720);
      const bundle = physicsMachine.bundle();
      const focusTrack = bundle
        ? (bundle.tracks.find((t) => t.id === playbackMachine.focusTrackId()) ?? bundle.tracks[0] ?? null)
        : null;
      const sampleIdx = focusTrack
        ? Math.min(Math.max(0, playbackMachine.cursorSampleIndex()), Math.max(0, focusTrack.sampleCount - 1))
        : 0;
      const base = sampleIdx * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      const words = focusTrack?.telemetryF64 ?? null;
      const readWord = (off: number): number => (words && base + off < words.length ? words[base + off]! : 0);
      const committedInput =
        focusTrack?.geometrySnapshot.inputSnapshot
        ?? physicsMachine.getCommittedInputForTrack(focusTrack?.id)
        ?? physicsMachine.input();
      const committedStaticFeatures = focusTrack
        ? focusTrack.staticFeatures
        : physicsMachine.staticFeatures();
      const rawSimTime = readWord(TELEMETRY_SAMPLE_V6_OFFSETS.t);
      const posterSimTime =
        words && base + TELEMETRY_SAMPLE_V6_OFFSETS.t < words.length && Number.isFinite(rawSimTime)
          ? rawSimTime
          : playbackMachine.cursorTimeS();
      try {
        return await exportEngineeringPoster({
          source: captured,
          sourceWidth,
          sourceHeight,
          input: committedInput,
          units: displayPreferences().units,
          staticFeatures: committedStaticFeatures,
          telemetry: {
            simTime: posterSimTime,
            speedKph: readWord(TELEMETRY_SAMPLE_V6_OFFSETS.speed_kph),
            rideHeightFrontMm: readWord(TELEMETRY_SAMPLE_V6_OFFSETS.rh_f_mm),
            rideHeightRearMm: readWord(TELEMETRY_SAMPLE_V6_OFFSETS.rh_r_mm),
            downforceN: readWord(TELEMETRY_SAMPLE_V6_OFFSETS.downforce_n),
            dragN: readWord(TELEMETRY_SAMPLE_V6_OFFSETS.drag_n),
            normalLoads: [
              readWord(TELEMETRY_SAMPLE_V6_OFFSETS.loads),
              readWord(TELEMETRY_SAMPLE_V6_OFFSETS.loads + 1),
              readWord(TELEMETRY_SAMPLE_V6_OFFSETS.loads + 2),
              readWord(TELEMETRY_SAMPLE_V6_OFFSETS.loads + 3),
            ],
            accelLongG: readWord(TELEMETRY_SAMPLE_V6_OFFSETS.accel_long_g),
            accelLatG: readWord(TELEMETRY_SAMPLE_V6_OFFSETS.accel_lat_g),
          },
          palette: options.posterPalette ?? createPosterPalette(),
          fileSink,
          triggerDownload: opts?.download !== false,
        });
      } finally {
        captured.width = 0;
        captured.height = 0;
      }
    },

    showToast,
    dismissToast,

    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = (async (): Promise<void> => {
        disposeSourceModeRoot?.();
        disposeSourceModeRoot = null;
        dismissToast();
        unmountViewport();
        oscilloscope.dispose();
        frictionRenderer?.dispose();
        frictionRenderer = null;
        ggRenderer?.dispose();
        ggRenderer = null;
        replayIo.dispose();
        physicsMachine.dispose();
        cameraMachine.dispose();
        playbackMachine.dispose();
        overlaysStore.dispose();
        await sweep.dispose().catch(() => undefined);
        if (ownsEpisodeSolver) {
          await episodeHost.dispose?.().catch(() => undefined);
        }
        if (options.attachGlobals && typeof window !== 'undefined') {
          const win = window as unknown as Record<string, unknown>;
          const ws = win.__FS01_WORKSTATION__ as { store?: unknown } | undefined;
          if (ws?.store === store) {
            delete win.__FS01_WORKSTATION__;
            delete win.__FS01_OSC__;
            delete win.__FS01_SWEEP__;
          }
        }
      })();
      return disposePromise;
    },
  };

  if (options.attachGlobals && typeof window !== 'undefined') {
    const win = window as unknown as Record<string, unknown>;
    syncBootGlobal();
    win.__FS01_WORKSTATION__ = {
      store,
      getBootMilestones: getBootMilestonesSnapshot,
      getLatestFrameBuffers: () => {
        sampleCurrentFrameIntoBuffers();
        return { core: evalCore, extension: evalExt };
      },
      getRendererStats: () => (renderer ? renderer.getStats() : null),
      getGraphicsTelemetry: () => graphicsTelemetry(),
      getPickingStats: () => (renderer ? renderer.getPickingStats() : pickingStats()),
      exportPoster: (download = false) => store.exportPoster({ download }),
    };
    win.__FS01_OSC__ = {
      controller: store.oscilloscopeStack,
      getMultiLane: () => oscilloscope,
      getFrictionRenderer: () => frictionRenderer,
      getGgRenderer: () => ggRenderer,
      getPerfStats: () => ({
        multiLane: oscilloscope.getPerfStats(),
        friction: frictionRenderer ? frictionRenderer.getPerfStats() : null,
        gg: ggRenderer ? ggRenderer.getPerfStats() : null,
      }),
      resetPerfStats: () => {
        frictionRenderer?.resetPerfStats();
        ggRenderer?.resetPerfStats();
      },
      getActiveSeries: () => {
        const bundle = physicsMachine.bundle();
        if (!bundle || bundle.tracks.length === 0) return null;
        const focusId = playbackMachine.focusTrackId();
        const tr = bundle.tracks.find((t) => t.id === focusId) ?? bundle.tracks[0]!;
        return {
          sampleCount: tr.sampleCount,
          sampleStride: bundle.telemetryStride,
          sampleHz: bundle.sampleHz,
          durationS: tr.totalDurationS,
          settlingTimeS: tr.settlingTimeS,
          terminationKind: tr.terminationKind,
        };
      },
      loadSyntheticSeries: (count: number, withBaselineA = false) => {
        const n = Math.max(10, Math.min(6000, Math.trunc(count)));
        const makeWords = (scale: number): Float64Array => {
          const words = new Float64Array(n * TELEMETRY_SAMPLE_V6_WORD_COUNT);
          const O = TELEMETRY_SAMPLE_V6_OFFSETS;
          for (let i = 0; i < n; i += 1) {
            const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
            const t = i * 0.01;
            words[base + O.sample_seq] = i + 1;
            words[base + O.t] = t;
            words[base + O.step_count] = i * 5;
            words[base + O.speed_kph] = 220;
            words[base + O.heave_mm] = -4 * Math.sin(t * 4.5) * scale;
            words[base + O.pitch_deg] = -0.8 * Math.sin(t * 3.0);
            words[base + O.roll_deg] = 1.1 * Math.sin(t * 2.5) * scale;
            words[base + O.rh_f_mm] = 26 + 4 * Math.sin(t * 3.5);
            words[base + O.rh_r_mm] = 44 + 5 * Math.cos(t * 2.8);
            words[base + O.accel_long_g] = 0.8 * Math.sin(t * 1.4);
            words[base + O.accel_lat_g] = 1.6 * Math.cos(t * 1.7) * scale;
            for (let c = 0; c < 4; c += 1) {
              words[base + O.loads + c] = (3800 + 600 * Math.sin(t * 3 + c)) * scale;
              words[base + O.rem_gap_mm + c] = 16 + 4 * Math.cos(t * 2.5 + c);
              words[base + O.tire_fmax + c] = 4400;
              words[base + O.tire_fx + c] = -900 * Math.sin(t * 2 + c);
              words[base + O.tire_fy + c] = 1400 * Math.cos(t * 2 + c);
              words[base + O.tire_usage + c] = 0.55;
            }
          }
          return words;
        };
        const seriesB = OscilloscopeSeries.fromFlatWords(makeWords(1.0), n, { sampleHz: 100 });
        const seriesA = withBaselineA
          ? OscilloscopeSeries.fromFlatWords(makeWords(0.92), n, { sampleHz: 100 })
          : null;
        oscilloscope.setSeries(seriesB, seriesA);
        oscilloscope.renderAll();
        return n;
      },
      exportReplayFile: (
        format: 'fs01replay' | 'csv' = 'fs01replay',
        compression: 'gzip' | 'none' = 'none',
        download = false,
      ) => store.oscilloscopeStack.exportReplayFile(format, compression, download),
      importReplayFile: (data: File | ArrayBuffer | Uint8Array, fileName?: string) =>
        store.oscilloscopeStack.importReplayFile(data, fileName),
    };
    win.__FS01_SWEEP__ = {
      controller: store.sweep,
      getPerfStats: () => store.sweep.getPerfStats(),
      getCompletedResult: () => store.sweep.getCompletedResult(),
      getCompletedRequest: () => store.sweep.getCompletedRequest(),
    };
  }

  if (import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1' && options.autoStart !== false && isNativeHost) {
    const smokeHost: WorkbenchSmokeHost = {
      shellReady,
      appReady,
      bootError,
      activeBackend,
      getBootMilestones: getBootMilestonesSnapshot,
      exportSetupJson: () => exportSetupSheetJson(physicsMachine.input()),
      importSetupJson: async (jsonText: string) => {
        const parsed = importSetupSheetJson(jsonText);
        const res = physicsMachine.commitInput(parsed.input, { forceSolve: true });
        if (res.solvePromise) await res.solvePromise;
      },
      runPresetCompare: async () => {
        const ids = vehiclePresets().slice(0, 3).map((p) => p.id);
        syncCompareTracksToPhysics(ids);
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && physicsMachine.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        const tracks = physicsMachine.tracks().map((t) => ({
          presetId: t.id,
          sampleCount: t.sampleCount,
        }));
        syncCompareTracksToPhysics([]);
        const exitDeadline = Date.now() + 15_000;
        while (Date.now() < exitDeadline && physicsMachine.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        return tracks;
      },
      applyGraphicsPreset: (tier) => {
        const next = viewportController.setGraphicsPreset(tier);
        return { preset: next.preset, shadowResolution: next.shadowResolution };
      },
      sweep: {
        setGridSize: (id) => sweep.setGridSize(id),
        startSweep: () => sweep.startSweep(),
        applyCell: async (ix, iy) => Boolean(await sweep.applyCell(ix, iy)),
        isNativeBackend: () => sweep.hasNativeSweep,
      },
      replay: {
        exportReplayFile: (format = 'fs01replay', compression = 'gzip', download = false) =>
          replayIo.exportReplayFile(format, compression, download),
        importReplayFile: async (input, fileName) => {
          const res = await replayIo.importReplayFile(input, fileName ?? undefined);
          return { sampleCount: res.bundle.tracks[0]?.sampleCount ?? 0 };
        },
        exitImportedReplay: async () => {
          replayIo.returnToLive();
        },
      },
    };
    startDesktopSmokeDriverIfConfigured(smokeHost);
  }

  return store;
}
