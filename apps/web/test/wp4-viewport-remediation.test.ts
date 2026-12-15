import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asSimTimeSec,
  compileTrackGeometrySnapshot,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type DisplayPreferencesV1,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type GraphicsSettingsV1,
  type SceneOverlaysV1,
  type SubsystemId,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import type { RendererEngine } from '@fs01/renderer';
import { createCameraController } from '../../../packages/renderer/src/camera';
import { projectWorldPointToScreen } from '../../../packages/renderer/src/engine';
import { AnalyticSubsystemPicker } from '../../../packages/renderer/src/picking';

type CameraPoseChangeListener = Parameters<RendererEngine['onCameraPoseChange']>[0];
type GraphicsTelemetryStats = ReturnType<RendererEngine['getGraphicsTelemetry']>;
type PickingStats = ReturnType<RendererEngine['getPickingStats']>;
import {
  computeFpsCapIntervalMs,
  createWorkstationStore,
  shouldRenderRigFrame,
} from '../src/app/composition/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDynamicEpisodeBundle(request: EpisodeSolveRequest, durationS = 2.0): EpisodeBundleV2 {
  const sampleHz = 100 as const;
  const sampleCount = Math.round(durationS * sampleHz) + 1;
  const tracks = request.tracks.map((trackSpec) => {
    const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
    const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < sampleCount; i += 1) {
      const fBase = i * FRAME_PAIR_WORD_COUNT;
      framesF64[fBase + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
      framesF64[fBase + CORE_FRAME_OFFSETS.sim_time] = i / sampleHz;
      framesF64[fBase + CORE_FRAME_OFFSETS.body_quat] = 1;
      const sBase = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      telemetryF64[sBase + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
      telemetryF64[sBase + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i / sampleHz;
    }
    return {
      id: trackSpec.id,
      label: trackSpec.label,
      geometrySnapshot: compileTrackGeometrySnapshot({
        vehicle: trackSpec.vehicle,
        setup: trackSpec.setup,
        boundary: request.boundary,
        excitation: request.excitation,
      }),
      staticFeatures: null,
      sampleCount,
      totalDurationS: durationS,
      activeExcitationDurationS: durationS,
      terminationKind: 'settled' as const,
      settlingTimeS: durationS,
      truncatedDistanceM: null,
      divergedAtSample: null,
      failureReason: null,
      framesF64,
      telemetryF64,
      summary: null,
    };
  });
  return {
    version: 3,
    episodeEpoch: request.episodeEpoch,
    mode: 'dynamic',
    sourceKind: 'live-experiment',
    sampleHz,
    stepHz: request.stepHz,
    frameStride: 174,
    telemetryStride: 87,
    buffer: new ArrayBuffer(0),
    byteOffset: 0,
    byteLength: 0,
    tracks,
  };
}

function makeMockRenderer(hitSubsystem: SubsystemId | null = 'aeroWings') {
  let graphics: GraphicsSettingsV1 = { ...DEFAULT_GRAPHICS_SETTINGS };
  let overlays: SceneOverlaysV1 = createDefaultSceneOverlays();
  let trackGeometry: TrackGeometrySnapshot | null = null;
  let poseSnapshot: CameraPoseSnapshotV1 = createDefaultCameraPoseSnapshot();
  const poseListeners = new Set<CameraPoseChangeListener>();
  const hoverNdcCalls: Array<readonly [number, number]> = [];
  const pickNdcCalls: Array<readonly [number, number]> = [];

  const buildAnchorPose = (id: CameraAnchorId): CameraPoseV1 => {
    const spec = CAMERA_ANCHOR_SPECS[id];
    return {
      theta: spec.theta,
      phi: spec.phi,
      zoom: spec.zoom,
      target: [spec.target[0], spec.target[1], spec.target[2]],
      projection: spec.projection,
    };
  };

  const driveToAnchorSpy = vi.fn((id: CameraAnchorId) => {
    const pose = buildAnchorPose(id);
    poseSnapshot = {
      current: pose,
      goal: pose,
      position: [0, 1.5, 4.5],
      dragging: false,
      transitioning: false,
      poseRevision: poseSnapshot.poseRevision + 1,
    };
    for (const l of poseListeners) l(poseSnapshot, 'anchor');
  });

  const setCameraProjectionSpy = vi.fn((mode: CameraProjectionMode) => {
    poseSnapshot = {
      ...poseSnapshot,
      current: { ...poseSnapshot.current, projection: mode },
      goal: { ...poseSnapshot.goal, projection: mode },
      poseRevision: poseSnapshot.poseRevision + 1,
    };
    for (const l of poseListeners) l(poseSnapshot, 'projection');
  });

  const setSceneOverlaysSpy = vi.fn((patch: Partial<SceneOverlaysV1>) => {
    overlays = { ...overlays, ...patch };
    return { ...overlays };
  });

  const setDisplayPreferencesSpy = vi.fn((patch: Partial<DisplayPreferencesV1>) => {
    if (patch.graphics) {
      graphics = { ...graphics, ...patch.graphics };
    }
    return {
      showBrakeGlow: patch.showBrakeGlow ?? true,
      showSparks: patch.showSparks ?? true,
      showTireMarks: patch.showTireMarks ?? true,
      units: patch.units ?? 'N',
      graphics: { ...graphics },
    };
  });

  const setTrackGeometrySpy = vi.fn((snap: TrackGeometrySnapshot) => {
    trackGeometry = snap;
    return snap;
  });

  const disposeSpy = vi.fn();
  const renderFrameSpy = vi.fn();

  const engine = {
    cameraController: {
      setDragging: vi.fn(),
      orbitBy: vi.fn(),
      panBy: vi.fn(),
      zoomAt: vi.fn(),
    },
    getActiveBackend: () => 'webgpu' as const,
    setRenderBackend: vi.fn(async () => 'webgpu' as const),
    driveToAnchor: driveToAnchorSpy,
    setCameraProjection: setCameraProjectionSpy,
    resolveCameraAnchorPose: (id: CameraAnchorId): CameraPoseV1 => buildAnchorPose(id),
    getCameraPoseSnapshot: () => poseSnapshot,
    onCameraPoseChange: (l: CameraPoseChangeListener) => {
      poseListeners.add(l);
      return () => {
        poseListeners.delete(l);
      };
    },
    resetCamera: vi.fn(),
    setSceneOverlays: setSceneOverlaysSpy,
    setDisplayPreferences: setDisplayPreferencesSpy,
    setTrackGeometry: setTrackGeometrySpy,
    getTrackGeometry: () => trackGeometry,
    hoverSubsystem: vi.fn((ndcX: number, ndcY: number) => {
      hoverNdcCalls.push([ndcX, ndcY]);
      return hitSubsystem;
    }),
    pickSubsystem: vi.fn((ndcX: number, ndcY: number) => {
      pickNdcCalls.push([ndcX, ndcY]);
      return hitSubsystem;
    }),
    getPickingStats: vi.fn((): PickingStats => ({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    })),
    getGraphicsTelemetry: vi.fn((): GraphicsTelemetryStats => ({
      backend: 'webgpu',
      adapterName: 'WP4 Mock GPU',
      adapterVendor: 'mock',
      adapterArchitecture: 'mock',
      maxTextureDimension2D: 8192,
      effectiveRenderWidth: 1000,
      effectiveRenderHeight: 600,
      effectiveRenderScalePct: graphics.renderScalePct,
      clampedByHardwareLimit: false,
      shadowResolution: graphics.shadowResolution,
      geometryTier: graphics.geometryTier,
      antiAliasing: graphics.antiAliasing,
      gtaoTier: graphics.gtaoTier,
      bloomIntensity: graphics.bloomIntensity,
      fpsCap: graphics.fpsCap,
      targetFrameIntervalMs: computeFpsCapIntervalMs(graphics.fpsCap),
      fps: 60,
      cpuFrameMs: 1,
      gpuFrameMs: 1,
    })),
    renderFrame: renderFrameSpy,
    resize: vi.fn(),
    getCanvas: vi.fn(() => null),
    dispose: disposeSpy,
  } as unknown as RendererEngine;

  return {
    engine,
    getOverlays: () => overlays,
    getGraphics: () => graphics,
    getTrackGeometry: () => trackGeometry,
    driveToAnchorSpy,
    setCameraProjectionSpy,
    setSceneOverlaysSpy,
    setDisplayPreferencesSpy,
    setTrackGeometrySpy,
    renderFrameSpy,
    disposeSpy,
    hoverNdcCalls,
    pickNdcCalls,
  };
}

function createOffsetContainer(left: number, top: number, width: number, height: number): HTMLElement {
  return {
    clientWidth: width,
    clientHeight: height,
    getBoundingClientRect: () => ({
      left,
      top,
      right: left + width,
      bottom: top + height,
      width,
      height,
      x: left,
      y: top,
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

const activeStores: Array<ReturnType<typeof createWorkstationStore>> = [];

afterEach(async () => {
  while (activeStores.length > 0) {
    const s = activeStores.pop();
    if (s) await s.dispose();
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('VIEW-01: Local viewport picking coordinate subtraction & full-sphere camera controller', () => {
  it('subtracts container getBoundingClientRect().left/top to map client coords accurately to viewport-local pixels and validates AnalyticSubsystemPicker + bottom underbody camera', async () => {
    const mock = makeMockRenderer('aeroWings');
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
      solve: async (req) => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: makeDynamicEpisodeBundle(req, 1.0),
      }),
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
      decodeReplay: async () => {
        throw new Error('unused');
      },
      dispose: async () => undefined,
    };

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: host,
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    const container = createOffsetContainer(20, 44, 1000, 600);
    await store.viewport.mountViewport(container);

    expect(store.viewport.presenting()).toBe(false);
    expect(store.viewport.hoverAt(520, 344)).toBeNull();
    expect(store.viewport.pickAt(270, 194)).toBeNull();

    await store.boot();
    for (let i = 0; i < 20 && !store.viewport.presenting(); i += 1) {
      await new Promise<void>((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          ch.port1.close();
          ch.port2.close();
          resolve();
        };
        ch.port2.postMessage(null);
      });
    }
    expect(store.viewport.presenting()).toBe(true);

    const hitHover = store.viewport.hoverAt(520, 344);
    expect(hitHover).toBe('aeroWings');
    expect(mock.hoverNdcCalls[0]![0]).toBeCloseTo(500, 5);
    expect(mock.hoverNdcCalls[0]![1]).toBeCloseTo(300, 5);

    const hitPick = store.viewport.pickAt(270, 194);
    expect(hitPick).toBe('aeroWings');
    expect(mock.pickNdcCalls[0]![0]).toBeCloseTo(250, 5);
    expect(mock.pickNdcCalls[0]![1]).toBeCloseTo(150, 5);
    expect(store.setupTabs.activeTab()).toBe('aeroWings');
    expect(mock.driveToAnchorSpy).not.toHaveBeenCalled();

    const cam = createCameraController({ width: 1000, height: 600 });
    cam.driveToAnchor('bottom', { immediate: true });
    expect(cam.getSnapshot().current.phi).toBeGreaterThan(Math.PI * 0.5);
    const projected = projectWorldPointToScreen([0, 0.3, 0], cam.camera, 1000, 600);
    expect(projected.visible).toBe(true);
    const defInput = createDefaultPhysicsInputV1();
    const picker = new AnalyticSubsystemPicker(compileTrackGeometrySnapshot(defInput));
    expect(picker.getStats().obbCount).toBe(17);
    cam.dispose();
  });
});

describe('VIEW-02: mountViewport post-await resync & stale mount disposal', () => {
  it('syncs committed geometry, scene overlays, and fpsCap after delayed rendererFactory resolves', async () => {
    const deferred = createDeferred<RendererEngine>();
    const mock = makeMockRenderer();
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
      solve: async (req) => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: makeDynamicEpisodeBundle(req, 1.0),
      }),
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
      decodeReplay: async () => {
        throw new Error('unused');
      },
      dispose: async () => undefined,
    };

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: host,
      rendererFactory: () => deferred.promise,
      autoStart: false,
    });
    activeStores.push(store);

    const mountPromise = store.viewport.mountViewport(createOffsetContainer(0, 0, 1000, 600));
    await store.boot();
    store.overlays.setOverlay('opaqueBody', false);
    store.overlays.setOverlay('showLabels', true);
    store.viewport.updateGraphicsSettings({ fpsCap: '60' });

    deferred.resolve(mock.engine);
    await mountPromise;

    expect(mock.getOverlays().opaqueBody).toBe(false);
    expect(mock.getOverlays().showLabels).toBe(true);
    expect(mock.getGraphics().fpsCap).toBe('60');
    expect(mock.getTrackGeometry()).not.toBeNull();
  });

  it('disposes stale mountViewport factory result cleanly if unmountViewport() fires while awaiting creation', async () => {
    const deferred = createDeferred<RendererEngine>();
    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      rendererFactory: () => deferred.promise,
      autoStart: false,
    });
    activeStores.push(store);

    const mountPromise = store.viewport.mountViewport(createOffsetContainer(0, 0, 800, 500));
    store.viewport.unmountViewport();
    deferred.resolve(mock.engine);
    await mountPromise;

    expect(mock.disposeSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.mounted()).toBe(false);
  });
});

describe('VIEW-03: FPS cap frame pacing & forced interactive/end-of-episode renders', () => {
  it('throttles steady playback frames at 60/120 FPS while keeping forced renders unthrottled', () => {
    const interval60 = computeFpsCapIntervalMs('60');
    const interval120 = computeFpsCapIntervalMs('120');

    let lastRender = Number.NaN;
    let rendered60 = 0;
    for (let i = 0; i < 240; i += 1) {
      const now = i * (1000 / 240);
      if (shouldRenderRigFrame(now, lastRender, interval60, false)) {
        rendered60 += 1;
        lastRender = now;
      }
    }
    expect(rendered60).toBeGreaterThanOrEqual(59);
    expect(rendered60).toBeLessThanOrEqual(62);

    lastRender = Number.NaN;
    let rendered120 = 0;
    for (let i = 0; i < 240; i += 1) {
      const now = i * (1000 / 240);
      if (shouldRenderRigFrame(now, lastRender, interval120, false)) {
        rendered120 += 1;
        lastRender = now;
      }
    }
    expect(rendered120).toBeGreaterThanOrEqual(119);
    expect(rendered120).toBeLessThanOrEqual(122);

    expect(shouldRenderRigFrame(5, 0, interval60, true)).toBe(true);
  });

  it('strictly isolates overlays, camera, and oscilloscope flag seeks across all 3 state machines', async () => {
    const mock = makeMockRenderer('frontTorsion');
    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
      solve: async (req) => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: makeDynamicEpisodeBundle(req, 1.0),
      }),
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
      decodeReplay: async () => {
        throw new Error('unused');
      },
      dispose: async () => undefined,
    };

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: host,
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.boot();
    await store.viewport.mountViewport(createOffsetContainer(0, 0, 800, 500));

    const overlayKeys: Array<keyof SceneOverlaysV1> = [
      'opaqueBody',
      'opaqueWheels',
      'elasticLayer',
      'linkageLayer',
      'showLabels',
      'showLoads',
      'showTireForces',
      'showCG',
      'showAeroCoP',
      'showAeroFlow',
    ];
    for (const k of overlayKeys) {
      store.overlays.toggleOverlay(k);
    }
    expect(mock.driveToAnchorSpy).not.toHaveBeenCalled();
    expect(mock.setCameraProjectionSpy).not.toHaveBeenCalled();

    const overlaysBeforeJump = store.overlays.overlays();
    store.playback.play();
    store.oscilloscopeStack.jumpToFlag(asSimTimeSec(0.42));
    expect(store.playback.mode()).toBe('paused');
    expect(store.playback.cursorTimeS()).toBeCloseTo(0.42, 2);
    expect(store.overlays.overlays()).toEqual(overlaysBeforeJump);
    expect(mock.driveToAnchorSpy).not.toHaveBeenCalled();
  });

  it('coalesces RAF ticks while async renderFrame() is in flight and handles rejections without unhandledRejection', async () => {
    let nextRafId = 1;
    const rafQueue = new Map<number, (nowMs: number) => void>();
    vi.stubGlobal('requestAnimationFrame', (cb: (nowMs: number) => void) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });

    const stepRaf = (nowMs: number) => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) {
        cb(nowMs);
      }
    };

    const mock = makeMockRenderer();
    let inFlight = 0;
    let maxInFlight = 0;
    const renderGates: Array<ReturnType<typeof createDeferred<void>>> = [];
    mock.renderFrameSpy.mockImplementation(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const gate = createDeferred<void>();
      renderGates.push(gate);
      return gate.promise.finally(() => {
        inFlight -= 1;
      });
    });

    const host: EpisodeSolverHost = {
      backendKind: 'custom',
      evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
      solve: async (req) => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false,
        status: 'ready',
        bundle: makeDynamicEpisodeBundle(req, 2.0),
      }),
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
      decodeReplay: async () => {
        throw new Error('unused');
      },
      dispose: async () => undefined,
    };

    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const store = createWorkstationStore({
        storage: new MemoryStorage(),
        episodeSolver: host,
        rendererFactory: async () => mock.engine,
        autoStart: false,
      });
      activeStores.push(store);

      await store.boot();
      store.viewport.updateGraphicsSettings({ fpsCap: '60' });
      await store.viewport.mountViewport(createOffsetContainer(0, 0, 800, 500));

      expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
      expect(inFlight).toBe(1);
      expect(maxInFlight).toBe(1);

      store.playback.play();
      stepRaf(100);
      stepRaf(116);
      stepRaf(132);

      expect(inFlight).toBe(1);
      expect(maxInFlight).toBe(1);
      expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);

      renderGates[0]!.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(inFlight).toBe(0);

      stepRaf(134);
      expect(mock.renderFrameSpy).toHaveBeenCalledTimes(2);
      expect(inFlight).toBe(1);
      expect(maxInFlight).toBe(1);

      renderGates[1]!.reject(new Error('Simulated WebGPU renderAsync failure'));
      await new Promise((resolve) => setTimeout(resolve, 15));

      expect(unhandled).toHaveLength(0);
      expect(inFlight).toBe(0);

      stepRaf(160);
      expect(mock.renderFrameSpy).toHaveBeenCalledTimes(3);
      expect(maxInFlight).toBe(1);

      renderGates[2]!.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(inFlight).toBe(0);
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      for (const gate of renderGates) {
        gate.resolve();
      }
    }
  });
});
