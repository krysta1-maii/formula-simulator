import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  type BackendReady,
  type CameraMode,
  type ConditionV3,
  type ConfigWarning,
  type ExcitationKind,
  type InputPatch,
  type InputV3,
  type LoadUnit,
  type NumericSetupPath,
  type PlaybackRate,
  type QualityPreset,
  type RenderBackend,
  type ReplaySessionInfo,
  type RevisionToken,
  type RigConfigV3,
  type SelfTestItem,
  type SelfTestReport,
  type SetupV3,
  type SpecV3,
  type StaticFeatures,
  type TransportMode,
  type ViewV3,
} from '@fs01/protocol';
import {
  CARPET_METRIC_CATALOG,
  CARPET_METRIC_IDS,
  OSCILLOSCOPE_PALETTE,
  OscilloscopeSeries,
  type CarpetColormapId,
  type CarpetMetricId,
  type CarpetViewportSnapshot,
  type ChannelCursorReadout,
  type FrictionCirclesStateSnapshot,
  type OscilloscopeChannelGroupId,
  type SeriesSummary,
  type SeriesSummaryDelta,
  type WaveformViewportSnapshot,
} from '@fs01/oscilloscope';
import type { CameraPresetName, CameraProjection, RenderFrameStats } from '@fs01/renderer';
import '../../src/ui/styles/index.css';
import App from '../../src/App';
import {
  DetachedOscilloscopeApp,
  type DetachedOscilloscopeHost,
} from '../../src/ui/components/DetachedOscilloscopeApp';
import { createLayoutStore } from '../../src/ui/stores/layout-store';
import { createTelemetryStore } from '../../src/ui/stores/telemetry-store';
import type {
  BootMilestones,
  GlobalBaselineLiveScalars,
  GlobalBaselineSnapshot,
  TempPresetState,
  WorkbenchCapabilities,
  WorkbenchStore,
} from '../../src/ui/stores/workbench-types';
import { captureGlobalBaselineSnapshot } from '../../src/domain/rules/global-baseline';
import {
  PLAYBACK_RATES,
  RIG_DEFAULTS,
  createDefaultRigConfig,
} from '../../src/domain/persistence/defaults';
import type { MigrationIssue } from '../../src/domain/persistence/storage';
import type { PosterExportResult } from '../../src/domain/export/poster';
import type { ReplayOscilloscopeController } from '../../src/domain/replay/controller';
import type { OscilloscopeViewModel } from '../../src/domain/replay/oscilloscope-view-model';
import {
  SWEEP_AXIS_BY_PATH,
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_PRESETS,
  type SweepGridPreset,
  type SweepManeuverPresetId,
} from '../../src/domain/sweep/catalog';
import type { SweepController } from '../../src/domain/sweep/controller';

const MOCK_HASH = '0'.repeat(64);

function createSyntheticStaticFeatures(): StaticFeatures {
  const buildSweep = (mrBase: number, mrSlope: number, camberSlope: number, bumpSlope: number) => {
    const pts = [];
    for (let bumpMm = -35; bumpMm <= 35; bumpMm += 5) {
      pts.push({
        bumpMm,
        motionRatio: mrBase + mrSlope * bumpMm,
        camberDeltaDeg: camberSlope * bumpMm,
        bumpSteerDeg: bumpSlope * bumpMm,
        ok: true,
      });
    }
    return pts;
  };

  return {
    frontWeightPct: 46.2,
    frontRollStiffnessPct: 54.8,
    aeroBalancePct: 45.0,
    aeroLevel: 70,
    aeroClA: 3.15,
    aeroCdA: 0.96,
    downforceAt300N: 13120,
    dragAt300N: 3980,
    frequencies: { heave: 4.18, roll: 5.42, pitch: 4.65 },
    heaveDampingRatio: 0.68,
    dampingRatio: { front: 0.64, rear: 0.71 },
    rideHeightStaticMm: { front: 28.0, rear: 42.0 },
    bumpStopGapMm: { front: 20.0, rear: 24.0 },
    levelLoads: [3920, 3920, 4580, 4580],
    suspKinematicsSweep: {
      front: buildSweep(0.84, 0.0012, -0.022, 0.004),
      rear: buildSweep(0.88, 0.001, -0.018, -0.003),
    },
  };
}

function createSyntheticSelfTestReport(): SelfTestReport {
  const tests: SelfTestItem[] = [];
  for (let i = 1; i <= 14; i += 1) {
    tests.push({ id: `static-${i}`, group: 'static', name: `静态校验 #${i}`, ok: true });
  }
  for (let i = 1; i <= 16; i += 1) {
    tests.push({ id: `dynamic-${i}`, group: 'dynamic', name: `动态校验 #${i}`, ok: true });
  }
  return {
    revisions: { geometryRevision: 1, setupRevision: 1 },
    physicsConfigHash: MOCK_HASH,
    total: 30,
    passed: 30,
    allPass: true,
    staticCount: 14,
    dynamicCount: 16,
    durationMs: 12.4,
    tests,
  };
}

function createSyntheticFrictionState(): FrictionCirclesStateSnapshot {
  const color = OSCILLOSCOPE_PALETTE.frictionStates.NORMAL;
  return {
    fRefN: 4500,
    simTime: 1.25,
    trailCounts: [24, 24, 24, 24],
    corners: [
      { key: 'FL', fx: -420, fy: 1120, fMax: 4200, usage: 0.28, state: 'NORMAL', color, label: 'GRIP', wheelSpeedKph: 250 },
      { key: 'FR', fx: -410, fy: 1180, fMax: 4260, usage: 0.29, state: 'NORMAL', color, label: 'GRIP', wheelSpeedKph: 250 },
      { key: 'RL', fx: 360, fy: 1320, fMax: 4860, usage: 0.28, state: 'NORMAL', color, label: 'GRIP', wheelSpeedKph: 250 },
      { key: 'RR', fx: 350, fy: 1360, fMax: 4920, usage: 0.29, state: 'NORMAL', color, label: 'GRIP', wheelSpeedKph: 250 },
    ],
  };
}

function createSyntheticSummary(): SeriesSummary {
  return {
    sampleCount: 600,
    durationSec: 6.0,
    cplvN: 184.5,
    bottomMs: 0,
    liftMs: 0,
    lockMs: 0,
    minGapMm: 16.2,
    minRhFrontMm: 26.8,
    minRhRearMm: 40.4,
    minRideHeightMm: 26.8,
    peakHeaveMm: 4.2,
    peakPitchDeg: 0.42,
    peakRollDeg: 0.68,
    peakLoadN: 5120,
    maxBumpN: 0,
    brakingDistM: 0,
    maxSpeedKph: 250,
    minSpeedKph: 248,
    peakLongG: 0.15,
    peakDecelG: 0.15,
    peakAccelG: 0.12,
    peakLatG: 1.42,
    firstLockup: null,
    yawDelayMs: 18.5,
    steadyUndersteerDeg: 0.35,
  };
}

function createSyntheticReplaySession(): ReplaySessionInfo {
  return {
    replaySessionId: 'ui-harness-replay',
    sessionId: 'ui-harness',
    source: 'live-ring',
    active: true,
    sampleIndex: 120,
    sampleCount: 600,
    segment: 0,
    t: 1.2,
    liveTime: 6.0,
    stepCount: 600,
    inputEventSeq: 1,
    revisions: { geometryRevision: 1, setupRevision: 1 },
    physicsConfigHash: MOCK_HASH,
    experimentConfigHash: MOCK_HASH,
  };
}

function createSyntheticTelemetryBuffers(): { core: Float64Array; ext: Float64Array } {
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
  const co = CORE_FRAME_OFFSETS;
  const eo = FRAME_EXTENSION_OFFSETS;

  core[co.frame_seq] = 1;
  core[co.sim_time] = 1.25;
  core[co.geometry_revision] = 1;
  core[co.setup_revision] = 1;
  core[co.solver_flags] = 0;

  // Body pose & velocity (~250 km/h => ~69.444 m/s)
  core[co.body_pos + 1] = -0.0042;
  core[co.body_quat + 3] = 1;
  core[co.vel_road + 0] = 69.4444;
  core[co.omega_body + 1] = 0.084;
  core[co.accel_g + 0] = -0.18;
  core[co.accel_g + 1] = 1.35;
  core[co.ride_height_mm + 0] = 27.4;
  core[co.ride_height_mm + 1] = 41.2;

  const loads = [4120, 4080, 4890, 4910];
  const gaps = [16.5, 16.2, 20.8, 21.1];
  const springs = [3980, 3940, 4720, 4750];
  for (let i = 0; i < 4; i += 1) {
    core[co.normal_load + i] = loads[i]!;
    core[co.rem_gap_mm + i] = gaps[i]!;
    core[co.spring_f + i] = springs[i]!;
    core[co.damp_f + i] = 45;
    core[co.arb_f + i] = i % 2 === 0 ? 180 : -180;
    core[co.bump_f + i] = 0;
    core[co.wheel_omega + i] = 69.4444 / 0.355;
    core[co.motion_ratio + i] = i < 2 ? 0.84 : 0.88;
    core[co.damper_len_m + i] = 0.31;
    core[co.torsion_twist_deg + i] = 1.2;
    core[co.torsion_torque_nm + i] = 420;
    core[co.tire_fx + i] = i < 2 ? -420 : 360;
    core[co.tire_fy + i] = 1200;
    core[co.tire_fmax + i] = 4500;
    core[co.tire_usage + i] = 0.28;
    core[co.tire_status_code + i] = 0;
    core[co.brake_disc_temp_c + i] = 340;
  }

  core[co.arb_twist_deg + 0] = 0.65;
  core[co.arb_twist_deg + 1] = 0.42;
  core[co.arb_torque_nm + 0] = 310;
  core[co.arb_torque_nm + 1] = 220;
  core[co.aero_downforce_n] = 11240;
  core[co.aero_drag_n] = 2860;

  ext[eo.euler_deg + 0] = -0.35;
  ext[eo.euler_deg + 1] = 0.0;
  ext[eo.euler_deg + 2] = 0.62;
  ext[eo.cg_world + 1] = 0.31;
  ext[eo.aero_cop_road + 1] = 0.25;

  return { core, ext };
}

function createMockOscilloscopeController() {
  const liveSeries = new OscilloscopeSeries(64);
  const [channelGroup, setChannelGroup] = createSignal<OscilloscopeChannelGroupId>('loads');
  const [sampleCount] = createSignal(600);
  const [durationSec] = createSignal(6.0);
  const [totalDropped] = createSignal(0);
  const [sourceMode, setSourceMode] = createSignal<'live' | 'file'>('live');
  const [cursorIndex, setCursorIndex] = createSignal<number | null>(null);
  const [cursorTimeSec, setCursorTimeSec] = createSignal<number | null>(null);
  const [hoverIndex] = createSignal<number | null>(null);
  const [cursorReadout] = createSignal<ChannelCursorReadout | null>(null);
  const [viewport] = createSignal<WaveformViewportSnapshot | null>(null);
  const [activeSummary] = createSignal<SeriesSummary | null>(createSyntheticSummary());
  const [baselineA, setBaselineA] = createSignal<{
    readonly label: string;
    readonly pinnedAtMs: number;
    readonly sampleCount: number;
    readonly durationSec: number;
    readonly summary: SeriesSummary;
    readonly series: OscilloscopeSeries;
  } | null>(null);
  const [compareEnabled, setCompareEnabled] = createSignal(true);
  const [summaryDelta] = createSignal<SeriesSummaryDelta | null>(null);
  const [frictionState] = createSignal<FrictionCirclesStateSnapshot | null>(createSyntheticFrictionState());
  const [fileSeriesMeta] = createSignal<{
    readonly fileName: string;
    readonly sampleCount: number;
    readonly durationSec: number;
    readonly physicsConfigHash: string;
    readonly experimentConfigHash: string;
    readonly revisions: RevisionToken;
  } | null>(null);
  const [busyIo] = createSignal(false);

  const pinBaselineA = () => {
    const snap = {
      label: 'Mock A',
      pinnedAtMs: Date.now(),
      sampleCount: sampleCount(),
      durationSec: durationSec(),
      summary: createSyntheticSummary(),
      series: liveSeries,
    };
    setBaselineA(snap);
    setCompareEnabled(true);
    return snap;
  };

  const controller = {
    channelGroup,
    sampleCount,
    durationSec,
    totalDropped,
    sourceMode,
    cursorIndex,
    cursorTimeSec,
    hoverIndex,
    cursorReadout,
    viewport,
    activeSummary,
    baselineA,
    compareEnabled,
    summaryDelta,
    frictionState,
    fileSeriesMeta,
    busyIo,
    getLiveSeries: () => liveSeries,
    getActiveSeries: () => liveSeries,
    getWaveformRenderer: () => null,
    getFrictionRenderer: () => null,
    drainFromBackend: () => 0,
    renderFrame: () => undefined,
    mountWaveformCanvas: () => () => undefined,
    unmountWaveformCanvas: () => undefined,
    mountFrictionCanvas: () => () => undefined,
    unmountFrictionCanvas: () => undefined,
    setChannelGroup,
    syncUnits: () => undefined,
    zoomIn: () => undefined,
    zoomOut: () => undefined,
    resetView: () => undefined,
    scrubToIndex: (index: number) => {
      setCursorIndex(index);
      setCursorTimeSec(index * 0.01);
    },
    clearCursor: () => {
      setCursorIndex(null);
      setCursorTimeSec(null);
    },
    syncCursorFromWorkbench: () => undefined,
    returnToLive: async () => {
      setSourceMode('live');
      setCursorIndex(null);
    },
    pinBaselineA,
    clearBaselineA: () => {
      setBaselineA(null);
    },
    setCompareEnabled,
    exportReplayFile: async () => ({
      blob: new Blob([]),
      bytes: new Uint8Array(),
      fileName: 'mock.fs01replay',
      format: 'fs01replay' as const,
      compression: 'none' as const,
      sampleCount: 0,
      saved: false,
    }),
    importReplayFile: async () => ({
      fileName: 'mock.fs01replay',
      sampleCount: 0,
      durationSec: 0,
      physicsConfigHash: MOCK_HASH,
      experimentConfigHash: MOCK_HASH,
      revisions: { geometryRevision: 1, setupRevision: 1 },
    }),
    openReplayFromNativeDialog: async () => null,
    syncDetachedWindowBinary: async () => undefined,
    syncDetachedPlaybackState: async () => undefined,
    loadSyntheticSeriesForBenchmark: () => 0,
    getPerfStats: () => ({ waveform: null, friction: null }),
    resetPerfStats: () => undefined,
    dispose: () => undefined,
  } as unknown as ReplayOscilloscopeController;

  return { controller, pinBaselineA, setSourceMode };
}

function createMockSweepController(): SweepController {
  const defaultX = SWEEP_AXIS_CATALOG[0]!;
  const defaultY = SWEEP_AXIS_CATALOG[1]!;
  const [xAxisPath, setXAxisPath] = createSignal<NumericSetupPath>(defaultX.path);
  const [yAxisPath, setYAxisPath] = createSignal<NumericSetupPath>(defaultY.path);
  const [xMin, setXMin] = createSignal(defaultX.min);
  const [xMax, setXMax] = createSignal(defaultX.max);
  const [yMin, setYMin] = createSignal(defaultY.min);
  const [yMax, setYMax] = createSignal(defaultY.max);
  const [gridSize, setGridSize] = createSignal<SweepGridPreset['id']>(SWEEP_GRID_PRESETS[0]!.id);
  const [maneuverId, setManeuverId] = createSignal<SweepManeuverPresetId>(SWEEP_MANEUVER_PRESETS[0]!.id);
  const [metricId, setMetricId] = createSignal<CarpetMetricId>(CARPET_METRIC_IDS[0]!);
  const [colormap, setColormap] = createSignal<CarpetColormapId>('viridis');
  const [showContours, setShowContours] = createSignal(true);
  const [status] = createSignal<'idle' | 'running' | 'completed' | 'cancelled' | 'error'>('idle');
  const [completedCells] = createSignal(0);
  const [totalCells] = createSignal(256);
  const [elapsedMs] = createSignal(0);
  const [runId] = createSignal<string | null>(null);
  const [baseRevisions] = createSignal<RevisionToken | null>({ geometryRevision: 1, setupRevision: 1 });
  const [basePhysicsConfigHash] = createSignal<string | null>(MOCK_HASH);
  const [baseExperimentConfigHash] = createSignal<string | null>(MOCK_HASH);
  const [stale] = createSignal(false);
  const [lastError] = createSignal<string | null>(null);
  const [staleError] = createSignal<string | null>(null);
  const [applying] = createSignal(false);
  const [lastApplyResult] = createSignal<null>(null);
  const [hoveredCell] = createSignal<null>(null);
  const [selectedCell] = createSignal<null>(null);
  const [viewport] = createSignal<CarpetViewportSnapshot | null>(null);

  const metrics = CARPET_METRIC_IDS.map((id) => CARPET_METRIC_CATALOG[id]);

  return {
    axes: SWEEP_AXIS_CATALOG,
    gridPresets: SWEEP_GRID_PRESETS,
    maneuverPresets: SWEEP_MANEUVER_PRESETS,
    metrics,
    isNativeBackend: () => false,
    xAxisPath,
    yAxisPath,
    xMin,
    xMax,
    yMin,
    yMax,
    gridSize,
    maneuverId,
    metricId,
    colormap,
    showContours,
    status,
    completedCells,
    totalCells,
    elapsedMs,
    runId,
    baseRevisions,
    basePhysicsConfigHash,
    baseExperimentConfigHash,
    stale,
    lastError,
    staleError,
    applying,
    lastApplyResult,
    hoveredCell,
    selectedCell,
    viewport,
    setXAxis: (path: NumericSetupPath) => {
      setXAxisPath(path);
      const meta = SWEEP_AXIS_BY_PATH[path];
      if (meta) {
        setXMin(meta.min);
        setXMax(meta.max);
      }
    },
    setYAxis: (path: NumericSetupPath) => {
      setYAxisPath(path);
      const meta = SWEEP_AXIS_BY_PATH[path];
      if (meta) {
        setYMin(meta.min);
        setYMax(meta.max);
      }
    },
    setXRange: (min: number, max: number) => {
      setXMin(min);
      setXMax(max);
    },
    setYRange: (min: number, max: number) => {
      setYMin(min);
      setYMax(max);
    },
    setGridSize,
    setManeuver: setManeuverId,
    setMetric: setMetricId,
    setColormap,
    setShowContours,
    startSweep: async () => null,
    cancelSweep: async () => undefined,
    applyCell: async () => null,
    exportParquet: async () => null,
    mountCanvas: () => () => undefined,
    unmountCanvas: () => undefined,
    notifyLiveConfigChanged: () => undefined,
    getRenderer: () => null,
    getCellInfo: () => null,
    getPerfStats: () => null,
    getCompletedResult: () => null,
    getCompletedRequest: () => null,
    dispose: async () => undefined,
  } as unknown as SweepController;
}

function createMockWorkbenchStore() {
  const initialConfig = createDefaultRigConfig();
  const [spec, setSpec] = createSignal<SpecV3>({ ...initialConfig.spec });
  const [setup, setSetup] = createSignal<SetupV3>({ ...initialConfig.setup });
  const [condition, setCondition] = createSignal<ConditionV3>({ ...initialConfig.condition });
  const [input, setInput] = createSignal<InputV3>({ ...initialConfig.input });
  const [view, setView] = createSignal<ViewV3>({ ...initialConfig.view });

  const [capabilities, setCapabilitiesRaw] = createSignal<WorkbenchCapabilities>({
    nativeFileDialog: false,
    oscPopout: false,
    nativeSweep: false,
  });
  const setCapabilities = (patch: Partial<WorkbenchCapabilities>) => {
    setCapabilitiesRaw((prev) => ({ ...prev, ...patch }));
  };

  const [revisions] = createSignal<RevisionToken>({ geometryRevision: 1, setupRevision: 1 });
  const [physicsConfigHash] = createSignal(MOCK_HASH);
  const [experimentConfigHash] = createSignal(MOCK_HASH);
  const [staticFeatures] = createSignal<StaticFeatures | null>(createSyntheticStaticFeatures());
  const [shellReady, setShellReady] = createSignal(true);
  const [appReady] = createSignal(true);
  const [bootError] = createSignal<string | null>(null);
  const [activeBackend] = createSignal<'webgpu' | 'webgl2' | 'initializing'>('webgl2');
  const [transportMode] = createSignal<TransportMode | null>('shared');

  const [running, setRunning] = createSignal(true);
  const [playbackRate, setPlaybackRateSignal] = createSignal<PlaybackRate>(1);
  const [replaySession, setReplaySession] = createSignal<ReplaySessionInfo | null>(null);

  const [cameraPreset, setCameraPreset] = createSignal<CameraPresetName | null>('threeQuarter');
  const [cameraMode, setCameraMode] = createSignal<CameraMode>(initialConfig.view.cameraMode);
  const [cameraProjection] = createSignal<CameraProjection>('perspective');
  const [tempPreset, setTempPreset] = createSignal<TempPresetState | null>(null);
  const [globalBaseline, setGlobalBaselineSignal] = createSignal<GlobalBaselineSnapshot | null>(null);

  const [selfTestOpen, setSelfTestOpen] = createSignal(false);
  const [selfTestLoading] = createSignal(false);
  const [selfTestReport, setSelfTestReport] = createSignal<SelfTestReport | null>(
    createSyntheticSelfTestReport(),
  );
  const [selfTestError] = createSignal<string | null>(null);

  const [oscilloscopeOpen, setOscilloscopeOpen] = createSignal(false);
  const [oscilloscopeDetached, setOscilloscopeDetached] = createSignal(false);
  const [carpetPlotOpen, setCarpetPlotOpen] = createSignal(false);

  const [toastMessage, setToastMessage] = createSignal<string | null>(null);
  const [warnings] = createSignal<ConfigWarning[]>([]);
  const [migrationIssues] = createSignal<MigrationIssue[]>([]);
  const [persistenceError] = createSignal<string | null>(null);

  const layout = createLayoutStore(
    typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440,
  );
  const telemetryStore = createTelemetryStore({
    initialRideHeightFrontMm: initialConfig.setup.rideHeightF,
    initialRideHeightRearMm: initialConfig.setup.rideHeightR,
    getWheelRadius: () => spec().wheelRadius,
  });
  const { core, ext } = createSyntheticTelemetryBuffers();
  let syntheticSeq = 1;
  let syntheticTime = 1.25;
  telemetryStore.syncTelemetryFromBuffers(core, ext, syntheticSeq, syntheticTime);
  telemetryStore.setFps(60);

  const tweakTelemetry = (patch: Partial<GlobalBaselineLiveScalars>) => {
    const co = CORE_FRAME_OFFSETS;
    const eo = FRAME_EXTENSION_OFFSETS;
    if (patch.heave !== undefined) core[co.body_pos + 1] = patch.heave / 1000;
    if (patch.roll !== undefined) ext[eo.euler_deg + 0] = patch.roll;
    if (patch.pitch !== undefined) ext[eo.euler_deg + 1] = patch.pitch;
    if (patch.yawRate !== undefined) core[co.omega_body + 1] = (patch.yawRate * Math.PI) / 180;
    if (patch.rhF !== undefined) core[co.ride_height_mm + 0] = patch.rhF;
    if (patch.rhR !== undefined) core[co.ride_height_mm + 1] = patch.rhR;
    if (patch.loadFL !== undefined) core[co.normal_load + 0] = patch.loadFL;
    if (patch.loadFR !== undefined) core[co.normal_load + 1] = patch.loadFR;
    if (patch.loadRL !== undefined) core[co.normal_load + 2] = patch.loadRL;
    if (patch.loadRR !== undefined) core[co.normal_load + 3] = patch.loadRR;
    if (patch.speedKph !== undefined) {
      core[co.vel_road + 0] = patch.speedKph / 3.6;
      core[co.vel_road + 2] = 0;
    }
    if (patch.aeroDown !== undefined) core[co.aero_downforce_n] = patch.aeroDown;
    if (patch.aeroDrag !== undefined) core[co.aero_drag_n] = patch.aeroDrag;
    syntheticSeq += 1;
    syntheticTime += 0.02;
    core[co.frame_seq] = syntheticSeq;
    core[co.sim_time] = syntheticTime;
    telemetryStore.syncTelemetryFromBuffers(core, ext, syntheticSeq, syntheticTime);
  };

  const setGlobalBaseline = () => {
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
  };
  const clearGlobalBaseline = () => {
    setGlobalBaselineSignal(null);
  };

  const oscMock = createMockOscilloscopeController();
  const sweep = createMockSweepController();

  const getFullConfig = (): RigConfigV3 => ({
    spec: spec(),
    setup: setup(),
    condition: condition(),
    input: input(),
    view: view(),
  });

  const bootMilestones: BootMilestones = {
    shellReadyMs: 12,
    appReadyMs: 18,
    transport: 'shared',
    backend: 'webgl2',
    deferredNoHwGpu: false,
    gpuAdapterInfo: 'ui-harness-mock',
  };

  const store: WorkbenchStore = {
    spec,
    setup,
    condition,
    input,
    view,
    defaults: RIG_DEFAULTS,
    playbackRates: PLAYBACK_RATES,
    capabilities,
    revisions,
    physicsConfigHash,
    experimentConfigHash,
    staticFeatures,
    shellReady,
    appReady,
    bootError,
    activeBackend,
    transportMode,
    running,
    playbackRate,
    replaySession,
    isFrozen: () => !running() || replaySession() !== null,
    cameraPreset,
    cameraMode,
    cameraProjection,
    tempPreset,
    globalBaseline,
    setGlobalBaseline,
    clearGlobalBaseline,
    selfTestOpen,
    selfTestLoading,
    selfTestReport,
    selfTestError,
    oscilloscopeOpen,
    setOscilloscopeOpen,
    toggleOscilloscope: () => setOscilloscopeOpen((prev) => !prev),
    oscilloscopeDetached,
    popoutOscilloscope: async () => {
      setOscilloscopeDetached(true);
    },
    redockOscilloscope: async () => {
      setOscilloscopeDetached(false);
    },
    oscilloscope: oscMock.controller,
    carpetPlotOpen,
    setCarpetPlotOpen,
    toggleCarpetPlot: () => setCarpetPlotOpen((prev) => !prev),
    sweep,
    ...layout,
    toastMessage,
    showToast: (message: string) => setToastMessage(message),
    warnings,
    migrationIssues,
    persistenceError,
    telemetry: telemetryStore.telemetry,
    labels3D: telemetryStore.labels3D,
    bootWorker: async (): Promise<BackendReady> => ({
      protocolVersion: 5,
      sessionId: 'ui-harness',
      epoch: 1,
      backend: 'wasm-worker',
      transport: 'shared',
      capabilities: {
        sharedTransport: false,
        transferableTransport: false,
        nativeSweep: false,
        workerPoolSweep: false,
        maxSweepWorkers: 0,
      },
      config: getFullConfig(),
      revisions: revisions(),
      physicsConfigHash: MOCK_HASH,
      experimentConfigHash: MOCK_HASH,
      effectiveStep: 0,
      inputEventSeq: 0,
      staticFeatures: staticFeatures()!,
      warnings: [],
    }),
    mountViewport: async () => undefined,
    unmountViewport: () => undefined,
    markShellMounted: () => setShellReady(true),
    dispose: async () => undefined,
    togglePlayPause: async () => {
      setRunning((prev) => !prev);
    },
    play: async () => {
      setRunning(true);
    },
    pause: async () => {
      setRunning(false);
    },
    resetSimulation: async () => {
      setReplaySession(null);
    },
    setPlaybackRate: async (rate: number) => {
      setPlaybackRateSignal(rate as PlaybackRate);
    },
    stepFrame: async () => {
      setRunning(false);
      setReplaySession(createSyntheticReplaySession());
    },
    closeReplay: async () => {
      setReplaySession(null);
    },
    updateSpec: async (patch: Partial<SpecV3>) => {
      setSpec((prev) => ({ ...prev, ...patch }));
    },
    applyChassisPreset: async (presetId: 'modern' | 'lightweight') => {
      setSpec((prev) => ({ ...prev, chassisPreset: presetId }));
    },
    updateSetup: async (patch: Partial<SetupV3>) => {
      setSetup((prev) => ({ ...prev, ...patch }));
    },
    updateCondition: async (patch: Partial<ConditionV3>) => {
      setCondition((prev) => ({ ...prev, ...patch }));
    },
    updateInput: async (patch: InputPatch) => {
      setInput((prev) => ({
        ...prev,
        ...(patch.steerDeg !== undefined ? { steerDeg: patch.steerDeg } : {}),
        ...(patch.steerHold !== undefined ? { steerHold: patch.steerHold } : {}),
        ...(patch.throttle !== undefined ? { throttle: patch.throttle } : {}),
        ...(patch.brake !== undefined ? { brake: patch.brake } : {}),
        ...(patch.excitationLoop !== undefined ? { excitationLoop: patch.excitationLoop } : {}),
        ...(patch.excitation === null ? { excitation: null } : {}),
      }));
    },
    triggerExcitationPreset: async (kind: ExcitationKind) => {
      setTempPreset({ kind, label: kind, savedSetup: {} });
    },
    stopExcitation: async () => {
      setTempPreset(null);
    },
    restoreTempPreset: async () => {
      setTempPreset(null);
    },
    resetAllDefaults: async () => {
      const fresh = createDefaultRigConfig();
      setSpec(fresh.spec);
      setSetup(fresh.setup);
      setCondition(fresh.condition);
      setInput(fresh.input);
      setView(fresh.view);
    },
    updateView: (patch: Partial<ViewV3>) => {
      setView((prev) => ({ ...prev, ...patch }));
    },
    setQualityPreset: (preset: QualityPreset) => {
      setView((prev) => ({ ...prev, qualityPreset: preset }));
    },
    setRenderBackend: async (backend: RenderBackend) => {
      setView((prev) => ({ ...prev, renderBackend: backend }));
    },
    selectCameraPreset: (preset: CameraPresetName) => {
      setCameraPreset(preset);
    },
    selectCameraMode: (mode: CameraMode) => {
      setCameraMode(mode);
      setView((prev) => ({ ...prev, cameraMode: mode }));
    },
    toggleXray: () => {
      setView((prev) => ({ ...prev, xray: !prev.xray }));
    },
    runSelfTests: async () => {
      const report = createSyntheticSelfTestReport();
      setSelfTestReport(report);
      setSelfTestOpen(true);
      return report;
    },
    closeSelfTestModal: () => {
      setSelfTestOpen(false);
    },
    exportSetupJson: () => JSON.stringify(getFullConfig()),
    importSetupJson: async () => undefined,
    importSetupJsonFromNativeDialog: async () => false,
    exportScreenshot: async (): Promise<PosterExportResult> => ({
      blob: new Blob([]),
      width: 1440,
      height: 900,
      fileName: 'mock-poster.png',
      saved: false,
    }),
    pullLatestFrame: () => false,
    syncTelemetryFromBuffers: telemetryStore.syncTelemetryFromBuffers,
    resetTelemetryTiming: telemetryStore.resetTelemetryTiming,
    getLatestFrameBuffers: telemetryStore.getLatestFrameBuffers,
    captureSnapshot: async () => null,
    getFullConfig,
    getBootMilestones: () => ({ ...bootMilestones }),
    getTelemetryTimingSummary: telemetryStore.getTelemetryTimingSummary,
    getRendererStats: (): RenderFrameStats | null => null,
  };

  return {
    store,
    setCapabilities,
    setReplaySession,
    tweakTelemetry,
    pinBaselineA: oscMock.pinBaselineA,
    setOscSourceMode: oscMock.setSourceMode,
  };
}

function createMockDetachedHost(): DetachedOscilloscopeHost {
  const [channelGroup, setChannelGroup] = createSignal<OscilloscopeChannelGroupId>('loads');
  const [units] = createSignal<LoadUnit>('N');
  const [sourceMode, setSourceMode] = createSignal<'live' | 'file'>('live');
  const [running] = createSignal(true);
  const [isReplay, setIsReplay] = createSignal(false);
  const [sampleCount] = createSignal(600);
  const [durationSec] = createSignal(6.0);
  const [cursorIndex] = createSignal<number | null>(null);
  const [hoverIndex] = createSignal<number | null>(null);
  const [cursorReadout] = createSignal<ChannelCursorReadout | null>(null);
  const [viewport] = createSignal<WaveformViewportSnapshot | null>(null);
  const [activeSummary] = createSignal<SeriesSummary | null>(createSyntheticSummary());
  const [summaryDelta] = createSignal<SeriesSummaryDelta | null>(null);
  const [baseline, setBaseline] = createSignal<{ readonly label: string; readonly sampleCount: number } | null>(null);
  const [compareEnabled, setCompareEnabled] = createSignal(true);
  const [frictionState] = createSignal<FrictionCirclesStateSnapshot | null>(createSyntheticFrictionState());
  const [busyIo] = createSignal(false);
  const [framesReceived] = createSignal<number | null>(12);
  const [bridgeError] = createSignal<string | null>(null);

  const viewModel: OscilloscopeViewModel = {
    channelGroup,
    units,
    sourceMode,
    running,
    isReplay,
    sampleCount,
    durationSec,
    cursorIndex,
    hoverIndex,
    cursorReadout,
    viewport,
    activeSummary,
    summaryDelta,
    baseline,
    compareEnabled,
    frictionState,
    busyIo,
    framesReceived,
    bridgeError,
    mountWaveformCanvas: () => () => undefined,
    mountFrictionCanvas: () => () => undefined,
    setChannelGroup,
    zoomIn: () => undefined,
    zoomOut: () => undefined,
    resetView: () => undefined,
    returnToLive: () => {
      setSourceMode('live');
      setIsReplay(false);
    },
    pinBaselineA: () => {
      setBaseline({ label: 'Detached A', sampleCount: 600 });
    },
    clearBaselineA: () => {
      setBaseline(null);
    },
    setCompareEnabled,
  };

  return {
    viewModel,
    connect: () => undefined,
    dispose: () => undefined,
    redock: () => undefined,
  };
}

interface UiHarnessHandle {
  readonly ready: boolean;
  readonly mode: 'workbench' | 'detached';
  readonly store: WorkbenchStore | null;
  readonly setCapabilities: (patch: Partial<WorkbenchCapabilities>) => void;
  readonly setReplayActive: (active: boolean) => void;
  readonly tweakTelemetry: (patch: Partial<GlobalBaselineLiveScalars>) => void;
  readonly pinOscBaseline: () => void;
}

declare global {
  interface Window {
    __FS01_UI_HARNESS__?: UiHarnessHandle;
  }
}

const root = document.getElementById('app');
const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') === 'detached' ? 'detached' : 'workbench';

if (root) {
  if (mode === 'detached') {
    render(
      () => (
        <DetachedOscilloscopeApp
          palette={OSCILLOSCOPE_PALETTE}
          createController={createMockDetachedHost}
        />
      ),
      root,
    );
    window.__FS01_UI_HARNESS__ = {
      ready: true,
      mode: 'detached',
      store: null,
      setCapabilities: () => undefined,
      setReplayActive: () => undefined,
      tweakTelemetry: () => undefined,
      pinOscBaseline: () => undefined,
    };
  } else {
    const mock = createMockWorkbenchStore();
    window.addEventListener('resize', () => {
      mock.store.updateViewportWidth(window.innerWidth);
    });
    render(() => <App store={mock.store} palette={OSCILLOSCOPE_PALETTE} />, root);
    window.__FS01_UI_HARNESS__ = {
      ready: true,
      mode: 'workbench',
      store: mock.store,
      setCapabilities: mock.setCapabilities,
      setReplayActive: (active: boolean) => {
        mock.setReplaySession(active ? createSyntheticReplaySession() : null);
      },
      tweakTelemetry: mock.tweakTelemetry,
      pinOscBaseline: () => {
        mock.pinBaselineA();
      },
    };
  }
}
