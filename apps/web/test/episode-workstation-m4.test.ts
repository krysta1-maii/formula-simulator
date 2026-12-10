import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_PAIR_WORD_COUNT,
  PLAYBACK_RATES,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createEmptyExcitationFunctions,
  evaluateEpisodeFrameAtTime,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type TrackGeometrySnapshot,
  type WorkerEndpoint,
} from '@fs01/protocol';
import type {
  CameraPoseChangeListener,
  GraphicsTelemetryStats,
  PickingStats,
  RendererEngine,
} from '@fs01/renderer';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import {
  computeFpsCapIntervalMs,
  createWorkstationStore,
} from '../src/app/composition/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import { BUILTIN_EXCITATION_PRESETS, BUILTIN_VEHICLE_PRESETS } from '../src/domain/workstation';
import {
  createEpisodeWorkerClient,
  type EpisodeWorkerClient,
} from '../src/runtime/episode-client';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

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

async function waitUntil(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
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

function createMockRendererForEpisode() {
  let trackGeometry: TrackGeometrySnapshot | null = null;
  let poseSnapshot: CameraPoseSnapshotV1 = createDefaultCameraPoseSnapshot();
  const poseListeners = new Set<CameraPoseChangeListener>();
  const trackGeometryHistory: TrackGeometrySnapshot[] = [];

  const setTrackGeometry = vi.fn((snapshot: TrackGeometrySnapshot) => {
    trackGeometry = snapshot;
    trackGeometryHistory.push(snapshot);
    return snapshot;
  });

  const engine = {
    cameraController: {
      setDragging: vi.fn(),
      orbitBy: vi.fn(),
      panBy: vi.fn(),
      zoomAt: vi.fn(),
    },
    getActiveBackend: () => 'webgpu' as const,
    setRenderBackend: vi.fn(async () => 'webgpu' as const),
    driveToAnchor: vi.fn((id: CameraAnchorId) => {
      const spec = CAMERA_ANCHOR_SPECS[id];
      const pose: CameraPoseV1 = {
        theta: spec.theta,
        phi: spec.phi,
        zoom: spec.zoom,
        target: [spec.target[0], spec.target[1], spec.target[2]],
        projection: spec.projection,
      };
      poseSnapshot = {
        current: pose,
        goal: pose,
        position: [0, 1.5, 4.5],
        dragging: false,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      for (const l of poseListeners) l(poseSnapshot, 'anchor');
    }),
    setCameraProjection: vi.fn((mode: CameraProjectionMode) => {
      poseSnapshot = {
        ...poseSnapshot,
        current: { ...poseSnapshot.current, projection: mode },
        goal: { ...poseSnapshot.goal, projection: mode },
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      for (const l of poseListeners) l(poseSnapshot, 'projection');
    }),
    resolveCameraAnchorPose: (id: CameraAnchorId): CameraPoseV1 => {
      const spec = CAMERA_ANCHOR_SPECS[id];
      return {
        theta: spec.theta,
        phi: spec.phi,
        zoom: spec.zoom,
        target: [spec.target[0], spec.target[1], spec.target[2]],
        projection: spec.projection,
      };
    },
    getCameraPoseSnapshot: () => poseSnapshot,
    onCameraPoseChange: (l: CameraPoseChangeListener) => {
      poseListeners.add(l);
      return () => {
        poseListeners.delete(l);
      };
    },
    resetCamera: vi.fn(),
    setSceneOverlays: vi.fn(),
    setDisplayPreferences: vi.fn(),
    setTrackGeometry,
    getTrackGeometry: () => trackGeometry,
    hoverSubsystem: vi.fn(() => null),
    pickSubsystem: vi.fn(() => null),
    getPickingStats: vi.fn((): PickingStats => ({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    })),
    getGraphicsTelemetry: vi.fn((): GraphicsTelemetryStats => ({
      backend: 'webgpu',
      adapterName: 'Mock GPU',
      adapterVendor: 'mock',
      adapterArchitecture: 'mock',
      maxTextureDimension2D: 8192,
      effectiveRenderWidth: 800,
      effectiveRenderHeight: 500,
      effectiveRenderScalePct: DEFAULT_GRAPHICS_SETTINGS.renderScalePct,
      clampedByHardwareLimit: false,
      shadowResolution: DEFAULT_GRAPHICS_SETTINGS.shadowResolution,
      geometryTier: DEFAULT_GRAPHICS_SETTINGS.geometryTier,
      antiAliasing: DEFAULT_GRAPHICS_SETTINGS.antiAliasing,
      gtaoTier: DEFAULT_GRAPHICS_SETTINGS.gtaoTier,
      bloomIntensity: DEFAULT_GRAPHICS_SETTINGS.bloomIntensity,
      fpsCap: DEFAULT_GRAPHICS_SETTINGS.fpsCap,
      targetFrameIntervalMs: computeFpsCapIntervalMs(DEFAULT_GRAPHICS_SETTINGS.fpsCap),
      fps: 60,
      cpuFrameMs: 1,
      gpuFrameMs: 1,
    })),
    renderFrame: vi.fn(),
    resize: vi.fn(),
    getCanvas: vi.fn(() => null),
    dispose: vi.fn(),
  } as unknown as RendererEngine;

  return { engine, setTrackGeometry, trackGeometryHistory };
}

function createFakeContainer(): HTMLElement {
  return {
    clientWidth: 800,
    clientHeight: 500,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 800,
      bottom: 500,
      width: 800,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    hasPointerCapture: () => false,
    style: {},
  } as unknown as HTMLElement;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe('v0.11.0 M4 Three-State-Machine & Episode Workstation Matrix', () => {
  it('Matrix 1: paused cursor step -> setup torsion stiffness edit -> re-solve with 0 E_BUSY and exact min(t_prev, T_new) preservation', async () => {
    const bindings = await bindingsPromise;
    const worker = createConnectedEpisodeWorker();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeWorkerClient: worker.episodeClient,
      episodeBindings: bindings,
      autoStart: false,
    });
    cleanups.push(async () => {
      await store.dispose();
      await worker.close();
    });

    await store.bootWorker();
    store.excitationTabs.applyPreset(BUILTIN_EXCITATION_PRESETS[0]!.id);
    await waitUntil(() => store.physics.mode() === 'dynamic' && store.physics.status() === 'ready');

    store.playback.pause();
    store.playback.seekTime(asSimTimeSec(0.35));
    const savedT = store.playback.cursorTimeS();
    expect(savedT).toBeCloseTo(0.35, 2);

    const prevEpoch = store.physics.episodeEpoch();
    store.setupTabs.updateSetupField('torsionRateF', store.setupTabs.setup().torsionRateF + 180);
    await waitUntil(() => store.physics.episodeEpoch() > prevEpoch && store.physics.status() === 'ready');

    expect(store.playback.mode()).toBe('paused');
    expect(store.playback.cursorTimeS()).toBeCloseTo(Math.min(savedT, store.playback.durationS()), 2);
  }, 25_000);

  it('Matrix 2: exact episode cache hit returns synchronously with ZERO Worker IPC and interpolates frames cleanly', async () => {
    const bindings = await bindingsPromise;
    const worker = createConnectedEpisodeWorker();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeWorkerClient: worker.episodeClient,
      episodeBindings: bindings,
      autoStart: false,
    });
    cleanups.push(async () => {
      await store.dispose();
      await worker.close();
    });

    await store.bootWorker();
    const excA = BUILTIN_EXCITATION_PRESETS[0]!;
    const excB = BUILTIN_EXCITATION_PRESETS[1]!;

    store.excitationTabs.applyPreset(excA.id);
    await waitUntil(() => store.physics.status() === 'ready' && store.physics.mode() === 'dynamic');
    const bundleA = store.physics.bundle()!;
    expect(bundleA.version).toBe(2);
    expect(bundleA.tracks[0]!.terminationKind).toBeTruthy();

    const core = new Float64Array(144);
    const ext = new Float64Array(30);
    evaluateEpisodeFrameAtTime(
      bundleA.tracks[0]!.framesF64,
      bundleA.tracks[0]!.sampleCount,
      bundleA.sampleHz,
      0.125,
      false,
      core,
      ext,
    );
    expect(Number.isFinite(core[CORE_FRAME_OFFSETS.sim_time]!)).toBe(true);

    store.excitationTabs.applyPreset(excB.id);
    await waitUntil(() => store.physics.status() === 'ready');

    worker.resetPostMessageCount();
    const cacheHitsBefore = store.physics.cacheStats().exactCacheHits;
    store.excitationTabs.applyPreset(excA.id);
    expect(store.physics.cacheStats().exactCacheHits).toBe(cacheHitsBefore + 1);
    expect(worker.getPostMessageCount()).toBe(0);
  }, 25_000);

  it('Matrix 3: 3-preset compare -> switch focusTrackId -> renderer TrackGeometrySnapshot updates with ZERO Worker IPC', async () => {
    const bindings = await bindingsPromise;
    const worker = createConnectedEpisodeWorker();
    const mockRenderer = createMockRendererForEpisode();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeWorkerClient: worker.episodeClient,
      episodeBindings: bindings,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: false,
    });
    cleanups.push(async () => {
      await store.dispose();
      await worker.close();
    });

    await store.bootWorker();
    await store.viewport.mountViewport(createFakeContainer());

    const compareIds = BUILTIN_VEHICLE_PRESETS.slice(0, 3).map((p) => p.id);
    store.oscilloscopeStack.setComparePresetIds(compareIds);
    await waitUntil(() => store.physics.tracks().length === 3 && store.physics.status() === 'ready');

    worker.resetPostMessageCount();
    const geoCallsBefore = mockRenderer.setTrackGeometry.mock.calls.length;

    store.playback.setFocusTrack(compareIds[2]!);
    expect(store.playback.focusTrackId()).toBe(compareIds[2]);
    expect(mockRenderer.setTrackGeometry.mock.calls.length).toBeGreaterThan(geoCallsBefore);
    expect(worker.getPostMessageCount()).toBe(0);
  }, 25_000);

  it('Matrix 4: FS01RPL6 export -> import -> scrub -> exitImportedFile() AND cloneImportedToEditable()', async () => {
    const bindings = await bindingsPromise;
    const worker = createConnectedEpisodeWorker();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeWorkerClient: worker.episodeClient,
      episodeBindings: bindings,
      autoStart: false,
    });
    cleanups.push(async () => {
      await store.dispose();
      await worker.close();
    });

    await store.bootWorker();
    const originalKf = store.setupTabs.setup().torsionRateF;
    const modifiedKf = originalKf + 220;
    store.setupTabs.updateSetupField('torsionRateF', modifiedKf);
    store.excitationTabs.applyPreset(BUILTIN_EXCITATION_PRESETS[0]!.id);
    await waitUntil(() => store.physics.status() === 'ready' && store.physics.mode() === 'dynamic');

    const exported = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'gzip', false);
    expect(exported.data.byteLength).toBeGreaterThan(64);

    store.setupTabs.updateSetupField('torsionRateF', originalKf);
    await waitUntil(() => store.physics.status() === 'ready');
    expect(store.setupTabs.setup().torsionRateF).toBe(originalKf);

    await store.oscilloscopeStack.importReplayFile(exported.data, 'clip.fs01replay');
    expect(store.physics.sourceKind()).toBe('imported-file');
    expect(store.physics.importedFileName()).toBe('clip.fs01replay');
    store.playback.seekTime(asSimTimeSec(0.2));
    expect(store.playback.cursorTimeS()).toBeCloseTo(0.2, 2);

    store.physics.exitImportedFile();
    await waitUntil(() => store.physics.sourceKind() === 'live-experiment' && store.physics.status() === 'ready');
    expect(store.setupTabs.setup().torsionRateF).toBe(originalKf);

    await store.oscilloscopeStack.importReplayFile(exported.data, 'clip2.fs01replay');
    expect(store.physics.sourceKind()).toBe('imported-file');
    store.physics.cloneImportedToEditable();
    await waitUntil(() => store.physics.sourceKind() === 'live-experiment' && store.physics.status() === 'ready');
    expect(store.setupTabs.setup().torsionRateF).toBe(modifiedKf);
  }, 25_000);

  it('Matrix 5: SteadyTrim guard, single-shot end pause + restart, loop wrap, partial_diverged, and WASM direct host', async () => {
    const bindings = await bindingsPromise;
    const directHost = createWorkstationEpisodeSolverHost({ preferBackend: 'wasm', bindings });
    expect(directHost.backendKind).toBe('wasm');

    const report = await directHost.runSelfTests?.(createDefaultPhysicsInputV1());
    expect(report?.allPass).toBe(true);
    expect(report?.passed).toBe(30);
    await directHost.dispose?.();

    const syntheticHost: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => ({
        feasible: true,
        violations: [],
        slices: [],
        evalDurationMs: 0.1,
      }),
      async solve(request: EpisodeSolveRequest) {
        const isDyn = request.excitation !== null;
        const count = isDyn ? 51 : 1;
        const framesF64 = new Float64Array(count * FRAME_PAIR_WORD_COUNT);
        const telemetryF64 = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
        for (let i = 0; i < count; i += 1) {
          framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
          framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.body_quat] = 1;
          telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
        }
        const tr = request.tracks[0]!;
        const bundle: EpisodeBundleV2 = {
          version: 2,
          episodeEpoch: request.episodeEpoch,
          sourceKind: 'live-experiment',
          mode: isDyn ? 'dynamic' : 'steady_trim',
          stepHz: request.stepHz,
          sampleHz: 100,
          frameStride: 174,
          telemetryStride: 84,
          buffer: new ArrayBuffer(0),
          byteOffset: 0,
          byteLength: 0,
          tracks: [
            {
              id: tr.id,
              label: tr.label,
              sampleCount: count,
              activeExcitationDurationS: isDyn ? 0.3 : 0,
              totalDurationS: isDyn ? 0.5 : 0,
              terminationKind: isDyn ? 'diverged' : 'steady_point',
              settlingTimeS: null,
              truncatedDistanceM: null,
              divergedAtSample: isDyn ? 40 : null,
              failureReason: isDyn ? 'numeric divergence at 0.40s' : null,
              geometrySnapshot: compileTrackGeometrySnapshot({
                vehicle: tr.vehicle,
                setup: tr.setup,
                boundary: request.boundary,
                excitation: request.excitation,
              }),
              staticFeatures: null,
              summary: null,
              framesF64,
              telemetryF64,
            },
          ],
        };
        return {
          episodeEpoch: request.episodeEpoch,
          cancelled: false,
          status: isDyn ? 'partial_diverged' : 'ready',
          bundle,
        };
      },
      async cancel(episodeEpoch) {
        return { episodeEpoch, cancelled: true };
      },
      async decodeReplay() {
        throw new Error('decodeReplay not used in Matrix 5');
      },
      async dispose() {},
    };

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: syntheticHost,
      autoStart: false,
    });
    cleanups.push(() => store.dispose());

    await store.bootWorker();
    expect(store.playback.play()).toBe(false);

    const exc = createEmptyExcitationFunctions('time_t', 0.3);
    exc.road = {
      dispatchMode: 'all',
      corners: [
        { keyframes: [{ x: 0, y: 0 }, { x: 0.3, y: 0 }], segments: [{ kind: 'bump', amplitude: 15 }], clampOutside: true },
        { keyframes: [{ x: 0, y: 0 }, { x: 0.3, y: 0 }], segments: [{ kind: 'bump', amplitude: 15 }], clampOutside: true },
        { keyframes: [{ x: 0, y: 0 }, { x: 0.3, y: 0 }], segments: [{ kind: 'bump', amplitude: 15 }], clampOutside: true },
        { keyframes: [{ x: 0, y: 0 }, { x: 0.3, y: 0 }], segments: [{ kind: 'bump', amplitude: 15 }], clampOutside: true },
      ],
    };
    store.physics.patchExcitation(exc);
    await waitUntil(() => store.physics.status() === 'partial_diverged');
    expect(store.playback.durationS()).toBeCloseTo(0.5, 5);

    store.playback.setLoop(false);
    store.playback.seekTime(asSimTimeSec(0.5));
    expect(store.playback.play()).toBe(true);
    expect(store.playback.cursorTimeS()).toBe(0);
    expect(store.playback.mode()).toBe('playing');

    store.playback.setRate(PLAYBACK_RATES[3]);
    expect(store.playback.rate()).toBe(1);
    store.playback.setLoop(true);
    expect(store.playback.loop()).toBe(true);
  });
});
