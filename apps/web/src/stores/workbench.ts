import { batch, createSignal, type Accessor } from 'solid-js';
import {
  CORE_FRAME_BYTE_LENGTH, CORE_FRAME_OFFSETS, FRAME_EXTENSION_BYTE_LENGTH,
  FRAME_EXTENSION_OFFSETS, PhysicsWorkerClient,
  type BackendReady, type CameraMode, type ConditionV3, type ConfigWarning,
  type ExcitationKind, type InputPatch, type InputV3, type PlaybackRate, type QualityPreset,
  type RenderBackend, type ReplaySessionInfo, type RevisionToken, type RigConfigV3,
  type SelfTestReport, type SetupV3, type SpecV3, type StaticFeatures,
  type TransportMode, type ViewV3,
} from '@fs01/protocol';
import type {
  CameraPresetName, CameraProjection, ProjectedScreenPoint, RenderFrameStats,
  RendererEngine, RendererInitOptions,
} from '@fs01/renderer';
import { createPhysicsWorkerClient } from '../runtime';
import {
  CHASSIS_PRESETS, EXCITATION_PRESET_BY_KIND, MANEUVER_SETUP_PRESETS,
  PLAYBACK_RATES, RIG_DEFAULTS, createDefaultRigConfig,
} from '../persistence/defaults';
import {
  exportSetupSheetJson, importSetupSheetJson, loadPersistedRigConfig,
  persistRigLayers, type MigrationIssue, type PersistenceGroup,
  type StorageLike,
} from '../persistence/storage';
import { exportEngineeringPoster, type PosterExportResult } from '../export/poster';
import {
  createReplayOscilloscopeController, type ReplayOscilloscopeController,
} from '../replay/controller';
import {
  createSweepController, type SweepController, type SweepControllerOptions,
} from '../sweep/controller';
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
} from '../desktop';

export type LeftPanelTab = 'setup' | 'condition' | 'view';
export type CornerIndex = 0 | 1 | 2 | 3;
export type CornerTuple<T> = readonly [T, T, T, T];

export interface TempPresetState {
  readonly kind: ExcitationKind;
  readonly label: string;
  readonly savedSetup: Partial<SetupV3>;
}

export interface Label3DSignal {
  readonly id: 'cg' | 'cop' | 'FL' | 'FR' | 'RL' | 'RR';
  readonly title: string;
  readonly x: Accessor<number>;
  readonly y: Accessor<number>;
  readonly visible: Accessor<boolean>;
}

export interface WorkbenchTelemetrySignals {
  readonly simTime: Accessor<number>;
  readonly frameSeq: Accessor<number>;
  readonly fps: Accessor<number>;
  readonly solverFlags: Accessor<number>;
  readonly speedKph: Accessor<number>;
  readonly accelLongG: Accessor<number>;
  readonly accelLatG: Accessor<number>;
  readonly yawRateDeg: Accessor<number>;
  readonly heaveMm: Accessor<number>;
  readonly pitchDeg: Accessor<number>;
  readonly rollDeg: Accessor<number>;
  readonly rideHeightFrontMm: Accessor<number>;
  readonly rideHeightRearMm: Accessor<number>;
  readonly downforceN: Accessor<number>;
  readonly dragN: Accessor<number>;
  readonly arbTwistFrontDeg: Accessor<number>;
  readonly arbTwistRearDeg: Accessor<number>;
  readonly arbTorqueFrontNm: Accessor<number>;
  readonly arbTorqueRearNm: Accessor<number>;
  readonly normalLoad: CornerTuple<Accessor<number>>;
  readonly springForce: CornerTuple<Accessor<number>>;
  readonly damperForce: CornerTuple<Accessor<number>>;
  readonly arbForce: CornerTuple<Accessor<number>>;
  readonly bumpForce: CornerTuple<Accessor<number>>;
  readonly remGapMm: CornerTuple<Accessor<number>>;
  readonly torsionTwistDeg: CornerTuple<Accessor<number>>;
  readonly torsionTorqueNm: CornerTuple<Accessor<number>>;
  readonly damperLenM: CornerTuple<Accessor<number>>;
  readonly motionRatio: CornerTuple<Accessor<number>>;
  readonly wheelSpeedKph: CornerTuple<Accessor<number>>;
  readonly tireFx: CornerTuple<Accessor<number>>;
  readonly tireFy: CornerTuple<Accessor<number>>;
  readonly tireFmax: CornerTuple<Accessor<number>>;
  readonly tireUsage: CornerTuple<Accessor<number>>;
  readonly tireStatusCode: CornerTuple<Accessor<number>>;
  readonly brakeDiscTempC: CornerTuple<Accessor<number>>;
  readonly roadUMm: CornerTuple<Accessor<number>>;
  readonly solverState: Accessor<'ok' | 'degraded' | 'failed'>;
  readonly isBottomed: Accessor<boolean>;
  readonly isLifted: Accessor<boolean>;
  readonly isLocked: Accessor<boolean>;
  readonly contactBranch: Accessor<'HOLD' | 'SLIP' | 'TIRE'>;
  readonly isFinite: Accessor<boolean>;
  readonly isReplayFrame: Accessor<boolean>;
}

export interface BootMilestones {
  shellReadyMs: number | null;
  appReadyMs: number | null;
  transport: TransportMode | null;
  backend: 'webgpu' | 'webgl2' | null;
  deferredNoHwGpu: boolean;
  gpuAdapterInfo: string | null;
}

export interface LatestFrameBuffersSnapshot {
  readonly frameSeq: number;
  readonly simTime: number;
  readonly core: number[];
  readonly extension: number[];
}

export interface TelemetryTimingSummary {
  readonly count: number;
  readonly medianMs: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

export interface WorkbenchStoreOptions {
  readonly storage?: StorageLike | null;
  readonly clientFactory?: () => PhysicsWorkerClient;
  readonly rendererFactory?: (options: RendererInitOptions) => Promise<RendererEngine>;
  readonly assetBaseUrl?: string;
  readonly basisTranscoderPath?: string;
  readonly autoStart?: boolean;
  readonly sweepOptions?: SweepControllerOptions;
  readonly maneuverSetupPresets?: Readonly<Partial<Record<ExcitationKind, Readonly<Partial<SetupV3>>>>>;
}

const EXCLUSIVE_PANEL_MAX_WIDTH = 1360;
const MOBILE_DRAWER_MAX_WIDTH = 980;
const RAD_TO_DEG = 180 / Math.PI;
const MPS_TO_KPH = 3.6;

function createCornerSignals(initial = 0): [CornerTuple<Accessor<number>>, CornerTuple<(v: number) => void>] {
  const s0 = createSignal(initial);
  const s1 = createSignal(initial);
  const s2 = createSignal(initial);
  const s3 = createSignal(initial);
  return [
    [s0[0], s1[0], s2[0], s3[0]],
    [s0[1], s1[1], s2[1], s3[1]],
  ];
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(sorted.length * p) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

const SOFTWARE_GPU_PATTERN = /swiftshader|llvmpipe|software|lavapipe|microsoft basic render|warp|cpu|subzero/i;

function evaluateWebGpuAdapterInfo(
  info: Record<string, unknown> | null,
  adapterFallback: boolean,
): { deferredNoHwGpu: boolean; gpuAdapterInfo: string | null } {
  const parts = info
    ? [info.vendor, info.architecture, info.device, info.description]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const infoStr = parts.length > 0 ? parts.join(' / ') : null;
  const vendor = typeof info?.vendor === 'string' ? info.vendor.trim().toLowerCase() : '';
  const isFallback = adapterFallback || info?.isFallbackAdapter === true || vendor === 'google';
  return {
    deferredNoHwGpu: isFallback || (infoStr !== null && SOFTWARE_GPU_PATTERN.test(infoStr)),
    gpuAdapterInfo: infoStr,
  };
}

async function detectSoftwareGpuFallback(
  engine: RendererEngine,
  backend: 'webgpu' | 'webgl2',
): Promise<{ deferredNoHwGpu: boolean; gpuAdapterInfo: string | null }> {
  try {
    if (backend === 'webgpu') {
      const internalBackend = (engine as unknown as {
        renderer?: { backend?: { adapter?: any; device?: { adapterInfo?: any } } };
      }).renderer?.backend;
      const internalAdapter = internalBackend?.adapter;
      const deviceAdapterInfo = internalBackend?.device?.adapterInfo;
      if (deviceAdapterInfo && typeof deviceAdapterInfo === 'object') {
        return evaluateWebGpuAdapterInfo(
          deviceAdapterInfo as Record<string, unknown>,
          internalAdapter?.isFallbackAdapter === true,
        );
      }
      const gpuNav = typeof navigator !== 'undefined'
        ? (navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<any> } }).gpu
        : undefined;
      const adapter = internalAdapter ?? (await gpuNav?.requestAdapter?.().catch(() => null));
      if (adapter) {
        let info: Record<string, unknown> | null = null;
        if (adapter.info && typeof adapter.info === 'object') {
          info = adapter.info as Record<string, unknown>;
        } else if (typeof adapter.requestAdapterInfo === 'function') {
          try {
            info = (await adapter.requestAdapterInfo()) as Record<string, unknown> | null;
          } catch {
            info = null;
          }
        }
        return evaluateWebGpuAdapterInfo(info, adapter.isFallbackAdapter === true);
      }
      return { deferredNoHwGpu: false, gpuAdapterInfo: null };
    }

    const canvas = engine.getCanvas();
    const gl = canvas?.getContext('webgl2');
    if (gl) {
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const unmasked = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '') : '';
      const standard = String(gl.getParameter(gl.RENDERER) ?? '');
      const rendererStr = unmasked || standard || null;
      return {
        deferredNoHwGpu: rendererStr !== null && SOFTWARE_GPU_PATTERN.test(rendererStr),
        gpuAdapterInfo: rendererStr,
      };
    }
  } catch {
    // Ignore probe errors.
  }
  return { deferredNoHwGpu: false, gpuAdapterInfo: null };
}

export function createWorkbenchStore(options: WorkbenchStoreOptions = {}) {
  const persisted = loadPersistedRigConfig(options.storage);
  const initialConfig = persisted.config;
  const initialWidth = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440;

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

  // Future R4-2 / R4-3 workbench slots (clean placeholders for TopBar).
  const [oscilloscopeOpen, setOscilloscopeOpen] = createSignal(false);
  const [oscilloscopeDetached, setOscilloscopeDetached] = createSignal(false);
  const [carpetPlotOpen, setCarpetPlotOpen] = createSignal(false);

  // Responsive layout signals (1280px mutually exclusive panels & <=980px mobile drawer).
  const [viewportWidth, setViewportWidth] = createSignal(initialWidth);
  const [activeLeftTab, setActiveLeftTab] = createSignal<LeftPanelTab>('setup');
  const [leftPanelOpen, setLeftPanelOpenRaw] = createSignal(initialWidth > MOBILE_DRAWER_MAX_WIDTH);
  const [rightPanelOpen, setRightPanelOpenRaw] = createSignal(initialWidth > EXCLUSIVE_PANEL_MAX_WIDTH);
  const [mobileDrawerOpen, setMobileDrawerOpen] = createSignal(false);
  const [mobileDrawerSide, setMobileDrawerSide] = createSignal<'left' | 'right'>('left');

  // Notifications & diagnostics.
  const [toastMessage, setToastMessage] = createSignal<string | null>(null);
  const [warnings, setWarnings] = createSignal<ConfigWarning[]>(persisted.warnings);
  const [migrationIssues] = createSignal<MigrationIssue[]>(persisted.issues);
  const [persistenceError, setPersistenceError] = createSignal<string | null>(
    persisted.memoryOnly ? 'localStorage 不可用，配置仅在当前会话内存中保留' : null,
  );

  // Hot 60 Hz zero-allocation flat telemetry signals.
  const [simTime, setSimTime] = createSignal(0);
  const [frameSeq, setFrameSeq] = createSignal(0);
  const [fps, setFps] = createSignal(60);
  const [solverFlags, setSolverFlags] = createSignal(64); // bit 6 finite=1
  const [speedKph, setSpeedKph] = createSignal(0);
  const [accelLongG, setAccelLongG] = createSignal(0);
  const [accelLatG, setAccelLatG] = createSignal(0);
  const [yawRateDeg, setYawRateDeg] = createSignal(0);
  const [heaveMm, setHeaveMm] = createSignal(0);
  const [pitchDeg, setPitchDeg] = createSignal(0);
  const [rollDeg, setRollDeg] = createSignal(0);
  const [rideHeightFrontMm, setRideHeightFrontMm] = createSignal(initialConfig.setup.rideHeightF);
  const [rideHeightRearMm, setRideHeightRearMm] = createSignal(initialConfig.setup.rideHeightR);
  const [downforceN, setDownforceN] = createSignal(0);
  const [dragN, setDragN] = createSignal(0);
  const [arbTwistFrontDeg, setArbTwistFrontDeg] = createSignal(0);
  const [arbTwistRearDeg, setArbTwistRearDeg] = createSignal(0);
  const [arbTorqueFrontNm, setArbTorqueFrontNm] = createSignal(0);
  const [arbTorqueRearNm, setArbTorqueRearNm] = createSignal(0);

  const [normalLoad, setNormalLoad] = createCornerSignals(0);
  const [springForce, setSpringForce] = createCornerSignals(0);
  const [damperForce, setDamperForce] = createCornerSignals(0);
  const [arbForce, setArbForce] = createCornerSignals(0);
  const [bumpForce, setBumpForce] = createCornerSignals(0);
  const [remGapMm, setRemGapMm] = createCornerSignals(0);
  const [torsionTwistDeg, setTorsionTwistDeg] = createCornerSignals(0);
  const [torsionTorqueNm, setTorsionTorqueNm] = createCornerSignals(0);
  const [damperLenM, setDamperLenM] = createCornerSignals(0);
  const [motionRatio, setMotionRatio] = createCornerSignals(0);
  const [wheelSpeedKph, setWheelSpeedKph] = createCornerSignals(0);
  const [tireFx, setTireFx] = createCornerSignals(0);
  const [tireFy, setTireFy] = createCornerSignals(0);
  const [tireFmax, setTireFmax] = createCornerSignals(0);
  const [tireUsage, setTireUsage] = createCornerSignals(0);
  const [tireStatusCode, setTireStatusCode] = createCornerSignals(0);
  const [brakeDiscTempC, setBrakeDiscTempC] = createCornerSignals(20);
  const [roadUMm, setRoadUMm] = createCornerSignals(0);

  const [solverState, setSolverState] = createSignal<'ok' | 'degraded' | 'failed'>('ok');
  const [isBottomed, setIsBottomed] = createSignal(false);
  const [isLifted, setIsLifted] = createSignal(false);
  const [isLocked, setIsLocked] = createSignal(false);
  const [contactBranch, setContactBranch] = createSignal<'HOLD' | 'SLIP' | 'TIRE'>('HOLD');
  const [isFiniteFlag, setIsFiniteFlag] = createSignal(true);
  const [isReplayFrame, setIsReplayFrame] = createSignal(false);

  // Floating 3D label screen coordinate signals (zero backdrop-filter).
  const labelDefs: ReadonlyArray<{ id: Label3DSignal['id']; title: string }> = [
    { id: 'cg', title: 'CG' },
    { id: 'cop', title: 'Aero CoP' },
    { id: 'FL', title: 'FL' },
    { id: 'FR', title: 'FR' },
    { id: 'RL', title: 'RL' },
    { id: 'RR', title: 'RR' },
  ];
  const labelSetters: Array<{
    setX: (v: number) => void;
    setY: (v: number) => void;
    setVisible: (v: boolean) => void;
  }> = [];
  const labels3D: readonly Label3DSignal[] = labelDefs.map((def) => {
    const [x, setX] = createSignal(0);
    const [y, setY] = createSignal(0);
    const [visible, setVisible] = createSignal(false);
    labelSetters.push({ setX, setY, setVisible });
    return { id: def.id, title: def.title, x, y, visible };
  });

  // Preallocated scratch buffers for zero-alloc rAF pump.
  const latestCore = new Float64Array(CORE_FRAME_BYTE_LENGTH / 8);
  const latestExtension = new Float64Array(FRAME_EXTENSION_BYTE_LENGTH / 8);
  let hasFrame = false;
  let latestFrameSeq = 0;
  let latestSimTime = 0;
  let lastSyncedFrameSeq = -1;
  const projScratch: ProjectedScreenPoint = { x: 0, y: 0, z: 0, visible: false };
  const vec3Scratch: [number, number, number] = [0, 0, 0];

  // Telemetry timing ring for R4-G06 diagnostics (no DOM allocations).
  const telemetrySamplesMs: number[] = [];
  const MAX_TELEMETRY_TIMING_SAMPLES = 600;
  const MAX_USER_TIMING_MEASURES = 400;
  let telemetryMeasureCount = 0;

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
  let labelsWereVisible = false;
  let mountGeneration = 0;
  let unlistenOscDetached: (() => Promise<void>) | null = null;
  let unlistenOscControl: (() => Promise<void>) | null = null;
  let ensureOscListenersPromise: Promise<void> | null = null;

  const isMobileLayout = () => viewportWidth() <= MOBILE_DRAWER_MAX_WIDTH;
  const isExclusivePanelLayout = () =>
    viewportWidth() <= EXCLUSIVE_PANEL_MAX_WIDTH && viewportWidth() > MOBILE_DRAWER_MAX_WIDTH;

  function showToast(message: string, durationMs = 2600): void {
    setToastMessage(message);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      setToastMessage(null);
      toastTimer = null;
    }, durationMs);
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

  function resetTelemetryTiming(): void {
    telemetrySamplesMs.length = 0;
    telemetryMeasureCount = 0;
    if (typeof performance !== 'undefined') {
      try {
        performance.clearMarks?.('fs01-ui-telemetry-start');
        performance.clearMarks?.('fs01-ui-telemetry-end');
        performance.clearMeasures?.('fs01-ui-telemetry');
      } catch {
        // Ignore clear errors in non-standard runtimes.
      }
    }
  }

  function getLatestFrameBuffers(): LatestFrameBuffersSnapshot | null {
    if (!hasFrame) return null;
    return {
      frameSeq: latestFrameSeq,
      simTime: latestSimTime,
      core: Array.from(latestCore),
      extension: Array.from(latestExtension),
    };
  }

  function syncBootGlobal(): void {
    if (typeof window !== 'undefined') {
      (window as unknown as Record<string, unknown>).__FS01_BOOT__ = { ...bootMilestones };
    }
  }

  function maybeFireShellReady(): void {
    if (bootMilestones.shellReadyMs !== null || !shellMounted || !workerReady) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    bootMilestones.shellReadyMs = now;
    setShellReady(true);
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark('fs01-shell-ready');
    }
    syncBootGlobal();
    resolveShellReady();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('fs01-shell-ready', { detail: { ...bootMilestones } }));
    }
    if (isTauriDesktop() && !isDetachedOscilloscopeWindow()) {
      void reportDesktopMilestone({
        milestone: 'fs01-shell-ready',
        webElapsedMs: now,
        transport: bootMilestones.transport,
        backend: bootMilestones.backend,
        deferredNoHwGpu: bootMilestones.deferredNoHwGpu,
        gpuAdapterInfo: bootMilestones.gpuAdapterInfo,
      });
    }
  }

  function maybeFireAppReady(): void {
    if (bootMilestones.appReadyMs !== null || !workerReady) return;
    const now = typeof performance !== 'undefined' ? performance.now() : 0;
    bootMilestones.appReadyMs = now;
    setAppReady(true);
    if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
      performance.mark('fs01-app-ready');
    }
    syncBootGlobal();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('fs01-app-ready', { detail: { ...bootMilestones } }));
    }
    if (isTauriDesktop() && !isDetachedOscilloscopeWindow()) {
      void reportDesktopMilestone({
        milestone: 'fs01-app-ready',
        webElapsedMs: now,
        transport: bootMilestones.transport,
        backend: bootMilestones.backend,
        deferredNoHwGpu: bootMilestones.deferredNoHwGpu,
        gpuAdapterInfo: bootMilestones.gpuAdapterInfo,
      });
    }
  }

  // Zero-allocation pure main-thread telemetry signal sync (R4-G06).
  function syncTelemetryFromBuffers(
    core: Float64Array,
    extension: Float64Array,
    seq: number,
    t: number,
  ): void {
    const hasPerf = typeof performance !== 'undefined' && typeof performance.now === 'function';
    const recordUserTiming =
      hasPerf
      && typeof performance.mark === 'function'
      && typeof performance.measure === 'function'
      && telemetryMeasureCount < MAX_USER_TIMING_MEASURES;
    const t0 = hasPerf ? performance.now() : 0;
    if (recordUserTiming) performance.mark('fs01-ui-telemetry-start');

    const flags = (core[CORE_FRAME_OFFSETS.solver_flags]! | 0) >>> 0;
    const solverCode = flags & 3;
    const branchCode = (flags >>> 7) & 3;
    const vx = core[CORE_FRAME_OFFSETS.vel_road]!;
    const vz = core[CORE_FRAME_OFFSETS.vel_road + 2]!;
    const spdKph = Math.hypot(vx, vz) * MPS_TO_KPH;
    const wheelR = spec().wheelRadius;

    let anyLocked = false;
    let anyLifted = (flags & 8) !== 0;

    batch(() => {
      setFrameSeq(seq);
      setSimTime(t);
      setSolverFlags(flags);
      setSpeedKph(spdKph);
      setAccelLongG(core[CORE_FRAME_OFFSETS.accel_g]!);
      setAccelLatG(core[CORE_FRAME_OFFSETS.accel_g + 1]!);
      setYawRateDeg(core[CORE_FRAME_OFFSETS.omega_body + 1]! * RAD_TO_DEG);
      setHeaveMm(core[CORE_FRAME_OFFSETS.body_pos + 1]! * 1000);
      setPitchDeg(extension[FRAME_EXTENSION_OFFSETS.euler_deg + 1]!);
      setRollDeg(extension[FRAME_EXTENSION_OFFSETS.euler_deg]!);
      setRideHeightFrontMm(core[CORE_FRAME_OFFSETS.ride_height_mm]!);
      setRideHeightRearMm(core[CORE_FRAME_OFFSETS.ride_height_mm + 1]!);
      setDownforceN(core[CORE_FRAME_OFFSETS.aero_downforce_n]!);
      setDragN(core[CORE_FRAME_OFFSETS.aero_drag_n]!);
      setArbTwistFrontDeg(core[CORE_FRAME_OFFSETS.arb_twist_deg]!);
      setArbTwistRearDeg(core[CORE_FRAME_OFFSETS.arb_twist_deg + 1]!);
      setArbTorqueFrontNm(core[CORE_FRAME_OFFSETS.arb_torque_nm]!);
      setArbTorqueRearNm(core[CORE_FRAME_OFFSETS.arb_torque_nm + 1]!);

      for (let c = 0; c < 4; c += 1) {
        const status = core[CORE_FRAME_OFFSETS.tire_status_code + c]!;
        if (status === 2) anyLocked = true;
        if (status === 1) anyLifted = true;
        setNormalLoad[c]!(core[CORE_FRAME_OFFSETS.normal_load + c]!);
        setSpringForce[c]!(core[CORE_FRAME_OFFSETS.spring_f + c]!);
        setDamperForce[c]!(core[CORE_FRAME_OFFSETS.damp_f + c]!);
        setArbForce[c]!(core[CORE_FRAME_OFFSETS.arb_f + c]!);
        setBumpForce[c]!(core[CORE_FRAME_OFFSETS.bump_f + c]!);
        setRemGapMm[c]!(core[CORE_FRAME_OFFSETS.rem_gap_mm + c]!);
        setTorsionTwistDeg[c]!(core[CORE_FRAME_OFFSETS.torsion_twist_deg + c]!);
        setTorsionTorqueNm[c]!(core[CORE_FRAME_OFFSETS.torsion_torque_nm + c]!);
        setDamperLenM[c]!(core[CORE_FRAME_OFFSETS.damper_len_m + c]!);
        setMotionRatio[c]!(core[CORE_FRAME_OFFSETS.motion_ratio + c]!);
        setWheelSpeedKph[c]!(Math.abs(core[CORE_FRAME_OFFSETS.wheel_omega + c]!) * wheelR * MPS_TO_KPH);
        setTireFx[c]!(core[CORE_FRAME_OFFSETS.tire_fx + c]!);
        setTireFy[c]!(core[CORE_FRAME_OFFSETS.tire_fy + c]!);
        setTireFmax[c]!(core[CORE_FRAME_OFFSETS.tire_fmax + c]!);
        setTireUsage[c]!(core[CORE_FRAME_OFFSETS.tire_usage + c]!);
        setTireStatusCode[c]!(status);
        setBrakeDiscTempC[c]!(core[CORE_FRAME_OFFSETS.brake_disc_temp_c + c]!);
        setRoadUMm[c]!(extension[FRAME_EXTENSION_OFFSETS.road_u_mm + c]!);
      }

      setSolverState(solverCode === 2 ? 'failed' : solverCode === 1 ? 'degraded' : 'ok');
      setIsBottomed((flags & 4) !== 0);
      setIsLifted(anyLifted);
      setIsLocked(anyLocked);
      setContactBranch(branchCode === 2 ? 'TIRE' : branchCode === 1 ? 'SLIP' : 'HOLD');
      setIsFiniteFlag((flags & 64) !== 0);
      setIsReplayFrame((flags & 512) !== 0);
    });

    if (hasPerf) {
      const dtMs = performance.now() - t0;
      if (recordUserTiming) {
        performance.mark('fs01-ui-telemetry-end');
        try {
          performance.measure('fs01-ui-telemetry', 'fs01-ui-telemetry-start', 'fs01-ui-telemetry-end');
          telemetryMeasureCount += 1;
        } catch {
          // Ignore if marks were cleared externally.
        } finally {
          performance.clearMarks?.('fs01-ui-telemetry-start');
          performance.clearMarks?.('fs01-ui-telemetry-end');
        }
      }
      if (telemetrySamplesMs.length >= MAX_TELEMETRY_TIMING_SAMPLES) {
        telemetrySamplesMs.shift();
      }
      telemetrySamplesMs.push(dtMs);
    }
  }

  function updateLabels3D(): void {
    if (!view().showLabels || !renderer || !viewportEl || !hasFrame) {
      if (labelsWereVisible) {
        labelsWereVisible = false;
        batch(() => {
          for (const setter of labelSetters) setter.setVisible(false);
        });
      }
      return;
    }
    labelsWereVisible = true;
    const cgOff = FRAME_EXTENSION_OFFSETS.cg_world;
    const copOff = FRAME_EXTENSION_OFFSETS.aero_cop_road;
    const contactOff = CORE_FRAME_OFFSETS.contact_road;

    batch(() => {
      // Contract §5: cg_world[0..2] is road-frame CG position, matching aero_cop_road & contact_road.
      vec3Scratch[0] = latestExtension[cgOff]!;
      vec3Scratch[1] = latestExtension[cgOff + 1]!;
      vec3Scratch[2] = latestExtension[cgOff + 2]!;
      renderer!.projectRoadToScreen(vec3Scratch, projScratch);
      labelSetters[0]!.setX(projScratch.x);
      labelSetters[0]!.setY(projScratch.y);
      labelSetters[0]!.setVisible(projScratch.visible);

      vec3Scratch[0] = latestExtension[copOff]!;
      vec3Scratch[1] = latestExtension[copOff + 1]! + 0.35;
      vec3Scratch[2] = latestExtension[copOff + 2]!;
      renderer!.projectRoadToScreen(vec3Scratch, projScratch);
      labelSetters[1]!.setX(projScratch.x);
      labelSetters[1]!.setY(projScratch.y);
      labelSetters[1]!.setVisible(projScratch.visible);

      for (let c = 0; c < 4; c += 1) {
        const base = contactOff + c * 3;
        vec3Scratch[0] = latestCore[base]!;
        vec3Scratch[1] = latestCore[base + 1]! + 0.22;
        vec3Scratch[2] = latestCore[base + 2]!;
        renderer!.projectRoadToScreen(vec3Scratch, projScratch);
        labelSetters[2 + c]!.setX(projScratch.x);
        labelSetters[2 + c]!.setY(projScratch.y);
        labelSetters[2 + c]!.setVisible(projScratch.visible);
      }
    });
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
        latestSimTime = frame.simTime;
        hasFrame = true;
      } finally {
        frame.release();
      }
    }
    if (hasFrame && (forceSync || latestFrameSeq !== lastSyncedFrameSeq)) {
      lastSyncedFrameSeq = latestFrameSeq;
      syncTelemetryFromBuffers(latestCore, latestExtension, latestFrameSeq, latestSimTime);
      return true;
    }
    return false;
  }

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
    options.sweepOptions,
  );

  function stepRenderLoop(nowMs: number): void {
    if (disposed) return;
    rafId = requestAnimationFrame(stepRenderLoop);

    const dtS = lastRafMs > 0 ? Math.min(0.1, Math.max(0.001, (nowMs - lastRafMs) / 1000)) : 1 / 60;
    lastRafMs = nowMs;

    fpsAccumMs += dtS * 1000;
    fpsFrameCount += 1;
    if (fpsAccumMs >= 500) {
      setFps(Math.round((fpsFrameCount * 1000) / fpsAccumMs));
      fpsAccumMs = 0;
      fpsFrameCount = 0;
    }

    pullLatestFrame(false);
    oscilloscope.drainFromBackend();
    if (oscilloscopeOpen() && !oscilloscopeDetached()) {
      oscilloscope.renderFrame();
    }

    if (renderer && !renderInFlight && !exportInFlight && hasFrame) {
      renderInFlight = true;
      const cfg = getFullConfig();
      const framePayload = {
        frameSeq: latestFrameSeq,
        simTime: latestSimTime,
        core: latestCore,
        extension: latestExtension,
      };
      const promise = renderer.renderFrame(framePayload, dtS, cfg).then(
        (stats) => {
          lastRenderStats = stats;
          updateLabels3D();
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

  function bindViewportInteractions(container: HTMLElement): () => void {
    let dragging = false;
    let panMode = false;
    let activePointerId: number | null = null;
    let lastX = 0;
    let lastY = 0;

    const getCanvas = (): HTMLElement | null =>
      typeof container.querySelector === 'function'
        ? (container.querySelector('canvas') as HTMLElement | null)
        : null;

    const setCursorClasses = (isDragging: boolean, isPanning: boolean) => {
      const canvas = getCanvas();
      if (!canvas) return;
      canvas.classList.toggle('is-dragging', isDragging && !isPanning);
      canvas.classList.toggle('is-panning', isDragging && isPanning);
    };

    const endDrag = (pointerId?: number) => {
      if (!dragging) return;
      dragging = false;
      panMode = false;
      const releaseId = pointerId ?? activePointerId;
      activePointerId = null;
      renderer?.cameraController?.setDragging(false);
      setCursorClasses(false, false);
      if (releaseId !== null) {
        try {
          container.releasePointerCapture(releaseId);
        } catch {
          // Ignore if not captured.
        }
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
      // Release focus from non-text buttons/sliders so dragging the 3D viewport
      // never traps Space / R / 1-5 hotkeys.
      if (typeof document !== 'undefined') {
        const active = document.activeElement as HTMLElement | null;
        if (active && active !== container && active !== document.body && typeof active.blur === 'function') {
          const tag = active.tagName ? active.tagName.toLowerCase() : '';
          const inputType = tag === 'input' ? ((active as HTMLInputElement).type || '').toLowerCase() : '';
          const isTextInput =
            tag === 'textarea' ||
            tag === 'select' ||
            Boolean(active.isContentEditable) ||
            (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'range'].includes(inputType));
          if (!isTextInput) {
            active.blur();
          }
        }
      }
      dragging = true;
      panMode = e.button === 1 || e.button === 2 || e.shiftKey;
      activePointerId = e.pointerId;
      lastX = e.clientX;
      lastY = e.clientY;
      renderer?.cameraController?.setDragging(true);
      setCursorClasses(true, panMode);
      e.preventDefault();
      try {
        container.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events in tests may not have an active pointerId.
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging || !renderer?.cameraController) return;
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      if (!dx && !dy) return;
      if (panMode) {
        renderer.cameraController.panBy(dx, dy);
      } else {
        // Scene follows the pointer (matches legacy v0.8.0 & OrbitControls):
        // drag right (+dx) swings the car right (+dTheta); drag down (+dy) tips top toward viewer (-dPhi).
        const height = Math.max(320, container.clientHeight || 1);
        renderer.cameraController.orbitBy(
          dx * ((Math.PI * 2 * 0.65) / height),
          -dy * ((Math.PI * 0.9) / height),
        );
      }
      e.preventDefault();
    };

    const onPointerUp = (e: PointerEvent) => {
      if (activePointerId !== null && e.pointerId !== activePointerId) return;
      endDrag(e.pointerId);
    };

    const onMouseDown = (e: MouseEvent) => {
      // Prevent Chromium/WebView2 native middle-click autoscroll activation.
      if (e.button === 1) {
        e.preventDefault();
      }
    };

    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 1) {
        e.preventDefault();
      }
    };

    const onWindowBlur = () => {
      endDrag();
    };

    const onWheel = (e: WheelEvent) => {
      if (!renderer?.cameraController) return;
      e.preventDefault();
      const rect = container.getBoundingClientRect();
      const scale = e.deltaY > 0 ? 1.09 : 1 / 1.09;
      renderer.cameraController.zoomAt(e.clientX - rect.left, e.clientY - rect.top, scale);
    };

    const onContextMenu = (e: MouseEvent) => e.preventDefault();

    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    container.addEventListener('pointerup', onPointerUp);
    container.addEventListener('pointercancel', onPointerUp);
    container.addEventListener('mousedown', onMouseDown);
    container.addEventListener('auxclick', onAuxClick);
    container.addEventListener('wheel', onWheel, { passive: false });
    container.addEventListener('contextmenu', onContextMenu);
    if (typeof window !== 'undefined') {
      window.addEventListener('blur', onWindowBlur);
    }

    return () => {
      endDrag();
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerUp);
      container.removeEventListener('mousedown', onMouseDown);
      container.removeEventListener('auxclick', onAuxClick);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('contextmenu', onContextMenu);
      if (typeof window !== 'undefined') {
        window.removeEventListener('blur', onWindowBlur);
      }
    };
  }

  function unmountViewport(container?: HTMLElement): void {
    if (container && viewportEl && viewportEl !== container) return;
    mountGeneration += 1;
    cleanupPointerListeners?.();
    cleanupPointerListeners = null;
    viewportResizeObserver?.disconnect();
    viewportResizeObserver = null;
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }
    if (!container || viewportEl === container) {
      viewportEl = null;
    }
  }

  async function mountViewport(container: HTMLElement): Promise<void> {
    const myGen = ++mountGeneration;
    // Release any previously mounted renderer/listeners before mounting a new viewport host.
    cleanupPointerListeners?.();
    cleanupPointerListeners = null;
    viewportResizeObserver?.disconnect();
    viewportResizeObserver = null;
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }

    viewportEl = container;
    cleanupPointerListeners = bindViewportInteractions(container);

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

  function updateViewportWidth(width: number): void {
    setViewportWidth(width);
    if (width <= MOBILE_DRAWER_MAX_WIDTH) {
      setLeftPanelOpenRaw(false);
      setRightPanelOpenRaw(false);
    } else if (width <= EXCLUSIVE_PANEL_MAX_WIDTH) {
      setMobileDrawerOpen(false);
      if (leftPanelOpen() && rightPanelOpen()) {
        setRightPanelOpenRaw(false);
      }
    } else {
      setMobileDrawerOpen(false);
    }
  }

  // Responsive panel toggles obeying 1280px mutual exclusion & <=980px mobile drawer.
  function setLeftPanelOpen(open: boolean): void {
    if (isMobileLayout()) {
      setMobileDrawerSide('left');
      setMobileDrawerOpen(open);
      return;
    }
    if (open && isExclusivePanelLayout()) {
      setRightPanelOpenRaw(false);
    }
    setLeftPanelOpenRaw(open);
  }

  function setRightPanelOpen(open: boolean): void {
    if (isMobileLayout()) {
      setMobileDrawerSide('right');
      setMobileDrawerOpen(open);
      return;
    }
    if (open && isExclusivePanelLayout()) {
      setLeftPanelOpenRaw(false);
    }
    setRightPanelOpenRaw(open);
  }

  function toggleLeftPanel(): void {
    if (isMobileLayout()) {
      if (mobileDrawerOpen() && mobileDrawerSide() === 'left') {
        setMobileDrawerOpen(false);
      } else {
        setMobileDrawerSide('left');
        setMobileDrawerOpen(true);
      }
      return;
    }
    setLeftPanelOpen(!leftPanelOpen());
  }

  function toggleRightPanel(): void {
    if (isMobileLayout()) {
      if (mobileDrawerOpen() && mobileDrawerSide() === 'right') {
        setMobileDrawerOpen(false);
      } else {
        setMobileDrawerSide('right');
        setMobileDrawerOpen(true);
      }
      return;
    }
    setRightPanelOpen(!rightPanelOpen());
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
    let configPatch: { setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> } = {};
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
        const resolved = await renderer.setRenderBackend(defaults.view.renderBackend);
        setActiveBackend(resolved);
        bootMilestones.backend = resolved;
        const gpuProbe = await detectSoftwareGpuFallback(renderer, resolved);
        bootMilestones.deferredNoHwGpu = gpuProbe.deferredNoHwGpu;
        bootMilestones.gpuAdapterInfo = gpuProbe.gpuAdapterInfo;
        syncBootGlobal();
      }
    }
    if (!defaults.view.showLabels && labelsWereVisible) {
      labelsWereVisible = false;
      batch(() => {
        for (const setter of labelSetters) setter.setVisible(false);
      });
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
    if (patch.showLabels === false && labelsWereVisible) {
      labelsWereVisible = false;
      batch(() => {
        for (const setter of labelSetters) setter.setVisible(false);
      });
    }
  }

  function setQualityPreset(preset: QualityPreset): void {
    updateView({ qualityPreset: preset });
  }

  async function setRenderBackend(backend: RenderBackend): Promise<void> {
    updateView({ renderBackend: backend });
    if (renderer) {
      const resolved = await renderer.setRenderBackend(backend);
      setActiveBackend(resolved);
      bootMilestones.backend = resolved;
      const gpuProbe = await detectSoftwareGpuFallback(renderer, resolved);
      bootMilestones.deferredNoHwGpu = gpuProbe.deferredNoHwGpu;
      bootMilestones.gpuAdapterInfo = gpuProbe.gpuAdapterInfo;
      syncBootGlobal();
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
        const resolved = await renderer.setRenderBackend(importedBackend);
        setActiveBackend(resolved);
        bootMilestones.backend = resolved;
        const gpuProbe = await detectSoftwareGpuFallback(renderer, resolved);
        bootMilestones.deferredNoHwGpu = gpuProbe.deferredNoHwGpu;
        bootMilestones.gpuAdapterInfo = gpuProbe.gpuAdapterInfo;
        syncBootGlobal();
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
      const result = await exportEngineeringPoster({
        source: captured,
        sourceWidth: captured.width,
        sourceHeight: captured.height,
        config: getFullConfig(),
        staticFeatures: staticFeatures(),
        telemetry: {
          simTime: simTime(),
          speedKph: speedKph(),
          rideHeightFrontMm: rideHeightFrontMm(),
          rideHeightRearMm: rideHeightRearMm(),
          downforceN: downforceN(),
          dragN: dragN(),
          normalLoads: [normalLoad[0](), normalLoad[1](), normalLoad[2](), normalLoad[3]()],
          accelLongG: accelLongG(),
          accelLatG: accelLatG(),
        },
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

  function getTelemetryTimingSummary(): TelemetryTimingSummary {
    return {
      count: telemetrySamplesMs.length,
      medianMs: percentile(telemetrySamplesMs, 0.5),
      p95Ms: percentile(telemetrySamplesMs, 0.95),
      p99Ms: percentile(telemetrySamplesMs, 0.99),
      maxMs: telemetrySamplesMs.length > 0 ? Math.max(...telemetrySamplesMs) : 0,
    };
  }

  async function dispose(): Promise<void> {
    if (disposed) return;
    disposed = true;
    stopLoop();
    if (toastTimer) clearTimeout(toastTimer);
    cleanupPointerListeners?.();
    cleanupPointerListeners = null;
    viewportResizeObserver?.disconnect();
    viewportResizeObserver = null;
    renderer?.dispose();
    renderer = null;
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

  const telemetry: WorkbenchTelemetrySignals = {
    simTime, frameSeq, fps, solverFlags, speedKph, accelLongG, accelLatG, yawRateDeg,
    heaveMm, pitchDeg, rollDeg, rideHeightFrontMm, rideHeightRearMm, downforceN, dragN,
    arbTwistFrontDeg, arbTwistRearDeg, arbTorqueFrontNm, arbTorqueRearNm,
    normalLoad, springForce, damperForce, arbForce, bumpForce, remGapMm,
    torsionTwistDeg, torsionTorqueNm, damperLenM, motionRatio, wheelSpeedKph,
    tireFx, tireFy, tireFmax, tireUsage, tireStatusCode, brakeDiscTempC, roadUMm,
    solverState, isBottomed, isLifted, isLocked, contactBranch, isFinite: isFiniteFlag,
    isReplayFrame,
  };

  const store = {
    // Layer state accessors
    spec, setup, condition, input, view,
    // Defaults & catalog references
    defaults: RIG_DEFAULTS,
    playbackRates: PLAYBACK_RATES,
    // Backend metadata
    revisions, physicsConfigHash, experimentConfigHash, staticFeatures,
    shellReady, appReady, bootError, activeBackend, transportMode,
    // Playback & replay
    running, playbackRate, replaySession,
    isFrozen: () => !running() || replaySession() !== null,
    // Camera
    cameraPreset, cameraMode, cameraProjection,
    // Temp preset restore banner
    tempPreset,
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
    viewportWidth, activeLeftTab, setActiveLeftTab,
    leftPanelOpen, setLeftPanelOpen, toggleLeftPanel,
    rightPanelOpen, setRightPanelOpen, toggleRightPanel,
    mobileDrawerOpen, setMobileDrawerOpen, mobileDrawerSide, setMobileDrawerSide,
    isMobileLayout, isExclusivePanelLayout, updateViewportWidth,
    // Notifications & diagnostics
    toastMessage, showToast, warnings, migrationIssues, persistenceError,
    // Hot 60 Hz signals & 3D floating labels
    telemetry,
    labels3D,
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
    syncTelemetryFromBuffers,
    resetTelemetryTiming,
    getLatestFrameBuffers,
    captureSnapshot: () => (client && client.isReady ? client.captureSnapshot() : Promise.resolve(null)),
    getFullConfig,
    getBootMilestones: () => ({ ...bootMilestones }),
    getTelemetryTimingSummary,
    getRendererStats: () => lastRenderStats,
  };

  if (options.autoStart && typeof window !== 'undefined') {
    void bootWorker().catch(() => {
      // Error state is already recorded on bootError inside bootWorker().
    });
  }

  return store;
}

export type WorkbenchStore = ReturnType<typeof createWorkbenchStore>;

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
