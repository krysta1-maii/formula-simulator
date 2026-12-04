import { batch, createSignal } from 'solid-js';
import {
  PhysicsWorkerClient,
  type BackendReady, type CameraMode, type ConditionV3, type ConfigWarning,
  type ExcitationKind, type InputPatch, type InputV3, type PlaybackRate, type QualityPreset,
  type RenderBackend, type ReplaySessionInfo, type RevisionToken, type RigConfigV3,
  type SelfTestReport, type SetupV3, type SpecV3, type StaticFeatures,
  type TransportMode, type ViewV3,
} from '@fs01/protocol';
import type {
  CameraPresetName, CameraProjection, RenderFrameStats,
  RendererEngine, RendererInitOptions,
} from '@fs01/renderer';
import { createPhysicsWorkerClient } from '../../runtime/worker-client';
import type { SweepPoolClient } from '../../runtime/sweep-worker-pool';
import type { WasmBindings } from '../../runtime/wasm/adapter';
import { createDefaultSweepPoolFactory } from './sweep-runtime';
import {
  createDesktopFileSink,
  createDesktopNativeSweepRunnerFactory,
  createDesktopOscBridge,
} from './platform-ports';
import {
  CHASSIS_PRESETS, EXCITATION_PRESET_BY_KIND, MANEUVER_SETUP_PRESETS,
  PLAYBACK_RATES, RIG_DEFAULTS, createDefaultRigConfig,
} from '../../domain/persistence/defaults';
import {
  exportSetupSheetJson, importSetupSheetJson, loadPersistedRigConfig,
  persistRigLayers, type MigrationIssue, type PersistenceGroup,
  type StorageLike,
} from '../../domain/persistence/storage';
import { exportEngineeringPoster, type PosterExportResult, type PosterPalette } from '../../domain/export/poster';
import {
  createReplayOscilloscopeController, type ReplayOscilloscopeController,
} from '../../domain/replay/controller';
import {
  createSweepController, type SweepController, type SweepControllerOptions,
} from '../../domain/sweep/controller';
import {
  captureGlobalBaselineSnapshot,
  type GlobalBaselineSnapshot,
} from '../../domain/rules/global-baseline';
import {
  closeDetachedOscWindow,
  isDetachedOscilloscopeWindow,
  isTauriDesktop,
  listenOscControl,
  listenOscDetached,
  openDetachedOscWindow,
  openNativeSetupJson,
  reportDesktopMilestone,
  saveNativeBinaryFile,
  startDesktopSmokeDriverIfConfigured,
  type OscControlMessage,
} from '../../platform/desktop';
import { createLayoutStore } from '../../ui/stores/layout-store';
import { createTelemetryStore } from '../../ui/stores/telemetry-store';
import { bindViewportInteractions } from '../../ui/stores/viewport-input';
import { detectSoftwareGpuFallback } from '../../ui/stores/webgpu-probe';
import { OSCILLOSCOPE_PALETTE, type OscilloscopePalette } from '@fs01/oscilloscope';
import type {
  BootMilestones,
  TempPresetState,
  WorkbenchCapabilities,
  WorkbenchStore,
} from '../../ui/stores/workbench-types';

export type {
  BootMilestones,
  CornerIndex,
  CornerTuple,
  GlobalBaselineLiveScalars,
  GlobalBaselineSnapshot,
  GlobalBaselineStaticMetrics,
  Label3DSignal,
  LatestFrameBuffersSnapshot,
  LeftPanelTab,
  TelemetryTimingSummary,
  TempPresetState,
  WorkbenchCapabilities,
  WorkbenchStore,
  WorkbenchTelemetrySignals,
} from '../../ui/stores/workbench-types';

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

export interface WorkbenchSweepOptions extends SweepControllerOptions {
  /** Optional custom factory for sweep pool Worker clients (used by unit tests). */
  readonly sweepClientFactory?: () => SweepPoolClient;
  /** Optional custom WASM bindings loader for WasmSweepWorkerAdapter (used by unit tests). */
  readonly loadBindings?: () => Promise<WasmBindings>;
}

export interface WorkbenchStoreOptions {
  readonly storage?: StorageLike | null;
  readonly clientFactory?: () => PhysicsWorkerClient;
  readonly rendererFactory?: (options: RendererInitOptions) => Promise<RendererEngine>;
  readonly assetBaseUrl?: string;
  readonly basisTranscoderPath?: string;
  readonly autoStart?: boolean;
  readonly sweepOptions?: WorkbenchSweepOptions;
  readonly maneuverSetupPresets?: Readonly<Partial<Record<ExcitationKind, Readonly<Partial<SetupV3>>>>>;
  readonly posterPalette?: PosterPalette;
  readonly capabilities?: Partial<WorkbenchCapabilities>;
}

export function createWorkbenchStore(options: WorkbenchStoreOptions = {}): WorkbenchStore {
  const posterPalette = options.posterPalette ?? createPosterPalette(OSCILLOSCOPE_PALETTE);
  const desktop = isTauriDesktop();
  const [capabilities] = createSignal<WorkbenchCapabilities>({
    nativeFileDialog: options.capabilities?.nativeFileDialog ?? desktop,
    oscPopout: options.capabilities?.oscPopout ?? desktop,
    nativeSweep: options.capabilities?.nativeSweep ?? desktop,
  });
  const persisted = loadPersistedRigConfig(options.storage);
  const initialConfig = persisted.config;

  // Five-layer configuration signals (fine-grained per layer).
  const [spec, setSpec] = createSignal<SpecV3>({ ...initialConfig.spec });
  const [setup, setSetup] = createSignal<SetupV3>({ ...initialConfig.setup });
  const [condition, setCondition] = createSignal<ConditionV3>({ ...initialConfig.condition });
  const [input, setInput] = createSignal<InputV3>({ ...initialConfig.input });
  const [view, setView] = createSignal<ViewV3>({ ...initialConfig.view });

  // Backend identity & static physics features.
  const [revisions, setRevisions] = createSignal<RevisionToken>({ geometryRevision: 0, setupRevision: 0 });
  const [physicsConfigHash, setPhysicsConfigHash] = createSignal<string>('');
  const [experimentConfigHash, setExperimentConfigHash] = createSignal<string>('');
  const [staticFeatures, setStaticFeatures] = createSignal<StaticFeatures | null>(null);

  // Boot & runtime status signals.
  const [shellReady, setShellReady] = createSignal(false);
  const [appReady, setAppReady] = createSignal(false);
  const [bootError, setBootError] = createSignal<string | null>(null);
  const [activeBackend, setActiveBackend] = createSignal<'webgpu' | 'webgl2' | 'initializing'>('initializing');
  const [transportMode, setTransportMode] = createSignal<TransportMode | null>(null);

  // Playback & replay controls.
  const [running, setRunning] = createSignal(true);
  const [playbackRate, setPlaybackRateSignal] = createSignal<PlaybackRate>(initialConfig.view.playbackRate);
  const [replaySession, setReplaySession] = createSignal<ReplaySessionInfo | null>(null);

  // Camera state.
  const [cameraPreset, setCameraPresetSignal] = createSignal<CameraPresetName | null>('threeQuarter');
  const [cameraMode, setCameraModeSignal] = createSignal<CameraMode>(initialConfig.view.cameraMode);
  const [cameraProjection, setCameraProjectionSignal] = createSignal<CameraProjection>('perspective');

  // Temporary preset override banner (non-destructive).
  const [tempPreset, setTempPreset] = createSignal<TempPresetState | null>(null);

  // 30-item Self-test modal state.
  const [selfTestOpen, setSelfTestOpen] = createSignal(false);
  const [selfTestLoading, setSelfTestLoading] = createSignal(false);
  const [selfTestReport, setSelfTestReport] = createSignal<SelfTestReport | null>(null);
  const [selfTestError, setSelfTestError] = createSignal<string | null>(null);

  // Oscilloscope dock & carpet plot modal visibility signals.
  const [oscilloscopeOpen, setOscilloscopeOpen] = createSignal(false);
  const [oscilloscopeDetached, setOscilloscopeDetached] = createSignal(false);
  const [carpetPlotOpen, setCarpetPlotOpen] = createSignal(false);

  // Notifications & diagnostics.
  const [globalBaseline, setGlobalBaselineSignal] = createSignal<GlobalBaselineSnapshot | null>(null);
  const [toastMessage, setToastMessage] = createSignal<string | null>(null);
  const [warnings, setWarnings] = createSignal<ConfigWarning[]>(persisted.warnings);
  const [migrationIssues] = createSignal<MigrationIssue[]>(persisted.issues);
  const [persistenceError, setPersistenceError] = createSignal<string | null>(
    persisted.memoryOnly ? 'localStorage 不可用，配置仅在当前会话内存中保留' : null,
  );

  // Extracted sub-stores: responsive layout & zero-allocation 60 Hz telemetry.
  const layout = createLayoutStore(undefined, options.storage);
  const telemetryStore = createTelemetryStore({
    initialRideHeightFrontMm: initialConfig.setup.rideHeightF,
    initialRideHeightRearMm: initialConfig.setup.rideHeightR,
    getWheelRadius: () => spec().wheelRadius,
  });

  // Boot milestone tracking (R4-G02).
  const bootMilestones: BootMilestones = {
    shellReadyMs: null,
    appReadyMs: null,
    transport: null,
    backend: null,
    deferredNoHwGpu: false,
    gpuAdapterInfo: null,
  };
  let shellMounted = false;
  let workerReady = false;
  let disposed = false;
  let resolveShellReady!: () => void;
  const shellReadyPromise = new Promise<void>((resolve) => {
    resolveShellReady = resolve;
  });

  // Runtime handles.
  let client: PhysicsWorkerClient | null = null;
  let renderer: RendererEngine | null = null;
  let viewportEl: HTMLElement | null = null;
  let viewportResizeObserver: ResizeObserver | null = null;
  let rafId = 0;
  let lastRafMs = 0;
  let fpsAccumMs = 0;
  let fpsFrameCount = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let configQueue: Promise<void> = Promise.resolve();
  let lastRenderStats: RenderFrameStats | null = null;
  let cleanupPointerListeners: (() => void) | null = null;
  let renderInFlight = false;
  let renderInFlightPromise: Promise<void> | null = null;
  let exportInFlight = false;
  let lastInputEventSeq = 0;
  let mountGeneration = 0;
  let unlistenOscDetached: (() => Promise<void>) | null = null;
  let unlistenOscControl: (() => Promise<void>) | null = null;
  let ensureOscListenersPromise: Promise<void> | null = null;

  function showToast(message: string, durationMs = 2600): void {
    setToastMessage(message);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      setToastMessage(null);
      toastTimer = null;
    }, durationMs);
  }

  function setGlobalBaseline(): void {
    const t = telemetryStore.telemetry;
    setGlobalBaselineSignal(
      captureGlobalBaselineSnapshot({
        staticFeatures: staticFeatures(),
        simTimeSec: t.simTime(),
        scalars: {
          heave: t.heaveMm(),
          roll: t.rollDeg(),
          pitch: t.pitchDeg(),
          yawRate: t.yawRateDeg(),
          rhF: t.rideHeightFrontMm(),
          rhR: t.rideHeightRearMm(),
          loadFL: t.normalLoad[0](),
          loadFR: t.normalLoad[1](),
          loadRL: t.normalLoad[2](),
          loadRR: t.normalLoad[3](),
          speedKph: t.speedKph(),
          aeroDown: t.downforceN(),
          aeroDrag: t.dragN(),
        },
      }),
    );
    showToast('已锁定全局基准 A');
  }

  function clearGlobalBaseline(): void {
    setGlobalBaselineSignal(null);
  }

  function getFullConfig(): RigConfigV3 {
    return {
      spec: spec(),
      setup: setup(),
      condition: condition(),
      input: input(),
      view: view(),
    };
  }

  function persistLayersChecked(groups: readonly PersistenceGroup[]): boolean {
    if (groups.length === 0) return true;
    const res = persistRigLayers(getFullConfig(), groups, options.storage);
    if (!res.ok) {
      const msg = `本地配置持久化失败（${res.failedGroups.join(', ')}），请检查浏览器存储权限或容量`;
      setPersistenceError(msg);
      showToast(msg, 4000);
      return false;
    }
    setPersistenceError(null);
    return true;
  }

  function syncBootGlobal(): void {
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__FS01_BOOT__ = { ...bootMilestones };
    }
  }

  function emitBootMilestone(
    milestone: 'fs01-shell-ready' | 'fs01-app-ready',
    now: number,
    onMarked?: () => void,
  ): void {
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark(milestone);
    }
    syncBootGlobal();
    onMarked?.();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(milestone, { detail: { ...bootMilestones } }));
    }
    if (isTauriDesktop() && !isDetachedOscilloscopeWindow()) {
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
    emitBootMilestone('fs01-shell-ready', now, resolveShellReady);
  }

  function maybeFireAppReady(): void {
    if (bootMilestones.appReadyMs !== null || !workerReady) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    bootMilestones.appReadyMs = now;
    setAppReady(true);
    emitBootMilestone('fs01-app-ready', now);
  }

  async function switchRendererBackend(
    targetRenderer: RendererEngine,
    nextBackend: RenderBackend,
  ): Promise<'webgpu' | 'webgl2'> {
    const resolved = await targetRenderer.setRenderBackend(nextBackend);
    setActiveBackend(resolved);
    bootMilestones.backend = resolved;
    const gpuProbe = await detectSoftwareGpuFallback(targetRenderer, resolved);
    bootMilestones.deferredNoHwGpu = gpuProbe.deferredNoHwGpu;
    bootMilestones.gpuAdapterInfo = gpuProbe.gpuAdapterInfo;
    syncBootGlobal();
    return resolved;
  }

  function pullLatestFrame(forceSync = false): boolean {
    return telemetryStore.pullLatestFrame(client, forceSync);
  }

  const fileSink = createDesktopFileSink();
  const oscBridge = createDesktopOscBridge();

  const replayHost = {
    getClient: () => client,
    getUnits: () => view().units,
    getSetupLabel: () => `${spec().chassisPreset.toUpperCase()} · ${setup().tireCompound} · RH ${setup().rideHeightF}/${setup().rideHeightR}`,
    getReplaySession: () => replaySession(),
    setReplaySession,
    getRunning: () => running(),
    setRunning,
    pullLatestFrame,
    showToast,
    isOscDetached: () => oscilloscopeDetached(),
    fileSink,
    oscBridge,
  };
  const oscilloscope: ReplayOscilloscopeController = createReplayOscilloscopeController(replayHost);

  function clearOscilloscopeCursor(): void {
    (oscilloscope as ReplayOscilloscopeController & { clearCursor?: () => void }).clearCursor?.();
  }

  function enqueueConfigTask<T>(fn: () => Promise<T>): Promise<T> {
    const task = configQueue.then(() => fn());
    configQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  const resolveSweepOptions = (raw?: WorkbenchSweepOptions): SweepControllerOptions => {
    const { sweepClientFactory, loadBindings, poolFactory, ...rest } = raw ?? {};
    const hasCustomPoolOverride = Boolean(poolFactory || sweepClientFactory || loadBindings);
    const resolvedPoolFactory = poolFactory
      ?? createDefaultSweepPoolFactory({
        ...(sweepClientFactory ? { sweepClientFactory } : {}),
        ...(loadBindings ? { loadBindings } : {}),
      });
    const shouldUseDesktopNative =
      !rest.nativeSweepRunner
      && !rest.nativeSweepRunnerFactory
      && !hasCustomPoolOverride
      && isTauriDesktop();
    return {
      ...rest,
      poolFactory: resolvedPoolFactory,
      ...(shouldUseDesktopNative
        ? { nativeSweepRunnerFactory: createDesktopNativeSweepRunnerFactory() }
        : {}),
    };
  };

  const sweep: SweepController = createSweepController(
    {
      getClient: () => client,
      getSpec: () => spec(),
      getSetup: () => setup(),
      getCondition: () => condition(),
      getView: () => view(),
      getRevisions: () => revisions(),
      getPhysicsConfigHash: () => physicsConfigHash(),
      getInputEventSeq: () => lastInputEventSeq,
      enqueueConfigTask,
      onSweepApplied: (update: {
        setupPatch: Partial<SetupV3>;
        input: InputV3;
        revisions: RevisionToken;
        physicsConfigHash: string;
        experimentConfigHash: string;
        inputEventSeq: number;
        staticFeatures?: StaticFeatures;
      }) => {
        lastInputEventSeq = update.inputEventSeq;
        batch(() => {
          setSetup((prev) => ({ ...prev, ...update.setupPatch }));
          setInput({ ...update.input });
          setRevisions({ ...update.revisions });
          setPhysicsConfigHash(update.physicsConfigHash);
          setExperimentConfigHash(update.experimentConfigHash);
          if (update.staticFeatures) {
            setStaticFeatures(update.staticFeatures);
          }
          setTempPreset(null);
          setSelfTestReport(null);
          setSelfTestError(null);
        });
        persistLayersChecked(['setup']);
        renderer?.applyConfig(getFullConfig());
        pullLatestFrame(true);
        oscilloscope.drainFromBackend();
      },
      showToast,
    },
    resolveSweepOptions(options.sweepOptions),
  );

  function stepRenderLoop(nowMs: number): void {
    if (disposed) return;
    rafId = requestAnimationFrame(stepRenderLoop);

    const dtS = lastRafMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastRafMs) / 1000)) : 1 / 60;
    lastRafMs = nowMs;

    fpsAccumMs += dtS * 1000;
    fpsFrameCount += 1;
    if (fpsAccumMs >= 500) {
      telemetryStore.setFps(Math.round((fpsFrameCount * 1000) / fpsAccumMs));
      fpsAccumMs = 0;
      fpsFrameCount = 0;
    }

    pullLatestFrame(false);
    oscilloscope.drainFromBackend();
    if (oscilloscopeOpen() && !oscilloscopeDetached()) {
      oscilloscope.renderFrame();
    }

    if (renderer && !renderInFlight && !exportInFlight) {
      const framePayload = telemetryStore.getRenderFramePayload();
      if (framePayload) {
        renderInFlight = true;
        const cfg = getFullConfig();
        const promise = renderer.renderFrame(framePayload, dtS, cfg).then(
          (stats) => {
            lastRenderStats = stats;
            telemetryStore.updateLabels3D(renderer, view().showLabels, viewportEl !== null);
            maybeFireAppReady();
          },
          () => {
            // Ignore transient per-frame render failure in animation loop.
          },
        ).finally(() => {
          renderInFlight = false;
          if (renderInFlightPromise === promise) {
            renderInFlightPromise = null;
          }
        });
        renderInFlightPromise = promise;
      }
    }
  }

  function startLoop(): void {
    if (rafId !== 0 || typeof requestAnimationFrame === 'undefined') return;
    lastRafMs = 0;
    rafId = requestAnimationFrame(stepRenderLoop);
  }

  function stopLoop(): void {
    if (rafId !== 0 && typeof cancelAnimationFrame !== 'undefined') {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  // Serialized Worker config commit to avoid stale revision races.
  // Rolls back optimistic spec/setup/condition signals if client.configure() rejects.
  function enqueueConfigure(
    patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> },
    persistGroups: readonly PersistenceGroup[],
  ): Promise<void> {
    return enqueueConfigTask(async () => {
      const prevSpec = patch.spec ? { ...spec() } : null;
      const prevSetup = patch.setup ? { ...setup() } : null;
      const prevCondition = patch.condition ? { ...condition() } : null;

      batch(() => {
        if (patch.spec) setSpec((prev) => ({ ...prev, ...patch.spec }));
        if (patch.setup) setSetup((prev) => ({ ...prev, ...patch.setup }));
        if (patch.condition) setCondition((prev) => ({ ...prev, ...patch.condition }));
        // Invalidate previous self-test report whenever chassis/setup/condition changes.
        setSelfTestReport(null);
        setSelfTestError(null);
      });

      if (client && client.isReady) {
        try {
          const ack = await client.configure(patch, revisions());
          batch(() => {
            setSpec({ ...ack.config.spec });
            setSetup({ ...ack.config.setup });
            setCondition({ ...ack.config.condition });
            setRevisions({ ...ack.revisions });
            setPhysicsConfigHash(ack.physicsConfigHash);
            setExperimentConfigHash(ack.experimentConfigHash);
            setStaticFeatures(ack.staticFeatures);
            setWarnings(ack.warnings);
          });
          renderer?.applyConfig(getFullConfig());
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
      }
      // R4-F11 policy: while a temporary maneuver preset is active, isolate all setup/spec
      // edits in memory (skip persisting 'setup' into fs01.rig.setup.v3) so temporary preset
      // overrides never overwrite the saved garage setup until restore/import/reset/sweepApply.
      const effectivePersist = tempPreset() !== null
        ? persistGroups.filter((group) => group !== 'setup')
        : persistGroups;
      if (effectivePersist.length > 0) {
        persistLayersChecked(effectivePersist);
      }
    });
  }

  async function bootWorker(): Promise<BackendReady> {
    if (isDetachedOscilloscopeWindow()) {
      // Secondary oscilloscope window consumes pure binary IPC from the host and never
      // spawns a duplicate PhysicsWorker (Contract §8.6.3).
      return {
        protocolVersion: 5,
        sessionId: 'detached-oscilloscope',
        transport: 'transferable',
        config: getFullConfig(),
        revisions: revisions(),
        physicsConfigHash: '',
        experimentConfigHash: '',
        staticFeatures: null as unknown as StaticFeatures,
        warnings: [],
      } as unknown as BackendReady;
    }
    try {
      setBootError(null);
      const activeClient = options.clientFactory
        ? options.clientFactory()
        : createPhysicsWorkerClient({ requestTimeoutMs: 20_000, disposeTimeoutMs: 5_000 });
      client = activeClient;
      const cfg = getFullConfig();
      const ready = await activeClient.init({
        protocolVersion: 5,
        sessionId: `workbench-${Date.now()}`,
        epoch: 1,
        config: cfg,
        stepHz: 500,
        seed: 0,
        transport: 'auto',
        recordReplay: true,
      });
      batch(() => {
        setSpec({ ...ready.config.spec });
        setSetup({ ...ready.config.setup });
        setCondition({ ...ready.config.condition });
        setInput({ ...ready.config.input });
        setRevisions({ ...ready.revisions });
        setPhysicsConfigHash(ready.physicsConfigHash);
        setExperimentConfigHash(ready.experimentConfigHash);
        setStaticFeatures(ready.staticFeatures);
        setTransportMode(ready.transport);
        setWarnings(ready.warnings);
      });
      bootMilestones.transport = ready.transport;
      if (cfg.view.playbackRate !== 1) {
        await activeClient.setPlaybackRate(cfg.view.playbackRate);
      }
      workerReady = true;
      oscilloscope.drainFromBackend();
      maybeFireShellReady();
      startLoop();
      return ready;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setBootError(msg);
      showToast(`物理内核初始化失败：${msg}`, 5000);
      throw error;
    }
  }

  function releaseViewportResources(): void {
    cleanupPointerListeners?.();
    cleanupPointerListeners = null;
    viewportResizeObserver?.disconnect();
    viewportResizeObserver = null;
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }
  }

  function unmountViewport(container?: HTMLElement): void {
    if (container && viewportEl && viewportEl !== container) return;
    mountGeneration += 1;
    releaseViewportResources();
    if (!container || viewportEl === container) {
      viewportEl = null;
    }
  }

  async function mountViewport(container: HTMLElement): Promise<void> {
    const myGen = ++mountGeneration;
    // Release any previously mounted renderer/listeners before mounting a new viewport host.
    releaseViewportResources();

    viewportEl = container;
    cleanupPointerListeners = bindViewportInteractions(container, () => renderer?.cameraController);

    if (typeof ResizeObserver !== 'undefined') {
      viewportResizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const w = Math.max(1, Math.round(entry.contentRect.width));
        const h = Math.max(1, Math.round(entry.contentRect.height));
        renderer?.resize(w, h);
      });
      viewportResizeObserver.observe(container);
    }

    // Yield 3D chunk evaluation until the interactive shell + PhysicsWorker BackendReady
    // milestone fires so evaluating Three.js does not block fs01-shell-ready (R4-G02).
    if (!shellReady() && !options.rendererFactory) {
      await Promise.race([
        shellReadyPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 200)),
      ]);
      if (disposed || myGen !== mountGeneration) return;
    }

    const cfg = getFullConfig();
    try {
      const factory = options.rendererFactory
        ?? (await import('@fs01/renderer')).createRendererEngine;
      const engine = await factory({
        container,
        assetBaseUrl: options.assetBaseUrl ?? '/assets',
        basisTranscoderPath: options.basisTranscoderPath ?? '/assets/basis/',
        initialConfig: cfg,
        renderBackend: cfg.view.renderBackend,
        qualityPreset: cfg.view.qualityPreset,
        width: container.clientWidth || 1280,
        height: container.clientHeight || 720,
        onCameraChange: (reason: string) => {
          if (reason === 'manual' || reason === 'orbit') {
            setCameraPresetSignal(null);
          }
        },
      });
      if (disposed || myGen !== mountGeneration) {
        engine.dispose();
        return;
      }
      const backend = engine.getActiveBackend();
      // Detect software WebGL/WebGPU fallback BEFORE assigning `renderer` so the rAF loop
      // cannot render frame 1 and fire fs01-app-ready before deferredNoHwGpu is populated.
      const gpuProbe = await detectSoftwareGpuFallback(engine, backend);
      if (disposed || myGen !== mountGeneration) {
        engine.dispose();
        return;
      }
      setActiveBackend(backend);
      bootMilestones.backend = backend;
      bootMilestones.deferredNoHwGpu = gpuProbe.deferredNoHwGpu;
      bootMilestones.gpuAdapterInfo = gpuProbe.gpuAdapterInfo;
      syncBootGlobal();
      engine.applyConfig(getFullConfig());
      engine.cameraController?.setMode(cameraMode(), { immediate: true });
      const preset = cameraPreset();
      if (preset) engine.cameraController?.setPreset(preset, { immediate: true });
      renderer = engine;
      startLoop();
    } catch (error) {
      if (disposed || myGen !== mountGeneration) return;
      const msg = error instanceof Error ? error.message : String(error);
      setBootError(msg);
      showToast(`3D 渲染器初始化失败：${msg}`, 5000);
    }
  }

  function markShellMounted(): void {
    shellMounted = true;
    maybeFireShellReady();
  }

  // Playback & simulation actions.
  async function togglePlayPause(): Promise<void> {
    if (replaySession()) {
      await closeReplay();
      return;
    }
    if (!client || !client.isReady) return;
    if (running()) {
      await client.control('pause');
      setRunning(false);
    } else {
      clearOscilloscopeCursor();
      await client.control('play');
      setRunning(true);
    }
    oscilloscope.syncDetachedPlaybackState();
  }

  async function pause(): Promise<void> {
    if (!client || !client.isReady) return;
    if (!running()) return;
    await client.control('pause');
    setRunning(false);
    oscilloscope.syncDetachedPlaybackState();
  }

  async function play(): Promise<void> {
    if (replaySession()) {
      await closeReplay();
    }
    if (!client || !client.isReady) return;
    clearOscilloscopeCursor();
    await client.control('play');
    setRunning(true);
    oscilloscope.syncDetachedPlaybackState();
  }

  async function resetSimulation(): Promise<void> {
    if (replaySession()) {
      await closeReplay();
    }
    if (!client || !client.isReady) return;
    clearOscilloscopeCursor();
    await client.control('reset');
    renderer?.getFx()?.reset();
    pullLatestFrame(true);
    oscilloscope.drainFromBackend();
    oscilloscope.syncDetachedPlaybackState();
    showToast('已重置实验状态');
  }

  async function setPlaybackRate(rate: number): Promise<void> {
    let snapped: PlaybackRate = 1;
    let bestDiff = Number.POSITIVE_INFINITY;
    for (const candidate of PLAYBACK_RATES) {
      const diff = Math.abs(rate - candidate);
      if (diff < bestDiff) {
        bestDiff = diff;
        snapped = candidate;
      }
    }
    setPlaybackRateSignal(snapped);
    setView((prev) => ({ ...prev, playbackRate: snapped }));
    persistLayersChecked(['view']);
    if (client && client.isReady) {
      await client.setPlaybackRate(snapped);
    }
  }

  async function stepFrame(direction: 'forward' | 'backward'): Promise<void> {
    if (!client || !client.isReady) return;
    if (direction === 'forward') {
      const active = replaySession();
      if (active) {
        if (active.sampleIndex < active.sampleCount - 1) {
          const next = await client.seekReplay(active.replaySessionId, active.sampleIndex + 1);
          setReplaySession(next);
          pullLatestFrame(true);
          oscilloscope.syncCursorFromWorkbench(next);
        }
      } else {
        setRunning(false);
        await client.control('stepForward');
        pullLatestFrame(true);
        oscilloscope.drainFromBackend();
        oscilloscope.syncCursorFromWorkbench(null);
      }
      return;
    }
    // Backward step (-10 ms) uses isolated live-ring replay session per Contract §9.3.
    let activeReplay = replaySession();
    if (!activeReplay) {
      setRunning(false);
      oscilloscope.drainFromBackend();
      activeReplay = await client.openReplay({ source: 'live-ring', initialSampleIndex: null });
      setReplaySession(activeReplay);
    }
    if (activeReplay.sampleIndex > 0) {
      const prev = await client.seekReplay(activeReplay.replaySessionId, activeReplay.sampleIndex - 1);
      setReplaySession(prev);
      pullLatestFrame(true);
      oscilloscope.syncCursorFromWorkbench(prev);
      return;
    }
    pullLatestFrame(true);
    oscilloscope.syncCursorFromWorkbench(activeReplay);
  }

  async function closeReplay(): Promise<void> {
    await oscilloscope.returnToLive();
  }

  // Configuration update actions.
  async function updateSpec(patch: Partial<SpecV3>): Promise<void> {
    await enqueueConfigure({ spec: patch }, ['setup']);
  }

  async function applyChassisPreset(presetId: 'modern' | 'lightweight'): Promise<void> {
    const preset = CHASSIS_PRESETS[presetId];
    await enqueueConfigure({
      spec: {
        chassisPreset: preset.id,
        wheelbase: preset.wheelbase,
        trackFront: preset.trackFront,
        trackRear: preset.trackRear,
        wheelRadius: preset.wheelRadius,
        tireWidthF: preset.tireWidthF,
        tireWidthR: preset.tireWidthR,
        dryMass: preset.dryMass,
        inertiaScale: preset.inertiaScale,
        maxDriveTorque: preset.maxDriveTorque,
        maxBrakeTorque: preset.maxBrakeTorque,
        aeroRefClA: preset.aeroRefClA,
        aeroRefCdA: preset.aeroRefCdA,
      },
    }, ['setup']);
    showToast(`已切换底盘原型：${preset.label}`);
  }

  async function updateSetup(patch: Partial<SetupV3>): Promise<void> {
    // Persistence isolation while tempPreset is active is enforced centrally in enqueueConfigure (R4-F11).
    await enqueueConfigure({ setup: patch }, ['setup']);
  }

  async function updateCondition(patch: Partial<ConditionV3>): Promise<void> {
    await enqueueConfigure({ condition: patch }, ['condition']);
  }

  async function updateInput(patch: InputPatch): Promise<void> {
    if (!client || !client.isReady) {
      setInput((prev) => ({
        ...prev,
        ...(patch.steerDeg !== undefined ? { steerDeg: patch.steerDeg } : {}),
        ...(patch.steerHold !== undefined ? { steerHold: patch.steerHold } : {}),
        ...(patch.throttle !== undefined ? { throttle: patch.throttle } : {}),
        ...(patch.brake !== undefined ? { brake: patch.brake } : {}),
        ...(patch.excitationLoop !== undefined ? { excitationLoop: patch.excitationLoop } : {}),
      }));
      return;
    }
    if (replaySession()) await closeReplay();
    const ack = await client.setInput(patch);
    lastInputEventSeq = ack.inputEventSeq;
    setInput({ ...ack.input });
    setExperimentConfigHash(ack.experimentConfigHash);
  }

  async function triggerExcitationPreset(kind: ExcitationKind): Promise<void> {
    const meta = EXCITATION_PRESET_BY_KIND[kind];
    if (!meta) return;
    if (replaySession()) await closeReplay();

    // Handle temporary non-destructive setup override (e.g. aeroHighSpeedKerb).
    const presetMap = options.maneuverSetupPresets ?? MANEUVER_SETUP_PRESETS;
    const setupOverride = presetMap[kind];
    const configPatch: { setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> } = {};
    if (setupOverride) {
      const activeTemp = tempPreset();
      const current = setup();
      const saved: Partial<SetupV3> = activeTemp ? { ...activeTemp.savedSetup } : {};
      for (const key of Object.keys(setupOverride) as Array<keyof SetupV3>) {
        if (!(key in saved)) {
          (saved as Record<string, unknown>)[key] = current[key];
        }
      }
      setTempPreset({ kind, label: meta.label, savedSetup: saved });
      configPatch.setup = { ...setupOverride };
    }

    if (meta.category === 'maneuver') {
      configPatch.condition = {
        venue: meta.defaultVenue ?? 'provingGround',
        regime: meta.defaultRegime ?? (meta.defaultSpeedKph > 0 ? 'cruise' : 'static'),
        speedKph: meta.defaultSpeedKph,
        speedHold: meta.defaultSpeedHold,
        slope: 0,
        bank: 0,
      };
    } else if (meta.defaultVenue) {
      configPatch.condition = { venue: meta.defaultVenue };
    }

    // Do NOT overwrite persisted garage setup when applying a temporary preset override!
    const persistGroups: PersistenceGroup[] = configPatch.condition ? ['condition'] : [];
    if (configPatch.setup || configPatch.condition) {
      await enqueueConfigure(configPatch, persistGroups);
    }

    const loop = input().excitationLoop;
    await updateInput({
      steerDeg: 0,
      throttle: 0,
      brake: 0,
      excitationLoop: loop,
      excitation: {
        kind,
        startTime: null,
        duration: meta.duration,
        loop,
        loopMode: meta.loopMode,
        cycleCount: 1,
        params: { ...meta.params },
      },
    });
    if (!running()) {
      await play();
    }
    showToast(`已启动工况：${meta.label}`);
  }

  async function stopExcitation(): Promise<void> {
    if (!client || !client.isReady) return;
    const ack = await client.control('stopExcitation');
    lastInputEventSeq = ack.inputEventSeq;
    setInput((prev) => ({ ...prev, excitation: null, excitationLoop: false }));
    showToast('已停止激励工况');
  }

  async function restoreTempPreset(): Promise<void> {
    const active = tempPreset();
    if (!active) return;
    setTempPreset(null);
    await enqueueConfigure({ setup: active.savedSetup }, ['setup']);
    showToast('已还原你的原车房调校');
  }

  async function resetAllDefaults(): Promise<void> {
    if (replaySession()) {
      await closeReplay();
    }
    clearOscilloscopeCursor();
    const defaults = createDefaultRigConfig();
    const prevBackend = view().renderBackend;
    setTempPreset(null);
    setSelfTestReport(null);
    setSelfTestError(null);
    await enqueueConfigure({
      spec: defaults.spec,
      setup: defaults.setup,
      condition: defaults.condition,
    }, ['setup', 'condition']);
    batch(() => {
      setView({ ...defaults.view });
      setPlaybackRateSignal(defaults.view.playbackRate);
      setCameraModeSignal(defaults.view.cameraMode);
      setCameraPresetSignal('threeQuarter');
    });
    persistLayersChecked(['view']);
    oscilloscope.syncUnits(defaults.view.units);
    if (renderer) {
      renderer.setQualityPreset(defaults.view.qualityPreset);
      renderer.applyView(defaults.view);
      renderer.cameraController?.setMode(defaults.view.cameraMode);
      renderer.cameraController?.setPreset('threeQuarter');
      if (renderer.cameraController) {
        setCameraProjectionSignal(renderer.cameraController.projection);
      }
      if (prevBackend !== defaults.view.renderBackend) {
        await switchRendererBackend(renderer, defaults.view.renderBackend);
      }
    }
    if (!defaults.view.showLabels) {
      telemetryStore.hideLabels3D();
    }
    if (client && client.isReady) {
      await client.setPlaybackRate(defaults.view.playbackRate);
      await client.control('reset');
      renderer?.getFx()?.reset();
      pullLatestFrame(true);
      oscilloscope.drainFromBackend();
      oscilloscope.syncDetachedPlaybackState();
    }
    showToast('已恢复全部默认参数');
  }

  // View & 3D FX controls.
  function updateView(patch: Partial<ViewV3>): void {
    const next: ViewV3 = { ...view(), ...patch };
    setView(next);
    persistLayersChecked(['view']);
    if (patch.qualityPreset && renderer) {
      renderer.setQualityPreset(patch.qualityPreset);
    }
    if (patch.cameraMode) {
      setCameraModeSignal(patch.cameraMode);
      renderer?.cameraController?.setMode(patch.cameraMode);
    }
    if (patch.playbackRate !== undefined) {
      void setPlaybackRate(patch.playbackRate).catch(() => undefined);
    }
    if (patch.units !== undefined) {
      oscilloscope.syncUnits(patch.units);
    }
    renderer?.applyView(next);
    if (patch.showLabels === false) {
      telemetryStore.hideLabels3D();
    }
  }

  function setQualityPreset(preset: QualityPreset): void {
    updateView({ qualityPreset: preset });
  }

  async function setRenderBackend(backend: RenderBackend): Promise<void> {
    updateView({ renderBackend: backend });
    if (renderer) {
      const resolved = await switchRendererBackend(renderer, backend);
      showToast(`渲染后端：${resolved.toUpperCase()}`);
    }
  }

  // Camera controls.
  function selectCameraPreset(preset: CameraPresetName): void {
    const modeChanged = view().cameraMode !== 'preset';
    setCameraPresetSignal(preset);
    setCameraModeSignal('preset');
    setView((prev) => ({ ...prev, cameraMode: 'preset' }));
    if (modeChanged) {
      persistLayersChecked(['view']);
    }
    renderer?.cameraController?.setMode('preset');
    renderer?.cameraController?.setPreset(preset);
    if (renderer?.cameraController) {
      setCameraProjectionSignal(renderer.cameraController.projection);
    }
  }

  function selectCameraMode(mode: CameraMode): void {
    setCameraModeSignal(mode);
    if (mode !== 'preset') setCameraPresetSignal(null);
    updateView({ cameraMode: mode });
  }

  function toggleXray(): void {
    updateView({ xray: !view().xray });
  }

  // Self-test modal (30 checks via Worker).
  async function runSelfTests(): Promise<SelfTestReport | null> {
    setSelfTestOpen(true);
    setSelfTestLoading(true);
    setSelfTestError(null);
    try {
      if (!client || !client.isReady) {
        throw new Error('物理引擎尚未就绪');
      }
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

  function closeSelfTestModal(): void {
    setSelfTestOpen(false);
  }

  // JSON setup sheet export & import.
  function exportSetupJson(triggerDownload = true): string {
    const text = exportSetupSheetJson(getFullConfig());
    const fileName = `fs01-setup-${new Date().toISOString().slice(0, 10)}.json`;
    if (triggerDownload) {
      if (isTauriDesktop()) {
        void saveNativeBinaryFile('json', text, fileName).then(
          (res) => {
            if (res.saved) {
              showToast(`已导出 JSON 调校单（${(res.byteLength / 1024).toFixed(1)} KiB）`);
            }
          },
          (err) => {
            showToast(`导出 JSON 失败：${err instanceof Error ? err.message : String(err)}`);
          },
        );
        return text;
      }
      if (typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
        const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        try {
          const a = document.createElement('a');
          a.href = url;
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
      }
    }
    showToast('已导出 JSON 调校单');
    return text;
  }

  async function importSetupJsonFromNativeDialog(directPath?: string): Promise<boolean> {
    const opened = await openNativeSetupJson(directPath);
    if (opened.cancelled || !opened.text) return false;
    await importSetupJson(opened.text);
    return true;
  }

  async function ensureDesktopOscListeners(): Promise<void> {
    if (!isTauriDesktop() || isDetachedOscilloscopeWindow() || disposed) return;
    if (unlistenOscDetached && unlistenOscControl) return;
    if (ensureOscListenersPromise) return ensureOscListenersPromise;

    const pending = (async () => {
      if (!unlistenOscDetached) {
        const off = await listenOscDetached((payload) => {
          if (disposed) return;
          setOscilloscopeDetached(Boolean(payload?.detached));
          if (!payload?.detached) {
            setOscilloscopeOpen(true);
          }
        });
        if (disposed) {
          await off().catch(() => undefined);
          return;
        }
        unlistenOscDetached = off;
      }
      if (!unlistenOscControl) {
        const off = await listenOscControl((msg: OscControlMessage) => {
          if (disposed || msg.sourceWindow === 'main') return;
          if (msg.action === 'channel-group' && msg.channelGroup) {
            oscilloscope.setChannelGroup(msg.channelGroup);
          } else if (msg.action === 'cursor' && typeof msg.cursorIndex === 'number') {
            oscilloscope.scrubToIndex(msg.cursorIndex, true);
          } else if (msg.action === 'clear-cursor') {
            oscilloscope.clearCursor();
          } else if (msg.action === 'return-to-live') {
            void oscilloscope.returnToLive();
          } else if (msg.action === 'pin-baseline-a') {
            oscilloscope.pinBaselineA();
          } else if (msg.action === 'clear-baseline-a') {
            oscilloscope.clearBaselineA();
          } else if (msg.action === 'compare-enabled' && typeof msg.compareEnabled === 'boolean') {
            oscilloscope.setCompareEnabled(msg.compareEnabled);
          }
        });
        if (disposed) {
          await off().catch(() => undefined);
          return;
        }
        unlistenOscControl = off;
      }
    })();

    ensureOscListenersPromise = pending;
    try {
      await pending;
    } finally {
      if (ensureOscListenersPromise === pending) {
        ensureOscListenersPromise = null;
      }
    }
  }

  async function popoutOscilloscope(): Promise<void> {
    if (!isTauriDesktop()) {
      showToast('独立副屏示波坞仅在 Tauri 桌面版可用');
      return;
    }
    const wasDetached = oscilloscopeDetached();
    await ensureDesktopOscListeners();
    setOscilloscopeDetached(true);
    try {
      await oscilloscope.syncDetachedWindowBinary();
      await openDetachedOscWindow();
      showToast('示波坞已弹出至独立副屏窗口（二进制直传）');
    } catch (error) {
      if (!wasDetached) {
        setOscilloscopeDetached(false);
      }
      throw error;
    }
  }

  async function redockOscilloscope(): Promise<void> {
    if (!isTauriDesktop()) return;
    await closeDetachedOscWindow().catch(() => false);
    setOscilloscopeDetached(false);
    setOscilloscopeOpen(true);
    showToast('示波坞已回归主窗口');
  }

  async function importSetupJson(jsonText: string): Promise<void> {
    const imported = importSetupSheetJson(jsonText);
    if (replaySession()) {
      await closeReplay();
    }
    setTempPreset(null);
    setSelfTestReport(null);
    setSelfTestError(null);
    const patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> } = {
      spec: imported.spec,
      setup: imported.setup,
    };
    const persistGroups: PersistenceGroup[] = ['setup'];
    if (imported.condition) {
      patch.condition = imported.condition;
      persistGroups.push('condition');
    }
    await enqueueConfigure(patch, persistGroups);
    if (imported.view) {
      const prevBackend = view().renderBackend;
      const { playbackRate: importedRate, renderBackend: importedBackend, ...restView } = imported.view;
      updateView({ ...restView, renderBackend: importedBackend });
      if (renderer && importedBackend !== prevBackend) {
        await switchRendererBackend(renderer, importedBackend);
      }
      await setPlaybackRate(importedRate);
    }
    if (imported.warnings.length > 0) {
      setWarnings((prev) => [...prev, ...imported.warnings]);
    }
    showToast('已导入 JSON 调校单');
  }

  // On-demand engineering poster PNG export (R4-G08).
  async function exportScreenshot(triggerDownload = true): Promise<PosterExportResult> {
    if (!renderer) {
      throw new Error('3D 渲染器尚未就绪');
    }
    // Mutually exclude main-loop renderFrame() and serialize concurrent exports.
    while (exportInFlight || renderInFlightPromise) {
      if (renderInFlightPromise) {
        await renderInFlightPromise;
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 4));
      }
    }
    if (!renderer || disposed) {
      throw new Error('3D 渲染器尚未就绪');
    }
    exportInFlight = true;
    let captured: HTMLCanvasElement | null = null;
    try {
      captured = await renderer.captureFrameCanvas();
      const t = telemetryStore.telemetry;
      const result = await exportEngineeringPoster({
        source: captured,
        sourceWidth: captured.width,
        sourceHeight: captured.height,
        config: getFullConfig(),
        staticFeatures: staticFeatures(),
        telemetry: {
          simTime: t.simTime(),
          speedKph: t.speedKph(),
          rideHeightFrontMm: t.rideHeightFrontMm(),
          rideHeightRearMm: t.rideHeightRearMm(),
          downforceN: t.downforceN(),
          dragN: t.dragN(),
          normalLoads: [t.normalLoad[0](), t.normalLoad[1](), t.normalLoad[2](), t.normalLoad[3]()],
          accelLongG: t.accelLongG(),
          accelLatG: t.accelLatG(),
        },
        palette: posterPalette,
        fileSink,
        triggerDownload,
      });
      if (triggerDownload && result.saved === false) {
        showToast('已取消保存');
      } else {
        showToast(`已导出工程海报：${result.fileName}`);
      }
      return result;
    } finally {
      exportInFlight = false;
      if (captured) {
        // Release temporary captured canvas backing store even if poster export fails.
        captured.width = 0;
        captured.height = 0;
      }
    }
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    stopLoop();
    if (toastTimer) clearTimeout(toastTimer);
    releaseViewportResources();
    oscilloscope.dispose();
    ensureOscListenersPromise = null;
    if (unlistenOscDetached) {
      await unlistenOscDetached().catch(() => undefined);
      unlistenOscDetached = null;
    }
    if (unlistenOscControl) {
      await unlistenOscControl().catch(() => undefined);
      unlistenOscControl = null;
    }
    if (oscilloscopeDetached() && isTauriDesktop()) {
      await closeDetachedOscWindow().catch(() => undefined);
      setOscilloscopeDetached(false);
    }
    await sweep.dispose().catch(() => undefined);
    const c = client;
    client = null;
    if (c) {
      await c.dispose().catch(() => undefined);
    }
  }

  const store: WorkbenchStore = {
    // Layer state accessors
    spec, setup, condition, input, view,
    // Defaults & catalog references
    defaults: RIG_DEFAULTS,
    playbackRates: PLAYBACK_RATES,
    // Backend metadata
    capabilities,
    revisions, physicsConfigHash, experimentConfigHash, staticFeatures,
    shellReady, appReady, bootError, activeBackend, transportMode,
    // Playback & replay
    running, playbackRate, replaySession,
    isFrozen: () => !running() || replaySession() !== null,
    // Camera
    cameraPreset, cameraMode, cameraProjection,
    // Temp preset restore banner
    tempPreset,
    // Global A/B baseline snapshot (P4-F)
    globalBaseline,
    setGlobalBaseline,
    clearGlobalBaseline,
    // Self-test modal
    selfTestOpen, selfTestLoading, selfTestReport, selfTestError,
    // R4-2 Oscilloscope & R4-3 Carpet Plot dock/modal state
    oscilloscopeOpen,
    setOscilloscopeOpen,
    toggleOscilloscope: () => setOscilloscopeOpen((prev) => !prev),
    oscilloscopeDetached,
    popoutOscilloscope,
    redockOscilloscope,
    oscilloscope,
    carpetPlotOpen,
    setCarpetPlotOpen,
    toggleCarpetPlot: () => setCarpetPlotOpen((prev) => !prev),
    sweep,
    // Layout & responsive panels
    ...layout,
    // Notifications & diagnostics
    toastMessage, showToast, warnings, migrationIssues, persistenceError,
    // Hot 60 Hz signals & 3D floating labels
    telemetry: telemetryStore.telemetry,
    labels3D: telemetryStore.labels3D,
    // Lifecycle & boot
    bootWorker,
    mountViewport,
    unmountViewport,
    markShellMounted,
    dispose,
    // Controls & mutators
    togglePlayPause, play, pause, resetSimulation, setPlaybackRate, stepFrame, closeReplay,
    updateSpec, applyChassisPreset, updateSetup, updateCondition, updateInput,
    triggerExcitationPreset, stopExcitation, restoreTempPreset, resetAllDefaults,
    updateView, setQualityPreset, setRenderBackend,
    selectCameraPreset, selectCameraMode, toggleXray,
    runSelfTests, closeSelfTestModal,
    exportSetupJson, importSetupJson, importSetupJsonFromNativeDialog, exportScreenshot,
    // Verification / diagnostics helpers
    pullLatestFrame,
    syncTelemetryFromBuffers: telemetryStore.syncTelemetryFromBuffers,
    resetTelemetryTiming: telemetryStore.resetTelemetryTiming,
    getLatestFrameBuffers: telemetryStore.getLatestFrameBuffers,
    captureSnapshot: () => (client && client.isReady ? client.captureSnapshot() : Promise.resolve(null)),
    getFullConfig,
    getBootMilestones: () => ({ ...bootMilestones }),
    getTelemetryTimingSummary: telemetryStore.getTelemetryTimingSummary,
    getRendererStats: () => lastRenderStats,
  };

  if (options.autoStart && typeof window !== 'undefined') {
    void bootWorker().catch(() => {
      // Error state is already recorded on bootError inside bootWorker().
    });
  }

  return store;
}

let singletonStore: WorkbenchStore | null = null;

export function getWorkbenchStore(): WorkbenchStore {
  if (!singletonStore) {
    singletonStore = createWorkbenchStore({ autoStart: false });
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__FS01_WORKBENCH__ = {
        store: singletonStore,
        getBootMilestones: () => singletonStore!.getBootMilestones(),
        getTelemetryTimingSummary: () => singletonStore!.getTelemetryTimingSummary(),
        resetTelemetryTiming: () => singletonStore!.resetTelemetryTiming(),
        getLatestFrameBuffers: () => singletonStore!.getLatestFrameBuffers(),
        getRendererStats: () => singletonStore!.getRendererStats(),
        exportScreenshot: (download = false) => singletonStore!.exportScreenshot(download),
      };
      (window as unknown as Record<string, unknown>).__FS01_OSC__ = {
        controller: singletonStore.oscilloscope,
        getPerfStats: () => singletonStore!.oscilloscope.getPerfStats(),
        resetPerfStats: () => singletonStore!.oscilloscope.resetPerfStats(),
        loadSyntheticSeries: (count?: number, pinBaseline?: boolean) =>
          singletonStore!.oscilloscope.loadSyntheticSeriesForBenchmark(count, pinBaseline),
        exportReplayFile: (format?: 'fs01replay' | 'csv', compression?: 'gzip' | 'none', download = false) =>
          singletonStore!.oscilloscope.exportReplayFile(format, compression, download),
        importReplayFile: (data: File | ArrayBuffer | Uint8Array) =>
          singletonStore!.oscilloscope.importReplayFile(data),
        captureSnapshot: () => singletonStore!.captureSnapshot(),
      };
      (window as unknown as Record<string, unknown>).__FS01_SWEEP__ = {
        controller: singletonStore.sweep,
        getPerfStats: () => singletonStore!.sweep.getPerfStats(),
        getCompletedResult: () => singletonStore!.sweep.getCompletedResult(),
        getCompletedRequest: () => singletonStore!.sweep.getCompletedRequest(),
      };
      (window as unknown as Record<string, unknown>).__FS01_DESKTOP__ = {
        isTauriDesktop,
        isDetachedOscilloscopeWindow,
        popoutOscilloscope: () => singletonStore!.popoutOscilloscope(),
        redockOscilloscope: () => singletonStore!.redockOscilloscope(),
        importSetupJsonFromNativeDialog: (path?: string) =>
          singletonStore!.importSetupJsonFromNativeDialog(path),
      };
      startDesktopSmokeDriverIfConfigured(singletonStore);
    }
  }
  return singletonStore;
}
