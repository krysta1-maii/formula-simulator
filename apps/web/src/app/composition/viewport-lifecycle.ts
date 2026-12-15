import { createSignal, type Accessor } from 'solid-js';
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
import {
  createPresentationMachine,
  type CameraExecutorPort,
  type CameraMachine,
  type PhysicsMachine,
  type PlaybackMachine,
  type PresentationMachine,
  type PresentationPrepareCause,
  type PresentationReceipt,
  type PresentationSnapshot,
  type SceneOverlaysStore,
} from '../../domain/machines';
import type { StorageLike } from '../../domain/persistence/storage';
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
  deferAfterSpinnerPaintOrHidden,
  waitForVisiblePaintCommit,
} from '../../ui/hooks/paint-commit';
import {
  PANE_SPLIT_LEFT_COLUMN_DEFAULT,
  PANE_SPLIT_STAGE_ROW_DEFAULT,
  loadPaneSplitPreferences,
} from '../../ui/hooks/pane-split';
import {
  bindViewportInteractions,
  type ViewportCameraControllerLike,
} from '../../ui/stores/viewport-input';

const RIG_VIEWPORT_TARGET_ID = 'rig-viewport';
const DEFAULT_FALLBACK_VIEWPORT_WIDTH = 800;
const DEFAULT_FALLBACK_VIEWPORT_HEIGHT = 500;
const MIN_FALLBACK_VIEWPORT_WIDTH = 320;
const MAX_FALLBACK_VIEWPORT_WIDTH = 4096;
const MIN_FALLBACK_VIEWPORT_HEIGHT = 200;
const MAX_FALLBACK_VIEWPORT_HEIGHT = 2160;
const WORKSTATION_TOP_BAR_HEIGHT_PX = 44;
const WORKSTATION_SPLITTER_SIZE_PX = 6;
const WORKSTATION_TIMELINE_BAR_HEIGHT_PX = 58;
const APP_SHELL_MIN_WIDTH_PX = 1280;
const APP_SHELL_MIN_HEIGHT_PX = 800;

function clampViewportDimension(value: number, min: number, max: number): number {
  const rounded = Math.round(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function resolveInitialViewportSize(
  container: Pick<HTMLElement, 'clientWidth' | 'clientHeight'>,
  storage?: StorageLike | null,
): { readonly width: number; readonly height: number } {
  const hasWidth = Number.isFinite(container.clientWidth) && container.clientWidth > 0;
  const hasHeight = Number.isFinite(container.clientHeight) && container.clientHeight > 0;
  if (hasWidth && hasHeight) {
    return {
      width: Math.max(1, Math.round(container.clientWidth)),
      height: Math.max(1, Math.round(container.clientHeight)),
    };
  }

  const winWidth =
    typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0
      ? window.innerWidth
      : 0;
  const winHeight =
    typeof window !== 'undefined' && Number.isFinite(window.innerHeight) && window.innerHeight > 0
      ? window.innerHeight
      : 0;
  const shellWidth = winWidth > 0 ? Math.max(APP_SHELL_MIN_WIDTH_PX, winWidth) : 0;
  const shellHeight = winHeight > 0 ? Math.max(APP_SHELL_MIN_HEIGHT_PX, winHeight) : 0;
  const split =
    shellWidth > 0 || shellHeight > 0 ? loadPaneSplitPreferences(storage).preferences : null;

  const width = hasWidth
    ? Math.max(1, Math.round(container.clientWidth))
    : shellWidth > 0
      ? clampViewportDimension(
          (shellWidth - WORKSTATION_SPLITTER_SIZE_PX)
            * ((split?.leftColumnPct ?? PANE_SPLIT_LEFT_COLUMN_DEFAULT) / 100),
          MIN_FALLBACK_VIEWPORT_WIDTH,
          MAX_FALLBACK_VIEWPORT_WIDTH,
        )
      : DEFAULT_FALLBACK_VIEWPORT_WIDTH;

  const height = hasHeight
    ? Math.max(1, Math.round(container.clientHeight))
    : shellHeight > 0
      ? clampViewportDimension(
          (shellHeight - WORKSTATION_TOP_BAR_HEIGHT_PX - WORKSTATION_SPLITTER_SIZE_PX)
            * ((split?.stageRowPct ?? PANE_SPLIT_STAGE_ROW_DEFAULT) / 100)
            - WORKSTATION_TIMELINE_BAR_HEIGHT_PX,
          MIN_FALLBACK_VIEWPORT_HEIGHT,
          MAX_FALLBACK_VIEWPORT_HEIGHT,
        )
      : DEFAULT_FALLBACK_VIEWPORT_HEIGHT;

  return { width, height };
}

interface PresentedHotFrameState {
  readonly renderer: RendererEngine;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly backend: 'webgpu' | 'webgl2';
  readonly graphicsKey: string;
}

function buildHotFrameGraphicsKey(graphics: GraphicsSettingsV1): string {
  return [
    graphics.preset,
    graphics.renderScalePct,
    graphics.geometryTier,
    graphics.shadowResolution,
    graphics.antiAliasing,
    graphics.gtaoTier,
    graphics.bloomIntensity,
  ].join('|');
}

function readCurrentDevicePixelRatio(): number {
  if (
    typeof window !== 'undefined'
    && Number.isFinite(window.devicePixelRatio)
    && window.devicePixelRatio > 0
  ) {
    return window.devicePixelRatio;
  }
  return 1;
}

function readContainerViewportSize(
  container: Pick<HTMLElement, 'clientWidth' | 'clientHeight'> | null,
): { readonly width: number; readonly height: number } | null {
  if (!container) return null;
  const width = Math.round(container.clientWidth);
  const height = Math.round(container.clientHeight);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  return { width, height };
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
    isFallbackAdapter: false,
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
  readonly storage?: StorageLike | null;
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
  readonly presentationMachine?: PresentationMachine;
  readonly presentationSnapshot?: Accessor<PresentationSnapshot>;
  readonly isBootFallbackPending?: () => boolean;
  readonly getWorkspaceMode: () => WorkstationWorkspaceMode;
  readonly isDisposed: () => boolean;
  readonly onUnitsChange: (units: LoadUnit) => void;
  readonly onRenderOscilloscope: () => void;
  readonly onPickSubsystem: (subsystemId: SubsystemId) => void;
  readonly onViewportBootError: (message: string) => void;
  readonly onViewportBootErrorCleared?: () => void;
  readonly onGpuContextReady?: () => void;
  readonly onFirstFrameFenceReady?: () => void;
  readonly onViewportMounted: () => void;
  readonly persistUiState: () => void;
}

export interface ViewportLifecycle {
  readonly controller: ViewportController;
  readonly cameraController: CameraController;
  readonly overlaysController: SceneOverlaysController;
  readonly presentationMachine: PresentationMachine;
  readonly viewportMountRequested: Accessor<boolean>;
  markShellMounted(): void;
  unmountViewport(): void;
  dispose(): void;
  markForceRender(): void;
  applySceneOverlays(nextOverlays: SceneOverlaysV1): void;
  syncTrackGeometry(bundle: EpisodeBundleV2 | null, focusTrackId: string | null): void;
  sampleCurrentFrameIntoBuffers(): boolean;
  syncPlaybackFrame(bundle: EpisodeBundleV2 | null, pState: PlaybackStateV1): void;
  handleEpisodeReady(bundle: EpisodeBundleV2, focusTrackId: string | null): void;
  handleSuspendedChange(isSuspended: boolean): void;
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
    onViewportBootErrorCleared,
    onGpuContextReady,
    onFirstFrameFenceReady,
    onViewportMounted,
    persistUiState,
  } = deps;

  const presentationMachine: PresentationMachine =
    deps.presentationMachine ?? createPresentationMachine();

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
  const [viewportMountRequested, setViewportMountRequested] = createSignal(false);
  const localPresentationSignal = deps.presentationSnapshot
    ? null
    : createSignal<PresentationSnapshot>(presentationMachine.getSnapshot());
  const presentationSnapshot: Accessor<PresentationSnapshot> =
    deps.presentationSnapshot ?? localPresentationSignal![0];
  const setLocalPresentationSnapshot = localPresentationSignal ? localPresentationSignal[1] : null;
  const isBootFallbackPending = deps.isBootFallbackPending ?? (() => false);
  const [hoveredSubsystem, setHoveredSubsystem] = createSignal<SubsystemId | null>(null);
  const [selectedSubsystem, setSelectedSubsystem] = createSignal<SubsystemId | null>(null);
  const [vehicleSummaryOpen, setVehicleSummaryOpenSignal] = createSignal(false);
  const [layersPopoverOpen, setLayersPopoverOpenSignal] = createSignal(false);
  const [pickingStats, setPickingStats] = createSignal<ViewportPickingStats>({
    obbCount: 17,
    subsystemCount: 11,
    raycasterCalls: 0,
  });

  const presentationState = () => presentationSnapshot().state;
  const presentationCause = (): PresentationPrepareCause | null => {
    const snap = presentationSnapshot();
    return snap.state === 'preparing' ? snap.cause : null;
  };
  const presentationUnveiling = (): boolean => {
    const snap = presentationSnapshot();
    return snap.state === 'preparing' && snap.unveiling;
  };
  const presenting = () => presentationSnapshot().state === 'presenting';

  let renderer: RendererEngine | null = null;
  let viewportContainer: HTMLElement | null = null;
  let viewportMountGen = 0;
  let viewportResizeObserver: ResizeObserver | null = null;
  let detachViewportInputs: (() => void) | null = null;
  let detachCameraExecutor: (() => void) | null = null;
  let detachContextLifecycle: (() => void) | null = null;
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
  let geometryRevision = 0;
  let pendingDisplayPreferences: DisplayPreferencesV1 | null = null;
  let cancelPendingGraphicsFlush: (() => void) | null = null;
  let graphicsRevision = 0;
  let inFlightGraphicsRevision = 0;
  let inFlightGraphicsPromise: Promise<void> | null = null;
  let unflushedDisplayPreferencesDirty = false;
  let backendSwitchCount = 0;
  let backendSwitchSeq = 0;
  let posterExportPromise: Promise<PosterExportResult | null> | null = null;
  let cancelPendingPosterWait: (() => void) | null = null;
  let activeReceiptEpoch = -1;
  let receiptAbortController: AbortController | null = null;
  let cancelPendingPaintCommit: (() => void) | null = null;
  let firstFrameFenceReported = false;
  let presentedHotFrame: PresentedHotFrameState | null = null;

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

  const syncViewportInputBinding = (): void => {
    const canInteract =
      !isDisposed()
      && getWorkspaceMode() === 'rig'
      && presenting()
      && renderer !== null
      && viewportContainer !== null;
    if (!canInteract) {
      if (detachViewportInputs) {
        detachViewportInputs();
        detachViewportInputs = null;
      }
      return;
    }
    if (!detachViewportInputs && viewportContainer && renderer) {
      const boundEngine = renderer;
      detachViewportInputs = bindViewportInteractions(
        viewportContainer,
        () => (
          presenting() && renderer === boundEngine
            ? (boundEngine.cameraController as unknown as ViewportCameraControllerLike | undefined)
            : null
        ),
        {
          onInteract: () => {
            forceRigRender = true;
          },
        },
      );
    }
  };

  const unsubscribePresentation = presentationMachine.subscribe((snap) => {
    setLocalPresentationSnapshot?.(snap);
    syncViewportInputBinding();
    if (snap.state !== 'presenting') {
      setHoveredSubsystem(null);
    } else if (!isDisposed()) {
      onViewportMounted();
    }
  });

  const invalidatePresentedHotFrame = (markDormantDirty: boolean): void => {
    presentedHotFrame = null;
    if (markDormantDirty) {
      presentationMachine.markDormantNeedsRebuild();
    }
  };

  const recordPresentedHotFrame = (activeRenderer: RendererEngine): void => {
    if (isDisposed() || renderer !== activeRenderer) {
      presentedHotFrame = null;
      return;
    }
    const size = readContainerViewportSize(viewportContainer);
    if (!size) {
      presentedHotFrame = null;
      return;
    }
    presentedHotFrame = {
      renderer: activeRenderer,
      width: size.width,
      height: size.height,
      dpr: readCurrentDevicePixelRatio(),
      backend: activeRenderer.getActiveBackend(),
      graphicsKey: buildHotFrameGraphicsKey(displayPreferences().graphics),
    };
  };

  const isCleanHotFrameForContainer = (container: HTMLElement | null): boolean => {
    if (!presentedHotFrame || !renderer || presentedHotFrame.renderer !== renderer) {
      return false;
    }
    if (pendingDisplayPreferences !== null || inFlightGraphicsPromise !== null) {
      return false;
    }
    const recovery =
      typeof renderer.getContextRecoveryState === 'function'
        ? renderer.getContextRecoveryState()
        : null;
    if (recovery?.contextLost || recovery?.recovering) {
      return false;
    }
    const size = readContainerViewportSize(container);
    if (!size) {
      return false;
    }
    return (
      size.width === presentedHotFrame.width
      && size.height === presentedHotFrame.height
      && readCurrentDevicePixelRatio() === presentedHotFrame.dpr
      && renderer.getActiveBackend() === presentedHotFrame.backend
      && buildHotFrameGraphicsKey(displayPreferences().graphics) === presentedHotFrame.graphicsKey
    );
  };

  const syncTrackGeometry = (bundle: EpisodeBundleV2 | null, focusTrackId: string | null): void => {
    if (!renderer || !bundle || bundle.tracks.length === 0) return;
    const track = bundle.tracks.find((t) => t.id === focusTrackId) ?? bundle.tracks[0]!;
    if (activeGeometryEpoch === bundle.episodeEpoch && activeGeometryTrackId === track.id) {
      return;
    }
    activeGeometryEpoch = bundle.episodeEpoch;
    activeGeometryTrackId = track.id;
    geometryRevision += 1;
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

  const buildCurrentFrameInput = () => {
    const bundle = physicsMachine.bundle();
    syncTrackGeometry(bundle, playbackMachine.focusTrackId());
    const hasFrame = sampleCurrentFrameIntoBuffers();
    return hasFrame
      ? {
          frameSeq: evalCore[CORE_FRAME_OFFSETS.frame_seq] ?? 1,
          simTime: evalCore[CORE_FRAME_OFFSETS.sim_time] ?? 0,
          core: evalCore,
          extension: evalExt,
        }
      : null;
  };

  const isContentReadyForReceipt = (): boolean =>
    physicsMachine.bundle() !== null
    || (physicsMachine.suspended() === true && !isBootFallbackPending());

  const submitTrackedRenderFrame = (
    activeRenderer: RendererEngine,
    myGen: number,
    wallDtS: number,
    options?: { readonly force?: boolean },
  ): Promise<void> | null => {
    const frameArg = buildCurrentFrameInput();
    const renderResult = (
      options !== undefined
        ? activeRenderer.renderFrame(frameArg, wallDtS, options)
        : activeRenderer.renderFrame(frameArg, wallDtS)
    ) as unknown;
    if (
      renderResult
      && (typeof renderResult === 'object' || typeof renderResult === 'function')
      && typeof (renderResult as PromiseLike<unknown>).then === 'function'
    ) {
      rigRenderInFlight = true;
      let settledGuard!: Promise<void>;
      const rawTask = Promise.resolve(renderResult).then(() => {
        if (!isDisposed() && viewportMountGen === myGen && renderer === activeRenderer) {
          setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
          if (
            presentationMachine.getSnapshot().state === 'presenting'
            && getWorkspaceMode() === 'rig'
            && pendingDisplayPreferences === null
            && inFlightGraphicsPromise === null
          ) {
            recordPresentedHotFrame(activeRenderer);
          }
        }
      });
      settledGuard = rawTask
        .catch(() => {})
        .finally(() => {
          if (viewportMountGen === myGen) {
            rigRenderInFlight = false;
            if (rigRenderInFlightPromise === settledGuard) {
              rigRenderInFlightPromise = null;
            }
          }
        });
      rigRenderInFlightPromise = settledGuard;
      return rawTask;
    }
    if (!isDisposed() && viewportMountGen === myGen && renderer === activeRenderer) {
      setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
      if (
        presentationMachine.getSnapshot().state === 'presenting'
        && getWorkspaceMode() === 'rig'
        && pendingDisplayPreferences === null
        && inFlightGraphicsPromise === null
      ) {
        recordPresentedHotFrame(activeRenderer);
      }
    }
    return null;
  };

  const renderRigNow = (wallDtS: number, nowMs: number): void => {
    if (!renderer || isDisposed()) return;
    if (posterExportPromise !== null || exportingPoster() || inFlightGraphicsPromise !== null) {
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
    const inFlight = submitTrackedRenderFrame(renderer, viewportMountGen, wallDtS);
    if (inFlight) {
      void inFlight.catch(() => {});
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
      const snap = presentationMachine.getSnapshot();
      const receiptOwnsRenderSlot =
        activeReceiptEpoch !== -1
        && (
          typeof renderer.precompileAsync === 'function'
          || typeof renderer.waitForGpuFrameFence === 'function'
          || typeof renderer.renderPreparedFrameSync === 'function'
        );
      if (!receiptOwnsRenderSlot && (snap.state === 'presenting' || isContentReadyForReceipt())) {
        renderRigNow(wallDtS, nowMs);
      }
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

  const cancelPendingReceipt = (): void => {
    activeReceiptEpoch = -1;
    const abortCtrl = receiptAbortController;
    receiptAbortController = null;
    abortCtrl?.abort();
    const cancel = cancelPendingPaintCommit;
    cancelPendingPaintCommit = null;
    cancel?.();
  };

  const isReceiptStillValid = (
    epoch: number,
    myGen: number,
    activeRenderer: RendererEngine,
  ): boolean => {
    if (isDisposed() || viewportMountGen !== myGen || renderer !== activeRenderer) {
      return false;
    }
    const snap = presentationMachine.getSnapshot();
    return (
      snap.state === 'preparing'
      && snap.epoch === epoch
      && snap.activeTargetId === RIG_VIEWPORT_TARGET_ID
    );
  };

  const buildReceiptForEpoch = (epoch: number): PresentationReceipt => {
    const bundle = physicsMachine.bundle();
    const contentPart = bundle !== null ? `ep-${bundle.episodeEpoch}` : 'suspended-baseline';
    return {
      targetId: RIG_VIEWPORT_TARGET_ID,
      epoch,
      frameToken: `${epoch}:${contentPart}:${geometryRevision}`,
    };
  };

  const disposeDeadRendererForTerminalFailure = (
    expectedEpoch: number | undefined,
    myGen: number,
    activeRenderer: RendererEngine,
    reason: string,
  ): void => {
    if (isDisposed() || viewportMountGen !== myGen || renderer !== activeRenderer) {
      return;
    }
    const snap = presentationMachine.getSnapshot();
    if (snap.state === 'disposed' || snap.state === 'failed') {
      return;
    }
    if (snap.state === 'dormant') {
      viewportMountGen += 1;
      teardownRendererRuntime();
      viewportMountStarted = false;
      viewportBootError = reason;
      presentationMachine.fail({ reason });
      return;
    }
    const next = presentationMachine.fail({
      ...(expectedEpoch !== undefined ? { epoch: expectedEpoch } : {}),
      reason,
      targetId: RIG_VIEWPORT_TARGET_ID,
    });
    if (next.state !== 'failed') {
      return;
    }
    viewportMountGen += 1;
    teardownRendererRuntime();
    viewportMountStarted = false;
    viewportBootError = reason;
    onViewportBootError(reason);
  };

  const runPresentationReceipt = async (
    epoch: number,
    cause: PresentationPrepareCause,
    myGen: number,
    activeRenderer: RendererEngine,
  ): Promise<void> => {
    const isRecoveringContext = (): boolean => {
      const recovery =
        typeof activeRenderer.getContextRecoveryState === 'function'
          ? activeRenderer.getContextRecoveryState()
          : null;
      return Boolean(recovery?.contextLost || recovery?.recovering);
    };

    const failOrDeferRecovery = (reason: string): void => {
      if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
        return;
      }
      if (isRecoveringContext()) {
        if (activeReceiptEpoch === epoch) {
          activeReceiptEpoch = -1;
        }
        return;
      }
      disposeDeadRendererForTerminalFailure(epoch, myGen, activeRenderer, reason);
    };

    if (inFlightGraphicsPromise) {
      await inFlightGraphicsPromise;
      if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
        return;
      }
    }

    if (pendingDisplayPreferences !== null) {
      const pending = pendingDisplayPreferences;
      cancelDeferredGraphicsFlush();
      unflushedDisplayPreferencesDirty = false;
      try {
        activeRenderer.setDisplayPreferences(pending);
        setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
      } catch (error) {
        failOrDeferRecovery(error instanceof Error ? error.message : String(error));
        return;
      }
      if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
        return;
      }
    } else if (unflushedDisplayPreferencesDirty) {
      unflushedDisplayPreferencesDirty = false;
      try {
        activeRenderer.setDisplayPreferences(displayPreferences());
        setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
      } catch (error) {
        failOrDeferRecovery(error instanceof Error ? error.message : String(error));
        return;
      }
      if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
        return;
      }
    }

    syncTrackGeometry(physicsMachine.bundle(), playbackMachine.focusTrackId());
    if (cause !== 'activate' && typeof activeRenderer.precompileAsync === 'function') {
      try {
        await activeRenderer.precompileAsync();
      } catch (error) {
        failOrDeferRecovery(error instanceof Error ? error.message : String(error));
        return;
      }
      if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
        return;
      }
    }

    if (rigRenderInFlightPromise) {
      await rigRenderInFlightPromise;
      if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
        return;
      }
    }

    lastRigRenderMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    forceRigRender = false;
    rigRenderPending = false;
    try {
      const inFlight = submitTrackedRenderFrame(activeRenderer, myGen, 0, { force: true });
      if (inFlight) {
        await inFlight;
      }
    } catch (error) {
      failOrDeferRecovery(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
      return;
    }

    if (typeof activeRenderer.waitForGpuFrameFence === 'function') {
      const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      receiptAbortController = abortCtrl;
      let fenceOk = false;
      let fenceReason: string | null = null;
      try {
        fenceOk = abortCtrl
          ? await activeRenderer.waitForGpuFrameFence({ signal: abortCtrl.signal })
          : await activeRenderer.waitForGpuFrameFence();
      } catch (error) {
        fenceOk = false;
        fenceReason = error instanceof Error ? error.message : String(error);
      } finally {
        if (receiptAbortController === abortCtrl) {
          receiptAbortController = null;
        }
      }
      if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
        return;
      }
      if (!fenceOk) {
        failOrDeferRecovery(fenceReason ?? 'GPU first-frame fence failed or timed out');
        return;
      }
    }

    if (!firstFrameFenceReported) {
      firstFrameFenceReported = true;
      onFirstFrameFenceReady?.();
    }

    if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
      return;
    }

    const receipt = buildReceiptForEpoch(epoch);
    const hasSyncHotRender = typeof activeRenderer.renderPreparedFrameSync === 'function';
    type PaintCommitOutcome =
      | 'committed'
      | 'aborted'
      | { readonly kind: 'failed'; readonly reason: string };

    const paintOutcome = await new Promise<PaintCommitOutcome>((resolve) => {
      let resolved = false;
      const finish = (outcome: PaintCommitOutcome): void => {
        if (resolved) return;
        resolved = true;
        resolve(outcome);
      };
      const stopWait = waitForVisiblePaintCommit({
        onBeforePaintInRaf: () => {
          if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
            cancelPendingPaintCommit = null;
            if (activeReceiptEpoch === epoch) {
              activeReceiptEpoch = -1;
            }
            finish('aborted');
            return 'abort';
          }
          const liveSize = readContainerViewportSize(viewportContainer);
          if (liveSize) {
            activeRenderer.resize(liveSize.width, liveSize.height);
          }
          if (hasSyncHotRender) {
            const latestFrame = buildCurrentFrameInput();
            const stats = activeRenderer.renderPreparedFrameSync(latestFrame, { force: true });
            if (!stats || stats.drawCalls <= 0) {
              return 'retry';
            }
            setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
          }
          presentationMachine.beginUnveil(receipt);
          return 'unveil';
        },
        onPaintCommitted: () => {
          cancelPendingPaintCommit = null;
          if (activeReceiptEpoch === epoch) {
            activeReceiptEpoch = -1;
          }
          if (!isReceiptStillValid(epoch, myGen, activeRenderer)) {
            finish('aborted');
            return;
          }
          presentationMachine.commitReceipt(receipt);
          recordPresentedHotFrame(activeRenderer);
          finish('committed');
        },
        onAbortedBeforeCommit: () => {
          presentationMachine.cancelUnveil(receipt.epoch);
        },
        onRetryLimitExceeded: (attempts) => {
          cancelPendingPaintCommit = null;
          if (activeReceiptEpoch === epoch) {
            activeReceiptEpoch = -1;
          }
          finish({
            kind: 'failed',
            reason: `3D viewport failed to produce a drawable frame after ${attempts} paint attempts`,
          });
        },
        onError: (error) => {
          cancelPendingPaintCommit = null;
          if (activeReceiptEpoch === epoch) {
            activeReceiptEpoch = -1;
          }
          finish({
            kind: 'failed',
            reason: error instanceof Error ? error.message : String(error),
          });
        },
      });
      if (!resolved) {
        cancelPendingPaintCommit = () => {
          stopWait();
          finish('aborted');
        };
      }
    });

    if (paintOutcome !== 'committed' && paintOutcome !== 'aborted') {
      failOrDeferRecovery(paintOutcome.reason);
    }
  };

  const schedulePresentationReceiptIfReady = (): void => {
    if (isDisposed() || !renderer || getWorkspaceMode() !== 'rig') {
      return;
    }
    const snap = presentationMachine.getSnapshot();
    if (snap.state !== 'preparing' || snap.activeTargetId !== RIG_VIEWPORT_TARGET_ID) {
      return;
    }
    if (!isContentReadyForReceipt()) {
      return;
    }
    if (activeReceiptEpoch === snap.epoch) {
      return;
    }
    const recovery =
      typeof renderer.getContextRecoveryState === 'function'
        ? renderer.getContextRecoveryState()
        : null;
    if (recovery?.contextLost || recovery?.recovering) {
      return;
    }
    cancelPendingReceipt();
    activeReceiptEpoch = snap.epoch;
    void runPresentationReceipt(snap.epoch, snap.cause, viewportMountGen, renderer);
  };

  const clientToViewportLocal = (clientX: number, clientY: number): readonly [number, number] | null => {
    if (!viewportContainer) return null;
    const rect = viewportContainer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return [clientX - rect.left, clientY - rect.top];
  };

  const syncGraphicsBusy = (): void => {
    setGraphicsBusy(
      pendingDisplayPreferences !== null
      || inFlightGraphicsRevision > 0
      || backendSwitchCount > 0,
    );
  };

  const cancelDeferredGraphicsFlush = (): void => {
    graphicsRevision += 1;
    const cancel = cancelPendingGraphicsFlush;
    cancelPendingGraphicsFlush = null;
    if (pendingDisplayPreferences !== null) {
      unflushedDisplayPreferencesDirty = true;
    }
    pendingDisplayPreferences = null;
    inFlightGraphicsRevision = 0;
    cancel?.();
    syncGraphicsBusy();
  };

  const flushPendingGraphicsPreferences = (): Promise<void> => {
    const cancel = cancelPendingGraphicsFlush;
    cancelPendingGraphicsFlush = null;
    cancel?.();
    const pending = pendingDisplayPreferences;
    pendingDisplayPreferences = null;
    if (!pending || !renderer || isDisposed()) {
      syncGraphicsBusy();
      return Promise.resolve();
    }
    const activeRenderer = renderer;
    const myGen = viewportMountGen;
    const myRev = graphicsRevision;
    inFlightGraphicsRevision = myRev;
    unflushedDisplayPreferencesDirty = false;
    syncGraphicsBusy();

    try {
      activeRenderer.setDisplayPreferences(pending);
      setGraphicsTelemetry(activeRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
      forceRigRender = true;
    } catch (error) {
      if (inFlightGraphicsRevision === myRev) {
        inFlightGraphicsRevision = 0;
      }
      invalidatePresentedHotFrame(getWorkspaceMode() !== 'rig');
      syncGraphicsBusy();
      throw error;
    }

    const canRunAsyncFence =
      getWorkspaceMode() === 'rig'
      && (
        typeof activeRenderer.precompileAsync === 'function'
        || typeof activeRenderer.waitForGpuFrameFence === 'function'
      );

    if (!canRunAsyncFence) {
      if (getWorkspaceMode() !== 'rig') {
        invalidatePresentedHotFrame(true);
      }
      if (inFlightGraphicsRevision === myRev) {
        inFlightGraphicsRevision = 0;
      }
      syncGraphicsBusy();
      return Promise.resolve();
    }

    let task!: Promise<void>;
    task = (async (): Promise<void> => {
      try {
        if (typeof activeRenderer.precompileAsync === 'function') {
          await activeRenderer.precompileAsync();
          if (
            isDisposed()
            || viewportMountGen !== myGen
            || renderer !== activeRenderer
            || graphicsRevision !== myRev
          ) {
            return;
          }
        }
        if (rigRenderInFlightPromise) {
          await rigRenderInFlightPromise;
          if (
            isDisposed()
            || viewportMountGen !== myGen
            || renderer !== activeRenderer
            || graphicsRevision !== myRev
          ) {
            return;
          }
        }
        lastRigRenderMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
        forceRigRender = false;
        rigRenderPending = false;
        const renderPromise = submitTrackedRenderFrame(activeRenderer, myGen, 0, { force: true });
        if (renderPromise) {
          await renderPromise;
          if (
            isDisposed()
            || viewportMountGen !== myGen
            || renderer !== activeRenderer
            || graphicsRevision !== myRev
          ) {
            return;
          }
        }
        let fenceOk = true;
        if (typeof activeRenderer.waitForGpuFrameFence === 'function') {
          fenceOk = await activeRenderer.waitForGpuFrameFence().catch(() => false);
        }
        if (
          fenceOk
          && !isDisposed()
          && viewportMountGen === myGen
          && renderer === activeRenderer
          && graphicsRevision === myRev
          && getWorkspaceMode() === 'rig'
          && presentationMachine.getSnapshot().state === 'presenting'
          && pendingDisplayPreferences === null
        ) {
          recordPresentedHotFrame(activeRenderer);
        }
      } catch {
        invalidatePresentedHotFrame(getWorkspaceMode() !== 'rig');
        forceRigRender = true;
      } finally {
        if (inFlightGraphicsPromise === task) {
          inFlightGraphicsPromise = null;
        }
        if (inFlightGraphicsRevision === myRev) {
          inFlightGraphicsRevision = 0;
        }
        syncGraphicsBusy();
        if (pendingDisplayPreferences !== null && !cancelPendingGraphicsFlush && !isDisposed()) {
          cancelPendingGraphicsFlush = deferAfterSpinnerPaintOrHidden(() => {
            void flushPendingGraphicsPreferences();
          });
        }
      }
    })();
    inFlightGraphicsPromise = task;
    return task;
  };

  const waitForPosterPaint = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      let settled = false;
      const cancel = deferAfterSpinnerPaintOrHidden(() => {
        if (settled) return;
        settled = true;
        cancelPendingPosterWait = null;
        resolve(true);
      });
      cancelPendingPosterWait = () => {
        cancel();
        if (settled) return;
        settled = true;
        cancelPendingPosterWait = null;
        resolve(false);
      };
    });

  const applyDisplayPreferences = (next: DisplayPreferencesV1): DisplayPreferencesV1 => {
    const prevGraphicsKey = buildHotFrameGraphicsKey(displayPreferences().graphics);
    const nextGraphicsKey = buildHotFrameGraphicsKey(next.graphics);
    cancelDeferredGraphicsFlush();
    setDisplayPreferencesSignal(next);
    if (nextGraphicsKey !== prevGraphicsKey) {
      invalidatePresentedHotFrame(getWorkspaceMode() !== 'rig');
    }
    if (renderer) {
      unflushedDisplayPreferencesDirty = false;
      renderer.setDisplayPreferences(next);
    }
    onUnitsChange(next.units);
    if (renderer) {
      setGraphicsTelemetry(renderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
    }
    forceRigRender = true;
    persistUiState();
    return next;
  };

  const scheduleDeferredDisplayPreferences = (next: DisplayPreferencesV1): DisplayPreferencesV1 => {
    const prevGraphicsKey = buildHotFrameGraphicsKey(displayPreferences().graphics);
    const nextGraphicsKey = buildHotFrameGraphicsKey(next.graphics);
    setDisplayPreferencesSignal(next);
    if (nextGraphicsKey !== prevGraphicsKey) {
      invalidatePresentedHotFrame(getWorkspaceMode() !== 'rig');
    }
    onUnitsChange(next.units);
    forceRigRender = true;
    persistUiState();
    if (!renderer || isDisposed()) {
      return next;
    }
    pendingDisplayPreferences = next;
    graphicsRevision += 1;
    syncGraphicsBusy();
    if (!cancelPendingGraphicsFlush && inFlightGraphicsPromise === null) {
      cancelPendingGraphicsFlush = deferAfterSpinnerPaintOrHidden(() => {
        void flushPendingGraphicsPreferences();
      });
    }
    return next;
  };

  const teardownRendererRuntime = (): void => {
    rigRenderInFlight = false;
    rigRenderInFlightPromise = null;
    rigRenderPending = false;
    cancelPendingReceipt();
    cancelDeferredGraphicsFlush();
    inFlightGraphicsPromise = null;
    unflushedDisplayPreferencesDirty = false;
    presentedHotFrame = null;
    const cancelPosterWait = cancelPendingPosterWait;
    cancelPendingPosterWait = null;
    cancelPosterWait?.();
    backendSwitchCount = 0;
    setGraphicsBusy(false);
    posterExportPromise = null;
    setExportingPoster(false);
    stopRafLoop();
    detachViewportInputs?.();
    detachViewportInputs = null;
    detachCameraExecutor?.();
    detachCameraExecutor = null;
    detachContextLifecycle?.();
    detachContextLifecycle = null;
    viewportResizeObserver?.disconnect();
    viewportResizeObserver = null;
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }
    activeGeometryTrackId = null;
    activeGeometryEpoch = -1;
    setViewportMounted(false);
    setHoveredSubsystem(null);
  };

  const initializeRendererForCurrentTarget = async (
    container: HTMLElement,
    myGen: number,
    expectedEpoch: number,
  ): Promise<void> => {
    setActiveBackend('initializing');

    const { width, height } = resolveInitialViewportSize(container, deps.storage);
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
        viewportBootError = message;
        setViewportMounted(false);
        const snap = presentationMachine.getSnapshot();
        if (snap.state === 'dormant') {
          presentationMachine.fail({ reason: message });
        } else {
          const failedSnap = presentationMachine.fail({
            epoch: expectedEpoch,
            reason: message,
            targetId: RIG_VIEWPORT_TARGET_ID,
          });
          if (failedSnap.state === 'failed') {
            onViewportBootError(message);
          }
        }
      }
      return;
    }

    if (isDisposed() || viewportMountGen !== myGen || viewportContainer !== container) {
      engine.dispose();
      return;
    }
    viewportBootError = null;
    onViewportBootErrorCleared?.();

    renderer = engine;
    presentedHotFrame = null;
    unflushedDisplayPreferencesDirty = false;
    setActiveBackend(engine.getActiveBackend());
    setViewportMounted(true);
    setPickingStats(engine.getPickingStats());
    setGraphicsTelemetry(engine.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
    onGpuContextReady?.();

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

    const handleContextLifecycleEvent = (event: {
      readonly kind: 'context-lost' | 'recovery-ready' | 'recovery-failed';
      readonly reason?: string;
    }): void => {
      if (isDisposed() || viewportMountGen !== myGen || renderer !== engine) {
        return;
      }
      const snap = presentationMachine.getSnapshot();
      if (event.kind === 'context-lost') {
        cancelPendingReceipt();
        invalidatePresentedHotFrame(false);
        if (snap.state === 'dormant') {
          presentationMachine.notifyContextLost();
        } else if (snap.state === 'preparing' || snap.state === 'presenting') {
          presentationMachine.beginPreparing('recover');
        }
        return;
      }
      if (event.kind === 'recovery-ready') {
        setActiveBackend(engine.getActiveBackend());
        setGraphicsTelemetry(engine.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
        if (snap.state === 'preparing' && getWorkspaceMode() === 'rig') {
          schedulePresentationReceiptIfReady();
        }
        return;
      }
      if (event.kind === 'recovery-failed') {
        const reason = event.reason ?? 'GPU context recovery failed';
        disposeDeadRendererForTerminalFailure(
          snap.state === 'dormant' ? undefined : snap.epoch,
          myGen,
          engine,
          reason,
        );
      }
    };

    let receivedContextEvent = false;
    if (typeof engine.onContextLifecycle === 'function') {
      const unsub = engine.onContextLifecycle((event) => {
        receivedContextEvent = true;
        handleContextLifecycleEvent(event);
      });
      if (isDisposed() || viewportMountGen !== myGen || renderer !== engine) {
        unsub();
        return;
      }
      detachContextLifecycle = unsub;
    }

    if (!receivedContextEvent && typeof engine.getContextRecoveryState === 'function') {
      const initialRecovery = engine.getContextRecoveryState();
      if (initialRecovery.contextLost && !initialRecovery.recovering) {
        handleContextLifecycleEvent({
          kind: 'recovery-failed',
          reason: initialRecovery.lastLossReason ?? 'GPU context lost during initialization',
        });
        if (isDisposed() || viewportMountGen !== myGen || renderer !== engine) {
          return;
        }
      } else if (initialRecovery.contextLost && initialRecovery.recovering) {
        handleContextLifecycleEvent({
          kind: 'context-lost',
          reason: initialRecovery.lastLossReason ?? 'GPU context lost during initialization',
        });
      }
    }

    if (typeof ResizeObserver !== 'undefined') {
      viewportResizeObserver = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry || !renderer) return;
        const w = Math.round(entry.contentRect.width);
        const h = Math.round(entry.contentRect.height);
        if (w > 0 && h > 0) {
          if (presentedHotFrame && (presentedHotFrame.width !== w || presentedHotFrame.height !== h)) {
            invalidatePresentedHotFrame(getWorkspaceMode() !== 'rig');
          }
          renderer.resize(w, h);
          forceRigRender = true;
        }
      });
      viewportResizeObserver.observe(container);
    }

    syncTrackGeometry(physicsMachine.bundle(), playbackMachine.focusTrackId());
    if (getWorkspaceMode() === 'rig') {
      startRafLoop();
      schedulePresentationReceiptIfReady();
    }
    syncViewportInputBinding();
  };

  const unmountViewport = (): void => {
    viewportMountGen += 1;
    teardownRendererRuntime();
    viewportContainer = null;
    viewportMountStarted = false;
    setViewportMountRequested(false);
    viewportBootError = null;
    presentationMachine.deactivateTarget({ engineInitialized: false });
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
    presentationState,
    presentationCause,
    presentationUnveiling,
    presenting,
    suspended: physicsMachine.suspended,
    hoveredSubsystem,
    selectedSubsystem,
    vehicleSummaryOpen,
    layersPopoverOpen,
    pickingStats,

    async mountViewport(container: HTMLElement): Promise<void> {
      viewportMountGen += 1;
      teardownRendererRuntime();
      viewportContainer = container;
      viewportBootError = null;
      onViewportBootErrorCleared?.();
      setViewportMountRequested(true);

      if (getWorkspaceMode() !== 'rig') {
        viewportMountStarted = false;
        setActiveBackend('initializing');
        presentationMachine.deactivateTarget({ engineInitialized: false });
        return;
      }

      const currentState = presentationMachine.getSnapshot().state;
      if (currentState !== 'booting' && currentState !== 'dormant') {
        presentationMachine.deactivateTarget({ engineInitialized: false });
      }
      const nextSnap = presentationMachine.activateTarget(RIG_VIEWPORT_TARGET_ID, 'boot');
      viewportMountStarted = true;
      const myGen = viewportMountGen;
      await initializeRendererForCurrentTarget(container, myGen, nextSnap.epoch);
    },

    unmountViewport,

    hoverAt(clientX: number, clientY: number): SubsystemId | null {
      if (!renderer || !presenting() || getWorkspaceMode() !== 'rig') return null;
      const local = clientToViewportLocal(clientX, clientY);
      if (!local) return null;
      const hit = renderer.hoverSubsystem(local[0], local[1]);
      setHoveredSubsystem(hit);
      setPickingStats(renderer.getPickingStats());
      return hit;
    },

    pickAt(clientX: number, clientY: number): SubsystemId | null {
      if (!renderer || !presenting() || getWorkspaceMode() !== 'rig') return null;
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
      if (
        isHeavyGraphicsPatch(cur.graphics, nextGraphics, patch)
        || pendingDisplayPreferences !== null
        || inFlightGraphicsPromise !== null
      ) {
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
      const mySwitchSeq = ++backendSwitchSeq;
      cancelPendingReceipt();
      cancelDeferredGraphicsFlush();
      const myGen = viewportMountGen;
      const wasDormant = presentationMachine.getSnapshot().state === 'dormant';
      invalidatePresentedHotFrame(wasDormant);
      const rebuildSnap = wasDormant
        ? presentationMachine.getSnapshot()
        : presentationMachine.beginPreparing('rebuild');
      backendSwitchCount += 1;
      syncGraphicsBusy();
      try {
        const next = await currentRenderer.setRenderBackend(backend);
        if (
          isDisposed()
          || viewportMountGen !== myGen
          || renderer !== currentRenderer
          || backendSwitchSeq !== mySwitchSeq
        ) {
          return next;
        }
        if (unflushedDisplayPreferencesDirty && pendingDisplayPreferences === null) {
          unflushedDisplayPreferencesDirty = false;
          currentRenderer.setDisplayPreferences(displayPreferences());
          forceRigRender = true;
        }
        setActiveBackend(next);
        setGraphicsTelemetry(currentRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
        if (getWorkspaceMode() === 'rig' && presentationMachine.getSnapshot().state === 'preparing') {
          schedulePresentationReceiptIfReady();
        }
        return next;
      } catch (error) {
        if (
          !isDisposed()
          && viewportMountGen === myGen
          && renderer === currentRenderer
          && backendSwitchSeq === mySwitchSeq
        ) {
          const message = error instanceof Error ? error.message : String(error);
          const canvasAlive =
            typeof currentRenderer.getCanvas === 'function'
              ? currentRenderer.getCanvas() !== null
              : false;
          if (canvasAlive) {
            if (unflushedDisplayPreferencesDirty && pendingDisplayPreferences === null) {
              unflushedDisplayPreferencesDirty = false;
              currentRenderer.setDisplayPreferences(displayPreferences());
              forceRigRender = true;
            }
            setActiveBackend(currentRenderer.getActiveBackend());
            setGraphicsTelemetry(currentRenderer.getGraphicsTelemetry() as GraphicsTelemetrySnapshot);
            if (getWorkspaceMode() === 'rig' && presentationMachine.getSnapshot().state === 'preparing') {
              schedulePresentationReceiptIfReady();
            }
          } else {
            disposeDeadRendererForTerminalFailure(
              wasDormant ? undefined : rebuildSnap.epoch,
              myGen,
              currentRenderer,
              message,
            );
          }
        }
        throw error;
      } finally {
        if (viewportMountGen === myGen) {
          backendSwitchCount = Math.max(0, backendSwitchCount - 1);
          syncGraphicsBusy();
        }
      }
    },

    retryPresentation(): void {
      if (isDisposed()) return;
      if (getWorkspaceMode() !== 'rig') {
        return;
      }
      const container = viewportContainer;
      if (!container) {
        return;
      }
      const before = presentationMachine.getSnapshot();
      if (before.state !== 'failed') return;
      const targetId = before.activeTargetId ?? RIG_VIEWPORT_TARGET_ID;
      const next = presentationMachine.retry(targetId);
      if (next.state !== 'preparing') return;
      viewportBootError = null;
      onViewportBootErrorCleared?.();
      viewportMountGen += 1;
      const myGen = viewportMountGen;
      teardownRendererRuntime();
      viewportMountStarted = true;
      void initializeRendererForCurrentTarget(container, myGen, next.epoch);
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
    presentationMachine,
    viewportMountRequested,
    markShellMounted: () => {
      presentationMachine.markShellMounted({
        activeTargetId: getWorkspaceMode() === 'rig' ? RIG_VIEWPORT_TARGET_ID : null,
      });
    },
    unmountViewport,
    dispose: () => {
      unmountViewport();
      unsubscribePresentation();
    },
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
      schedulePresentationReceiptIfReady();
    },
    handleSuspendedChange: (isSuspended: boolean) => {
      forceRigRender = true;
      if (isSuspended) {
        schedulePresentationReceiptIfReady();
      }
    },
    handleWorkspaceModeChange: (mode: WorkstationWorkspaceMode) => {
      if (mode === 'rig') {
        forceRigRender = true;
        lastRafMs = Number.NaN;
        if (viewportContainer) {
          const snap = presentationMachine.getSnapshot();
          if (snap.state === 'dormant') {
            const hotFrameClean = isCleanHotFrameForContainer(viewportContainer);
            const nextSnap = presentationMachine.activateTarget(
              RIG_VIEWPORT_TARGET_ID,
              hotFrameClean ? 'activate' : 'rebuild',
            );
            if (nextSnap.state === 'failed') {
              viewportBootError = nextSnap.failureReason;
              onViewportBootError(nextSnap.failureReason);
              return;
            }
            if (!renderer) {
              viewportMountGen += 1;
              viewportMountStarted = true;
              void initializeRendererForCurrentTarget(
                viewportContainer,
                viewportMountGen,
                nextSnap.epoch,
              );
              return;
            }
          }
        }
        if (renderer && viewportContainer) {
          const w = Math.round(viewportContainer.clientWidth);
          const h = Math.round(viewportContainer.clientHeight);
          if (w > 0 && h > 0) {
            renderer.resize(w, h);
          }
        }
        if (renderer) {
          startRafLoop();
          schedulePresentationReceiptIfReady();
        }
        syncViewportInputBinding();
      } else {
        stopRafLoop();
        cancelPendingReceipt();
        if (viewportContainer !== null || renderer !== null) {
          const hotFrameClean = isCleanHotFrameForContainer(viewportContainer);
          presentationMachine.deactivateTarget({
            engineInitialized: renderer !== null,
            hotFrameClean,
          });
        }
        syncViewportInputBinding();
      }
    },
    exportPoster(opts?: { readonly download?: boolean }): Promise<PosterExportResult | null> {
      if (!sourceModeMachine.permissions().canExportPoster || !renderer || !presenting()) {
        return Promise.resolve(null);
      }
      if (posterExportPromise) return posterExportPromise;
      const myGen = viewportMountGen;
      setExportingPoster(true);
      const task = (async (): Promise<PosterExportResult | null> => {
        try {
          const painted = await waitForPosterPaint();
          if (!painted || isDisposed() || viewportMountGen !== myGen || !renderer || !presenting()) {
            return null;
          }
          if (!sourceModeMachine.permissions().canExportPoster) {
            return null;
          }
          while (inFlightGraphicsPromise !== null || pendingDisplayPreferences !== null) {
            if (inFlightGraphicsPromise !== null) {
              await inFlightGraphicsPromise;
            } else if (pendingDisplayPreferences !== null) {
              await flushPendingGraphicsPreferences();
            }
            if (isDisposed() || viewportMountGen !== myGen || !renderer || !presenting()) {
              return null;
            }
          }
          if (rigRenderInFlightPromise) {
            await rigRenderInFlightPromise;
          }
          if (isDisposed() || viewportMountGen !== myGen || !renderer || !presenting()) {
            return null;
          }
          if (!sourceModeMachine.permissions().canExportPoster) {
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
