import { createSignal } from 'solid-js';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_EXTENSION_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  computeFpsCapIntervalMs,
  createDefaultDisplayPreferences,
  evaluateEpisodeFrameAtTime,
  resolveGraphicsSettings,
  type BuiltinGraphicsPresetTier,
  type DisplayPreferencesV1,
  type EpisodeBundleV2,
  type GraphicsSettingsV1,
  type LoadUnit,
  type PlaybackStateV1,
  type RenderBackend,
  type SceneOverlaysV1,
  type SubsystemId,
} from '@fs01/protocol';
import { OSCILLOSCOPE_PALETTE, type OscilloscopePalette } from '@fs01/oscilloscope';
import type { RendererEngine, RendererInitOptions } from '@fs01/renderer';
import {
  exportEngineeringPoster,
  type PosterExportResult,
  type PosterPalette,
} from '../../domain/export/poster';
import type {
  CameraExecutorPort,
  CameraMachine,
  PhysicsMachine,
  PlaybackMachine,
  SceneOverlaysStore,
} from '../../domain/machines';
import type { FileSink } from '../../domain/ports/file-sink';
import type {
  GraphicsTelemetrySnapshot,
  ViewportPickingStats,
} from '../../domain/ports/viewport';
import type {
  CameraController,
  SceneOverlaysController,
  ViewportController,
  WorkstationSourceModeMachine,
  WorkstationWorkspaceMode,
} from '../../domain/workstation';
import {
  bindViewportInteractions,
  type ViewportCameraControllerLike,
} from '../../ui/stores/viewport-input';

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

function scheduleAfterPaintCommit(task: () => void, maxWaitMs = 20): () => void {
  let finished = false;
  let rafId: number | null = null;
  let postRafTimerId: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimerId: ReturnType<typeof setTimeout> | null = null;

  const clearHandles = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    rafId = null;
    if (postRafTimerId !== null) {
      clearTimeout(postRafTimerId);
    }
    postRafTimerId = null;
    if (fallbackTimerId !== null) {
      clearTimeout(fallbackTimerId);
    }
    fallbackTimerId = null;
  };

  const invoke = (): void => {
    if (finished) return;
    finished = true;
    clearHandles();
    task();
  };

  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(() => {
      rafId = null;
      if (finished) return;
      postRafTimerId = setTimeout(invoke, 0);
    });
  }
  fallbackTimerId = setTimeout(invoke, Math.max(0, maxWaitMs));

  return (): void => {
    if (finished) return;
    finished = true;
    clearHandles();
  };
}

function isHeavyGraphicsPatch(
  cur: GraphicsSettingsV1,
  next: GraphicsSettingsV1,
  patch: Partial<GraphicsSettingsV1>,
): boolean {
  if (patch.preset !== undefined && patch.preset !== cur.preset) return true;
  if (patch.geometryTier !== undefined && next.geometryTier !== cur.geometryTier) return true;
  if (patch.shadowResolution !== undefined && next.shadowResolution !== cur.shadowResolution) return true;
  if (patch.antiAliasing !== undefined && next.antiAliasing !== cur.antiAliasing) return true;
  if (patch.gtaoTier !== undefined && next.gtaoTier !== cur.gtaoTier) return true;
  return false;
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

export function makeDefaultGraphicsTelemetry(settings: GraphicsSettingsV1): GraphicsTelemetrySnapshot {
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

export interface ViewportLifecycleDeps {
  readonly initialDisplayPreferences: DisplayPreferencesV1;
  readonly rendererFactory?: (options: RendererInitOptions) => Promise<RendererEngine>;
  readonly assetBaseUrl?: string;
  readonly basisTranscoderPath?: string;
  readonly posterPalette?: PosterPalette;
  readonly fileSink: FileSink;
  readonly physicsMachine: PhysicsMachine;
  readonly playbackMachine: PlaybackMachine;
  readonly cameraMachine: CameraMachine;
  readonly overlaysStore: SceneOverlaysStore;
  readonly sourceModeMachine: WorkstationSourceModeMachine;
  readonly getWorkspaceMode: () => WorkstationWorkspaceMode;
  readonly isDisposed: () => boolean;
  readonly onUnitsChange: (units: LoadUnit) => void;
  readonly onRenderOscilloscope: () => void;
  readonly onPickSubsystem: (subsystemId: SubsystemId) => void;
  readonly onViewportBootError: (message: string) => void;
  readonly onViewportMounted: () => void;
  readonly persistUiState: () => void;
}

export interface ViewportLifecycle {
  readonly controller: ViewportController;
  readonly cameraController: CameraController;
  readonly overlaysController: SceneOverlaysController;
  unmountViewport(): void;
  markForceRender(): void;
  applySceneOverlays(nextOverlays: SceneOverlaysV1): void;
  syncTrackGeometry(bundle: EpisodeBundleV2 | null, focusTrackId: string | null): void;
  sampleCurrentFrameIntoBuffers(): boolean;
  syncPlaybackFrame(bundle: EpisodeBundleV2 | null, pState: PlaybackStateV1): void;
  handleEpisodeReady(bundle: EpisodeBundleV2, focusTrackId: string | null): void;
  handleWorkspaceModeChange(mode: WorkstationWorkspaceMode): void;
  exportPoster(opts?: { readonly download?: boolean }): Promise<PosterExportResult | null>;
  getLatestFrameBuffers(): { readonly core: Float64Array; readonly extension: Float64Array };
  getRendererStats(): ReturnType<RendererEngine['getStats']> | null;
  getPickingStats(): ViewportPickingStats;
  hasMountStarted(): boolean;
  getBootError(): string | null;
}

export function createViewportLifecycle(deps: ViewportLifecycleDeps): ViewportLifecycle {
  const {
    fileSink,
    physicsMachine,
    playbackMachine,
    cameraMachine,
    overlaysStore,
    sourceModeMachine,
    getWorkspaceMode,
    isDisposed,
    onUnitsChange,
    onRenderOscilloscope,
    onPickSubsystem,
    onViewportBootError,
    onViewportMounted,
    persistUiState,
  } = deps;

  const [displayPreferences, setDisplayPreferencesSignal] = createSignal<DisplayPreferencesV1>(
    deps.initialDisplayPreferences,
  );
  const [graphicsTelemetry, setGraphicsTelemetry] = createSignal<GraphicsTelemetrySnapshot>(
    makeDefaultGraphicsTelemetry(deps.initialDisplayPreferences.graphics),
  );
  const [graphicsPanelOpen, setGraphicsPanelOpenSignal] = createSignal(false);
  const [graphicsBusy, setGraphicsBusy] = createSignal(false);
  const [exportingPoster, setExportingPoster] = createSignal(false);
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
  let rigRenderInFlight = false;
  let rigRenderInFlightPromise: Promise<void> | null = null;
  let rigRenderPending = false;
  let isAdvancingPlayback = false;
  let viewportMountStarted = false;
  let viewportBootError: string | null = null;
  let activeGeometryTrackId: string | null = null;
  let activeGeometryEpoch = -1;
  let pendingDisplayPreferences: DisplayPreferencesV1 | null = null;
  let cancelPendingGraphicsFlush: (() => void) | null = null;
  let flushingGraphics = false;
  let backendSwitchCount = 0;
  let posterExportPromise: Promise<PosterExportResult | null> | null = null;
  let cancelPendingPosterWait: (() => void) | null = null;

  const evalCore = new Float64Array(CORE_FRAME_WORD_COUNT);
  const evalExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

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

  const syncTrackGeometry = (bundle: EpisodeBundleV2 | null, focusTrackId: string | null): void => {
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
    if (!renderer || isDisposed()) return;
    if (posterExportPromise !== null || exportingPoster()) {
      rigRenderPending = true;
      return;
    }
    const targetInterval = computeFpsCapIntervalMs(displayPreferences().graphics.fpsCap);
    if (!shouldRenderRigFrame(nowMs, lastRigRenderMs, targetInterval, forceRigRender || rigRenderPending)) {
      return;
    }
    if (rigRenderInFlight) {
      rigRenderPending = true;
      return;
    }
    lastRigRenderMs = nowMs;
    forceRigRender = false;
    rigRenderPending = false;
    const bundle = physicsMachine.bundle();
    syncTrackGeometry(bundle, playbackMachine.focusTrackId());
    const hasFrame = sampleCurrentFrameIntoBuffers();
    const frameArg = hasFrame
      ? {
          frameSeq: evalCore[CORE_FRAME_OFFSETS.frame_seq] ?? 1,
          simTime: evalCore[CORE_FRAME_OFFSETS.sim_time] ?? 0,
          core: evalCore,
          extension: evalExt,
        }
      : null;
    const activeRenderer = renderer;
    const myGen = viewportMountGen;
    const renderResult = activeRenderer.renderFrame(frameArg, wallDtS) as unknown;
    if (
      renderResult
      && (typeof renderResult === 'object' || typeof renderResult === 'function')
      && typeof (renderResult as PromiseLike<unknown>).then === 'function'
    ) {
      rigRenderInFlight = true;
      const inFlight = Promise.resolve(renderResult)
        .then(() => {
          if (!isDisposed() && viewportMountGen === myGen && renderer === activeRenderer) {
            setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (viewportMountGen === myGen) {
            rigRenderInFlight = false;
            if (rigRenderInFlightPromise === inFlight) {
              rigRenderInFlightPromise = null;
            }
          }
        });
      rigRenderInFlightPromise = inFlight;
    } else if (!isDisposed() && viewportMountGen === myGen && renderer === activeRenderer) {
      setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
    }
  };

  const stopRafLoop = (): void => {
    if (rafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafHandle);
    }
    rafHandle = null;
    lastRafMs = Number.NaN;
  };

  const tickRaf = (nowMs: number): void => {
    if (isDisposed() || getWorkspaceMode() !== 'rig') {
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
    onRenderOscilloscope();

    if (typeof requestAnimationFrame === 'function') {
      rafHandle = requestAnimationFrame(tickRaf);
    } else {
      rafHandle = null;
    }
  };

  const startRafLoop = (): void => {
    if (
      isDisposed()
      || rafHandle !== null
      || getWorkspaceMode() !== 'rig'
      || typeof requestAnimationFrame !== 'function'
    ) {
      return;
    }
    rafHandle = requestAnimationFrame(tickRaf);
  };

  const clientToViewportLocal = (clientX: number, clientY: number): readonly [number, number] | null => {
    if (!viewportContainer) return null;
    const rect = viewportContainer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [clientX - rect.left, clientY - rect.top];
  };

  const syncGraphicsBusy = (): void => {
    setGraphicsBusy(
      pendingDisplayPreferences !== null || flushingGraphics || backendSwitchCount > 0,
    );
  };

  const cancelDeferredGraphicsFlush = (): void => {
    const cancel = cancelPendingGraphicsFlush;
    cancelPendingGraphicsFlush = null;
    pendingDisplayPreferences = null;
    cancel?.();
    syncGraphicsBusy();
  };

  const flushPendingGraphicsPreferences = (): void => {
    const cancel = cancelPendingGraphicsFlush;
    cancelPendingGraphicsFlush = null;
    cancel?.();
    const pending = pendingDisplayPreferences;
    pendingDisplayPreferences = null;
    if (!pending || !renderer || isDisposed()) {
      syncGraphicsBusy();
      return;
    }
    flushingGraphics = true;
    syncGraphicsBusy();
    try {
      renderer.setDisplayPreferences(pending);
      setGraphicsTelemetry(renderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
      forceRigRender = true;
    } finally {
      flushingGraphics = false;
      syncGraphicsBusy();
    }
  };

  const waitForNextPaint = (maxWaitMs = 20): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      let settled = false;
      const cancel = scheduleAfterPaintCommit(() => {
        if (settled) return;
        settled = true;
        cancelPendingPosterWait = null;
        resolve(true);
      }, maxWaitMs);
      cancelPendingPosterWait = () => {
        cancel();
        if (settled) return;
        settled = true;
        cancelPendingPosterWait = null;
        resolve(false);
      };
    });

  const applyDisplayPreferences = (next: DisplayPreferencesV1): DisplayPreferencesV1 => {
    cancelDeferredGraphicsFlush();
    setDisplayPreferencesSignal(next);
    renderer?.setDisplayPreferences(next);
    onUnitsChange(next.units);
    if (renderer) {
      setGraphicsTelemetry(renderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
    }
    forceRigRender = true;
    persistUiState();
    return next;
  };

  const scheduleDeferredDisplayPreferences = (next: DisplayPreferencesV1): DisplayPreferencesV1 => {
    setDisplayPreferencesSignal(next);
    onUnitsChange(next.units);
    forceRigRender = true;
    persistUiState();
    if (!renderer || isDisposed()) {
      return next;
    }
    pendingDisplayPreferences = next;
    syncGraphicsBusy();
    if (!cancelPendingGraphicsFlush) {
      cancelPendingGraphicsFlush = scheduleAfterNextPaint(() => {
        flushPendingGraphicsPreferences();
      }, 20);
    }
    return next;
  };

  const unmountViewport = (): void => {
    viewportMountGen += 1;
    rigRenderInFlight = false;
    rigRenderInFlightPromise = null;
    rigRenderPending = false;
    cancelDeferredGraphicsFlush();
    const cancelPosterWait = cancelPendingPosterWait;
    cancelPendingPosterWait = null;
    cancelPosterWait?.();
    backendSwitchCount = 0;
    flushingGraphics = false;
    setGraphicsBusy(false);
    posterExportPromise = null;
    setExportingPoster(false);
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

  const controller: ViewportController = {
    camera: cameraController,
    overlays: overlaysController,
    displayPreferences,
    graphics: () => displayPreferences().graphics,
    graphicsTelemetry,
    graphicsPanelOpen,
    graphicsBusy,
    exportingPoster,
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
        ...(deps.assetBaseUrl ? { assetBaseUrl: deps.assetBaseUrl } : {}),
        ...(deps.basisTranscoderPath ? { basisTranscoderPath: deps.basisTranscoderPath } : {}),
      };

      let engine: RendererEngine;
      try {
        if (deps.rendererFactory) {
          engine = await deps.rendererFactory(initOpts);
        } else {
          const mod = await import('@fs01/renderer');
          engine = await mod.createRendererEngine(initOpts);
        }
      } catch (error) {
        if (!isDisposed() && viewportMountGen === myGen && viewportContainer === container) {
          const message = error instanceof Error ? error.message : String(error);
          viewportMountStarted = false;
          viewportContainer = null;
          viewportBootError = message;
          setViewportMounted(false);
          onViewportBootError(message);
        }
        return;
      }
      if (isDisposed() || viewportMountGen !== myGen || viewportContainer !== container) {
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

      syncTrackGeometry(physicsMachine.bundle(), playbackMachine.focusTrackId());
      renderRigNow(0, typeof performance !== 'undefined' ? performance.now() : Date.now());
      startRafLoop();
      onViewportMounted();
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
        onPickSubsystem(hit);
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

    transitionGraphicsPreset(tier: BuiltinGraphicsPresetTier): GraphicsSettingsV1 {
      const nextGraphics = resolveGraphicsSettings({ preset: tier });
      scheduleDeferredDisplayPreferences({ ...displayPreferences(), graphics: nextGraphics });
      return nextGraphics;
    },

    transitionGraphicsSettings(patch: Partial<GraphicsSettingsV1>): GraphicsSettingsV1 {
      const cur = displayPreferences();
      const nextGraphics = resolveGraphicsSettings({ ...cur.graphics, ...patch });
      const nextPrefs: DisplayPreferencesV1 = { ...cur, graphics: nextGraphics };
      if (isHeavyGraphicsPatch(cur.graphics, nextGraphics, patch) || pendingDisplayPreferences !== null) {
        scheduleDeferredDisplayPreferences(nextPrefs);
      } else {
        applyDisplayPreferences(nextPrefs);
      }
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
      const hadPendingPrefs = pendingDisplayPreferences !== null;
      cancelDeferredGraphicsFlush();
      const myGen = viewportMountGen;
      backendSwitchCount += 1;
      syncGraphicsBusy();
      try {
        const next = await currentRenderer.setRenderBackend(backend);
        if (isDisposed() || viewportMountGen !== myGen || renderer !== currentRenderer) {
          return next;
        }
        if (hadPendingPrefs && pendingDisplayPreferences === null) {
          currentRenderer.setDisplayPreferences(displayPreferences());
          forceRigRender = true;
        }
        setActiveBackend(next);
        setGraphicsTelemetry(currentRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
        return next;
      } finally {
        if (viewportMountGen === myGen) {
          backendSwitchCount = Math.max(0, backendSwitchCount - 1);
          syncGraphicsBusy();
        }
      }
    },

    refreshTelemetry(): GraphicsTelemetrySnapshot {
      if (!renderer) return graphicsTelemetry();
      const snap = renderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot;
      setGraphicsTelemetry(snap);
      return snap;
    },
  };

  return {
    controller,
    cameraController,
    overlaysController,
    unmountViewport,
    markForceRender: () => {
      forceRigRender = true;
    },
    applySceneOverlays: (nextOverlays: SceneOverlaysV1) => {
      renderer?.setSceneOverlays(nextOverlays);
      forceRigRender = true;
    },
    syncTrackGeometry,
    sampleCurrentFrameIntoBuffers,
    syncPlaybackFrame: (bundle, pState) => {
      syncTrackGeometry(bundle, pState.focusTrackId);
      sampleCurrentFrameIntoBuffers();
      if (!isAdvancingPlayback || pState.mode !== 'playing') {
        forceRigRender = true;
      }
    },
    handleEpisodeReady: (bundle, focusTrackId) => {
      syncTrackGeometry(bundle, focusTrackId);
      sampleCurrentFrameIntoBuffers();
      forceRigRender = true;
    },
    handleWorkspaceModeChange: (mode: WorkstationWorkspaceMode) => {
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
    },
    exportPoster(opts?: { readonly download?: boolean }): Promise<PosterExportResult | null> {
      if (!sourceModeMachine.permissions().canExportPoster || !renderer) {
        return Promise.resolve(null);
      }
      if (posterExportPromise) return posterExportPromise;
      const myGen = viewportMountGen;
      setExportingPoster(true);
      const task = (async (): Promise<PosterExportResult | null> => {
        try {
          const painted = await waitForNextPaint(20);
          if (!painted || isDisposed() || viewportMountGen !== myGen || !renderer) {
            return null;
          }
          if (rigRenderInFlightPromise) {
            await rigRenderInFlightPromise;
          }
          if (isDisposed() || viewportMountGen !== myGen || !renderer) {
            return null;
          }
          if (!sourceModeMachine.permissions().canExportPoster) {
            return null;
          }
          if (pendingDisplayPreferences !== null) {
            flushPendingGraphicsPreferences();
          }
          if (isDisposed() || viewportMountGen !== myGen || !renderer) {
            return null;
          }
          const activeRenderer = renderer;
          const captured = await activeRenderer.captureFrameCanvas();
          if (isDisposed() || viewportMountGen !== myGen || renderer !== activeRenderer) {
            captured.width = 0;
            captured.height = 0;
            return null;
          }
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
              palette: deps.posterPalette ?? createPosterPalette(),
              fileSink,
              triggerDownload: opts?.download !== false,
            });
          } finally {
            captured.width = 0;
            captured.height = 0;
          }
        } finally {
          if (viewportMountGen === myGen) {
            posterExportPromise = null;
            setExportingPoster(false);
            if (rigRenderPending) {
              forceRigRender = true;
            }
          }
        }
      })();
      posterExportPromise = task;
      return task;
    },
    getLatestFrameBuffers: () => {
      sampleCurrentFrameIntoBuffers();
      return { core: evalCore, extension: evalExt };
    },
    getRendererStats: () => (renderer ? renderer.getStats() : null),
    getPickingStats: () => (renderer ? renderer.getPickingStats() : pickingStats()),
    hasMountStarted: () => viewportMountStarted,
    getBootError: () => viewportBootError,
  };
}
