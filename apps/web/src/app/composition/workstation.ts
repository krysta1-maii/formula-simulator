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
  type SynchronousFeasibilityEvaluator,
  type SynchronousInputHashEvaluator,
} from '../../domain/machines';
import type { PosterPalette } from '../../domain/export/poster';
import {
  loadPersistedWorkstationState,
  persistWorkstationState,
  type StorageLike,
} from '../../domain/persistence/storage';
import type { EpisodeSolverHost } from '../../domain/ports/episode-solver';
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
import type { EpisodeWorkerClient } from '../../runtime/episode-client';
import type { SweepPoolClient } from '../../runtime/sweep-worker-pool';
import type { WasmBindings } from '../../runtime/wasm/adapter';
import { createComparePresetCoordinator } from './compare-preset-coordinator';
import { createExcitationTabsController } from './curve-orchestration';
import { adaptCarpetPlotRenderer, createOscilloscopeBridge } from './oscilloscope-bridge';
import {
  createDesktopFileSink,
  createDesktopNativeSweepRunnerFactory,
  createWorkstationEpisodeSolverHost,
} from './platform-ports';
import { createDefaultSweepPoolFactory } from './sweep-runtime';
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

export function createWorkstationStore(options: WorkstationStoreOptions = {}): WorkstationStore {
  const storage = options.storage ?? null;
  const persisted = loadPersistedWorkstationState(storage);
  const loadedVehiclePresets = loadVehiclePresetLibrary(storage);
  const loadedExcitationPresets = loadExcitationPresetLibrary(storage);
  const fileSink = createDesktopFileSink();
  const isNativeHost = isTauriDesktop();
  const devSweepEndpoint = isNativeHost ? null : getDevSweepEndpoint();
  const capabilitiesValue: WorkstationCapabilities = {
    nativeFileDialog: options.capabilities?.nativeFileDialog ?? fileSink.hasNativeDialog,
    nativeSweep: options.capabilities?.nativeSweep ?? (isNativeHost || devSweepEndpoint !== null),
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
  const [capabilities] = createSignal<WorkstationCapabilities>(capabilitiesValue);
  const toast = createToastChannel();

  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let lastFeasibleInput: PhysicsInputV1 = createDefaultPhysicsInputV1();
  let syncInputHashFn: SynchronousInputHashEvaluator | null =
    options.computeInputHash ?? episodeHost.computeInputHashSync ?? null;
  let lastAbortedEpoch = -1;
  let lastAbortedReason: 'cancelled' | 'error' | 'infeasible' | 'preempted' | null = null;
  let detachDebugGlobals = (): void => {};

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

  const initialSyncEvaluator =
    options.evaluateFeasibility ?? episodeHost.evaluateFeasibilitySync ?? null;
  const { initialInput, bootFallbackEligible } = resolveInitialPhysicsInput({
    persistedInput: persisted.state.physicsInput,
    fromStorage: persisted.sources.physicsInput === 'storage',
    storage,
    evaluator: initialSyncEvaluator,
  });

  const physicsMachine = createPhysicsMachine({
    initialInput,
    episodeHost,
    evaluateFeasibility: initialSyncEvaluator,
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
    attachGlobals: Boolean(options.attachGlobals),
    storage,
    episodeHost,
    physicsMachine,
    nativeSweep: capabilitiesValue.nativeSweep,
    hasEvaluateFeasibility: Boolean(options.evaluateFeasibility || episodeHost.evaluateFeasibilitySync),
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

  const excitationTabsController = createExcitationTabsController({
    physicsMachine,
    sourceModeMachine,
    initialActiveTab: persisted.state.uiLayout.activeExcitationTab,
    presetPort: comparePresetCoordinator.excitationPresetPort,
    setLeftBenchMode: (mode) => setLeftBenchModeSignal(mode),
    persistUiState,
  });

  const sweepOpts = options.sweepOptions;
  const sweep = createSweepController(
    {
      getPhysicsInput: () => physicsMachine.input(),
      isReadonly: () => !sourceModeMachine.permissions().canEditSetup,
      applySetupPatch: async (patch) => {
        const res = physicsMachine.patchSetup(patch);
        if (!res.accepted || !res.feasible) return false;
        if (res.solvePromise && !(await res.solvePromise)) return false;
        return !physicsMachine.suspended() && physicsMachine.status() !== 'error';
      },
      showToast: toast.show,
    },
    {
      ...sweepOpts,
      poolFactory:
        sweepOpts?.poolFactory
        ?? createDefaultSweepPoolFactory({
          ...(sweepOpts?.sweepClientFactory ? { sweepClientFactory: sweepOpts.sweepClientFactory } : {}),
          ...(sweepOpts?.loadBindings ? { loadBindings: sweepOpts.loadBindings } : {}),
          onStaleVersionDetected: (prompt) => toast.show(prompt, 6000),
        }),
      ...(capabilitiesValue.nativeSweep && !sweepOpts?.nativeSweepRunner
        ? {
            nativeSweepRunnerFactory:
              sweepOpts?.nativeSweepRunnerFactory
              ?? (devSweepEndpoint !== null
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
    physics: oscilloscopeBridge.physicsController,
    playback: oscilloscopeBridge.playbackController,
    camera: viewportLifecycle.cameraController,
    overlays: viewportLifecycle.overlaysController,
    viewport: viewportLifecycle.controller,
    setupTabs: comparePresetCoordinator.setupTabsController,
    excitationTabs: excitationTabsController,
    oscilloscopeStack: oscilloscopeBridge.controller,
    sweep,
    workspaceMode,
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
      setWorkspaceModeSignal(mode);
      viewportLifecycle.handleWorkspaceModeChange(mode);
      persistUiState();
    },
    setLeftBenchMode(mode: BenchLeftMode): void {
      setLeftBenchModeSignal(mode);
      persistUiState();
    },
    markShellMounted: runtime.bootTracker.markShellMounted,
    bootWorker: runtime.bootWorker,
    runSelfTests: runtime.selfTests.run,
    setSelfTestOpen: runtime.selfTests.setOpen,
    exportPoster: (opts) => viewportLifecycle.exportPoster(opts),
    showToast: toast.show,
    dismissToast: toast.dismiss,
    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      disposed = true;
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
        detachDebugGlobals();
      })();
      return disposePromise;
    },
  };

  detachDebugGlobals = attachWorkstationDebugGlobals({
    attachGlobals: Boolean(options.attachGlobals),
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
