import { createRoot, createSignal } from 'solid-js';
import {
  computeFpsCapIntervalMs,
  createDefaultPhysicsInputV1,
  type PhysicsInputV1,
  type SubsystemId,
} from '@fs01/protocol';
import type { RendererEngine, RendererInitOptions } from '@fs01/renderer';
import {
  clonePhysicsInput,
  createCameraMachine,
  createPhysicsMachine,
  createPlaybackMachine,
  createSceneOverlaysStore,
  type ExcitationPreviewEvaluator,
  type SynchronousFeasibilityEvaluator,
  type SynchronousInputHashEvaluator,
} from '../../domain/machines';
import type { PosterPalette } from '../../domain/export/poster';
import {
  loadPersistedWorkstationState,
  persistWorkstationState,
  type StorageLike,
} from '../../domain/persistence/storage';
import type { AsyncFeasibilityPort, EpisodeSolverHost } from '../../domain/ports/episode-solver';
import type { OscilloscopeLaneSpec } from '../../domain/ports/viewport';
import { createSweepController, type SweepControllerOptions } from '../../domain/sweep/controller';
import {
  createWorkstationSourceModeMachine,
  loadExcitationPresetLibrary,
  loadVehiclePresetLibrary,
  type BenchLeftMode,
  type WorkstationCapabilities,
  type WorkstationStore,
  type WorkstationWorkspaceMode,
} from '../../domain/workstation';
import {
  createHttpDevNativeSweepRunnerFactory,
  getDevSweepEndpoint,
  isTauriDesktop,
} from '../../platform/desktop';
import {
  evaluateExcitationPreviewSyncWasm,
  evaluatePlantFeasibilitySyncWasm,
} from '../../runtime/episode-client';
import { getProductionBindings, type WasmBindings } from '../../runtime/wasm/adapter';
import { createComparePresetCoordinator } from './compare-preset-coordinator';
import { createExcitationTabsController } from './curve-orchestration';
import { adaptCarpetPlotRenderer, createOscilloscopeBridge } from './oscilloscope-bridge';
import {
  createAsyncFeasibilityPort,
  createDesktopFileSink,
  createDesktopNativeSweepRunnerFactory,
  createWorkstationEpisodeSolverHost,
} from './platform-ports';
import { createViewportLifecycle } from './viewport-lifecycle';
import {
  attachWorkstationDebugGlobals,
  createToastChannel,
  createWorkstationRuntimeOrchestrator,
  resolveInitialPhysicsInput,
  startWorkstationDesktopSmokeDriver,
} from './workstation-debug-bridges';

export { computeFpsCapIntervalMs };
export { createPosterPalette, shouldRenderRigFrame } from './viewport-lifecycle';

declare const __FS01_TAURI_PRODUCTION_BUILD__: boolean | undefined;

const HARNESS_ENABLED =
  import.meta.env.DEV
  || import.meta.env.VITE_FS01_HARNESS === '1'
  || import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1';

function scheduleAfterNextPaint(task: () => void, maxWaitMs = 20): () => void {
  let finished = false;
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const clearHandles = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
    }
    timeoutId = null;
  };

  const invoke = (): void => {
    if (finished) return;
    finished = true;
    clearHandles();
    task();
  };

  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(() => {
      invoke();
    });
  }
  timeoutId = setTimeout(invoke, Math.max(0, maxWaitMs));

  return (): void => {
    if (finished) return;
    finished = true;
    clearHandles();
  };
}

export interface WorkstationSweepOptions extends SweepControllerOptions {}

export interface WorkstationStoreOptions {
  readonly storage?: StorageLike | null;
  readonly episodeSolver?: EpisodeSolverHost;
  readonly episodeBindings?: WasmBindings;
  readonly loadEpisodeBindings?: () => Promise<WasmBindings>;
  readonly evaluateFeasibility?: SynchronousFeasibilityEvaluator | null;
  readonly asyncFeasibility?: AsyncFeasibilityPort | null;
  readonly evaluateExcitationPreview?: ExcitationPreviewEvaluator | null;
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

export function createWorkstationStore(options: WorkstationStoreOptions = {}): WorkstationStore {
  const storage = options.storage ?? null;
  const persisted = loadPersistedWorkstationState(storage);
  const loadedVehiclePresets = loadVehiclePresetLibrary(storage);
  const loadedExcitationPresets = loadExcitationPresetLibrary(storage);
  const fileSink = createDesktopFileSink();
  const isNativeHost = isTauriDesktop();
  const isTauriProdBundle =
    typeof __FS01_TAURI_PRODUCTION_BUILD__ === 'boolean' && __FS01_TAURI_PRODUCTION_BUILD__;
  const attachGlobals = HARNESS_ENABLED && Boolean(options.attachGlobals);
  const devSweepEndpoint =
    HARNESS_ENABLED && !isNativeHost && !isTauriProdBundle ? getDevSweepEndpoint() : null;
  const capabilitiesValue: WorkstationCapabilities = {
    nativeFileDialog: options.capabilities?.nativeFileDialog ?? fileSink.hasNativeDialog,
    nativeSweep: options.capabilities?.nativeSweep ?? (isNativeHost || devSweepEndpoint !== null),
    nativeParquetExport: options.capabilities?.nativeParquetExport ?? isNativeHost,
  };
  const ownsEpisodeSolver = options.episodeSolver === undefined;
  const episodeHost: EpisodeSolverHost =
    options.episodeSolver
    ?? createWorkstationEpisodeSolverHost({
      ...(options.episodeBindings ? { bindings: options.episodeBindings } : {}),
      ...(options.loadEpisodeBindings ? { loadBindings: options.loadEpisodeBindings } : {}),
    });

  const [workspaceMode, setWorkspaceModeSignal] = createSignal<WorkstationWorkspaceMode>(
    persisted.state.uiLayout.workspaceMode,
  );
  const [workspaceTransitioning, setWorkspaceTransitioning] = createSignal(false);
  const [leftBenchMode, setLeftBenchModeSignal] = createSignal<BenchLeftMode>(
    persisted.state.uiLayout.leftBenchMode,
  );
  const [capabilities] = createSignal<WorkstationCapabilities>(capabilitiesValue);
  const toast = createToastChannel();

  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let cancelWorkspaceTransition: (() => void) | null = null;
  let workspaceTransitionGen = 0;
  let lastFeasibleInput: PhysicsInputV1 = createDefaultPhysicsInputV1();
  let syncInputHashFn: SynchronousInputHashEvaluator | null =
    options.computeInputHash ?? episodeHost.computeInputHashSync ?? null;
  let lastAbortedEpoch = -1;
  let lastAbortedReason: 'cancelled' | 'error' | 'infeasible' | 'preempted' | null = null;
  let detachDebugGlobals = (): void => {};

  const clearWorkspaceTransition = (): void => {
    workspaceTransitionGen += 1;
    const cancel = cancelWorkspaceTransition;
    cancelWorkspaceTransition = null;
    cancel?.();
    setWorkspaceTransitioning(false);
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
        displayPreferences: viewportLifecycle.controller.displayPreferences(),
        uiLayout: {
          workspaceMode: workspaceMode(),
          leftBenchMode: leftBenchMode(),
          oscilloscopeBottomWidgetMode: oscilloscopeBridge.bottomWidgetMode(),
          activeSetupTab: comparePresetCoordinator.setupTabsController.activeTab(),
          activeExcitationTab: excitationTabsController.activeTab(),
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

  const explicitSyncEvaluator =
    options.evaluateFeasibility ?? options.episodeSolver?.evaluateFeasibilitySync ?? null;
  const shouldUseAsyncFeasibility =
    explicitSyncEvaluator === null
    && !(options.loadEpisodeBindings !== undefined && options.episodeSolver?.backendKind === 'custom')
    && (
      options.asyncFeasibility !== undefined
      || options.episodeSolver === undefined
      || options.episodeSolver.backendKind !== 'custom'
    );
  const asyncFeasibilityPort: AsyncFeasibilityPort | null = shouldUseAsyncFeasibility
    ? (
        options.asyncFeasibility !== undefined
          ? options.asyncFeasibility
          : createAsyncFeasibilityPort({
              ...(options.episodeBindings ? { bindings: options.episodeBindings } : {}),
              ...(options.loadEpisodeBindings ? { loadBindings: options.loadEpisodeBindings } : {}),
            })
      )
    : null;
  const evaluatePlantPointSync =
    explicitSyncEvaluator === null && options.episodeBindings
      ? (candidate: PhysicsInputV1) =>
          evaluatePlantFeasibilitySyncWasm(
            { input: candidate, parameterRanges: [] },
            options.episodeBindings!,
          )
      : null;

  const { initialInput, bootFallbackEligible } = resolveInitialPhysicsInput({
    persistedInput: persisted.state.physicsInput,
    fromStorage: persisted.sources.physicsInput === 'storage',
    storage,
    evaluator: explicitSyncEvaluator,
  });

  const physicsMachine = createPhysicsMachine({
    initialInput,
    episodeHost,
    evaluateFeasibility: explicitSyncEvaluator,
    asyncFeasibility: asyncFeasibilityPort,
    evaluatePlantPointSync,
    computeInputHash: syncInputHashFn,
    setupPresets: loadedVehiclePresets.presets,
    excitationPresets: loadedExcitationPresets.presets,
    onSuspendedChange: (isSuspended) => {
      if (isSuspended) oscilloscopeBridge.prepareSuspended();
      playbackMachine.setSuspended(isSuspended);
      oscilloscopeBridge.applySuspended(isSuspended);
      viewportLifecycle.markForceRender();
      oscilloscopeBridge.syncSnapshots();
    },
    onEpisodeReady: (bundle, meta) => {
      playbackMachine.bindEpisodeBundle(bundle, {
        resetCursor: meta.resetCursor,
        autoPlay: meta.autoPlay,
      });
      const { hasPinnedBaseline } = oscilloscopeBridge.bindEpisodeBundle(bundle, {
        episodeEpoch: Math.max(bundle.episodeEpoch, physicsMachine.episodeEpoch()),
        focusTrackId: playbackMachine.focusTrackId(),
        preserveCursor: !meta.resetCursor,
      });
      comparePresetCoordinator.handleEpisodeReadyTracks(bundle, hasPinnedBaseline);
      viewportLifecycle.handleEpisodeReady(bundle, playbackMachine.focusTrackId());
      oscilloscopeBridge.syncSnapshots();
      oscilloscopeBridge.renderAll();
      runtime.bootTracker.markFirstEpisodeReady();
    },
    onEpisodeAborted: ({ episodeEpoch, reason }) => {
      lastAbortedEpoch = episodeEpoch;
      lastAbortedReason = reason;
      if (reason === 'cancelled') comparePresetCoordinator.handleEpisodeCancelled();
      oscilloscopeBridge.restoreCommittedEpisode(episodeEpoch);
    },
    onProgress: (chunk) => oscilloscopeBridge.handleEpisodeProgress(chunk),
  });
  if (physicsMachine.feasibilityReport().feasible && !physicsMachine.suspended()) {
    lastFeasibleInput = clonePhysicsInput(physicsMachine.input());
  }

  const comparePresetCoordinator = createComparePresetCoordinator({
    storage,
    initialVehiclePresets: loadedVehiclePresets.presets,
    initialExcitationPresets: loadedExcitationPresets.presets,
    initialActiveSetupTab: persisted.state.uiLayout.activeSetupTab,
    ...(options.sketchPlateOverrides ? { sketchPlateOverrides: options.sketchPlateOverrides } : {}),
    physicsMachine,
    canEditSetup: () => sourceModeMachine.permissions().canEditSetup,
    canManageCompare: () => sourceModeMachine.permissions().canManageCompare,
    hasPinnedBaseline: () => oscilloscopeBridge.replayIo.baselineA() !== null,
    disableDeltaModeIfEnabled: () => oscilloscopeBridge.disableDeltaModeIfEnabled(),
    setLeftBenchMode: (mode) => setLeftBenchModeSignal(mode),
    persistUiState,
  });

  let disposeSourceModeRoot: (() => void) | null = null;
  const sourceModeMachine = createRoot((dispose) => {
    disposeSourceModeRoot = dispose;
    return createWorkstationSourceModeMachine({
      sourceKind: physicsMachine.sourceKind,
      suspended: () => physicsMachine.suspended() || playbackMachine.suspended(),
      compareTrackCount: () =>
        Math.max(
          physicsMachine.compareTrackCount(),
          comparePresetCoordinator.comparePresetIds().length >= 2
            ? comparePresetCoordinator.comparePresetIds().length
            : 0,
        ),
      surface: workspaceMode,
    });
  });

  const oscilloscopeBridge = createOscilloscopeBridge({
    ...(options.initialLanes ? { initialLanes: options.initialLanes } : {}),
    initialUnits: persisted.state.displayPreferences.units,
    initialBottomWidgetMode: persisted.state.uiLayout.oscilloscopeBottomWidgetMode,
    episodeHost,
    fileSink,
    computeInputHash: (inp) => (syncInputHashFn ? syncInputHashFn(inp) : ''),
    showToast: toast.show,
    physicsMachine,
    playbackMachine,
    sourceModeMachine,
    comparePort: comparePresetCoordinator,
    getUnits: () => viewportLifecycle.controller.displayPreferences().units,
    setUnits: (units) => viewportLifecycle.controller.setUnits(units),
    persistUiState,
  });

  const viewportLifecycle = createViewportLifecycle({
    initialDisplayPreferences: persisted.state.displayPreferences,
    ...(options.rendererFactory ? { rendererFactory: options.rendererFactory } : {}),
    ...(options.assetBaseUrl ? { assetBaseUrl: options.assetBaseUrl } : {}),
    ...(options.basisTranscoderPath ? { basisTranscoderPath: options.basisTranscoderPath } : {}),
    ...(options.posterPalette ? { posterPalette: options.posterPalette } : {}),
    fileSink,
    physicsMachine,
    playbackMachine,
    cameraMachine,
    overlaysStore,
    sourceModeMachine,
    getWorkspaceMode: workspaceMode,
    isDisposed: () => disposed,
    onUnitsChange: (units) => oscilloscopeBridge.setUnits(units),
    onRenderOscilloscope: () => oscilloscopeBridge.renderAll(),
    onPickSubsystem: (hit) => comparePresetCoordinator.setupTabsController.openTab(hit),
    onViewportBootError: (message) => {
      runtime.setBootError(message);
      runtime.bootTracker.syncBootGlobal();
    },
    onViewportMounted: () => {
      runtime.bootTracker.syncBootGlobal();
      runtime.bootTracker.maybeFireAppReady();
    },
    persistUiState,
  });

  const runtime = createWorkstationRuntimeOrchestrator({
    attachGlobals,
    storage,
    episodeHost,
    physicsMachine,
    hasEvaluateFeasibility: Boolean(explicitSyncEvaluator || asyncFeasibilityPort),
    ...(options.episodeBindings ? { episodeBindings: options.episodeBindings } : {}),
    ...(options.loadEpisodeBindings ? { loadEpisodeBindings: options.loadEpisodeBindings } : {}),
    initialBootFallbackEligible: bootFallbackEligible,
    activeBackend: viewportLifecycle.controller.activeBackend,
    graphicsTelemetry: viewportLifecycle.controller.graphicsTelemetry,
    isViewportMounted: viewportLifecycle.controller.mounted,
    hasViewportMountStarted: viewportLifecycle.hasMountStarted,
    getViewportBootError: viewportLifecycle.getBootError,
    isDisposed: () => disposed,
    getLastFeasibleInput: () => lastFeasibleInput,
    getLastAborted: () => ({ epoch: lastAbortedEpoch, reason: lastAbortedReason }),
    onSyncInputHashUpdate: (fn) => {
      syncInputHashFn = fn;
    },
    showToast: toast.show,
  });

  const [previewBindings, setPreviewBindings] = createSignal<WasmBindings | null>(
    options.episodeBindings ?? null,
  );
  let previewBindingsLoading = false;
  const explicitPreviewEvaluator: ExcitationPreviewEvaluator | null =
    options.evaluateExcitationPreview
    ?? options.episodeSolver?.evaluateExcitationPreviewSync
    ?? null;
  const shouldLoadPreviewBindings =
    explicitPreviewEvaluator === null
    && (
      options.episodeBindings !== undefined
      || options.loadEpisodeBindings !== undefined
      || episodeHost.backendKind !== 'custom'
    );
  const ensurePreviewBindings = (): void => {
    if (disposed || !shouldLoadPreviewBindings || previewBindings() || previewBindingsLoading) {
      return;
    }
    previewBindingsLoading = true;
    const loader = options.loadEpisodeBindings
      ? options.loadEpisodeBindings()
      : getProductionBindings();
    void loader
      .then((bindings) => {
        previewBindingsLoading = false;
        if (!disposed) {
          setPreviewBindings(bindings);
        }
      })
      .catch(() => {
        previewBindingsLoading = false;
      });
  };

  const excitationTabsController = createExcitationTabsController({
    physicsMachine,
    sourceModeMachine,
    initialActiveTab: persisted.state.uiLayout.activeExcitationTab,
    presetPort: comparePresetCoordinator.excitationPresetPort,
    evaluatePreview: (previewInput) => {
      if (explicitPreviewEvaluator) {
        return explicitPreviewEvaluator(previewInput);
      }
      const bindings = previewBindings();
      if (bindings) {
        try {
          return evaluateExcitationPreviewSyncWasm(previewInput, bindings);
        } catch {
          return null;
        }
      }
      ensurePreviewBindings();
      return null;
    },
    setLeftBenchMode: (mode) => setLeftBenchModeSignal(mode),
    persistUiState,
  });

  const sweepOpts = options.sweepOptions;
  const sweep = createSweepController(
    {
      getPhysicsInput: () => physicsMachine.input(),
      isReadonly: () => !sourceModeMachine.permissions().canEditSetup,
      applySetupPatch: async (patch) => {
        if (disposed || !physicsMachine.canApplySetupPatch(patch)) {
          return false;
        }
        const previousInput = clonePhysicsInput(physicsMachine.input());
        const res = physicsMachine.patchSetup(patch);
        if (!res.accepted) {
          return false;
        }
        const patchedInputRef = res.input;
        const restoreOriginalIfUnchanged = async (): Promise<void> => {
          if (
            disposed
            || physicsMachine.sourceKind() !== 'live-experiment'
            || physicsMachine.input() !== patchedInputRef
          ) {
            return;
          }
          const restored = physicsMachine.commitInput(previousInput);
          if (restored.solvePromise) {
            await restored.solvePromise;
          }
        };
        if (!res.feasible) {
          await restoreOriginalIfUnchanged();
          return false;
        }
        const solved = res.solvePromise ? await res.solvePromise : undefined;
        if (physicsMachine.status() === 'error' || physicsMachine.suspended()) {
          await restoreOriginalIfUnchanged();
          return false;
        }
        if (disposed || physicsMachine.input() !== patchedInputRef) {
          return false;
        }
        if (res.solvePromise && !solved) {
          return false;
        }
        return true;
      },
      showToast: toast.show,
    },
    {
      ...sweepOpts,
      supportsParquetExport:
        sweepOpts?.supportsParquetExport ?? capabilitiesValue.nativeParquetExport,
      ...(capabilitiesValue.nativeSweep && !sweepOpts?.nativeSweepRunner
        ? {
            nativeSweepRunnerFactory:
              sweepOpts?.nativeSweepRunnerFactory
              ?? (HARNESS_ENABLED && !isTauriProdBundle && devSweepEndpoint !== null
                ? createHttpDevNativeSweepRunnerFactory(devSweepEndpoint)
                : createDesktopNativeSweepRunnerFactory()),
          }
        : {}),
      carpetRendererFactory: sweepOpts?.carpetRendererFactory ?? ((canvas) => adaptCarpetPlotRenderer(canvas)),
    },
  );

  overlaysStore.subscribe((nextOverlays) => viewportLifecycle.applySceneOverlays(nextOverlays));
  playbackMachine.subscribe((pState, change) => {
    oscilloscopeBridge.syncPlaybackAndFocusTrack(pState);
    viewportLifecycle.syncPlaybackFrame(physicsMachine.bundle(), pState);
    if (change === 'structural') {
      oscilloscopeBridge.syncSnapshots();
    } else {
      oscilloscopeBridge.syncCursorSnapshots();
    }
  });
  cameraMachine.subscribe(() => viewportLifecycle.markForceRender());
  physicsMachine.subscribe(() => {
    if (physicsMachine.sourceKind() === 'live-experiment') {
      if (!sweep.applyingCell()) sweep.markConfigChanged(physicsMachine.input());
      persistUiState();
    }
  });

  const store: WorkstationStore = {
    physics: {
      ...oscilloscopeBridge.physicsController,
      isFeasibilityScanning: physicsMachine.isFeasibilityScanning,
      setPrioritySlicePaths: physicsMachine.setPrioritySlicePaths,
    },
    playback: oscilloscopeBridge.playbackController,
    camera: viewportLifecycle.cameraController,
    overlays: viewportLifecycle.overlaysController,
    viewport: viewportLifecycle.controller,
    setupTabs: comparePresetCoordinator.setupTabsController,
    excitationTabs: excitationTabsController,
    oscilloscopeStack: oscilloscopeBridge.controller,
    sweep,
    workspaceMode,
    workspaceTransitioning,
    sourceMode: sourceModeMachine.sourceMode,
    permissions: sourceModeMachine.permissions,
    leftBenchMode,
    staticFeatures: physicsMachine.staticFeatures,
    shellReady: runtime.bootTracker.shellReady,
    appReady: runtime.bootTracker.appReady,
    bootError: runtime.bootError,
    transportMode: runtime.transportMode,
    capabilities,
    selfTestOpen: runtime.selfTests.open,
    selfTestLoading: runtime.selfTests.loading,
    selfTestReport: runtime.selfTests.report,
    selfTestError: runtime.selfTests.error,
    toastMessage: toast.message,
    setWorkspaceMode(mode: WorkstationWorkspaceMode): void {
      clearWorkspaceTransition();
      setWorkspaceModeSignal(mode);
      viewportLifecycle.handleWorkspaceModeChange(mode);
      persistUiState();
    },
    transitionWorkspaceMode(mode: WorkstationWorkspaceMode): void {
      if (disposed) return;
      const prevMode = workspaceMode();
      if (prevMode === mode && workspaceTransitioning()) {
        return;
      }
      clearWorkspaceTransition();
      setWorkspaceModeSignal(mode);
      persistUiState();
      if (prevMode === 'sweep' && mode === 'rig') {
        const myGen = workspaceTransitionGen;
        setWorkspaceTransitioning(true);
        cancelWorkspaceTransition = scheduleAfterNextPaint(() => {
          if (disposed || workspaceTransitionGen !== myGen || workspaceMode() !== 'rig') {
            return;
          }
          cancelWorkspaceTransition = null;
          let handled = false;
          try {
            viewportLifecycle.handleWorkspaceModeChange('rig');
            handled = true;
          } finally {
            if (!handled && !disposed && workspaceTransitionGen === myGen) {
              setWorkspaceTransitioning(false);
            }
          }
          if (disposed || workspaceTransitionGen !== myGen || workspaceMode() !== 'rig') {
            return;
          }
          cancelWorkspaceTransition = scheduleAfterNextPaint(() => {
            if (disposed || workspaceTransitionGen !== myGen) {
              return;
            }
            cancelWorkspaceTransition = null;
            setWorkspaceTransitioning(false);
          }, 20);
        }, 20);
        return;
      }
      viewportLifecycle.handleWorkspaceModeChange(mode);
    },
    setLeftBenchMode(mode: BenchLeftMode): void {
      setLeftBenchModeSignal(mode);
      persistUiState();
    },
    markShellMounted: runtime.bootTracker.markShellMounted,
    boot: () => {
      ensurePreviewBindings();
      return runtime.boot();
    },
    runSelfTests: runtime.selfTests.run,
    setSelfTestOpen: runtime.selfTests.setOpen,
    exportPoster: (opts) => viewportLifecycle.exportPoster(opts),
    showToast: toast.show,
    dismissToast: toast.dismiss,
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposed = true;
      clearWorkspaceTransition();
      disposePromise = (async (): Promise<void> => {
        disposeSourceModeRoot?.();
        disposeSourceModeRoot = null;
        toast.dismiss();
        viewportLifecycle.unmountViewport();
        oscilloscopeBridge.dispose();
        physicsMachine.dispose();
        cameraMachine.dispose();
        playbackMachine.dispose();
        overlaysStore.dispose();
        await sweep.dispose().catch(() => undefined);
        if (ownsEpisodeSolver) {
          await episodeHost.dispose?.().catch(() => undefined);
        }
        if (HARNESS_ENABLED) {
          detachDebugGlobals();
        }
      })();
      return disposePromise;
    },
  };

  if (HARNESS_ENABLED && attachGlobals) {
    detachDebugGlobals = attachWorkstationDebugGlobals({
      attachGlobals: true,
      store,
      physicsMachine,
      playbackMachine,
      oscilloscope: oscilloscopeBridge.oscilloscope,
      getFrictionRenderer: oscilloscopeBridge.getFrictionRenderer,
      getGgRenderer: oscilloscopeBridge.getGgRenderer,
      getBootMilestones: runtime.bootTracker.getSnapshot,
      syncBootGlobal: runtime.bootTracker.syncBootGlobal,
      getLatestFrameBuffers: viewportLifecycle.getLatestFrameBuffers,
      getRendererStats: viewportLifecycle.getRendererStats,
      getGraphicsTelemetry: viewportLifecycle.controller.graphicsTelemetry,
      getPickingStats: viewportLifecycle.getPickingStats,
    });
  }

  if (import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1' && options.autoStart !== false && isNativeHost) {
    startWorkstationDesktopSmokeDriver({
      shellReady: runtime.bootTracker.shellReady,
      appReady: runtime.bootTracker.appReady,
      bootError: runtime.bootError,
      activeBackend: viewportLifecycle.controller.activeBackend,
      getBootMilestones: runtime.bootTracker.getSnapshot,
      physicsMachine,
      vehiclePresets: comparePresetCoordinator.vehiclePresets,
      syncCompareTracksToPhysics: (ids) => comparePresetCoordinator.syncCompareTracksToPhysics(ids),
      setGraphicsPreset: (tier) => viewportLifecycle.controller.setGraphicsPreset(tier),
      sweep,
      replayIo: oscilloscopeBridge.replayIo,
    });
  }

  return store;
}
