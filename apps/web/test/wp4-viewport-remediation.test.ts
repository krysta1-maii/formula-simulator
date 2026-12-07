import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_PAIR_WORD_COUNT,
  PhysicsWorkerClient,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createTrackGeometrySnapshot,
  type EpisodeBundleV1,
  type EpisodeSolveRequest,
  type FpsCapMode,
  type GraphicsSettingsV1,
  type TrackGeometrySnapshot,
  type ViewportObserverState,
} from '@fs01/protocol';
import {
  AnalyticSubsystemPicker,
  CAMERA_PRESETS,
  createCameraController,
  projectWorldPointToScreen,
  type CameraPresetName,
  type CameraProjection,
  type GraphicsTelemetryStats,
  type PickingStats,
  type RenderFrameOptions,
  type RendererEngine,
  type RendererOverlayVisibility,
} from '@fs01/renderer';
import { RIG_DEFAULTS } from '../src/domain/persistence/defaults';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import {
  computeFpsCapIntervalMs,
  createWorkstationStore,
} from '../src/app/composition/workstation';
import { clientToViewportLocalCoords } from '../src/ui/components/RigStagePane';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC_DIR = resolve(HERE, '../src');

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

function makeDynamicEpisodeBundle(
  request: EpisodeSolveRequest,
  durationS = 2.0,
): EpisodeBundleV1 {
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
    const geometrySnapshot = createTrackGeometrySnapshot({
      spec: trackSpec.spec,
      setup: trackSpec.setup,
      condition: request.condition,
    });
    return {
      id: trackSpec.id,
      label: trackSpec.label,
      geometrySnapshot,
      staticFeatures: null,
      sampleCount,
      totalDurationS: durationS,
      activeDurationS: durationS,
      truncatedByStop: false,
      truncatedDistanceM: null,
      divergedAtSample: null,
      failureReason: null,
      framesF64,
      telemetryF64,
      summary: null,
    };
  });
  return {
    version: 1,
    episodeEpoch: request.episodeEpoch,
    mode: 'dynamic',
    sourceKind: 'live-experiment',
    sampleHz,
    stepHz: request.stepHz,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(0),
    byteOffset: 0,
    byteLength: 0,
    tracks,
  };
}

function makeMockRenderer() {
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
  let viewportState: ViewportObserverState | null = null;
  let camPreset: CameraPresetName = 'threeQuarter';
  let camProjection: CameraProjection = 'perspective';
  let hovered: ReturnType<RendererEngine['hoverSubsystem']> = null;
  let selected: ReturnType<RendererEngine['pickSubsystem']> = null;
  const renderCalls: Array<{
    dtS: number;
    simTime: number | null;
    opts: RenderFrameOptions | undefined;
  }> = [];

  const cameraController = {
    get preset() {
      return camPreset;
    },
    get projection() {
      return camProjection;
    },
    setPreset: vi.fn((name: CameraPresetName) => {
      camPreset = name;
      camProjection = CAMERA_PRESETS[name].projection ?? 'perspective';
    }),
    setProjection: vi.fn((proj: CameraProjection) => {
      camProjection = proj;
    }),
    setDragging: vi.fn(),
    orbitBy: vi.fn(),
    panBy: vi.fn(),
    zoomAt: vi.fn(),
    reset: vi.fn(),
  };

  const mock = {
    cameraController,
    getActiveBackend: vi.fn(() => 'webgpu' as const),
    getGraphicsSettings: vi.fn(() => ({ ...graphics })),
    getTargetFrameIntervalMs: vi.fn(() => computeFpsCapIntervalMs(graphics.fpsCap)),
    getGraphicsTelemetry: vi.fn((): GraphicsTelemetryStats => ({
      backend: 'webgpu',
      adapterName: 'WP4 Mock GPU',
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
      fps: 60,
      cpuFrameMs: 1,
      gpuFrameMs: 1,
    })),
    getPickingStats: vi.fn((): PickingStats => ({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    })),
    getTrackGeometry: vi.fn(() => trackGeometry),
    getViewportState: vi.fn(() => viewportState),
    setTrackGeometry: vi.fn((snap: TrackGeometrySnapshot) => {
      trackGeometry = snap;
      return snap;
    }),
    setViewportState: vi.fn((patch: Partial<ViewportObserverState>) => {
      const nextState: ViewportObserverState = {
        opaqueBody: patch.opaqueBody ?? overlay.opaqueBody,
        elasticLayer: patch.elasticLayer ?? overlay.elasticLayer,
        linkageLayer: patch.linkageLayer ?? overlay.linkageLayer,
        showLabels: patch.showLabels ?? overlay.showLabels,
        showLoads: patch.showLoads ?? overlay.showLoads,
        showTireForces: patch.showTireForces ?? overlay.showTireForces,
        showCG: patch.showCG ?? overlay.showCG,
        showAeroCoP: patch.showAeroCoP ?? overlay.showAeroCoP,
        showAeroFlow: patch.showAeroFlow ?? overlay.showAeroFlow,
        cameraMode: patch.cameraMode ?? 'preset',
        cameraPreset: patch.cameraPreset ?? camPreset,
        cameraProjection: patch.cameraProjection ?? camProjection,
        showBrakeGlow: patch.showBrakeGlow ?? true,
        showSparks: patch.showSparks ?? true,
        showTireMarks: patch.showTireMarks ?? true,
        units: patch.units ?? 'N',
        graphics: patch.graphics ? { ...patch.graphics } : { ...graphics },
      };
      viewportState = nextState;
      overlay = {
        opaqueBody: nextState.opaqueBody,
        elasticLayer: nextState.elasticLayer,
        linkageLayer: nextState.linkageLayer,
        showLabels: nextState.showLabels,
        showLoads: nextState.showLoads,
        showTireForces: nextState.showTireForces,
        showCG: nextState.showCG,
        showAeroCoP: nextState.showAeroCoP,
        showAeroFlow: nextState.showAeroFlow,
      };
      if (patch.graphics) {
        graphics = { ...graphics, ...patch.graphics };
      }
      if (patch.cameraPreset) {
        camPreset = patch.cameraPreset;
      }
      if (patch.cameraProjection) {
        camProjection = patch.cameraProjection;
      }
      return nextState;
    }),
    setOverlayVisibility: vi.fn((patch: Partial<RendererOverlayVisibility>) => {
      overlay = { ...overlay, ...patch };
      return { ...overlay };
    }),
    applyGraphicsSettings: vi.fn((patch: Partial<GraphicsSettingsV1>) => {
      graphics = { ...graphics, ...patch };
      return { ...graphics };
    }),
    applyConfig: vi.fn(),
    applyView: vi.fn(),
    isVisualSettled: vi.fn(() => true),
    renderFrame: vi.fn(
      async (
        payload: { simTime?: number } | null,
        dtS: number,
        opts?: RenderFrameOptions,
      ) => {
        renderCalls.push({
          dtS,
          simTime: payload?.simTime ?? null,
          opts: opts ? { ...opts } : undefined,
        });
      },
    ),
    hoverSubsystem: vi.fn((x: number, y: number) => {
      hovered = x >= 450 && x <= 600 && y >= 190 && y <= 270 ? 'brakesAndTires' : null;
      return hovered;
    }),
    pickSubsystem: vi.fn((x: number, y: number) => {
      selected = x >= 450 && x <= 600 && y >= 190 && y <= 270 ? 'brakesAndTires' : null;
      return selected;
    }),
    resize: vi.fn(),
    dispose: vi.fn(),
  };

  return {
    engine: mock as unknown as RendererEngine,
    mock,
    renderCalls,
    getTrackGeometry: () => trackGeometry,
    getViewportState: () => viewportState,
  };
}

function makePassiveWorkerClient() {
  let currentConfig = {
    spec: { ...RIG_DEFAULTS.spec },
    setup: { ...RIG_DEFAULTS.setup },
    condition: { ...RIG_DEFAULTS.condition, venue: 'rig' as const },
    input: { ...RIG_DEFAULTS.input },
    view: { ...RIG_DEFAULTS.view },
  };
  return {
    isReady: true,
    init: vi.fn(async () => ({
      protocolVersion: 5,
      sessionId: 'wp4-test',
      transport: 'transferable',
      config: {
        spec: { ...currentConfig.spec },
        setup: { ...currentConfig.setup },
        condition: { ...currentConfig.condition },
        input: { ...currentConfig.input },
        view: { ...currentConfig.view },
      },
      revisions: { geometryRevision: 0, setupRevision: 0 },
      physicsConfigHash: 'h0',
      experimentConfigHash: 'e0',
      staticFeatures: null,
      warnings: [],
    })),
    control: vi.fn(async () => ({})),
    configure: vi.fn(async (patch: Partial<typeof currentConfig>) => {
      currentConfig = {
        spec: { ...currentConfig.spec, ...(patch.spec ?? {}) },
        setup: { ...currentConfig.setup, ...(patch.setup ?? {}) },
        condition: { ...currentConfig.condition, ...(patch.condition ?? {}), venue: 'rig' as const },
        input: { ...currentConfig.input, ...(patch.input ?? {}) },
        view: { ...currentConfig.view, ...(patch.view ?? {}) },
      };
      return {
        config: currentConfig,
        revisions: { geometryRevision: 1, setupRevision: 1 },
        physicsConfigHash: 'h1',
        experimentConfigHash: 'e1',
        staticFeatures: null,
        warnings: [],
      };
    }),
    setInput: vi.fn(async () => ({ inputEventSeq: 1, input: RIG_DEFAULTS.input })),
    readLatestFrame: vi.fn(() => null),
    drainTelemetrySamples: vi.fn(() => null),
    dispose: vi.fn(async () => {}),
  } as unknown as PhysicsWorkerClient;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('VIEW-01 local canvas picking coordinate subtraction', () => {
  it('subtracts viewport container/canvas getBoundingClientRect().left/top so 44 px top bar and splitter offsets map accurately to 17-OBB rays', () => {
    const width = 800;
    const height = 400;
    const rect = { left: 12, top: 44, width, height };

    const camCtrl = createCameraController({ width, height });
    camCtrl.setPreset('threeQuarter', { immediate: true });
    const picker = new AnalyticSubsystemPicker(RIG_DEFAULTS.spec, RIG_DEFAULTS.setup);
    const chassisMatrix = camCtrl.camera.matrixWorld.clone().identity();
    const flObb = picker.getObbs().find((o) => o.id === 'brakes-tires-fl')!;
    const expectedLocal = projectWorldPointToScreen(flObb.center, camCtrl.camera, width, height);

    // Simulated browser PointerEvent in window coordinates (including left splitter offset & 44 px top bar).
    const clientX = rect.left + expectedLocal.x;
    const clientY = rect.top + expectedLocal.y;

    const local = clientToViewportLocalCoords(clientX, clientY, rect);
    expect(local).not.toBeNull();
    expect(local!.x).toBeCloseTo(expectedLocal.x, 5);
    expect(local!.y).toBeCloseTo(expectedLocal.y, 5);

    // Converted local coordinates hit FL wheel (`brakesAndTires`) cleanly.
    expect(
      picker.pickSubsystem(local!.x, local!.y, width, height, camCtrl.camera, chassisMatrix, false),
    ).toBe('brakesAndTires');

    // Unconverted window coordinates (pre-fix bug) miss FL wheel due to 44 px top bar shift.
    expect(
      picker.pickSubsystem(clientX, clientY, width, height, camCtrl.camera, chassisMatrix, false),
    ).not.toBe('brakesAndTires');

    // Guard invalid/collapsed rects.
    expect(clientToViewportLocalCoords(clientX, clientY, null)).toBeNull();
    expect(clientToViewportLocalCoords(clientX, clientY, { left: 0, top: 44, width: 0, height: 400 })).toBeNull();
    expect(clientToViewportLocalCoords(Number.NaN, clientY, rect)).toBeNull();

    camCtrl.dispose();
  });

  it('wires both hover and click handlers in RigStagePane.tsx through resolveViewportLocalCoords (getBoundingClientRect subtraction)', () => {
    const src = readFileSync(resolve(WEB_SRC_DIR, 'ui/components/RigStagePane.tsx'), 'utf8');
    expect(src).toContain('clientToViewportLocalCoords');
    expect(src).toContain('getBoundingClientRect()');
    expect(src).toContain('rig.hoverAt(local.x, local.y)');
    expect(src).toContain('rig.pickAt(local.x, local.y)');
    expect(src).not.toContain('rig.hoverAt(e.clientX, e.clientY)');
    expect(src).not.toContain('rig.pickAt(e.clientX, e.clientY)');
  });
});

describe('VIEW-02 mountViewport post-await resync to latest committed geometry & observer state', () => {
  it('syncs newly committed wheelbase geometry, X-ray opaqueBody=false, showLabels=true, and fpsCap after delayed factory resolves', async () => {
    const factoryDeferred = createDeferred<RendererEngine>();
    const createdRenderer = makeMockRenderer();
    let seenInitialWheelbase: number | null = null;
    let seenInitialOpaqueBody: boolean | null = null;

    const solver: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: vi.fn(async (req: EpisodeSolveRequest) => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false as const,
        status: 'ready' as const,
        bundle: makeDynamicEpisodeBundle(req, 1.0),
      })),
      decodeReplay: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    };

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => makePassiveWorkerClient(),
      episodeSolver: solver,
      rendererFactory: async (opts) => {
        seenInitialWheelbase = opts.initialTrackGeometry?.spec.wheelbase ?? null;
        seenInitialOpaqueBody = opts.initialViewportState?.opaqueBody ?? null;
        return factoryDeferred.promise;
      },
      autoStart: true,
    });

    try {
      await store.bootWorker();
      expect(store.setupTabs.spec().wheelbase).toBeCloseTo(RIG_DEFAULTS.spec.wheelbase, 5);
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(true);

      // Start mounting viewport (captures initial wheelbase=3.40 and opaqueBody=true pre-await).
      const mountPromise = store.rigViewport.mountViewport({
        clientWidth: 800,
        clientHeight: 450,
      } as HTMLElement);
      await Promise.resolve();
      expect(seenInitialWheelbase).toBeCloseTo(RIG_DEFAULTS.spec.wheelbase, 5);
      expect(seenInitialOpaqueBody).toBe(true);
      expect(store.rigViewport.mounted()).toBe(false);

      // While async factory is still in flight, commit a new wheelbase (3.20 m) and toggle X-ray / labels / fpsCap!
      await store.setupTabs.updateSpecField('wheelbase', 3.2);
      await store.physicsEpisode.solveNow({ resetCursor: true });
      store.viewportObserver.setOpaqueBody(false);
      store.rigViewport.setOverlayVisibility({ showLabels: true });
      store.graphicsSettings.updateSettings({ fpsCap: '60' });

      expect(store.physicsEpisode.tracks()[0]?.geometrySnapshot.spec.wheelbase).toBeCloseTo(3.2, 5);
      expect(store.rigViewport.overlayVisibility().opaqueBody).toBe(false);
      expect(store.rigViewport.overlayVisibility().showLabels).toBe(true);

      // Now resolve the delayed renderer factory.
      factoryDeferred.resolve(createdRenderer.engine);
      await mountPromise;

      // Renderer MUST have received the LATEST post-await committed geometry (3.20 m) and observer state,
      // never overwritten by the stale pre-await snapshot (3.40 m / opaqueBody=true).
      expect(store.rigViewport.mounted()).toBe(true);
      expect(createdRenderer.getTrackGeometry()?.spec.wheelbase).toBeCloseTo(3.2, 5);
      expect(createdRenderer.getViewportState()?.opaqueBody).toBe(false);
      expect(createdRenderer.getViewportState()?.showLabels).toBe(true);
      expect(createdRenderer.getViewportState()?.graphics.fpsCap).toBe('60');
      expect(store.graphicsSettings.telemetry().fpsCap).toBe('60');
    } finally {
      await store.dispose();
    }
  });

  it('disposes stale mountViewport factory result cleanly if unmountViewport() fires while awaiting creation', async () => {
    const factoryDeferred = createDeferred<RendererEngine>();
    const staleRenderer = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => makePassiveWorkerClient(),
      rendererFactory: async () => factoryDeferred.promise,
      autoStart: true,
    });

    try {
      await store.bootWorker();
      const mountPromise = store.rigViewport.mountViewport({ clientWidth: 800, clientHeight: 450 } as HTMLElement);
      await Promise.resolve();
      store.rigViewport.unmountViewport();
      factoryDeferred.resolve(staleRenderer.engine);
      await mountPromise;

      expect(staleRenderer.mock.dispose).toHaveBeenCalledTimes(1);
      expect(staleRenderer.mock.setTrackGeometry).not.toHaveBeenCalled();
      expect(store.rigViewport.mounted()).toBe(false);
    } finally {
      await store.dispose();
    }
  });
});

describe('VIEW-03 stepRenderLoop fpsCap playback throttling vs immediate interactive refresh', () => {
  it('strictly caps 120 Hz playback at 30 FPS and 60 FPS while accumulating simAdvanceS across skipped frames and preserving immediate camera/seek renders', async () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;

    const runScenario = async (fpsCap: FpsCapMode | '30') => {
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

      const mockRenderer = makeMockRenderer();
      const solver: EpisodeSolverHost = {
        backendKind: 'custom',
        solve: vi.fn(async (req: EpisodeSolveRequest) => ({
          episodeEpoch: req.episodeEpoch,
          cancelled: false as const,
          status: 'ready' as const,
          bundle: makeDynamicEpisodeBundle(req, 3.0),
        })),
        decodeReplay: vi.fn(),
        cancel: vi.fn(),
        dispose: vi.fn(),
      };
      const store = createWorkstationStore({
        storage: new MemoryStorage(),
        clientFactory: () => makePassiveWorkerClient(),
        episodeSolver: solver,
        rendererFactory: async () => mockRenderer.engine,
        autoStart: true,
      });

      try {
        await store.bootWorker();
        await store.physicsEpisode.solveNow({ resetCursor: true });
        await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);
        store.graphicsSettings.updateSettings({ fpsCap: fpsCap as FpsCapMode });

        // Drain initial mount frame at t = 1000 ms while paused (positive performance.now() timestamp), then start playback.
        const t0Ms = 1000;
        await flushRaf(t0Ms);
        const baselineCalls = mockRenderer.renderCalls.length;
        expect(baselineCalls).toBe(1);

        // Start playback and pump 120 ticks at exact 120 Hz (dt = 1000 / 120 ms) across 1.0 s.
        store.transport.play();
        const dtMs = 1000 / 120;
        const startCursorS = store.transport.cursorTimeS();
        for (let i = 1; i <= 120; i += 1) {
          await flushRaf(t0Ms + i * dtMs);
        }

        const playbackCalls = mockRenderer.renderCalls.slice(baselineCalls);
        const totalSimAdvanceS = playbackCalls.reduce(
          (sum, c) => sum + (c.opts?.simAdvanceS ?? 0),
          0,
        );
        const endCursorS = store.transport.cursorTimeS();

        // Pause and verify discrete interaction (seek / layer toggle) triggers immediate single render even within cap window.
        store.transport.pause();
        const beforePauseTickCalls = mockRenderer.renderCalls.length;
        await flushRaf(t0Ms + 120 * dtMs + 2);
        expect(mockRenderer.renderCalls.length).toBe(beforePauseTickCalls + 1);

        // Next tick 2 ms later while paused & idle does NOT render.
        await flushRaf(t0Ms + 120 * dtMs + 4);
        expect(mockRenderer.renderCalls.length).toBe(beforePauseTickCalls + 1);

        // Discrete seek 2 ms later renders IMMEDIATELY despite 30/60 FPS cap window!
        store.transport.seekTime(0.42);
        await flushRaf(t0Ms + 120 * dtMs + 6);
        expect(mockRenderer.renderCalls.length).toBe(beforePauseTickCalls + 2);

        // Discrete layer toggle 2 ms later also renders IMMEDIATELY!
        store.rigViewport.setOverlayVisibility({ showLoads: false });
        await flushRaf(t0Ms + 120 * dtMs + 8);
        expect(mockRenderer.renderCalls.length).toBe(beforePauseTickCalls + 3);

        return {
          playbackSubmissions: playbackCalls.length,
          cursorDeltaS: endCursorS - startCursorS,
          totalSimAdvanceS,
          maxPerCallSimAdvanceS: Math.max(...playbackCalls.map((c) => c.opts?.simAdvanceS ?? 0)),
        };
      } finally {
        await store.dispose();
        globalThis.requestAnimationFrame = origRaf;
        globalThis.cancelAnimationFrame = origCancelRaf;
      }
    };

    const res30 = await runScenario('30');
    // 1 initial force frame from play() + 29 throttled 33.33 ms intervals across 1.0 s = 30 submissions.
    expect(res30.playbackSubmissions).toBe(30);
    expect(res30.cursorDeltaS).toBeCloseTo(1.0, 5);
    // Accumulated simAdvanceS across skipped 120 Hz frames matches total elapsed playback time (up to last rendered frame).
    expect(res30.totalSimAdvanceS).toBeCloseTo(117 / 120, 4);
    expect(res30.maxPerCallSimAdvanceS).toBeCloseTo(4 / 120, 5);

    const res60 = await runScenario('60');
    expect(res60.playbackSubmissions).toBe(60);
    expect(res60.cursorDeltaS).toBeCloseTo(1.0, 5);
    expect(res60.totalSimAdvanceS).toBeCloseTo(119 / 120, 4);
    expect(res60.maxPerCallSimAdvanceS).toBeCloseTo(2 / 120, 5);

    const resUncapped = await runScenario('uncapped');
    expect(resUncapped.playbackSubmissions).toBe(120);
    expect(resUncapped.cursorDeltaS).toBeCloseTo(1.0, 5);
    expect(resUncapped.totalSimAdvanceS).toBeCloseTo(1.0, 5);
  });

  it('renders the final end-of-episode resting frame when single-shot hitEndPause lands on a frame skipped by fpsCap', async () => {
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
      for (const [, cb] of entries) cb(nowMs);
      await Promise.resolve();
      await Promise.resolve();
    };

    const mockRenderer = makeMockRenderer();
    const solver: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: vi.fn(async (req: EpisodeSolveRequest) => ({
        episodeEpoch: req.episodeEpoch,
        cancelled: false as const,
        status: 'ready' as const,
        bundle: makeDynamicEpisodeBundle(req, 0.05), // 50 ms single-shot episode
      })),
      decodeReplay: vi.fn(),
      cancel: vi.fn(),
      dispose: vi.fn(),
    };
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => makePassiveWorkerClient(),
      episodeSolver: solver,
      rendererFactory: async () => mockRenderer.engine,
      autoStart: true,
    });

    try {
      await store.bootWorker();
      await store.physicsEpisode.solveNow({ resetCursor: true });
      await store.rigViewport.mountViewport({ clientWidth: 1280, clientHeight: 720 } as HTMLElement);
      store.graphicsSettings.updateSettings({ fpsCap: '30' as unknown as FpsCapMode });
      store.transport.setLoop(false);

      await flushRaf(1000);
      store.transport.play();
      // First playback frame at t=1008.33 ms renders immediately (play() discrete start), cursor = 8.33 ms.
      await flushRaf(1008.33);
      const afterStart = mockRenderer.renderCalls.length;
      // Advance at 120 Hz: at t=1041.67 ms (dt=33.34 ms -> renders at cursor=41.67 ms).
      await flushRaf(1016.67);
      await flushRaf(1025.0);
      await flushRaf(1033.33);
      await flushRaf(1041.67);
      expect(mockRenderer.renderCalls.length).toBe(afterStart + 1);

      // Next tick at t=1050.00 ms hits end of 50 ms episode (`hitEndPause=true`) while inside 30 FPS window (only 8.33 ms elapsed).
      await flushRaf(1050.0);
      expect(store.transport.playState()).toBe('paused');
      expect(store.transport.cursorTimeS()).toBeCloseTo(0.05, 5);
      // Skipped during cap window, so not rendered yet:
      expect(mockRenderer.renderCalls.length).toBe(afterStart + 1);

      // Once the 33.33 ms fpsCap interval elapses (at t=1076 ms), `playbackRenderDirty` flushes the final resting frame!
      await flushRaf(1076.0);
      expect(mockRenderer.renderCalls.length).toBe(afterStart + 2);
      const lastCall = mockRenderer.renderCalls[mockRenderer.renderCalls.length - 1]!;
      expect(lastCall.simTime).toBeCloseTo(0.05, 5);
      expect(lastCall.opts?.simAdvanceS).toBeCloseTo(0.05 - 41.67 / 1000, 3);
    } finally {
      await store.dispose();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe('VIEW-06 showLabels controls #rigPickHud visibility without disabling subsystem picking', () => {
  it('gates #rigPickHud active label display on layers().showLabels while keeping hoverAt and click-to-open-tab active', async () => {
    const src = readFileSync(resolve(WEB_SRC_DIR, 'ui/components/RigStagePane.tsx'), 'utf8');
    expect(src).toContain('const visibleHoveredMeta = () => (layers().showLabels ? hoveredMeta() : null);');
    expect(src).toContain("class={visibleHoveredMeta() ? 'rig-pick-hud mono active' : 'rig-pick-hud mono'}");
    expect(src).toContain('when={visibleHoveredMeta()}');

    const mockRenderer = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => makePassiveWorkerClient(),
      rendererFactory: async () => mockRenderer.engine,
      autoStart: true,
    });

    try {
      await store.bootWorker();
      await store.rigViewport.mountViewport({ clientWidth: 800, clientHeight: 400 } as HTMLElement);

      // Start with showLabels OFF -> hovering still updates hoveredSubsystem state and click still opens tab.
      store.rigViewport.setOverlayVisibility({ showLabels: false });
      expect(store.rigViewport.overlayVisibility().showLabels).toBe(false);
      expect(store.rigViewport.hoverAt(524, 238)).toBe('brakesAndTires');
      expect(store.rigViewport.hoveredSubsystem()).toBe('brakesAndTires');

      // Toggling showLabels ON/OFF preserves hoveredSubsystem so HUD reacts immediately without moving the pointer.
      store.rigViewport.setOverlayVisibility({ showLabels: true });
      expect(store.rigViewport.overlayVisibility().showLabels).toBe(true);
      expect(store.rigViewport.hoveredSubsystem()).toBe('brakesAndTires');

      store.rigViewport.setOverlayVisibility({ showLabels: false });
      expect(store.rigViewport.overlayVisibility().showLabels).toBe(false);
      expect(store.rigViewport.hoveredSubsystem()).toBe('brakesAndTires');

      // Clicking while showLabels is OFF still opens the picked subsystem tab.
      expect(store.rigViewport.pickAt(524, 238)).toBe('brakesAndTires');
      expect(store.setupTabs.activeTab()).toBe('brakesAndTires');
      expect(store.setupTabs.openTabs()).toContain('brakesAndTires');
    } finally {
      await store.dispose();
    }
  });
});
