import { render } from 'solid-js/web';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createTrackGeometrySnapshot,
  hasActiveExcitation,
  type BackendReady,
  type EpisodeBundleV1,
  type EpisodeSolveRequest,
  type EpisodeTrackDataV1,
  type PhysicsWorkerClient,
  type SelfTestItem,
  type SelfTestReport,
  type StaticFeatures,
  type SubsystemId,
  type TrackGeometrySnapshot,
  type ViewportObserverState,
} from '@fs01/protocol';
import { OSCILLOSCOPE_PALETTE } from '@fs01/oscilloscope';
import type {
  CameraPresetName,
  CameraProjection,
  RendererEngine,
  RendererInitOptions,
} from '@fs01/renderer';
import '../../src/ui/styles/index.css';
import App from '../../src/App';
import {
  CAMERA_PRESET_DEFAULT_PROJECTION,
  createWorkstationStore,
} from '../../src/app/composition/workstation';
import { createDefaultRigConfig } from '../../src/domain/persistence/defaults';
import type { EpisodeSolverHost } from '../../src/domain/ports/episode-solver';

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
    if (count > 1 && i >= 40 && i <= 180) flags |= TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE;
    if (count > 1 && i === 112) flags |= TELEMETRY_SAMPLE_FLAGS.BOTTOMED;
    if (count > 1 && i === 155) {
      // Encode rear_oversteer_spin (departure code 2 in bits 6..8)
      flags |= 2 << TELEMETRY_SAMPLE_FLAGS.DEPARTURE_SHIFT;
    }
    words[base + O.flags] = flags;

    const speed = count <= 1 ? 0 : Math.max(85, 220 - Math.max(0, t - 0.4) * 58 * offsetScale);
    words[base + O.speed_kph] = speed;
    words[base + O.pos_x_m] = t * 48;
    words[base + O.heave_mm] = count <= 1 ? 0 : -4.2 * Math.sin(t * 4.5) * offsetScale;
    words[base + O.pitch_deg] = count <= 1 ? 0 : -0.8 * Math.sin(t * 3.0);
    words[base + O.roll_deg] = count <= 1 ? 0 : 1.2 * Math.sin(t * 2.6) * offsetScale;
    words[base + O.rh_f_mm] = count <= 1
      ? 28.0
      : Math.max(2.5, 24 - 16 * Math.exp(-((t - 1.12) ** 2) / 0.06) * offsetScale);
    words[base + O.rh_r_mm] = count <= 1 ? 42.0 : 44 + 8 * Math.sin(t * 2.2);
    words[base + O.accel_long_g] = count <= 1 ? 0 : (t > 0.4 && t < 2.0 ? -2.4 * offsetScale : 0.15);
    words[base + O.accel_lat_g] = count <= 1 ? 0 : 1.55 * Math.sin(t * 1.8) * offsetScale;
    words[base + O.yaw_rate_deg] = count <= 1 ? 0 : 18 * Math.sin(t * 1.9);
    words[base + O.sideslip_deg] = count <= 1 ? 0 : (i >= 150 ? -18.5 : -2.1 * Math.sin(t * 2));
    words[base + O.downforce_n] = count <= 1 ? 0 : 8800 * (speed / 220) ** 2;
    words[base + O.drag_n] = count <= 1 ? 0 : 2400 * (speed / 220) ** 2;
    words[base + O.aero_balance_dyn_pct] = 45.2 + (count <= 1 ? 0 : 1.8 * Math.sin(t * 2));

    for (let c = 0; c < 4; c += 1) {
      const fz = count <= 1
        ? (c < 2 ? 3920 : 4580) * offsetScale
        : (3400 + (c < 2 ? 900 : -400) * Math.sin(t * 3.1 + c * 0.5)) * offsetScale;
      words[base + O.loads + c] = fz;
      words[base + O.rem_gap_mm + c] = count <= 1
        ? 20.0
        : Math.max(1.2, 18 - 14 * Math.exp(-((t - 1.12) ** 2) / 0.08));
      words[base + O.wheel_kph + c] = count <= 1
        ? 0
        : speed - (c === 0 && i > 100 && i < 120 ? 18 : 0);
      words[base + O.tire_fx + c] = count <= 1 ? 0 : -1400 * offsetScale;
      words[base + O.tire_fy + c] = count <= 1 ? 0 : 1850 * Math.sin(t * 1.8);
      words[base + O.tire_fmax + c] = 4200;
      words[base + O.tire_usage + c] = count <= 1
        ? 0.05
        : Math.min(1.05, 0.55 + 0.48 * Math.exp(-((t - 1.55) ** 2) / 0.12));
      words[base + O.torsion_torque_nm + c] = count <= 1 ? 260 : 420 + 260 * Math.sin(t * 3.5 + c);
      words[base + O.grip_scale + c] = count > 1 && c % 2 === 1 && t > 0.8 && t < 1.6 ? 0.45 : 1.0;
    }
    words[base + O.arb_torque_nm + 0] = count <= 1 ? 0 : 210 * Math.sin(t * 2.6);
    words[base + O.arb_torque_nm + 1] = count <= 1 ? 0 : 175 * Math.sin(t * 2.6);
  }
  return words;
}

function createSyntheticFrames(count: number, offsetScale = 1.0): Float64Array {
  const frames = new Float64Array(count * FRAME_PAIR_WORD_COUNT);
  for (let i = 0; i < count; i += 1) {
    const base = i * FRAME_PAIR_WORD_COUNT;
    const t = i * 0.01;
    frames[base + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
    frames[base + CORE_FRAME_OFFSETS.sim_time] = t;
    frames[base + CORE_FRAME_OFFSETS.body_quat] = 1;
    frames[base + CORE_FRAME_OFFSETS.body_pos + 1] = count <= 1 ? 0.028 : 0.028 - 0.006 * Math.sin(t * 4.5) * offsetScale;
    frames[base + CORE_FRAME_OFFSETS.vel_road + 0] = count <= 1 ? 0 : (220 / 3.6) * offsetScale;
    for (let w = 0; w < 4; w += 1) {
      frames[base + CORE_FRAME_OFFSETS.wheel_quat + w * 4] = 1;
    }
  }
  return frames;
}

function createHarnessEpisodeSolver(): EpisodeSolverHost {
  return {
    backendKind: 'custom',
    async solve(request: EpisodeSolveRequest, options) {
      const dynamic = hasActiveExcitation(request.program);
      const sampleCount = dynamic ? 240 : 1;
      const sampleHz = 100;
      const totalDurationS = dynamic ? (sampleCount - 1) / sampleHz : 0;
      const activeDurationS = dynamic ? 1.8 : 0;

      const tracks: EpisodeTrackDataV1[] = request.tracks.map((tr, idx) => {
        const scale = 1.0 + idx * 0.08;
        const telemetryF64 = createSyntheticTelemetrySamples(sampleCount, scale);
        const framesF64 = createSyntheticFrames(sampleCount, scale);
        const geometrySnapshot: TrackGeometrySnapshot = {
          ...createTrackGeometrySnapshot({
            spec: tr.spec,
            setup: tr.setup,
            condition: request.condition,
          }),
          configSnapshot: {
            ...createDefaultRigConfig(),
            spec: { ...tr.spec },
            setup: { ...tr.setup },
            condition: { ...request.condition, venue: 'rig' },
            input: {
              ...createDefaultRigConfig().input,
              program: request.program,
            },
          },
        };
        return {
          id: tr.id,
          label: tr.label,
          sampleCount,
          activeDurationS,
          totalDurationS,
          truncatedByStop: false,
          truncatedDistanceM: null,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot,
          staticFeatures: createSyntheticStaticFeatures(),
          summary: null,
          framesF64,
          telemetryF64,
        };
      });

      if (dynamic && options?.onProgress && tracks[0]) {
        const first = tracks[0];
        const half = Math.floor(sampleCount / 2);
        options.onProgress({
          episodeEpoch: request.episodeEpoch,
          trackIndex: 0,
          trackId: first.id,
          startSampleIndex: 0,
          chunkSampleCount: half,
          solvedSampleCount: half,
          totalSampleCount: sampleCount,
          progress: 0.5,
          framesBuffer: first.framesF64.slice(0, half * FRAME_PAIR_WORD_COUNT).buffer,
          telemetryBuffer: first.telemetryF64.slice(0, half * TELEMETRY_SAMPLE_V6_WORD_COUNT).buffer,
        });
      }

      const bundle: EpisodeBundleV1 = {
        version: 1,
        episodeEpoch: request.episodeEpoch,
        sourceKind: 'live-experiment',
        mode: dynamic ? 'dynamic' : 'steady_trim',
        stepHz: request.stepHz,
        sampleHz,
        frameStride: 174,
        telemetryStride: 84,
        buffer: new ArrayBuffer(0),
        byteOffset: 0,
        byteLength: 0,
        tracks,
      };
      return {
        episodeEpoch: request.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle,
        solveDurationMs: 4.2,
      };
    },

    async cancel(episodeEpoch) {
      return { episodeEpoch, cancelled: true };
    },

    async decodeReplay(request) {
      const sampleCount = 180;
      const sampleHz = 100;
      const def = createDefaultRigConfig();
      const importedSetup = { ...def.setup, wheelRateF: 196 };
      const importedCondition = { ...def.condition, venue: 'rig' as const, regime: 'cruise' as const, speedKph: 205 };
      const track: EpisodeTrackDataV1 = {
        id: 'imported-file',
        label: request.fileName ?? 'Imported Replay',
        sampleCount,
        activeDurationS: 1.4,
        totalDurationS: (sampleCount - 1) / sampleHz,
        truncatedByStop: false,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot: {
          ...createTrackGeometrySnapshot({
            spec: def.spec,
            setup: importedSetup,
            condition: importedCondition,
          }),
          configSnapshot: {
            ...def,
            setup: importedSetup,
            condition: importedCondition,
          },
        },
        staticFeatures: createSyntheticStaticFeatures(),
        summary: null,
        framesF64: createSyntheticFrames(sampleCount, 1.0),
        telemetryF64: createSyntheticTelemetrySamples(sampleCount, 1.0),
      };
      const bundle: EpisodeBundleV1 = {
        version: 1,
        episodeEpoch: request.episodeEpoch,
        sourceKind: 'imported-file',
        mode: 'dynamic',
        stepHz: 500,
        sampleHz,
        frameStride: 174,
        telemetryStride: 84,
        buffer: new ArrayBuffer(0),
        byteOffset: 0,
        byteLength: 0,
        tracks: [track],
      };
      return {
        episodeEpoch: request.episodeEpoch,
        status: 'ready',
        bundle,
        solveDurationMs: 2.0,
      };
    },

    async runSelfTests() {
      return createSyntheticSelfTestReport();
    },

    async dispose() {},
  };
}

function createHarnessWorkerClient(): PhysicsWorkerClient {
  let config = createDefaultRigConfig();
  let revisions = { geometryRevision: 1, setupRevision: 1 };
  const core = new Float64Array(CORE_FRAME_WORD_COUNT);
  core[CORE_FRAME_OFFSETS.body_quat] = 1;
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
      return { revisions, inputEventSeq: 1, input: config.input };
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
        simTime: 0,
        read(cb: (c: Float64Array, e: Float64Array) => void) {
          cb(core, extension);
        },
        release() {},
      };
    },
    drainTelemetrySamples() {
      return null;
    },
    async runSelfTests() {
      return createSyntheticSelfTestReport();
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

  let forceLayers = { elasticLayer: false, linkageLayer: false };
  let opaqueBody = true;
  let hovered: SubsystemId | null = null;
  let camPreset: CameraPresetName = 'threeQuarter';
  let camProjection: CameraProjection = 'perspective';
  let trackGeometry: TrackGeometrySnapshot | null = null;

  const cameraController = {
    get preset() {
      return camPreset;
    },
    get projection() {
      return camProjection;
    },
    setPreset(preset: CameraPresetName) {
      camPreset = preset;
      camProjection = CAMERA_PRESET_DEFAULT_PROJECTION[preset] ?? 'perspective';
    },
    setProjection(projection: CameraProjection) {
      camProjection = projection;
    },
    isSettled() {
      return true;
    },
  };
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
    cameraController,
    getCamera: () => cameraController,
    applyConfig() {},
    applyView() {},
    setTrackGeometrySnapshot(snapshot: TrackGeometrySnapshot) {
      trackGeometry = snapshot;
    },
    getTrackGeometry: () => trackGeometry,
    setViewportState(patch: Partial<ViewportObserverState>) {
      if (typeof patch.opaqueBody === 'boolean') opaqueBody = patch.opaqueBody;
      if (typeof patch.elasticLayer === 'boolean' || typeof patch.linkageLayer === 'boolean') {
        forceLayers = {
          elasticLayer: typeof patch.elasticLayer === 'boolean' ? patch.elasticLayer : forceLayers.elasticLayer,
          linkageLayer: typeof patch.linkageLayer === 'boolean' ? patch.linkageLayer : forceLayers.linkageLayer,
        };
      }
      if (patch.cameraPreset) cameraController.setPreset(patch.cameraPreset);
      if (patch.cameraProjection) cameraController.setProjection(patch.cameraProjection);
    },
    setCameraPreset(preset: CameraPresetName) {
      cameraController.setPreset(preset);
    },
    setCameraProjection(projection: CameraProjection) {
      cameraController.setProjection(projection);
    },
    setOverlayVisibility(patch: Record<string, unknown>) {
      if (typeof patch.opaqueBody === 'boolean') {
        opaqueBody = patch.opaqueBody;
      }
      if (typeof patch.elasticLayer === 'boolean' || typeof patch.linkageLayer === 'boolean') {
        forceLayers = {
          elasticLayer: typeof patch.elasticLayer === 'boolean' ? patch.elasticLayer : forceLayers.elasticLayer,
          linkageLayer: typeof patch.linkageLayer === 'boolean' ? patch.linkageLayer : forceLayers.linkageLayer,
        };
      }
    },
    getOverlayVisibility: () => ({ ...forceLayers, opaqueBody }),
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
        obbCount: 17,
        subsystemCount: 11,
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

const root = document.getElementById('app');

if (root) {
  const store = createWorkstationStore({
    storage: null,
    clientFactory: createHarnessWorkerClient,
    episodeSolver: createHarnessEpisodeSolver(),
    rendererFactory: createMockRenderer,
    autoStart: false,
    capabilities: { nativeFileDialog: false, nativeSweep: false },
  });

  // Open two default tuning tabs so the bottom-left bench is populated immediately.
  store.setupTabs.openTab('frontTorsion');
  store.setupTabs.openTab('aeroWings');

  render(() => <App store={store} palette={OSCILLOSCOPE_PALETTE} />, root);
  store.markShellMounted();

  void store.bootWorker().then(() => {
    store.oscilloscopeStack.renderFrame();
    (window as unknown as { __FS01_UI_HARNESS__?: unknown }).__FS01_UI_HARNESS__ = {
      ready: true,
      mode: 'workstation',
      store,
      async importSampleReplay(fileName = 'sample-lap.fs01replay') {
        const bytes = new TextEncoder().encode('FS01RPL5-HARNESS-MOCK');
        return store.oscilloscopeStack.importReplayFile(bytes, fileName);
      },
    };
  });
}
