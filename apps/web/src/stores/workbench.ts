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
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!;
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

  // Boot milestone tracking (R4-G02).
  const bootMilestones: BootMilestones = {
    shellReadyMs: null,
    appReadyMs: null,
    transport: null,
    backend: null,
    deferredNoHwGpu: false,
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
  let lastInputEventSeq = 0;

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
  }

  // Zero-allocation pure main-thread telemetry signal sync (R4-G06).
  function syncTelemetryFromBuffers(
    core: Float64Array,
    extension: Float64Array,
    seq: number,
    t: number,
  ): void {
    const hasPerf = typeof performance !== 'undefined' && typeof performance.mark === 'function';
    const t0 = hasPerf ? performance.now() : 0;
    if (hasPerf) performance.mark('fs01-ui-telemetry-start');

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
      setHeaveMm((core[CORE_FRAME_OFFSETS.body_pos + 1]! - 0.30) * 1000);
      setPitchDeg(extension[FRAME_EXTENSION_OFFSETS.euler_deg + 2]!);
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
      performance.mark('fs01-ui-telemetry-end');
      const dtMs = performance.now() - t0;
      try {
        performance.measure('fs01-ui-telemetry', 'fs01-ui-telemetry-start', 'fs01-ui-telemetry-end');
      } catch {
        // Ignore if marks were cleared externally.
      }
      if (telemetrySamplesMs.length >= MAX_TELEMETRY_TIMING_SAMPLES) {
        telemetrySamplesMs.shift();
      }
      telemetrySamplesMs.push(dtMs);
    }
  }

  function updateLabels3D(): void {
    if (!view().showLabels || !renderer || !viewportEl || !hasFrame) {
      batch(() => {
        for (const setter of labelSetters) setter.setVisible(false);
      });
      return;
    }
    const cgOff = FRAME_EXTENSION_OFFSETS.cg_world;
    const copOff = FRAME_EXTENSION_OFFSETS.aero_cop_road;
    const contactOff = CORE_FRAME_OFFSETS.contact_road;

    batch(() => {
      vec3Scratch[0] = latestExtension[cgOff]!;
      vec3Scratch[1] = latestExtension[cgOff + 1]!;
      vec3Scratch[2] = latestExtension[cgOff + 2]!;
      renderer!.projectWorldToScreen(vec3Scratch, projScratch);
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
    if (hasFrame && (forceSync || latestFrameSeq !== lastSyncedFrameSeq || !running())) {
      lastSyncedFrameSeq = latestFrameSeq;
      syncTelemetryFromBuffers(latestCore, latestExtension, latestFrameSeq, latestSimTime);
      return true;
    }
    return false;
  }

  const oscilloscope: ReplayOscilloscopeController = createReplayOscilloscopeController({
    getClient: () => client,
    getUnits: () => view().units,
    getSetupLabel: () => `${spec().chassisPreset.toUpperCase()} · ${setup().tireCompound} · RH ${setup().rideHeightF}/${setup().rideHeightR}`,
    getReplaySession: () => replaySession(),
    setReplaySession,
    setRunning,
    pullLatestFrame,
    showToast,
  });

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
      onSweepApplied: (update) => {
        lastInputEventSeq = update.inputEventSeq;
        batch(() => {
          setSetup((prev) => ({ ...prev, ...update.setupPatch }));
          setInput({ ...update.input });
          setRevisions({ ...update.revisions });
          setPhysicsConfigHash(update.physicsConfigHash);
          setExperimentConfigHash(update.experimentConfigHash);
          setTempPreset(null);
        });
        persistRigLayers(getFullConfig(), ['setup'], options.storage);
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
    if (oscilloscopeOpen()) {
      oscilloscope.renderFrame();
    }

    if (renderer && !renderInFlight && hasFrame) {
      renderInFlight = true;
      const cfg = getFullConfig();
      const framePayload = {
        frameSeq: latestFrameSeq,
        simTime: latestSimTime,
        core: latestCore,
        extension: latestExtension,
      };
      void renderer.renderFrame(framePayload, dtS, cfg).then(
        (stats) => {
          renderInFlight = false;
          lastRenderStats = stats;
          updateLabels3D();
          maybeFireAppReady();
        },
        () => {
          renderInFlight = false;
        },
      );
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
  function enqueueConfigure(
    patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> },
    persistGroups: readonly PersistenceGroup[],
  ): Promise<void> {
    const task = configQueue.then(async () => {
      if (patch.spec) setSpec((prev) => ({ ...prev, ...patch.spec }));
      if (patch.setup) setSetup((prev) => ({ ...prev, ...patch.setup }));
      if (patch.condition) setCondition((prev) => ({ ...prev, ...patch.condition }));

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
            if (ack.warnings.length > 0) setWarnings(ack.warnings);
          });
          renderer?.applyConfig(getFullConfig());
          sweep.notifyLiveConfigChanged();
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          showToast(`配置更新失败：${msg}`);
          throw error;
        }
      }
      if (persistGroups.length > 0) {
        persistRigLayers(getFullConfig(), persistGroups, options.storage);
      }
    });
    configQueue = task.catch(() => undefined);
    return task;
  }

  async function bootWorker(): Promise<BackendReady> {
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
      if (ready.warnings.length > 0) setWarnings(ready.warnings);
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
  }

  function bindViewportInteractions(container: HTMLElement): () => void {
    let dragging = false;
    let panMode = false;
    let lastX = 0;
    let lastY = 0;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.button !== 2) return;
      dragging = true;
      panMode = e.button === 2 || e.shiftKey;
      lastX = e.clientX;
      lastY = e.clientY;
      renderer?.cameraController?.setDragging(true);
      try {
        container.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events in tests may not have an active pointerId.
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!dragging || !renderer?.cameraController) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX;
      lastY = e.clientY;
      if (panMode) {
        renderer.cameraController.panBy(dx, dy);
      } else {
        renderer.cameraController.orbitBy(-dx * 0.0065, -dy * 0.0055);
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      renderer?.cameraController?.setDragging(false);
      try {
        container.releasePointerCapture(e.pointerId);
      } catch {
        // Ignore if not captured.
      }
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
    container.addEventListener('wheel', onWheel, { passive: false });
    container.addEventListener('contextmenu', onContextMenu);

    return () => {
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerUp);
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('contextmenu', onContextMenu);
    };
  }

  async function mountViewport(container: HTMLElement): Promise<void> {
    viewportEl = container;
    cleanupPointerListeners?.();
    cleanupPointerListeners = bindViewportInteractions(container);

    if (typeof ResizeObserver !== 'undefined') {
      viewportResizeObserver?.disconnect();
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
      if (disposed) return;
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
      });
      if (disposed) {
        engine.dispose();
        return;
      }
      renderer = engine;
      const backend = engine.getActiveBackend();
      setActiveBackend(backend);
      bootMilestones.backend = backend;

      // Detect software WebGL/WebGPU fallback (e.g. SwiftShader) for R4-G02 reporting.
      try {
        const canvas = engine.getCanvas();
        const gl = canvas?.getContext('webgl2');
        const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
        const rendererStr = dbg ? String(gl?.getParameter(dbg.UNMASKED_RENDERER_WEBGL) ?? '') : '';
        if (/swiftshader|llvmpipe|software/i.test(rendererStr)) {
          bootMilestones.deferredNoHwGpu = true;
        }
      } catch {
        // Ignore probe errors.
      }
      syncBootGlobal();
      engine.applyConfig(getFullConfig());
      engine.cameraController?.setMode(cameraMode(), { immediate: true });
      const preset = cameraPreset();
      if (preset) engine.cameraController?.setPreset(preset, { immediate: true });
      startLoop();
    } catch (error) {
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
      await client.control('play');
      setRunning(true);
    }
  }

  async function pause(): Promise<void> {
    if (!client || !client.isReady) return;
    if (!running()) return;
    await client.control('pause');
    setRunning(false);
  }

  async function play(): Promise<void> {
    if (replaySession()) {
      await closeReplay();
    }
    if (!client || !client.isReady) return;
    await client.control('play');
    setRunning(true);
  }

  async function resetSimulation(): Promise<void> {
    if (replaySession()) {
      await closeReplay();
    }
    if (!client || !client.isReady) return;
    await client.control('reset');
    renderer?.getFx()?.reset();
    pullLatestFrame(true);
    oscilloscope.drainFromBackend();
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
    persistRigLayers(getFullConfig(), ['view'], options.storage);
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
    // If user edits setup manually while tempPreset is active, keep persisting user's explicit edit.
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
    const setupOverride = MANEUVER_SETUP_PRESETS[kind];
    let configPatch: { setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> } = {};
    if (setupOverride) {
      if (!tempPreset()) {
        const current = setup();
        const saved: Partial<SetupV3> = {};
        for (const key of Object.keys(setupOverride) as Array<keyof SetupV3>) {
          (saved as Record<string, unknown>)[key] = current[key];
        }
        setTempPreset({ kind, label: meta.label, savedSetup: saved });
      }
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
    const defaults = createDefaultRigConfig();
    setTempPreset(null);
    await enqueueConfigure({
      spec: defaults.spec,
      setup: defaults.setup,
      condition: defaults.condition,
    }, ['setup', 'condition']);
    setView({ ...defaults.view });
    setPlaybackRateSignal(defaults.view.playbackRate);
    persistRigLayers(getFullConfig(), ['view'], options.storage);
    renderer?.applyView(defaults.view);
    if (client && client.isReady) {
      await client.setPlaybackRate(defaults.view.playbackRate);
      await client.control('reset');
    }
    showToast('已恢复全部默认参数');
  }

  // View & 3D FX controls.
  function updateView(patch: Partial<ViewV3>): void {
    const next: ViewV3 = { ...view(), ...patch };
    setView(next);
    persistRigLayers(getFullConfig(), ['view'], options.storage);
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
      syncBootGlobal();
      showToast(`渲染后端：${resolved.toUpperCase()}`);
    }
  }

  // Camera controls.
  function selectCameraPreset(preset: CameraPresetName): void {
    setCameraPresetSignal(preset);
    setCameraModeSignal('preset');
    setView((prev) => ({ ...prev, cameraMode: 'preset' }));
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
    if (triggerDownload && typeof Blob !== 'undefined' && typeof URL !== 'undefined' && typeof document !== 'undefined') {
      const blob = new Blob([text], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = `fs01-setup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }
    showToast('已导出 JSON 调校单');
    return text;
  }

  async function importSetupJson(jsonText: string): Promise<void> {
    const imported = importSetupSheetJson(jsonText);
    setTempPreset(null);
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
      const { playbackRate: importedRate, ...restView } = imported.view;
      updateView(restView);
      await setPlaybackRate(importedRate);
    }
    if (imported.warnings.length > 0) setWarnings(imported.warnings);
    showToast('已导入 JSON 调校单');
  }

  // On-demand engineering poster PNG export (R4-G08).
  async function exportScreenshot(triggerDownload = true): Promise<PosterExportResult> {
    if (!renderer) {
      throw new Error('3D 渲染器尚未就绪');
    }
    const captured = await renderer.captureFrameCanvas();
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
    // Release temporary captured canvas backing store immediately.
    captured.width = 0;
    captured.height = 0;
    showToast(`已导出工程海报：${result.fileName}`);
    return result;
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
    toastMessage, showToast, warnings, migrationIssues,
    // Hot 60 Hz signals & 3D floating labels
    telemetry,
    labels3D,
    // Lifecycle & boot
    bootWorker,
    mountViewport,
    markShellMounted,
    dispose,
    // Controls & mutators
    togglePlayPause, play, pause, resetSimulation, setPlaybackRate, stepFrame, closeReplay,
    updateSpec, applyChassisPreset, updateSetup, updateCondition, updateInput,
    triggerExcitationPreset, stopExcitation, restoreTempPreset, resetAllDefaults,
    updateView, setQualityPreset, setRenderBackend,
    selectCameraPreset, selectCameraMode, toggleXray,
    runSelfTests, closeSelfTestModal,
    exportSetupJson, importSetupJson, exportScreenshot,
    // Verification / diagnostics helpers
    syncTelemetryFromBuffers,
    captureSnapshot: () => (client && client.isReady ? client.captureSnapshot() : Promise.resolve(null)),
    getFullConfig,
    getBootMilestones: () => ({ ...bootMilestones }),
    getTelemetryTimingSummary,
    getRendererStats: () => lastRenderStats,
  };

  if (options.autoStart && typeof window !== 'undefined') {
    void bootWorker().catch((error) => {
      setBootError(error instanceof Error ? error.message : String(error));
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
    }
  }
  return singletonStore;
}
