import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createEmptyExcitationProgram,
  createTrackGeometrySnapshot,
  encodeEpisodeBundle,
  encodeTelemetrySampleFlags,
  type EpisodeBundleV1,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type GraphicsSettingsV1,
  type SubsystemId,
  type TrackGeometrySnapshot,
  type ViewportObserverState,
  type WorkerEndpoint,
} from '@fs01/protocol';
import type { KeypointAnchor } from '@fs01/oscilloscope';
import {
  CAMERA_PRESETS,
  type CameraPresetName,
  type CameraProjection,
  type ForceVisualizationLayers,
  type GraphicsTelemetryStats,
  type PickingStats,
  type RenderFrameOptions,
  type RendererEngine,
  type RendererOverlayVisibility,
} from '@fs01/renderer';
import {
  PLAYBACK_RATES,
  RIG_DEFAULTS,
} from '../src/domain/persistence/defaults';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import {
  createEpisodeWorkerClient,
  solveEpisodeBundleWasm,
  type EpisodeWorkerClient,
} from '../src/runtime/episode-client';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import {
  computeFpsCapIntervalMs,
  createWorkstationStore,
} from '../src/app/composition/workstation';

const wasmBytes = Uint8Array.from(
  readFileSync(new URL('../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url)),
);
const bindingsPromise = instantiateWasmBindings(wasmBytes);

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

async function waitUntil(cond: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

function createConnectedEpisodeWorker(): {
  episodeClient: EpisodeWorkerClient;
  runtime: PhysicsWorkerRuntime;
  getPostMessageCount(): number;
  resetPostMessageCount(): void;
  close(): Promise<void>;
} {
  const channel = new MessageChannel();
  let postCount = 0;
  const workerHost: WorkerHost = {
    onmessage: null,
    postMessage(message, transfer = []) {
      channel.port2.postMessage(message, transfer as ArrayBuffer[]);
    },
  };
  const clientEndpoint: WorkerEndpoint = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(message, transfer = []) {
      postCount += 1;
      channel.port1.postMessage(message, transfer as ArrayBuffer[]);
    },
    terminate() {},
  };
  channel.port1.on('message', (data) => clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>));
  channel.port2.on('message', (data) => workerHost.onmessage?.({ data } as MessageEvent<unknown>));
  channel.port1.start();
  channel.port2.start();

  const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
  const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
  const episodeClient = createEpisodeWorkerClient({
    endpoint: clientEndpoint,
    timeoutMs: 20_000,
  });

  return {
    episodeClient,
    runtime,
    getPostMessageCount: () => postCount,
    resetPostMessageCount: () => {
      postCount = 0;
    },
    async close() {
      await episodeClient.dispose();
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

function createM2MockRenderer() {
  let graphics: GraphicsSettingsV1 = { ...DEFAULT_GRAPHICS_SETTINGS };
  let overlay: RendererOverlayVisibility = {
    opaqueBody: true,
    elasticLayer: false,
    linkageLayer: false,
    showLabels: false,
    showLoads: true,
    showTireForces: true,
    showCG: true,
    showAeroCoP: true,
    showAeroFlow: true,
  };
  let trackGeometry: TrackGeometrySnapshot | null = null;
  let viewportState: Partial<ViewportObserverState> = {};
  let camPreset: CameraPresetName = 'threeQuarter';
  let camProjection: CameraProjection = 'perspective';
  let visualSettled = true;
  const trackGeometryHistory: TrackGeometrySnapshot[] = [];
  const renderCalls: Array<{
    frame: { frameSeq: number; simTime: number; core: Float64Array; extension: Float64Array } | null;
    wallDtS: number;
    options: RenderFrameOptions | undefined;
  }> = [];

  const cameraController = {
    get preset() {
      return camPreset;
    },
    get projection() {
      return camProjection;
    },
    setPreset: vi.fn((preset: CameraPresetName) => {
      camPreset = preset;
      camProjection = CAMERA_PRESETS[preset]?.projection ?? 'perspective';
    }),
    setProjection: vi.fn((projection: CameraProjection) => {
      camProjection = projection;
    }),
    setDragging: vi.fn(),
    orbitBy: vi.fn(),
    panBy: vi.fn(),
    zoomAt: vi.fn(),
    isSettled: () => visualSettled,
  };

  const mock = {
    getActiveBackend: () => 'webgpu' as const,
    setRenderBackend: vi.fn(async (backend: 'auto' | 'webgpu' | 'webgl2') => (backend === 'webgl2' ? 'webgl2' : 'webgpu')),
    setTrackGeometry: vi.fn((snapshot: TrackGeometrySnapshot) => {
      trackGeometry = snapshot;
      trackGeometryHistory.push(snapshot);
      return snapshot;
    }),
    getTrackGeometry: () => trackGeometry,
    setViewportState: vi.fn((patch: Partial<ViewportObserverState>) => {
      viewportState = { ...viewportState, ...patch };
      overlay = {
        opaqueBody: patch.opaqueBody ?? overlay.opaqueBody,
        elasticLayer: patch.elasticLayer ?? overlay.elasticLayer,
        linkageLayer: patch.linkageLayer ?? overlay.linkageLayer,
        showLabels: patch.showLabels ?? overlay.showLabels,
        showLoads: patch.showLoads ?? overlay.showLoads,
        showTireForces: patch.showTireForces ?? overlay.showTireForces,
        showCG: patch.showCG ?? overlay.showCG,
        showAeroCoP: patch.showAeroCoP ?? overlay.showAeroCoP,
        showAeroFlow: patch.showAeroFlow ?? overlay.showAeroFlow,
      };
      return viewportState;
    }),
    setOverlayVisibility: vi.fn((patch: Partial<RendererOverlayVisibility>) => {
      overlay = { ...overlay, ...patch };
      return { ...overlay };
    }),
    setForceLayers: vi.fn((layers: Partial<ForceVisualizationLayers>) => {
      overlay = { ...overlay, ...layers };
      return { elasticLayer: overlay.elasticLayer, linkageLayer: overlay.linkageLayer };
    }),
    applyGraphicsSettings: vi.fn((patch: Partial<GraphicsSettingsV1>) => {
      graphics = { ...graphics, ...patch };
      return { ...graphics };
    }),
    getGraphicsSettings: () => ({ ...graphics }),
    getTargetFrameIntervalMs: vi.fn(() => computeFpsCapIntervalMs(graphics.fpsCap)),
    getGraphicsTelemetry: (): GraphicsTelemetryStats => ({
      backend: 'webgpu',
      adapterName: 'Mock M2 Adapter',
      adapterVendor: 'mock',
      adapterArchitecture: 'mock',
      maxTextureDimension2D: 8192,
      effectiveRenderWidth: 1280,
      effectiveRenderHeight: 720,
      effectiveRenderScalePct: graphics.renderScalePct,
      clampedByHardwareLimit: false,
      shadowResolution: graphics.shadowResolution,
      geometryTier: graphics.geometryTier,
      antiAliasing: graphics.antiAliasing,
      gtaoTier: graphics.gtaoTier,
      bloomIntensity: graphics.bloomIntensity,
      fpsCap: graphics.fpsCap,
      targetFrameIntervalMs: computeFpsCapIntervalMs(graphics.fpsCap),
      fps: 120,
      cpuFrameMs: 1.0,
      gpuFrameMs: 1.2,
    }),
    isVisualSettled: vi.fn(() => visualSettled),
    hoverSubsystem: vi.fn((): SubsystemId | null => null),
    pickSubsystem: vi.fn((): SubsystemId | null => null),
    getPickingStats: (): PickingStats => ({ obbCount: 17, subsystemCount: 11, raycasterCalls: 0 }),
    cameraController,
    getCamera: () => cameraController,
    resize: vi.fn(),
    renderFrame: vi.fn(async (
      frame: { frameSeq: number; simTime: number; core: Float64Array; extension: Float64Array } | null,
      wallDtS: number,
      opts?: RenderFrameOptions,
    ) => {
      renderCalls.push({
        frame: frame
          ? {
              frameSeq: frame.frameSeq,
              simTime: frame.simTime,
              core: new Float64Array(frame.core),
              extension: new Float64Array(frame.extension),
            }
          : null,
        wallDtS,
        options: opts ? { ...opts } : undefined,
      });
      return {};
    }),
    dispose: vi.fn(),
  };

  return {
    engine: mock as unknown as RendererEngine,
    mock,
    setVisualSettled: (settled: boolean) => {
      visualSettled = settled;
    },
    getTrackGeometry: () => trackGeometry,
    trackGeometryHistory,
    renderCalls,
    getOverlay: () => overlay,
  };
}

function makeShortRoadProgram(spanS = 0.8, tailS = 0.2) {
  const prog = createEmptyExcitationProgram('time_t', spanS);
  prog.startTime = 0;
  prog.tailDurationS = tailS;
  const bump = {
    keyframes: [
      { x: 0, y: 0 },
      { x: Math.min(0.15, spanS * 0.25), y: 0 },
      { x: Math.min(0.45, spanS * 0.65), y: 0 },
      { x: spanS, y: 0 },
    ],
    segments: [
      { kind: 'linear' as const },
      { kind: 'bump' as const, amplitude: 24 },
      { kind: 'linear' as const },
    ],
    clampOutside: true,
  };
  prog.road = {
    dispatchMode: 'left',
    corners: [bump, null, bump, null],
  };
  return prog;
}

function makeSyntheticBundle(params: {
  episodeEpoch: number;
  mode: 'steady_trim' | 'dynamic';
  sampleCount: number;
  activeDurationS: number;
  totalDurationS: number;
  truncatedByStop?: boolean;
  truncatedDistanceM?: number | null;
  divergedAtSample?: number | null;
  failureReason?: string | null;
  spec?: typeof RIG_DEFAULTS.spec;
  setup?: typeof RIG_DEFAULTS.setup;
  flagSampleIndex?: number;
}): EpisodeBundleV1 {
  const sampleCount = params.sampleCount;
  const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
  const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  for (let i = 0; i < sampleCount; i += 1) {
    const fBase = i * FRAME_PAIR_WORD_COUNT;
    const t = i * 0.01;
    framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = t;
    framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
    framesF64[fBase + CORE_FRAME_OFFSETS.normal_load + 0] = 2200 + i * 10;
    const tBase = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
    telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.t] = t;
    telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.speed_kph] = Math.max(0, 180 - i * 2);
    telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.loads + 0] = 2200 + i * 10;
    if (params.flagSampleIndex !== undefined && i === params.flagSampleIndex) {
      telemetryF64[tBase + TELEMETRY_SAMPLE_V6_OFFSETS.flags] = encodeTelemetrySampleFlags({
        departureKind: 'wheel_lockup',
        lockWheel: 'FL',
      });
    }
  }
  const spec = params.spec ?? { ...RIG_DEFAULTS.spec };
  const setup = params.setup ?? { ...RIG_DEFAULTS.setup };
  return {
    version: 1,
    episodeEpoch: params.episodeEpoch,
    mode: params.mode,
    sourceKind: 'live-experiment',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(0),
    byteOffset: 0,
    byteLength: 0,
    tracks: [
      {
        id: 'primary',
        label: 'Primary',
        sampleCount,
        activeDurationS: params.activeDurationS,
        totalDurationS: params.totalDurationS,
        truncatedByStop: Boolean(params.truncatedByStop),
        truncatedDistanceM: params.truncatedDistanceM ?? null,
        divergedAtSample: params.divergedAtSample ?? null,
        failureReason: params.failureReason ?? null,
        geometrySnapshot: createTrackGeometrySnapshot({
          spec,
          setup,
          condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
        }),
        staticFeatures: null,
        summary: null,
        framesF64,
        telemetryF64,
      },
    ],
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('v0.10.0 M4 Dual State-Machine & Unified Transport State-Transition Matrix', () => {
  it('Matrix 1: step back -10ms -> change spring stiffness -> re-solve succeeds with ZERO E_BUSY and exact millisecond cursor preservation min(t_prev, T_new)', async () => {
    const conn = createConnectedEpisodeWorker();
    const mockRenderer = createM2MockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeWorkerClient: conn.episodeClient,
      rendererFactory: async () => mockRenderer.engine,
      dynamicDebounceMs: 25,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);
      expect(store.physicsEpisode.mode()).toBe('steady_trim');
      expect(store.transport.playState()).toBe('paused');
      expect(store.replaySession()).toBeNull();

      // Configure a 1.0s dynamic episode (0.8s span + 0.2s tail = 101 samples).
      const prog = makeShortRoadProgram(0.8, 0.2);
      await store.excitationTabs.updateCondition({ regime: 'cruise', speedKph: 160, speedHold: true });
      store.excitationTabs.openDimension('road');
      store.excitationTabs.setSpan(0.8);
      store.excitationTabs.setTailDuration(0.2);
      store.excitationTabs.setCurve({ dimension: 'road', corner: 0 }, prog.road!.corners[0]!);
      await store.physicsEpisode.solveNow({ resetCursor: true });

      expect(store.physicsEpisode.mode()).toBe('dynamic');
      expect(store.physicsEpisode.status()).toBe('ready');
      expect(store.transport.durationS()).toBeCloseTo(1.0, 6);
      expect(store.transport.playState()).toBe('paused');

      // Seek to t = 0.500s, then step backward -10ms to t = 0.490s (zero Worker IPC, zero replaySession!).
      store.transport.seekTime(0.50, true);
      expect(store.transport.cursorSampleIndex()).toBe(50);
      conn.resetPostMessageCount();
      store.transport.step(-1);
      expect(conn.getPostMessageCount()).toBe(0);
      expect(store.transport.cursorSampleIndex()).toBe(49);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.49, 6);
      expect(store.replaySession()).toBeNull();

      const epochBefore = store.physicsEpisode.episodeEpoch();
      const loadBefore = store.physicsEpisode.bundle()!.tracks[0]!.telemetryF64[
        49 * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.loads
      ]!;

      // Mutate front spring stiffness while paused at t = 0.490s -> debounced auto-solve completes with ZERO E_BUSY!
      await store.setupTabs.updateSetupField('wheelRateF', 240);
      await waitUntil(
        () => store.physicsEpisode.episodeEpoch() > epochBefore && store.physicsEpisode.status() === 'ready',
      );

      expect(store.physicsEpisode.status()).toBe('ready');
      expect(store.physicsEpisode.failureReason()).toBeNull();
      expect(store.replaySession()).toBeNull();
      expect(store.transport.playState()).toBe('paused');
      // Exact millisecond cursor preservation!
      expect(store.transport.cursorSampleIndex()).toBe(49);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.49, 6);
      expect(store.simTime()).toBeCloseTo(0.49, 6);

      const loadAfter = store.physicsEpisode.bundle()!.tracks[0]!.telemetryF64[
        49 * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.loads
      ]!;
      expect(Number.isFinite(loadBefore)).toBe(true);
      expect(Number.isFinite(loadAfter)).toBe(true);
      expect(loadAfter).not.toBeCloseTo(loadBefore, 6);

      // Now shrink duration from 1.0s to 0.30s -> cursor clamps to min(0.49, 0.30) = 0.30s!
      const epochBeforeShrink = store.physicsEpisode.episodeEpoch();
      store.excitationTabs.setSpan(0.2);
      store.excitationTabs.setTailDuration(0.1);
      await waitUntil(
        () => store.physicsEpisode.episodeEpoch() > epochBeforeShrink && store.physicsEpisode.status() === 'ready',
      );
      expect(store.transport.durationS()).toBeCloseTo(0.30, 6);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.30, 6);
      expect(store.transport.cursorSampleIndex()).toBe(30);
      expect(store.transport.playState()).toBe('paused');
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);

  it('Matrix 2: scrub oscilloscope cursor -> edit excitation keypoint -> autoSolve=true epoch preemption + progressive streaming AND autoSolve=false dirty state + geometry lock + solveNow()', async () => {
    const bindings = await bindingsPromise;
    const progressChunksSeen: EpisodeProgressChunk[] = [];
    const cancelledEpochs: number[] = [];
    const solveRequests: EpisodeSolveRequest[] = [];
    let holdFirstSolve = false;
    let releaseFirstSolve!: () => void;

    const instrumentedSolver: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req, opts) {
        solveRequests.push(req);
        if (holdFirstSolve) {
          holdFirstSolve = false;
          await new Promise<void>((resolve) => {
            releaseFirstSolve = resolve;
          });
          if (cancelledEpochs.includes(req.episodeEpoch)) {
            return { episodeEpoch: req.episodeEpoch, cancelled: true };
          }
        }
        const bundle = await solveEpisodeBundleWasm(req, bindings, (chunk) => {
          progressChunksSeen.push(chunk);
          opts?.onProgress?.(chunk);
        });
        if (cancelledEpochs.includes(req.episodeEpoch)) {
          return { episodeEpoch: req.episodeEpoch, cancelled: true };
        }
        return {
          episodeEpoch: bundle.episodeEpoch,
          cancelled: false,
          status: bundle.tracks.some((t) => t.divergedAtSample !== null) ? 'partial_diverged' : 'ready',
          bundle,
        };
      },
      async cancel(episodeEpoch) {
        cancelledEpochs.push(episodeEpoch);
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('unused');
      },
    };

    const mockRenderer = createM2MockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: instrumentedSolver,
      rendererFactory: async () => mockRenderer.engine,
      dynamicDebounceMs: 25,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);

      // Start with a 1.0s dynamic road bump episode.
      const prog = makeShortRoadProgram(0.8, 0.2);
      await store.excitationTabs.updateCondition({ regime: 'cruise', speedKph: 150, speedHold: true });
      store.excitationTabs.openDimension('road');
      store.excitationTabs.setSpan(0.8);
      store.excitationTabs.setTailDuration(0.2);
      store.excitationTabs.setCurve({ dimension: 'road', corner: 0 }, prog.road!.corners[0]!);
      await store.physicsEpisode.solveNow({ resetCursor: true });

      expect(progressChunksSeen.length).toBeGreaterThanOrEqual(2);
      expect(store.physicsEpisode.progress()).toBe(1);

      // Scrub oscilloscope cursor to sample 35 (0.350s).
      store.oscilloscopeStack.scrubToIndex(35, true);
      expect(store.transport.cursorSampleIndex()).toBe(35);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.35, 6);
      expect(store.replaySession()).toBeNull();

      // Part A (autoSolve = true): preempt an in-flight solve when a newer keypoint edit arrives!
      holdFirstSolve = true;
      store.excitationTabs.moveKeyframe({ dimension: 'road', corner: 0 }, 1, 0.18, 5);
      await waitUntil(() => store.physicsEpisode.status() === 'solving');
      const preemptedEpoch = store.physicsEpisode.episodeEpoch();

      // Rapid newer edit preempts the held solve!
      store.excitationTabs.moveKeyframe({ dimension: 'road', corner: 0 }, 2, 0.42, -4);
      const newerBundle = await store.physicsEpisode.solveNow();
      expect(newerBundle).not.toBeNull();
      expect(cancelledEpochs).toContain(preemptedEpoch);
      const winningEpoch = store.physicsEpisode.episodeEpoch();
      expect(winningEpoch).toBeGreaterThan(preemptedEpoch);

      // Release the old preempted solve -> must NOT overwrite the newer winning bundle!
      releaseFirstSolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(store.physicsEpisode.episodeEpoch()).toBe(winningEpoch);
      expect(store.physicsEpisode.status()).toBe('ready');
      expect(store.transport.cursorSampleIndex()).toBe(35);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.35, 6);

      // Part B (autoSolve = false): edits mark isDirty & status='dirty', NEVER leak uncommitted wheelbase to 3D!
      store.physicsEpisode.setAutoSolve(false);
      expect(store.physicsEpisode.autoSolve()).toBe(false);
      const solvesBeforeManual = solveRequests.length;
      const lockedWheelbaseBefore = mockRenderer.getTrackGeometry()!.spec.wheelbase;

      store.excitationTabs.addKeyframe({ dimension: 'road', corner: 0 }, 0.6, 12);
      await store.setupTabs.updateSpecField('wheelbase', 3.72);
      await new Promise<void>((r) => setTimeout(r, 60));

      expect(solveRequests.length).toBe(solvesBeforeManual);
      expect(store.physicsEpisode.isDirty()).toBe(true);
      expect(store.physicsEpisode.status()).toBe('dirty');
      // 3D renderer MUST still hold old locked wheelbase until solveNow() commits!
      expect(mockRenderer.getTrackGeometry()!.spec.wheelbase).toBeCloseTo(lockedWheelbaseBefore, 6);

      // Explicit solveNow() commits new bundle, clears dirty, locks new 3D geometry, and preserves cursor at 0.35s!
      const manualSolved = await store.physicsEpisode.solveNow();
      expect(manualSolved).not.toBeNull();
      expect(store.physicsEpisode.isDirty()).toBe(false);
      expect(store.physicsEpisode.status()).toBe('ready');
      expect(mockRenderer.getTrackGeometry()!.spec.wheelbase).toBeCloseTo(3.72, 6);
      expect(store.transport.cursorSampleIndex()).toBe(35);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.35, 6);
    } finally {
      await store.dispose();
    }
  }, 30_000);

  it('Matrix 3: 3-preset compare -> click loss-of-control flag -> switch focusTrackId -> 3D TrackGeometrySnapshot, pose, and oscilloscope focus/friction/GG update synchronously with ZERO Worker IPC', async () => {
    const conn = createConnectedEpisodeWorker();
    const mockRenderer = createM2MockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeWorkerClient: conn.episodeClient,
      rendererFactory: async () => mockRenderer.engine,
      dynamicDebounceMs: 25,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);

      // Load heavy braking + kerb excitation scenario so compare tracks have rich dynamics & keypoints.
      await store.excitationTabs.applyPreset('builtin-kerb-10m-heavy-brake', { autoInject: false });

      const presetIds = [
        'builtin-standard-2026',
        'builtin-stiff-front-antidive',
        'builtin-high-df-street',
      ] as const;
      const compareTracks = await store.oscilloscopeStack.runPresetCompare(presetIds);
      expect(compareTracks).toHaveLength(3);
      expect(store.oscilloscopeStack.sourceMode()).toBe('compare');
      expect(store.physicsEpisode.tracks()).toHaveLength(3);
      expect(store.transport.focusTrackId()).toBe(presetIds[0]);

      // Click a loss-of-control / keypoint flag -> freezes at exact sample & opens dual-layer force X-ray!
      const anchors = store.oscilloscopeStack.keypoints();
      const targetFlag: KeypointAnchor = anchors[0] ?? {
        id: 'compare-departure-flag',
        kind: 'departure',
        priority: 100,
        sampleIndex: 30,
        timeSec: 0.30,
        simTimeSec: 0.30,
        value: 1,
        unit: '',
        symbol: '⚠',
        label: '失控',
        detail: 'FL 抱死',
        color: '#ff5a52',
        normX: 0.3,
        normY: 0.5,
        screenX: 180,
        screenY: 60,
        calloutX: 180,
        calloutY: 30,
        calloutRow: 0,
      };

      // Reset IPC counter BEFORE flag click & focusTrackId switches -> MUST be strictly 0 Worker IPC!
      conn.resetPostMessageCount();
      await store.oscilloscopeStack.jumpToFlag(targetFlag);

      expect(conn.getPostMessageCount()).toBe(0);
      expect(store.transport.playState()).toBe('paused');
      expect(store.rigViewport.frozenAtFlag()?.id).toBe(targetFlag.id);
      expect(store.viewportObserver.opaqueBody()).toBe(false);
      expect(store.viewportObserver.forceLayers()).toEqual({ elasticLayer: true, linkageLayer: true });

      const readoutTrack0 = store.oscilloscopeStack.multiTrackReadout();
      expect(readoutTrack0).not.toBeNull();
      expect(readoutTrack0!.focusTrackId).toBe(presetIds[0]);
      expect(readoutTrack0!.tracks).toHaveLength(3);
      expect(readoutTrack0!.frictionCorners).not.toBeNull();
      expect(readoutTrack0!.ggPoint).not.toBeNull();
      const geom0 = mockRenderer.getTrackGeometry()!;
      expect(geom0.setup.arbFront).toBe(
        store.setupTabs.presets().find((p) => p.id === presetIds[0])!.setup.arbFront,
      );

      // Switch focusTrackId -> preset #2 (stiff-front-antidive) -> ZERO Worker IPC!
      store.transport.setFocusTrack(presetIds[1]);
      expect(conn.getPostMessageCount()).toBe(0);
      expect(store.transport.focusTrackId()).toBe(presetIds[1]);
      expect(store.oscilloscopeStack.focusTrackId()).toBe(presetIds[1]);
      const geom1 = mockRenderer.getTrackGeometry()!;
      expect(geom1.setup.arbFront).toBe(
        store.setupTabs.presets().find((p) => p.id === presetIds[1])!.setup.arbFront,
      );
      const readoutTrack1 = store.oscilloscopeStack.multiTrackReadout()!;
      expect(readoutTrack1.focusTrackId).toBe(presetIds[1]);
      expect(readoutTrack1.primary?.trackId).toBe(presetIds[1]);
      expect(store.oscilloscopeStack.frictionState()?.corners).toEqual(readoutTrack1.frictionCorners);

      // Switch focusTrackId -> preset #3 (high-df-street, C5 soft compound!) -> ZERO Worker IPC!
      store.oscilloscopeStack.setFocusTrack(presetIds[2]);
      expect(conn.getPostMessageCount()).toBe(0);
      expect(store.transport.focusTrackId()).toBe(presetIds[2]);
      const geom2 = mockRenderer.getTrackGeometry()!;
      expect(geom2.setup.tireCompound).toBe(
        store.setupTabs.presets().find((p) => p.id === presetIds[2])!.setup.tireCompound,
      );
      expect(geom2.setup.tireCompound).not.toBe(geom0.setup.tireCompound);

      // Step ±10ms & seek inside compare mode -> ZERO Worker IPC!
      store.transport.step(1);
      store.transport.step(-1);
      expect(conn.getPostMessageCount()).toBe(0);
      expect(store.replaySession()).toBeNull();
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);

  it('Matrix 4: import .fs01replay -> scrub/play -> exitImportedFile() AND cloneImportedToEditable() transitions', async () => {
    const bindings = await bindingsPromise;
    const mockRenderer = createM2MockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeBindings: bindings,
      rendererFactory: async () => mockRenderer.engine,
      dynamicDebounceMs: 15,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);

      // Build a distinctive experiment (wheelRateF = 248, tireCompound = 'C5', 0.6s road bump) & export .fs01replay.
      const prog = makeShortRoadProgram(0.4, 0.2);
      await store.setupTabs.updateSetupField('wheelRateF', 248);
      await store.setupTabs.updateSetupField('tireCompound', 'C5');
      await store.excitationTabs.updateCondition({ regime: 'cruise', speedKph: 140, speedHold: true });
      store.excitationTabs.openDimension('road');
      store.excitationTabs.setSpan(0.4);
      store.excitationTabs.setTailDuration(0.2);
      store.excitationTabs.setCurve({ dimension: 'road', corner: 0 }, prog.road!.corners[0]!);
      await store.physicsEpisode.solveNow({ resetCursor: true });

      const exported = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'gzip', false);
      expect(exported.sampleCount).toBe(61);

      // Reset editable vehicle back to baseline (wheelRateF = 160, C3, SteadyTrim).
      await store.setupTabs.resetAllToBaseline();
      await store.excitationTabs.clearProgram();
      expect(store.setupTabs.setup().wheelRateF).toBe(RIG_DEFAULTS.setup.wheelRateF);
      expect(store.physicsEpisode.mode()).toBe('steady_trim');

      // Import exported .fs01replay -> enters read-only imported-file mode without polluting editable draft!
      await store.oscilloscopeStack.importReplayFile(exported.data, 'session-a.fs01replay');
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
      expect(store.physicsEpisode.importedFileName()).toBe('session-a.fs01replay');
      expect(store.oscilloscopeStack.sourceMode()).toBe('file');
      expect(store.physicsEpisode.mode()).toBe('dynamic');
      expect(store.transport.durationS()).toBeCloseTo(0.6, 6);
      expect(store.setupTabs.setup().wheelRateF).toBe(RIG_DEFAULTS.setup.wheelRateF);
      expect(mockRenderer.getTrackGeometry()!.setup.tireCompound).toBe('C5');

      // Scrub & step inside imported-file mode.
      store.transport.seekTime(0.20, true);
      expect(store.transport.cursorSampleIndex()).toBe(20);
      store.transport.step(5);
      expect(store.transport.cursorSampleIndex()).toBe(25);

      // exitImportedFile() restores user's untouched editable SteadyTrim experiment!
      await store.physicsEpisode.exitImportedFile();
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
      expect(store.physicsEpisode.importedFileName()).toBeNull();
      expect(store.oscilloscopeStack.sourceMode()).toBe('live');
      expect(store.setupTabs.setup().wheelRateF).toBe(RIG_DEFAULTS.setup.wheelRateF);
      expect(store.physicsEpisode.mode()).toBe('steady_trim');

      // Re-import & scrub to t=0.20s, then cloneImportedToEditable() -> copies configSnapshot & solves editable!
      await store.oscilloscopeStack.importReplayFile(exported.data, 'session-b.fs01replay');
      store.transport.seekTime(0.20, true);
      expect(store.transport.cursorSampleIndex()).toBe(20);

      await store.physicsEpisode.cloneImportedToEditable();
      expect(store.physicsEpisode.sourceKind()).toBe('live-experiment');
      expect(store.physicsEpisode.importedFileName()).toBeNull();
      expect(store.setupTabs.setup().wheelRateF).toBe(248);
      expect(store.setupTabs.setup().tireCompound).toBe('C5');
      expect(store.physicsEpisode.mode()).toBe('dynamic');
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.20, 6);
      expect(store.transport.cursorSampleIndex()).toBe(20);
    } finally {
      await store.dispose();
    }
  }, 30_000);

  it('Matrix 5: SteadyTrim guard, single-shot auto-pause at T, loop wrap, partial_diverged preservation, truncatedByStop caliper/flag clamping, State Machine B isolation, demand-driven hibernation, Tauri routing, and lock-free self-tests', async () => {
    // Fake rAF harness for deterministic playback & demand-driven hibernation assertions.
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let nextRafId = 1;
    const pendingRaf = new Map<number, FrameRequestCallback>();
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      pendingRaf.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      pendingRaf.delete(id);
    }) as typeof cancelAnimationFrame;

    const flushRaf = async (nowMs: number) => {
      const entries = [...pendingRaf.entries()];
      pendingRaf.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
      await Promise.resolve();
      await Promise.resolve();
    };

    const bindings = await bindingsPromise;
    let nextScenario: 'steady' | 'dynamic_long' | 'truncated_short' | 'partial_diverged' = 'steady';
    let solveCallCount = 0;

    const scenarioSolver: EpisodeSolverHost = {
      backendKind: 'custom',
      async solve(req) {
        solveCallCount += 1;
        if (nextScenario === 'steady') {
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: makeSyntheticBundle({
              episodeEpoch: req.episodeEpoch,
              mode: 'steady_trim',
              sampleCount: 1,
              activeDurationS: 0,
              totalDurationS: 0,
            }),
          };
        }
        if (nextScenario === 'dynamic_long') {
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: makeSyntheticBundle({
              episodeEpoch: req.episodeEpoch,
              mode: 'dynamic',
              sampleCount: 251,
              activeDurationS: 2.0,
              totalDurationS: 2.5,
              flagSampleIndex: 220,
            }),
          };
        }
        if (nextScenario === 'truncated_short') {
          return {
            episodeEpoch: req.episodeEpoch,
            cancelled: false,
            status: 'ready',
            bundle: makeSyntheticBundle({
              episodeEpoch: req.episodeEpoch,
              mode: 'dynamic',
              sampleCount: 81,
              activeDurationS: 0.8,
              totalDurationS: 0.8,
              truncatedByStop: true,
              truncatedDistanceM: 34.5,
            }),
          };
        }
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'partial_diverged',
          bundle: makeSyntheticBundle({
            episodeEpoch: req.episodeEpoch,
            mode: 'dynamic',
            sampleCount: 31,
            activeDurationS: 0.3,
            totalDurationS: 0.3,
            divergedAtSample: 30,
            failureReason: 'Non-finite suspension state at sample #30',
          }),
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('unused');
      },
      async runSelfTests(config) {
        const raw = bindings.run_self_tests_for_config(JSON.stringify(config), null);
        return JSON.parse(raw);
      },
    };

    const mockRenderer = createM2MockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: scenarioSolver,
      rendererFactory: async () => mockRenderer.engine,
      dynamicDebounceMs: 10,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);

      // 5a. SteadyTrim (N=1, T=0): transport.play() strictly keeps playState='paused'.
      expect(store.physicsEpisode.mode()).toBe('steady_trim');
      expect(store.transport.durationS()).toBe(0);
      expect(store.transport.playState()).toBe('paused');
      store.transport.play();
      expect(store.transport.playState()).toBe('paused');

      // 5b. Demand-driven idle hibernation (`isVisualSettled() === true` while paused at 0 kph).
      mockRenderer.setVisualSettled(true);
      await flushRaf(0);
      expect(mockRenderer.renderCalls.length).toBe(1);
      expect(mockRenderer.renderCalls[0]!.options?.simAdvanceS).toBe(0);
      expect(mockRenderer.renderCalls[0]!.options?.steadyTrimFlowPreview).toBe(false);

      // Subsequent idle rAF ticks while paused & settled MUST hibernate (0 new renderFrame submits)!
      await flushRaf(50);
      await flushRaf(100);
      await flushRaf(150);
      expect(mockRenderer.renderCalls.length).toBe(1);

      // 5c. State Machine B purity: toggling visual observer wakes GPU submit IMMEDIATELY with ZERO physics re-solve!
      const solvesBeforeVisual = solveCallCount;
      const epochBeforeVisual = store.physicsEpisode.episodeEpoch();
      store.viewportObserver.toggleOpaqueBody();
      store.viewportObserver.setForceLayers({ elasticLayer: true, linkageLayer: true });
      store.viewportObserver.setCameraPreset('front');
      store.viewportObserver.setGraphicsPreset('high');
      expect(solveCallCount).toBe(solvesBeforeVisual);
      expect(store.physicsEpisode.episodeEpoch()).toBe(epochBeforeVisual);
      await flushRaf(166);
      expect(mockRenderer.renderCalls.length).toBe(2);

      // 5d. Dynamic long episode (2.5s): set caliper [0.5, 2.4] & freeze at flag t=2.20s, then truncate by stop to 0.80s!
      nextScenario = 'dynamic_long';
      await store.physicsEpisode.solveNow({ resetCursor: true });
      expect(store.transport.durationS()).toBeCloseTo(2.5, 6);
      store.oscilloscopeStack.setCaliperRange(0.5, 2.4);
      expect(store.oscilloscopeStack.caliperRange()).toEqual({ t1: 0.5, t2: 2.4 });
      const lateFlag: KeypointAnchor = {
        id: 'late-departure',
        kind: 'departure',
        priority: 100,
        sampleIndex: 220,
        timeSec: 2.2,
        simTimeSec: 2.2,
        value: 1,
        unit: '',
        symbol: '⚠',
        label: '抱死',
        detail: 't=2.20s',
        color: '#ff5a52',
        normX: 0.88,
        normY: 0.5,
        screenX: 400,
        screenY: 60,
        calloutX: 400,
        calloutY: 30,
        calloutRow: 0,
      };
      await store.oscilloscopeStack.jumpToFlag(lateFlag);
      expect(store.rigViewport.frozenAtFlag()?.id).toBe('late-departure');
      expect(store.transport.cursorTimeS()).toBeCloseTo(2.2, 6);

      // Re-solve yields truncatedByStop=true at T_new=0.80s -> cursor, caliper, and stale flag all clamped/reconciled!
      nextScenario = 'truncated_short';
      await store.physicsEpisode.solveNow({ resetCursor: false });
      expect(store.physicsEpisode.truncatedByStop()).toBe(true);
      expect(store.physicsEpisode.truncatedDistanceM()).toBeCloseTo(34.5, 6);
      expect(store.transport.durationS()).toBeCloseTo(0.8, 6);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.8, 6);
      expect(store.transport.cursorSampleIndex()).toBe(80);
      expect(store.oscilloscopeStack.caliperRange()!.t2).toBeLessThanOrEqual(0.8 + 1e-6);
      expect(store.rigViewport.frozenAtFlag()).toBeNull();

      // 5e. Single-shot playback reaching T auto-pauses at t=T; calling play() restarts from t=0; loop=true wraps!
      store.transport.resetToStart();
      expect(store.transport.cursorTimeS()).toBe(0);
      store.transport.setPlaybackRate(2);
      expect(store.transport.cyclePlaybackRate()).toBe(PLAYBACK_RATES[0]);
      store.transport.setPlaybackRate(2);
      store.transport.setLoop(false);
      store.transport.play();
      expect(store.transport.playState()).toBe('playing');

      // Advance rAF in 100ms wall-clock steps at 2x (= 0.2s sim/tick) past 0.8s.
      await flushRaf(200);
      await flushRaf(300);
      await flushRaf(400);
      await flushRaf(500);
      await flushRaf(600);
      await flushRaf(700);
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.8, 6);
      expect(store.transport.playState()).toBe('paused');

      // Clicking play() after single-shot finished at T restarts cleanly from t = 0!
      store.transport.play();
      expect(store.transport.playState()).toBe('playing');
      expect(store.transport.cursorTimeS()).toBe(0);

      // Enable loop=true and advance past T -> wraps smoothly into [0, T) and stays playing!
      store.transport.setLoop(true);
      await flushRaf(800);
      await flushRaf(900);
      await flushRaf(1000);
      await flushRaf(1100);
      await flushRaf(1200);
      expect(store.transport.playState()).toBe('playing');
      expect(store.transport.cursorTimeS()).toBeGreaterThanOrEqual(0);
      expect(store.transport.cursorTimeS()).toBeLessThan(0.8);
      store.transport.pause();

      // 5f. partial_diverged preservation: preserves [0..30], sets status='partial_diverged' & failureReason!
      nextScenario = 'partial_diverged';
      await store.physicsEpisode.solveNow({ resetCursor: false });
      expect(store.physicsEpisode.status()).toBe('partial_diverged');
      expect(store.physicsEpisode.failureReason()).toContain('sample #30');
      expect(store.physicsEpisode.tracks()[0]!.sampleCount).toBe(31);
      expect(store.transport.cursorTimeS()).toBeLessThanOrEqual(0.3 + 1e-6);

      // 5g. Lock-free 30 self-tests run cleanly even after scrubbing/partial_diverged!
      const report = await store.runSelfTests();
      expect(report).not.toBeNull();
      expect(report!.passed).toBe(30);
      expect(report!.allPass).toBe(true);

      // 5h. Desktop Tauri routing via platform port invokes `fs01_solve_episode_bundle` and decodes FS02 binary!
      const rawFs02 = encodeEpisodeBundle({
        episodeEpoch: 99,
        mode: 'steady_trim',
        sourceKind: 'live-experiment',
        stepHz: 500,
        tracks: [
          {
            id: 'primary',
            label: 'Desktop',
            sampleCount: 1,
            activeDurationS: 0,
            totalDurationS: 0,
            truncatedByStop: false,
            divergedAtSample: null,
            failureReason: null,
            geometrySnapshot: createTrackGeometrySnapshot({
              spec: { ...RIG_DEFAULTS.spec },
              setup: { ...RIG_DEFAULTS.setup },
              condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
            }),
            staticFeatures: null,
            summary: null,
            framesF64: new Float64Array(FRAME_PAIR_WORD_COUNT),
            telemetryF64: new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT),
          },
        ],
      });
      const tauriInvokeSpy = vi.fn(async () => rawFs02);
      vi.stubGlobal('window', {
        __TAURI_INTERNALS__: {
          invoke: tauriInvokeSpy,
          transformCallback: vi.fn(() => 1),
          unregisterCallback: vi.fn(),
        },
      });
      const desktopHost = createWorkstationEpisodeSolverHost();
      expect(desktopHost.backendKind).toBe('tauri');
      const desktopRes = await desktopHost.solve({
        episodeEpoch: 99,
        tracks: [{ id: 'primary', label: 'Desktop', spec: RIG_DEFAULTS.spec, setup: RIG_DEFAULTS.setup }],
        condition: { ...RIG_DEFAULTS.condition, venue: 'rig' },
        program: null,
        stepHz: 500,
        seed: 0,
      });
      expect(tauriInvokeSpy).toHaveBeenCalledWith(
        'fs01_solve_episode_bundle',
        expect.objectContaining({ requestJson: expect.any(String) }),
        undefined,
      );
      expect(desktopRes.cancelled).toBe(false);
      if (!desktopRes.cancelled) {
        expect(desktopRes.bundle.episodeEpoch).toBe(99);
        expect(desktopRes.bundle.tracks).toHaveLength(1);
      }
      await desktopHost.dispose?.();
    } finally {
      await store.dispose();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  }, 30_000);
});
