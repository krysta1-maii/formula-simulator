import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_WORD_COUNT,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  type BackendReady,
  type PhysicsWorkerClient,
  type SelfTestItem,
  type SelfTestReport,
  type StaticFeatures,
  type SubsystemId,
} from '@fs01/protocol';
import {
  OSCILLOSCOPE_PALETTE,
  type FrictionCirclesStateSnapshot,
  type OscilloscopeChannelGroupId,
  type SeriesSummary,
  type WaveformViewportSnapshot,
} from '@fs01/oscilloscope';
import type { RendererEngine, RendererInitOptions } from '@fs01/renderer';
import '../../src/ui/styles/index.css';
import App from '../../src/App';
import {
  DetachedOscilloscopeApp,
  type DetachedOscilloscopeHost,
} from '../../src/ui/components/DetachedOscilloscopeApp';
import { createWorkstationStore } from '../../src/app/composition/workstation';
import { createDefaultRigConfig } from '../../src/domain/persistence/defaults';
import type { OscilloscopeViewModel } from '../../src/domain/replay/oscilloscope-view-model';
import type { PresetCompareRequest, PresetCompareResult } from '../../src/runtime/preset-compare';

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

function createSyntheticTelemetrySamples(count = 240, offsetScale = 1.0): Float64Array {
  const words = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  const O = TELEMETRY_SAMPLE_V6_OFFSETS;
  for (let i = 0; i < count; i += 1) {
    const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    const t = i * 0.01;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = t;
    words[base + O.step_count] = i * 5;
    words[base + O.segment] = 0;

    let flags = 0;
    if (i >= 40 && i <= 180) flags |= TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE;
    if (i === 112) flags |= TELEMETRY_SAMPLE_FLAGS.BOTTOMED;
    if (i === 155) {
      // Encode rear_oversteer_spin (departure code 2 in bits 8..10)
      flags |= 2 << 8;
    }
    words[base + O.flags] = flags;

    const speed = Math.max(85, 220 - Math.max(0, t - 0.4) * 58 * offsetScale);
    words[base + O.speed_kph] = speed;
    words[base + O.pos_x_m] = t * 48;
    words[base + O.heave_mm] = -4.2 * Math.sin(t * 4.5) * offsetScale;
    words[base + O.pitch_deg] = -0.8 * Math.sin(t * 3.0);
    words[base + O.roll_deg] = 1.2 * Math.sin(t * 2.6) * offsetScale;
    words[base + O.rh_f_mm] = Math.max(2.5, 24 - 16 * Math.exp(-((t - 1.12) ** 2) / 0.06) * offsetScale);
    words[base + O.rh_r_mm] = 44 + 8 * Math.sin(t * 2.2);
    words[base + O.accel_long_g] = t > 0.4 && t < 2.0 ? -2.4 * offsetScale : 0.15;
    words[base + O.accel_lat_g] = 1.55 * Math.sin(t * 1.8) * offsetScale;
    words[base + O.yaw_rate_deg] = 18 * Math.sin(t * 1.9);
    words[base + O.sideslip_deg] = i >= 150 ? -18.5 : -2.1 * Math.sin(t * 2);
    words[base + O.downforce_n] = 8800 * (speed / 220) ** 2;
    words[base + O.drag_n] = 2400 * (speed / 220) ** 2;
    words[base + O.aero_balance_dyn_pct] = 45.2 + 1.8 * Math.sin(t * 2);

    for (let c = 0; c < 4; c += 1) {
      const fz = (3400 + (c < 2 ? 900 : -400) * Math.sin(t * 3.1 + c * 0.5)) * offsetScale;
      words[base + O.loads + c] = fz;
      words[base + O.rem_gap_mm + c] = Math.max(1.2, 18 - 14 * Math.exp(-((t - 1.12) ** 2) / 0.08));
      words[base + O.wheel_kph + c] = speed - (c === 0 && i > 100 && i < 120 ? 18 : 0);
      words[base + O.tire_fx + c] = -1400 * offsetScale;
      words[base + O.tire_fy + c] = 1850 * Math.sin(t * 1.8);
      words[base + O.tire_fmax + c] = 4200;
      words[base + O.tire_usage + c] = Math.min(1.05, 0.55 + 0.48 * Math.exp(-((t - 1.55) ** 2) / 0.12));
      words[base + O.torsion_torque_nm + c] = 420 + 260 * Math.sin(t * 3.5 + c);
      words[base + O.grip_scale + c] = c % 2 === 1 && t > 0.8 && t < 1.6 ? 0.45 : 1.0;
    }
    words[base + O.arb_torque_nm + 0] = 210 * Math.sin(t * 2.6);
    words[base + O.arb_torque_nm + 1] = 175 * Math.sin(t * 2.6);
  }
  return words;
}

function createHarnessWorkerClient(): PhysicsWorkerClient {
  let config = createDefaultRigConfig();
  let revisions = { geometryRevision: 1, setupRevision: 1 };
  let drainedOnce = false;
  const syntheticSamples = createSyntheticTelemetrySamples(240, 1.0);
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  core[CORE_FRAME_OFFSETS.body_quat] = 1;
  core[CORE_FRAME_OFFSETS.vel_road + 0] = 220 / 3.6;
  const extension = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

  const client = {
    isReady: true,
    isRunning: false,
    async init(): Promise<BackendReady> {
      return {
        protocolVersion: 5,
        sessionId: 'ui-harness',
        epoch: 1,
        backend: 'wasm-worker',
        transport: 'transferable',
        capabilities: {
          sharedArrayBuffer: false,
          replay: true,
          sweep: false,
          selfTests: true,
        },
        config,
        revisions,
        physicsConfigHash: MOCK_HASH,
        experimentConfigHash: MOCK_HASH,
        effectiveStep: 0,
        inputEventSeq: 0,
        staticFeatures: createSyntheticStaticFeatures(),
        warnings: [],
      } as unknown as BackendReady;
    },
    async configure(patch: Partial<typeof config>) {
      config = {
        spec: patch.spec ? { ...config.spec, ...patch.spec } : config.spec,
        setup: patch.setup ? { ...config.setup, ...patch.setup } : config.setup,
        condition: patch.condition ? { ...config.condition, ...patch.condition } : config.condition,
        input: patch.input ? { ...config.input, ...patch.input } : config.input,
        view: patch.view ? { ...config.view, ...patch.view } : config.view,
      };
      revisions = { geometryRevision: revisions.geometryRevision, setupRevision: revisions.setupRevision + 1 };
      return {
        config,
        revisions,
        physicsConfigHash: MOCK_HASH,
        experimentConfigHash: MOCK_HASH,
        staticFeatures: createSyntheticStaticFeatures(),
        warnings: [],
      };
    },
    async setInput(patch: Record<string, unknown>) {
      config = { ...config, input: { ...config.input, ...patch } as typeof config.input };
      return { revisions, inputEventSeq: 1 };
    },
    async setPlaybackRate() {
      return { revisions };
    },
    async control() {
      return { revisions, inputEventSeq: 1 };
    },
    readLatestFrame() {
      return {
        frameSeq: 1,
        simTime: 1.55,
        read(cb: (c: Float64Array, e: Float64Array) => void) {
          cb(core, extension);
        },
        release() {},
      };
    },
    drainTelemetrySamples() {
      if (drainedOnce) return null;
      drainedOnce = true;
      return {
        reset: true,
        sampleCount: 240,
        droppedCount: 0,
        sampleStride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
        words: syntheticSamples,
      };
    },
    async runSelfTests() {
      return createSyntheticSelfTestReport();
    },
    async openReplay() {
      return {
        replaySessionId: 'harness-replay',
        sessionId: 'ui-harness',
        source: 'live-ring' as const,
        active: true,
        sampleIndex: 155,
        sampleCount: 240,
        segment: 0,
        t: 1.55,
        liveTime: 2.39,
        stepCount: 775,
        inputEventSeq: 1,
        revisions,
        physicsConfigHash: MOCK_HASH,
        experimentConfigHash: MOCK_HASH,
      };
    },
    async seekReplay(_id: string, sampleIndex: number) {
      return {
        replaySessionId: 'harness-replay',
        sessionId: 'ui-harness',
        source: 'live-ring' as const,
        active: true,
        sampleIndex,
        sampleCount: 240,
        segment: 0,
        t: sampleIndex * 0.01,
        liveTime: 2.39,
        stepCount: sampleIndex * 5,
        inputEventSeq: 1,
        revisions,
        physicsConfigHash: MOCK_HASH,
        experimentConfigHash: MOCK_HASH,
      };
    },
    async closeReplay() {
      return { closed: true };
    },
    async dispose() {},
  };

  return client as unknown as PhysicsWorkerClient;
}

async function createMockRenderer(opts: RendererInitOptions): Promise<RendererEngine> {
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 360;
  canvas.style.width = '100%';
  canvas.style.height = '100%';
  opts.container.appendChild(canvas);

  let forceLayers = { elasticLayer: true, linkageLayer: false };
  let hovered: SubsystemId | null = null;
  let gfxTelemetry = {
    backend: 'webgpu' as const,
    adapterName: 'Harness Virtual RTX WebGPU',
    adapterVendor: 'FS01',
    adapterArchitecture: 'virtual',
    maxTextureDimension2D: 8192,
    effectiveRenderWidth: 1920,
    effectiveRenderHeight: 1080,
    effectiveRenderScalePct: 100,
    clampedByHardwareLimit: false,
    shadowResolution: 2048 as const,
    geometryTier: 'standard' as const,
    antiAliasing: 'smaa' as const,
    gtaoTier: 'half_16' as const,
    bloomIntensity: 0.6,
    fpsCap: 'vsync' as const,
    targetFrameIntervalMs: 0,
    fps: 120,
    cpuFrameMs: 2.4,
    gpuFrameMs: 1.9,
  };

  const mock = {
    activeBackend: 'webgpu' as const,
    getActiveBackend: () => 'webgpu' as const,
    getCamera: () => ({
      setPreset() {},
      setProjection() {},
    }),
    applyConfig() {},
    applyView() {},
    setCameraPreset() {},
    setCameraProjection() {},
    setOverlayVisibility(patch: Record<string, unknown>) {
      if (typeof patch.elasticLayer === 'boolean' || typeof patch.linkageLayer === 'boolean') {
        forceLayers = {
          elasticLayer: typeof patch.elasticLayer === 'boolean' ? patch.elasticLayer : forceLayers.elasticLayer,
          linkageLayer: typeof patch.linkageLayer === 'boolean' ? patch.linkageLayer : forceLayers.linkageLayer,
        };
      }
    },
    setForceLayers(patch: Partial<typeof forceLayers>) {
      forceLayers = { ...forceLayers, ...patch };
    },
    getForceLayers: () => forceLayers,
    applyGraphicsSettings(next: Record<string, unknown>) {
      gfxTelemetry = { ...gfxTelemetry, ...(next as Partial<typeof gfxTelemetry>) };
    },
    getGraphicsTelemetry: () => gfxTelemetry,
    hoverSubsystem() {
      hovered = 'frontTorsion';
      return hovered;
    },
    pickSubsystem() {
      return 'frontTorsion' as SubsystemId;
    },
    clearSubsystemHover() {
      hovered = null;
    },
    getPickingStats() {
      return {
        boxCount: 17,
        lastPickMs: 0.04,
        lastHitSubsystem: hovered,
        raycasterCalls: 0,
      };
    },
    async renderFrame() {
      return {
        backend: 'webgpu' as const,
        qualityPreset: 'balanced' as const,
        drawCalls: 18,
        mainSceneDrawCalls: 16,
        shadowDrawCalls: 2,
        postProcessingPasses: 1,
        drawCallBreakdown: { mainScene: 16, shadow: 2, postProcessing: 1, total: 18 },
        triangles: 42000,
        gpuFrameMs: 1.9,
        cpuFrameMs: 2.4,
        lifecycle: { liveGeometries: 10, liveMaterials: 8, liveTextures: 4, liveRenderTargets: 1 },
      };
    },
    resize() {},
    async captureFrameCanvas() {
      return canvas;
    },
    dispose() {
      canvas.remove();
    },
  };

  return mock as unknown as RendererEngine;
}

async function runMockPresetCompare(request: PresetCompareRequest): Promise<PresetCompareResult> {
  const items = request.presets.map((p, idx) => {
    const words = createSyntheticTelemetrySamples(240, 1.0 + idx * 0.08);
    return {
      id: p.id,
      label: p.label,
      sampleCount: 240,
      durationS: 2.39,
      truncatedByStop: false,
      totalDistanceM: 112.4,
      summary: null,
      words,
    };
  });
  return {
    version: 1,
    stride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
    sampleHz: 100,
    stepHz: 500,
    buffer: new ArrayBuffer(0),
    items,
  };
}

function createDetachedHarnessHost(): DetachedOscilloscopeHost {
  const [channelGroup, setChannelGroup] = createSignal<OscilloscopeChannelGroupId>('loads');
  const [compareEnabled, setCompareEnabled] = createSignal(true);
  const [baseline, setBaseline] = createSignal<{ label: string; sampleCount: number } | null>({
    label: 'Harness Pin A',
    sampleCount: 240,
  });
  const [viewport, setViewport] = createSignal<WaveformViewportSnapshot | null>({
    viewStartSec: 0,
    viewWindowSec: 6.0,
    viewEndSec: 6.0,
    totalDurationSec: 6.0,
    autoFollow: true,
    yMin: 0,
    yMax: 5500,
    cssWidth: 720,
    cssHeight: 220,
    dpr: 1,
    plotRect: { x: 44, y: 10, width: 660, height: 184 },
    xTicks: [{ value: 0, normPos: 0 }, { value: 6, normPos: 1 }],
    yTicks: [{ value: 0, normPos: 0 }, { value: 5500, normPos: 1 }],
  });

  const frictionState: FrictionCirclesStateSnapshot = {
    fRefN: 4500,
    simTime: 1.55,
    trailCounts: [24, 24, 24, 24],
    corners: [
      { key: 'FL', fx: -420, fy: 1120, fMax: 4200, usage: 0.28, state: 'NORMAL', color: OSCILLOSCOPE_PALETTE.frictionStates.NORMAL, label: 'GRIP', wheelSpeedKph: 190 },
      { key: 'FR', fx: -410, fy: 1180, fMax: 4260, usage: 0.29, state: 'NORMAL', color: OSCILLOSCOPE_PALETTE.frictionStates.NORMAL, label: 'GRIP', wheelSpeedKph: 190 },
      { key: 'RL', fx: 360, fy: 1320, fMax: 4860, usage: 0.72, state: 'NORMAL', color: OSCILLOSCOPE_PALETTE.frictionStates.NORMAL, label: 'GRIP', wheelSpeedKph: 190 },
      { key: 'RR', fx: 350, fy: 1360, fMax: 4920, usage: 0.96, state: 'SLIDE', color: OSCILLOSCOPE_PALETTE.frictionStates.SLIDE, label: 'SLIDE', wheelSpeedKph: 190 },
    ],
  };

  const viewModel: OscilloscopeViewModel = {
    channelGroup,
    units: () => 'N',
    sourceMode: () => 'live',
    running: () => true,
    isReplay: () => false,
    sampleCount: () => 240,
    durationSec: () => 2.4,
    cursorIndex: () => 155,
    hoverIndex: () => null,
    cursorReadout: () => null,
    viewport,
    activeSummary: (): SeriesSummary | null => null,
    summaryDelta: () => null,
    baseline,
    compareEnabled,
    frictionState: () => frictionState,
    busyIo: () => false,
    framesReceived: () => 12,
    bridgeError: () => null,
    mountWaveformCanvas: () => () => {},
    mountFrictionCanvas: () => () => {},
    setChannelGroup,
    zoomIn: () => setViewport((v) => (v ? { ...v, viewWindowSec: Math.max(0.5, v.viewWindowSec * 0.5) } : v)),
    zoomOut: () => setViewport((v) => (v ? { ...v, viewWindowSec: Math.min(60, v.viewWindowSec * 2) } : v)),
    resetView: () => setViewport((v) => (v ? { ...v, viewWindowSec: 6.0 } : v)),
    returnToLive: () => {},
    pinBaselineA: () => setBaseline({ label: 'Pin A', sampleCount: 240 }),
    clearBaselineA: () => setBaseline(null),
    setCompareEnabled,
  };

  return {
    viewModel,
    connect() {},
    dispose() {},
    redock() {
      (window as unknown as { __FS01_DETACHED_REDOCKED__?: boolean }).__FS01_DETACHED_REDOCKED__ = true;
    },
  };
}

const root = document.getElementById('app');
const params = new URLSearchParams(window.location.search);
const mode = params.get('mode') === 'detached-osc' ? 'detached-osc' : 'workstation';

if (root) {
  if (mode === 'detached-osc') {
    const host = createDetachedHarnessHost();
    render(
      () => <DetachedOscilloscopeApp palette={OSCILLOSCOPE_PALETTE} createController={() => host} />,
      root,
    );
    (window as unknown as { __FS01_UI_HARNESS__?: unknown }).__FS01_UI_HARNESS__ = {
      ready: true,
      mode: 'detached-osc',
    };
  } else {
    const store = createWorkstationStore({
      storage: null,
      clientFactory: createHarnessWorkerClient,
      rendererFactory: createMockRenderer,
      presetCompareRunner: runMockPresetCompare,
      autoStart: false,
      capabilities: { nativeFileDialog: false, oscPopout: true, nativeSweep: false },
    });

    // Open a default tuning tab and drain initial synthetic samples so every zone is populated immediately.
    store.setupTabs.openTab('frontTorsion');
    store.setupTabs.openTab('aeroWings');

    render(() => <App store={store} palette={OSCILLOSCOPE_PALETTE} />, root);
    store.markShellMounted();

    void store.bootWorker().then(() => {
      store.oscilloscopeStack.drainFromBackend();
      store.oscilloscopeStack.renderFrame();
      (window as unknown as { __FS01_UI_HARNESS__?: unknown }).__FS01_UI_HARNESS__ = {
        ready: true,
        mode: 'workstation',
        store,
      };
    });
  }
}
