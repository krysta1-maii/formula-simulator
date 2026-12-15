import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  CORE_FRAME_OFFSETS,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  compileTrackGeometrySnapshot,
  computeFpsCapIntervalMs,
  createDefaultCameraPoseSnapshot,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type DisplayPreferencesV1,
  type EpisodeBundleV2,
  type GraphicsSettingsV1,
  type RenderBackend,
  type SceneOverlaysV1,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import type { RendererEngine, RendererInitOptions } from '@fs01/renderer';
import { createWorkstationStore } from '../src/app/composition/workstation';
import {
  persistWorkstationState,
  type StorageLike,
} from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import { FS01_PANE_SPLIT_STORAGE_KEY } from '../src/ui/hooks/pane-split';

type CameraPoseChangeListener = Parameters<RendererEngine['onCameraPoseChange']>[0];
type ContextLifecycleListener = Parameters<RendererEngine['onContextLifecycle']>[0];
type ContextLifecycleEvent = Parameters<ContextLifecycleListener>[0];
type GraphicsTelemetryStats = ReturnType<RendererEngine['getGraphicsTelemetry']>;
type PickingStats = ReturnType<RendererEngine['getPickingStats']>;
type RenderStats = ReturnType<RendererEngine['getStats']>;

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

async function flushMicrotasks(rounds = 16): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createMockCanvasElement() {
  let width = 0;
  let height = 0;
  const grad = {
    addColorStop() {},
  };
  const ctx = {
    fillStyle: '' as string | object,
    strokeStyle: '',
    lineWidth: 1,
    font: '',
    textBaseline: 'alphabetic',
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    fillRect() {},
    drawImage() {},
    beginPath() {},
    moveTo() {},
    arcTo() {},
    closePath() {},
    fill() {},
    stroke() {},
    save() {},
    restore() {},
    clip() {},
    fillText() {},
  };
  return {
    get width() {
      return width;
    },
    set width(v: number) {
      width = v;
    },
    get height() {
      return height;
    },
    set height(v: number) {
      height = v;
    },
    getContext(kind: string) {
      return kind === '2d' ? ctx : null;
    },
    toBlob(cb: (blob: Blob | null) => void, mimeType?: string) {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: mimeType ?? 'image/png' }));
    },
  };
}

function installFakePaintHarness(options: {
  readonly initialVisibility?: 'visible' | 'hidden';
  readonly disableRaf?: boolean;
} = {}) {
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
  let nextRafId = 1;
  const rafQueue = new Map<number, (nowMs: number) => void>();

  if (options.disableRaf) {
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);
  } else {
    vi.stubGlobal('requestAnimationFrame', (cb: (nowMs: number) => void) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id);
    });
  }

  const macroQueue: Array<() => void> = [];
  class FakeMessageChannel {
    readonly port1: {
      onmessage: ((event: { data: unknown }) => void) | null;
      closed: boolean;
      close: () => void;
    };
    readonly port2: {
      closed: boolean;
      postMessage: (data: unknown) => void;
      close: () => void;
    };

    constructor() {
      const p1 = {
        onmessage: null as ((event: { data: unknown }) => void) | null,
        closed: false,
        close: () => {
          p1.closed = true;
          p1.onmessage = null;
        },
      };
      const p2 = {
        closed: false,
        postMessage: (data: unknown) => {
          macroQueue.push(() => {
            if (!p1.closed && !p2.closed && typeof p1.onmessage === 'function') {
              p1.onmessage({ data });
            }
          });
        },
        close: () => {
          p2.closed = true;
        },
      };
      this.port1 = p1;
      this.port2 = p2;
    }
  }
  vi.stubGlobal('MessageChannel', FakeMessageChannel);

  let visibility: 'visible' | 'hidden' = options.initialVisibility ?? 'visible';
  const docListeners = new Map<string, Set<() => void>>();
  const mockDoc = {
    get visibilityState() {
      return visibility;
    },
    activeElement: null,
    body: null,
    addEventListener(type: string, listener: () => void) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      docListeners.get(type)?.delete(listener);
    },
    createElement(tag: string) {
      if (tag !== 'canvas') throw new Error(`Unexpected tag: ${tag}`);
      return createMockCanvasElement();
    },
  };
  vi.stubGlobal('document', mockDoc);

  const setVisibility = (next: 'visible' | 'hidden') => {
    visibility = next;
    for (const listener of [...(docListeners.get('visibilitychange') ?? [])]) {
      listener();
    }
  };

  const stepRaf = (nowMs: number) => {
    const entries = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of entries) {
      cb(nowMs);
    }
  };

  const stepNextRaf = (nowMs: number): boolean => {
    const first = rafQueue.entries().next();
    if (first.done) return false;
    const [id, cb] = first.value;
    rafQueue.delete(id);
    cb(nowMs);
    return true;
  };

  const stepMacrotasks = () => {
    const tasks = macroQueue.splice(0, macroQueue.length);
    for (const fn of tasks) {
      fn();
    }
  };

  const completeVisiblePaintCommit = async (nowMs = 16) => {
    await flushMicrotasks();
    if (options.disableRaf) {
      stepMacrotasks();
      await flushMicrotasks();
      stepMacrotasks();
      await flushMicrotasks();
    } else {
      stepRaf(nowMs);
      await flushMicrotasks();
      stepMacrotasks();
      await flushMicrotasks();
    }
  };

  return {
    rafQueue,
    macroQueue,
    setTimeoutSpy,
    setIntervalSpy,
    setVisibility,
    stepRaf,
    stepNextRaf,
    stepMacrotasks,
    completeVisiblePaintCommit,
  };
}

function makeMockContainer(width = 1000, height = 600) {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const classes = new Set<string>();
  const element = {
    clientWidth: width,
    clientHeight: height,
    classList: {
      toggle: (cls: string, force?: boolean) => {
        if (force === undefined) {
          if (classes.has(cls)) {
            classes.delete(cls);
            return false;
          }
          classes.add(cls);
          return true;
        }
        if (force) classes.add(cls);
        else classes.delete(cls);
        return force;
      },
      contains: (cls: string) => classes.has(cls),
    },
    querySelector: () => null,
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners.get(type)?.delete(listener);
    },
    dispatch: (type: string, event: Record<string, unknown>) => {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    hasPointerCapture: () => false,
    style: {},
  };
  return element as unknown as HTMLElement & {
    dispatch(type: string, event: Record<string, unknown>): void;
    listenerCount(type: string): number;
  };
}

function makeSteadyBundle(episodeEpoch: number): EpisodeBundleV2 {
  const input = createDefaultPhysicsInputV1();
  const framesF64 = new Float64Array(FRAME_PAIR_WORD_COUNT);
  framesF64[CORE_FRAME_OFFSETS.frame_seq] = 1;
  framesF64[CORE_FRAME_OFFSETS.sim_time] = 0;
  framesF64[CORE_FRAME_OFFSETS.body_quat] = 1;
  const telemetryF64 = new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT);
  telemetryF64[TELEMETRY_SAMPLE_V6_OFFSETS.t] = 0;
  return {
    version: 3,
    episodeEpoch,
    mode: 'steady_trim',
    sourceKind: 'live-experiment',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 87,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks: [
      {
        id: 'primary',
        label: 'Primary',
        sampleCount: 1,
        terminationKind: 'steady_point',
        settlingTimeS: null,
        activeExcitationDurationS: 0,
        totalDurationS: 0,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot: compileTrackGeometrySnapshot(input, { includeInputSnapshot: true }),
        staticFeatures: null,
        summary: null,
        framesF64,
        telemetryF64,
      },
    ],
  };
}

function makeEpisodeSolverHost(): EpisodeSolverHost {
  return {
    backendKind: 'custom',
    evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
    solve: vi.fn(async (req) => ({
      episodeEpoch: req.episodeEpoch,
      cancelled: false,
      status: 'ready' as const,
      bundle: makeSteadyBundle(req.episodeEpoch),
    })),
    cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
    decodeReplay: async () => {
      throw new Error('unused');
    },
    dispose: async () => undefined,
  };
}

function makeMockRenderer(options: {
  readonly adapterName?: string;
  readonly isFallbackAdapter?: boolean;
  readonly onSetDisplayPreferences?: (patch: Partial<DisplayPreferencesV1>) => void;
  readonly captureImpl?: () => Promise<HTMLCanvasElement>;
  readonly setRenderBackendImpl?: (backend: RenderBackend) => Promise<'webgpu' | 'webgl2'>;
  readonly precompileImpl?: () => Promise<void>;
  readonly fenceImpl?: (options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }) => Promise<boolean>;
  readonly renderFrameImpl?: () => Promise<RenderStats>;
  readonly renderPreparedSyncImpl?: () => RenderStats | null;
  readonly canvasAliveAfterBackendError?: boolean;
  readonly onContextLifecycleSubscribe?: (listener: ContextLifecycleListener) => void;
  readonly onResize?: (width: number, height: number) => void;
} = {}) {
  let graphics: GraphicsSettingsV1 = { ...DEFAULT_GRAPHICS_SETTINGS };
  let overlays: SceneOverlaysV1 = createDefaultSceneOverlays();
  let trackGeometry: TrackGeometrySnapshot | null = null;
  let activeBackend: 'webgpu' | 'webgl2' = 'webgpu';
  let poseSnapshot: CameraPoseSnapshotV1 = createDefaultCameraPoseSnapshot();
  const poseListeners = new Set<CameraPoseChangeListener>();
  const contextListeners = new Set<ContextLifecycleListener>();
  let contextLost = false;
  let recovering = false;
  let recoveryCount = 0;
  let lastLossReason: string | null = null;
  let canvasRef: HTMLCanvasElement | null = { width: 1000, height: 600 } as unknown as HTMLCanvasElement;

  const makeStats = (drawCalls = 24): RenderStats =>
    ({
      frameSeq: 1,
      simTime: 0,
      backend: activeBackend,
      qualityPreset: 'balanced',
      drawCalls,
      mainSceneDrawCalls: drawCalls,
      shadowDrawCalls: 2,
      postProcessingPasses: 4,
      drawCallBreakdown: { mainScene: drawCalls, shadow: 2, postProcessing: 4, total: drawCalls + 6 },
      triangles: 12000,
      gpuFrameMs: 1.2,
      cpuFrameMs: 1.1,
      fxStats: {
        activePassCount: 0,
        activeDrawCalls: 0,
        brakeGlowIntensities: [0, 0, 0, 0],
        activeSparks: 0,
        activeTireMarks: 0,
        activeSmokePuffs: 0,
        activeStreamlines: 0,
      },
      lifecycle: {
        geometries: 1,
        materials: 1,
        textures: 1,
        renderTargets: 1,
        gpuPasses: 1,
        other: 0,
        totalActive: 5,
        totalCreated: 5,
        totalDisposed: 0,
        leakCount: 0,
      },
    }) as RenderStats;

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

  const setDisplayPreferencesSpy = vi.fn((patch: Partial<DisplayPreferencesV1>) => {
    options.onSetDisplayPreferences?.(patch);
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

  const captureFrameCanvasSpy = vi.fn(async (): Promise<HTMLCanvasElement> => {
    if (options.captureImpl) {
      return options.captureImpl();
    }
    return { width: 1280, height: 720 } as unknown as HTMLCanvasElement;
  });

  const setRenderBackendSpy = vi.fn(async (backend: RenderBackend): Promise<'webgpu' | 'webgl2'> => {
    if (options.setRenderBackendImpl) {
      try {
        activeBackend = await options.setRenderBackendImpl(backend);
        return activeBackend;
      } catch (err) {
        if (!options.canvasAliveAfterBackendError) {
          canvasRef = null;
        }
        throw err;
      }
    }
    activeBackend = backend === 'webgl2' ? 'webgl2' : 'webgpu';
    return activeBackend;
  });

  const precompileAsyncSpy = vi.fn(async (): Promise<void> => {
    if (options.precompileImpl) {
      return options.precompileImpl();
    }
  });

  const waitForGpuFrameFenceSpy = vi.fn(
    async (fenceOptions?: { readonly signal?: AbortSignal; readonly timeoutMs?: number }): Promise<boolean> => {
      if (options.fenceImpl) {
        return options.fenceImpl(fenceOptions);
      }
      return true;
    },
  );

  const renderPreparedFrameSyncSpy = vi.fn((): RenderStats | null => {
    if (options.renderPreparedSyncImpl) {
      return options.renderPreparedSyncImpl();
    }
    return makeStats(24);
  });

  const resizeSpy = vi.fn((w: number, h: number) => {
    options.onResize?.(w, h);
  });
  const renderFrameSpy = vi.fn(async (): Promise<RenderStats> => {
    if (options.renderFrameImpl) {
      return options.renderFrameImpl();
    }
    return makeStats(24);
  });
  const disposeSpy = vi.fn();

  const cameraController = {
    setDragging: vi.fn(),
    orbitBy: vi.fn(),
    panBy: vi.fn(),
    zoomAt: vi.fn(),
  };

  const emitContextEvent = (event: ContextLifecycleEvent) => {
    if (event.kind === 'context-lost') {
      contextLost = true;
      recovering = true;
      lastLossReason = event.reason;
    } else if (event.kind === 'recovery-ready') {
      contextLost = false;
      recovering = false;
      recoveryCount = event.recoveryCount;
    } else if (event.kind === 'recovery-failed') {
      contextLost = true;
      recovering = false;
      lastLossReason = event.reason;
    }
    for (const listener of [...contextListeners]) {
      listener(event);
    }
  };

  const engine = {
    cameraController,
    getActiveBackend: () => activeBackend,
    setRenderBackend: setRenderBackendSpy,
    precompileAsync: precompileAsyncSpy,
    renderPreparedFrameSync: renderPreparedFrameSyncSpy,
    waitForGpuFrameFence: waitForGpuFrameFenceSpy,
    onContextLifecycle: (listener: ContextLifecycleListener) => {
      contextListeners.add(listener);
      options.onContextLifecycleSubscribe?.(listener);
      return () => {
        contextListeners.delete(listener);
      };
    },
    getContextRecoveryState: () => ({
      contextLost,
      recovering,
      recoveryCount,
      lastLossReason,
    }),
    driveToAnchor: vi.fn((id: CameraAnchorId) => {
      const pose = buildAnchorPose(id);
      poseSnapshot = {
        current: pose,
        goal: pose,
        position: [0, 1.5, 4.5],
        dragging: false,
        transitioning: false,
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      for (const listener of poseListeners) listener(poseSnapshot, 'anchor');
    }),
    setCameraProjection: vi.fn((mode: CameraProjectionMode) => {
      poseSnapshot = {
        ...poseSnapshot,
        current: { ...poseSnapshot.current, projection: mode },
        goal: { ...poseSnapshot.goal, projection: mode },
        poseRevision: poseSnapshot.poseRevision + 1,
      };
      for (const listener of poseListeners) listener(poseSnapshot, 'projection');
    }),
    resolveCameraAnchorPose: (id: CameraAnchorId): CameraPoseV1 => buildAnchorPose(id),
    getCameraPoseSnapshot: () => poseSnapshot,
    onCameraPoseChange: (listener: CameraPoseChangeListener) => {
      poseListeners.add(listener);
      return () => {
        poseListeners.delete(listener);
      };
    },
    resetCamera: vi.fn(),
    setSceneOverlays: vi.fn((patch: Partial<SceneOverlaysV1>) => {
      overlays = { ...overlays, ...patch };
      return { ...overlays };
    }),
    setDisplayPreferences: setDisplayPreferencesSpy,
    setTrackGeometry: vi.fn((snap: TrackGeometrySnapshot) => {
      trackGeometry = snap;
      return snap;
    }),
    getTrackGeometry: () => trackGeometry,
    hoverSubsystem: vi.fn(() => null),
    pickSubsystem: vi.fn(() => null),
    getPickingStats: vi.fn((): PickingStats => ({
      obbCount: 17,
      subsystemCount: 11,
      raycasterCalls: 0,
    })),
    getGraphicsTelemetry: vi.fn((): GraphicsTelemetryStats => ({
      backend: activeBackend,
      adapterName: options.adapterName ?? 'PR2 Mock GPU',
      adapterVendor: 'mock',
      adapterArchitecture: 'mock',
      isFallbackAdapter: options.isFallbackAdapter ?? false,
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
    getStats: vi.fn(() => makeStats(24)),
    renderFrame: renderFrameSpy,
    resize: resizeSpy,
    captureFrameCanvas: captureFrameCanvasSpy,
    getCanvas: vi.fn(() => canvasRef),
    dispose: disposeSpy,
  } as unknown as RendererEngine;

  return {
    engine,
    cameraController,
    makeStats,
    getGraphics: () => graphics,
    setDisplayPreferencesSpy,
    captureFrameCanvasSpy,
    setRenderBackendSpy,
    precompileAsyncSpy,
    waitForGpuFrameFenceSpy,
    renderPreparedFrameSyncSpy,
    resizeSpy,
    renderFrameSpy,
    disposeSpy,
    emitContextEvent,
    setCanvasRef: (next: HTMLCanvasElement | null) => {
      canvasRef = next;
    },
  };
}

const activeStores: Array<ReturnType<typeof createWorkstationStore>> = [];

afterEach(async () => {
  while (activeStores.length > 0) {
    const store = activeStores.pop();
    if (store) await store.dispose();
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('PR-2 presentation receipt, deferred graphics fence, 3D gating, and zero-timer lifecycle', () => {
  it('commits target graphics signal immediately on transitionGraphicsPreset and keeps graphicsBusy true until precompile + GPU fence close', async () => {
    const harness = installFakePaintHarness();
    let fenceGate = createDeferred<boolean>();
    let fenceCalls = 0;
    const mock = makeMockRenderer({
      fenceImpl: () => {
        fenceCalls += 1;
        if (fenceCalls === 1) return Promise.resolve(true);
        return fenceGate.promise;
      },
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);

    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.appReady()).toBe(true);
    expect(mock.renderFrameSpy.mock.results[0]?.value).toBeInstanceOf(Promise);
    mock.setDisplayPreferencesSpy.mockClear();
    mock.precompileAsyncSpy.mockClear();

    expect(store.viewport.graphicsBusy?.()).toBe(false);

    const returned = store.viewport.transitionGraphicsPreset!('high');
    expect(returned.preset).toBe('high');
    expect(returned.shadowResolution).toBe(4096);
    expect(store.viewport.graphics().shadowResolution).toBe(4096);
    expect(store.viewport.graphics().geometryTier).toBe('highPoly');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(store.viewport.presenting?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(0);

    harness.stepRaf(100);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('high');
    expect(mock.getGraphics().shadowResolution).toBe(4096);
    expect(store.viewport.graphicsTelemetry().shadowResolution).toBe(4096);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(store.viewport.presenting?.()).toBe(true);

    fenceGate.resolve(true);
    await flushMicrotasks();

    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
    expect(harness.setIntervalSpy).not.toHaveBeenCalled();
  });

  it('coalesces 3 rapid same-frame transitionGraphicsPreset calls into a single setDisplayPreferences + precompileAsync + fence for the final tier', async () => {
    const harness = installFakePaintHarness();
    const fenceGate = createDeferred<boolean>();
    let fenceCount = 0;
    const mock = makeMockRenderer({
      fenceImpl: () => {
        fenceCount += 1;
        if (fenceCount === 1) return Promise.resolve(true);
        return fenceGate.promise;
      },
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);

    mock.setDisplayPreferencesSpy.mockClear();
    mock.precompileAsyncSpy.mockClear();

    store.viewport.transitionGraphicsPreset!('performance');
    store.viewport.transitionGraphicsPreset!('high');
    const finalSettings = store.viewport.transitionGraphicsPreset!('extreme');

    expect(finalSettings.preset).toBe('extreme');
    expect(store.viewport.graphics().preset).toBe('extreme');
    expect(store.viewport.graphics().shadowResolution).toBe(8192);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(store.viewport.presentationState?.()).toBe('presenting');
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(0);

    harness.stepRaf(100);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('extreme');
    expect(mock.getGraphics().shadowResolution).toBe(8192);
    expect(mock.getGraphics().geometryTier).toBe('highPoly');
    expect(mock.getGraphics().gtaoTier).toBe('full_32');
    expect(store.viewport.graphicsBusy?.()).toBe(true);

    fenceGate.resolve(true);
    await flushMicrotasks();

    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(store.viewport.presentationState?.()).toBe('presenting');

    harness.stepRaf(160);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('applies lightweight transitionGraphicsSettings synchronously without graphicsBusy and preserves lightweight edits during a pending heavy flush', async () => {
    const harness = installFakePaintHarness();
    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);
    mock.setDisplayPreferencesSpy.mockClear();

    const light = store.viewport.transitionGraphicsSettings!({ renderScalePct: 125 });
    expect(light.renderScalePct).toBe(125);
    expect(store.viewport.graphics().renderScalePct).toBe(125);
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().renderScalePct).toBe(125);

    mock.setDisplayPreferencesSpy.mockClear();

    store.viewport.transitionGraphicsSettings!({ geometryTier: 'highPoly' });
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    store.viewport.transitionGraphicsSettings!({ renderScalePct: 140, bloomIntensity: 1.1 });
    expect(store.viewport.graphics().geometryTier).toBe('highPoly');
    expect(store.viewport.graphics().renderScalePct).toBe(140);
    expect(store.viewport.graphics().bloomIntensity).toBeCloseTo(1.1, 6);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    harness.stepRaf(100);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().geometryTier).toBe('highPoly');
    expect(mock.getGraphics().renderScalePct).toBe(140);
    expect(mock.getGraphics().bloomIntensity).toBeCloseTo(1.1, 6);
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('runs rebuild presentation receipt on setRenderBackend and fails cleanly on double failure with retryPresentation recovery', async () => {
    const harness = installFakePaintHarness();
    const backendGate = createDeferred<'webgpu' | 'webgl2'>();
    const mock = makeMockRenderer({
      setRenderBackendImpl: () => backendGate.promise,
    });
    let factoryCalls = 0;
    const retryMock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        factoryCalls += 1;
        return factoryCalls === 1 ? mock.engine : retryMock.engine;
      },
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);
    expect(store.viewport.presenting?.()).toBe(true);

    mock.setDisplayPreferencesSpy.mockClear();
    mock.precompileAsyncSpy.mockClear();

    store.viewport.transitionGraphicsPreset!('extreme');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    store.viewport.setGraphicsPreset('performance');
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('performance');

    mock.setDisplayPreferencesSpy.mockClear();
    store.viewport.transitionGraphicsPreset!('high');
    expect(store.viewport.graphicsBusy?.()).toBe(true);

    const switchPromise = store.viewport.setRenderBackend('webgl2');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presentationCause?.()).toBe('rebuild');
    expect(store.viewport.presenting?.()).toBe(false);

    backendGate.resolve('webgl2');
    const resolvedBackend = await switchPromise;

    expect(resolvedBackend).toBe('webgl2');
    expect(store.viewport.activeBackend()).toBe('webgl2');
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('high');
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);

    await harness.completeVisiblePaintCommit(64);
    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.viewport.presentationState?.()).toBe('presenting');

    const failBackendGate = createDeferred<'webgpu' | 'webgl2'>();
    mock.setRenderBackendSpy.mockImplementationOnce(async () => {
      try {
        return await failBackendGate.promise;
      } catch (err) {
        mock.setCanvasRef(null);
        throw err;
      }
    });
    const failedSwitch = store.viewport.setRenderBackend('webgpu');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    const switchRejection = expect(failedSwitch).rejects.toThrow('Simulated backend failure');
    failBackendGate.reject(new Error('Simulated backend failure'));
    await switchRejection;
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(store.viewport.presentationState?.()).toBe('failed');
    expect(store.bootError()).toContain('Simulated backend failure');

    store.viewport.retryPresentation!();
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presentationCause?.()).toBe('retry');
    await harness.completeVisiblePaintCommit(120);
    expect(factoryCalls).toBe(2);
    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.bootError()).toBeNull();
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('flushes deferred graphics via MessageChannel without setTimeout when requestAnimationFrame is unavailable', async () => {
    const harness = installFakePaintHarness({ disableRaf: true });
    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit();
    expect(store.viewport.presenting?.()).toBe(true);

    mock.setDisplayPreferencesSpy.mockClear();

    store.viewport.transitionGraphicsPreset!('high');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().shadowResolution).toBe(4096);
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('blocks exportPoster until presenting, waits for in-flight graphicsRevision fence prior to capture, and deduplicates concurrent exports', async () => {
    const harness = installFakePaintHarness();
    const events: string[] = [];
    let captureGate = createDeferred<HTMLCanvasElement>();
    let graphicsFenceGate = createDeferred<boolean>();
    let fenceSeq = 0;

    const mock = makeMockRenderer({
      onSetDisplayPreferences: (patch) => {
        events.push(`setDisplayPreferences:${patch.graphics?.preset ?? 'unknown'}`);
      },
      captureImpl: () => {
        events.push('captureFrameCanvas');
        return captureGate.promise;
      },
      fenceImpl: () => {
        fenceSeq += 1;
        if (fenceSeq === 1) return Promise.resolve(true);
        events.push('waitForGpuFrameFence');
        return graphicsFenceGate.promise;
      },
    });

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();

    expect(store.viewport.presenting?.()).toBe(false);
    expect(await store.exportPoster({ download: false })).toBeNull();

    await harness.completeVisiblePaintCommit(16);
    expect(store.viewport.presenting?.()).toBe(true);

    mock.setDisplayPreferencesSpy.mockClear();
    mock.captureFrameCanvasSpy.mockClear();
    events.length = 0;

    store.viewport.transitionGraphicsPreset!('extreme');
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    const firstExport = store.exportPoster({ download: false });
    const duplicateExport = store.exportPoster({ download: false });
    expect(duplicateExport).toBe(firstExport);
    expect(store.viewport.exportingPoster?.()).toBe(true);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    harness.stepRaf(100);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    graphicsFenceGate.resolve(true);
    await flushMicrotasks();

    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'setDisplayPreferences:extreme',
      'waitForGpuFrameFence',
      'captureFrameCanvas',
    ]);

    captureGate.resolve({ width: 1280, height: 720 } as unknown as HTMLCanvasElement);
    const [res1, res2] = await Promise.all([firstExport, duplicateExport]);

    expect(res1).not.toBeNull();
    expect(res2).toBe(res1);
    expect(res1?.width).toBe(1280);
    expect(res1?.height).toBe(720);
    expect(res1?.blob.size).toBeGreaterThan(0);
    expect(store.viewport.exportingPoster?.()).toBe(false);

    captureGate = createDeferred<HTMLCanvasElement>();
    const failingExport = store.exportPoster({ download: false });
    expect(store.viewport.exportingPoster?.()).toBe(true);
    harness.stepRaf(166);
    harness.stepMacrotasks();
    await flushMicrotasks();
    const captureRejection = expect(failingExport).rejects.toThrow('Simulated capture error');
    captureGate.reject(new Error('Simulated capture error'));
    await captureRejection;
    expect(store.viewport.exportingPoster?.()).toBe(false);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('awaits in-flight renderFrame and skips concurrent renderFrame submissions while exportPoster is active', async () => {
    const harness = installFakePaintHarness();
    const events: string[] = [];
    const renderGate = createDeferred<void>();
    let blockNextRender = false;
    const mock = makeMockRenderer({
      captureImpl: async () => {
        events.push('captureFrameCanvas');
        return { width: 1280, height: 720 } as unknown as HTMLCanvasElement;
      },
    });
    mock.renderFrameSpy.mockImplementation(async () => {
      events.push('renderFrame');
      if (blockNextRender) {
        blockNextRender = false;
        await renderGate.promise;
      }
      return mock.engine.getStats();
    });

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);

    mock.renderFrameSpy.mockClear();
    events.length = 0;
    blockNextRender = true;
    store.overlays.toggleOverlay('showLabels');

    harness.stepRaf(80);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);

    const exportPromise = store.exportPoster({ download: false });
    expect(store.viewport.exportingPoster?.()).toBe(true);

    harness.stepRaf(100);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    renderGate.resolve();
    await flushMicrotasks();

    const result = await exportPromise;
    expect(result).not.toBeNull();
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(1);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['renderFrame', 'captureFrameCanvas']);
    expect(store.viewport.exportingPoster?.()).toBe(false);

    harness.stepRaf(132);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(2);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('transitions sweep <-> rig with zero timers and cleans up handles on dispose', async () => {
    const harness = installFakePaintHarness();
    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer(1024, 640));
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);
    mock.resizeSpy.mockClear();

    expect(store.workspaceMode()).toBe('rig');
    expect(store.viewport.presenting?.()).toBe(true);

    store.setWorkspaceMode('sweep');
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(harness.rafQueue.size).toBe(0);

    store.setWorkspaceMode('rig');
    expect(store.workspaceMode()).toBe('rig');
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presentationCause?.()).toBe('activate');
    expect(mock.resizeSpy).toHaveBeenCalledTimes(1);
    expect(mock.resizeSpy).toHaveBeenCalledWith(1024, 640);

    await harness.completeVisiblePaintCommit(64);
    expect(store.viewport.presenting?.()).toBe(true);

    mock.setDisplayPreferencesSpy.mockClear();
    mock.captureFrameCanvasSpy.mockClear();
    store.viewport.transitionGraphicsPreset!('extreme');
    const cancelledExport = store.exportPoster({ download: false });

    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(store.viewport.exportingPoster?.()).toBe(true);

    await store.dispose();
    expect(await cancelledExport).toBeNull();
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(store.viewport.exportingPoster?.()).toBe(false);
    expect(harness.rafQueue.size).toBe(0);

    harness.stepRaf(220);
    harness.stepMacrotasks();
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('flushes a racing transitionGraphicsPreset called after exportPoster before captureFrameCanvas and waits for its async renderFrame and GPU fence', async () => {
    const harness = installFakePaintHarness();
    const events: string[] = [];
    let captureGate = createDeferred<HTMLCanvasElement>();
    let graphicsRenderGate = createDeferred<RenderStats>();
    let graphicsFenceGate = createDeferred<boolean>();
    let gateGraphicsRender = false;
    let gateGraphicsFence = false;

    const mock = makeMockRenderer({
      onSetDisplayPreferences: (patch) => {
        events.push(`setDisplayPreferences:${patch.graphics?.preset ?? 'unknown'}`);
      },
      precompileImpl: async () => {
        if (gateGraphicsRender) {
          events.push('precompileAsync');
        }
      },
      renderFrameImpl: async () => {
        if (gateGraphicsRender) {
          gateGraphicsRender = false;
          events.push('renderFrame:start');
          const stats = await graphicsRenderGate.promise;
          events.push('renderFrame:done');
          return stats;
        }
        return mock.makeStats(24);
      },
      fenceImpl: async () => {
        if (gateGraphicsFence) {
          gateGraphicsFence = false;
          events.push('waitForGpuFrameFence');
          return graphicsFenceGate.promise;
        }
        return true;
      },
      captureImpl: () => {
        events.push('captureFrameCanvas');
        return captureGate.promise;
      },
    });

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);
    expect(store.viewport.presenting?.()).toBe(true);

    mock.setDisplayPreferencesSpy.mockClear();
    mock.precompileAsyncSpy.mockClear();
    mock.renderFrameSpy.mockClear();
    mock.waitForGpuFrameFenceSpy.mockClear();
    mock.captureFrameCanvasSpy.mockClear();
    events.length = 0;
    gateGraphicsRender = true;
    gateGraphicsFence = true;

    const orderedExport = store.exportPoster({ download: false });
    store.viewport.transitionGraphicsPreset!('high');

    expect(store.viewport.exportingPoster?.()).toBe(true);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    let steps = 0;
    while (events.length < 3 && steps < 10 && harness.stepNextRaf(132 + steps)) {
      steps += 1;
      harness.stepMacrotasks();
      await flushMicrotasks();
    }

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(mock.renderFrameSpy.mock.results[0]?.value).toBeInstanceOf(Promise);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);
    expect(events).toEqual([
      'setDisplayPreferences:high',
      'precompileAsync',
      'renderFrame:start',
    ]);

    graphicsRenderGate.resolve(mock.makeStats(24));
    await flushMicrotasks();

    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(events).toEqual([
      'setDisplayPreferences:high',
      'precompileAsync',
      'renderFrame:start',
      'renderFrame:done',
      'waitForGpuFrameFence',
    ]);

    graphicsFenceGate.resolve(true);
    await flushMicrotasks();

    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual([
      'setDisplayPreferences:high',
      'precompileAsync',
      'renderFrame:start',
      'renderFrame:done',
      'waitForGpuFrameFence',
      'captureFrameCanvas',
    ]);

    captureGate.resolve({ width: 1280, height: 720 } as unknown as HTMLCanvasElement);
    const orderedResult = await orderedExport;
    expect(orderedResult).not.toBeNull();
    expect(store.viewport.exportingPoster?.()).toBe(false);
    expect(store.viewport.graphicsBusy?.()).toBe(false);

    harness.stepRaf(150);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('cancels rapid sweep -> rig -> sweep mid-flight async renderFrame and mid-unveil paint commits without leaking presenting state or dangling handles', async () => {
    const harness = installFakePaintHarness();
    let inFlightRenderGate: ReturnType<typeof createDeferred<RenderStats>> | null = null;
    const mock = makeMockRenderer({
      renderFrameImpl: async () => {
        if (inFlightRenderGate) {
          const gate = inFlightRenderGate;
          inFlightRenderGate = null;
          return gate.promise;
        }
        return mock.makeStats(24);
      },
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer(1024, 640));
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);
    expect(store.viewport.presenting?.()).toBe(true);

    store.setWorkspaceMode('sweep');
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(harness.rafQueue.size).toBe(0);

    mock.renderFrameSpy.mockClear();
    mock.waitForGpuFrameFenceSpy.mockClear();
    mock.renderPreparedFrameSyncSpy.mockClear();
    const staleRenderGate = createDeferred<RenderStats>();
    inFlightRenderGate = staleRenderGate;

    store.setWorkspaceMode('rig');
    expect(store.workspaceMode()).toBe('rig');
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presenting?.()).toBe(false);
    await flushMicrotasks();
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(mock.renderFrameSpy.mock.results[0]?.value).toBeInstanceOf(Promise);
    expect(mock.waitForGpuFrameFenceSpy).toHaveBeenCalledTimes(0);

    store.setWorkspaceMode('sweep');
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.viewport.presentationUnveiling?.()).toBe(false);
    expect(harness.rafQueue.size).toBe(0);

    staleRenderGate.resolve(mock.makeStats(24));
    await flushMicrotasks();
    harness.stepRaf(96);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(mock.waitForGpuFrameFenceSpy).toHaveBeenCalledTimes(0);
    expect(mock.renderPreparedFrameSyncSpy).toHaveBeenCalledTimes(0);
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(store.viewport.presenting?.()).toBe(false);
    expect(harness.rafQueue.size).toBe(0);

    store.setWorkspaceMode('rig');
    await flushMicrotasks();
    expect(harness.rafQueue.size).toBeGreaterThanOrEqual(2);
    store.setWorkspaceMode('sweep');
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(harness.rafQueue.size).toBe(0);
    harness.stepRaf(108);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(mock.renderPreparedFrameSyncSpy).toHaveBeenCalledTimes(0);
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(store.viewport.presenting?.()).toBe(false);

    store.setWorkspaceMode('rig');
    await flushMicrotasks();
    harness.stepRaf(120);
    expect(store.viewport.presentationUnveiling?.()).toBe(true);
    expect(store.viewport.presenting?.()).toBe(false);

    store.setWorkspaceMode('sweep');
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(store.viewport.presentationUnveiling?.()).toBe(false);
    expect(store.viewport.presenting?.()).toBe(false);
    expect(harness.rafQueue.size).toBe(0);

    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(store.viewport.presenting?.()).toBe(false);
    expect(harness.rafQueue.size).toBe(0);

    store.setWorkspaceMode('rig');
    await harness.completeVisiblePaintCommit(160);
    expect(store.workspaceMode()).toBe('rig');
    expect(store.viewport.presentationState?.()).toBe('presenting');
    expect(store.viewport.presenting?.()).toBe(true);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
    expect(harness.setIntervalSpy).not.toHaveBeenCalled();
  });

  it('holds GPU fence until async renderFrame settles and blocks unveil and appReady when renderPreparedFrameSync reports 0 drawCalls', async () => {
    const harness = installFakePaintHarness();
    const firstRenderGate = createDeferred<RenderStats>();
    let gateFirstRender = true;
    let emitSyncDraws = false;
    const mock = makeMockRenderer({
      renderFrameImpl: async () => {
        if (gateFirstRender) {
          gateFirstRender = false;
          return firstRenderGate.promise;
        }
        return mock.makeStats(24);
      },
      renderPreparedSyncImpl: () => mock.makeStats(emitSyncDraws ? 24 : 0),
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(mock.renderFrameSpy.mock.results[0]?.value).toBeInstanceOf(Promise);
    expect(mock.waitForGpuFrameFenceSpy).toHaveBeenCalledTimes(0);
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.appReady()).toBe(false);

    firstRenderGate.resolve(mock.makeStats(24));
    await flushMicrotasks();
    expect(mock.waitForGpuFrameFenceSpy).toHaveBeenCalledTimes(1);

    harness.stepRaf(16);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(mock.renderPreparedFrameSyncSpy).toHaveBeenCalled();
    expect(store.viewport.presentationUnveiling?.()).toBe(false);
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.appReady()).toBe(false);

    emitSyncDraws = true;
    await harness.completeVisiblePaintCommit(32);

    expect(store.viewport.presentationState?.()).toBe('presenting');
    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.appReady()).toBe(true);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('never emits presenting or appReady while hidden, cancels unveil on mid-commit visibilitychange -> hidden, and commits on visible', async () => {
    const harness = installFakePaintHarness({ initialVisibility: 'hidden' });
    const mock = makeMockRenderer();
    const milestones: string[] = [];
    const fakeWindow = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: Event) => {
        milestones.push(evt.type);
        return true;
      }),
    };
    vi.stubGlobal('window', fakeWindow);

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(milestones).toContain('fs01-gpu-context-ready');
    expect(milestones).toContain('fs01-first-frame-fence');
    expect(milestones).not.toContain('fs01-app-ready');
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presentationUnveiling?.()).toBe(false);
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.appReady()).toBe(false);

    harness.stepRaf(32);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.appReady()).toBe(false);

    harness.setVisibility('visible');
    harness.stepRaf(48);
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presentationUnveiling?.()).toBe(true);
    expect(store.viewport.presenting?.()).toBe(false);
    expect(mock.renderPreparedFrameSyncSpy).toHaveBeenCalledTimes(1);

    harness.setVisibility('hidden');
    expect(store.viewport.presentationUnveiling?.()).toBe(false);
    expect(store.viewport.presenting?.()).toBe(false);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.appReady()).toBe(false);

    harness.setVisibility('visible');
    harness.stepRaf(64);
    expect(store.viewport.presentationUnveiling?.()).toBe(true);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(store.viewport.presentationState?.()).toBe('presenting');
    expect(store.viewport.presentationUnveiling?.()).toBe(false);
    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.appReady()).toBe(true);
    expect(milestones).toContain('fs01-app-ready');
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('upgrades dormant context-lost to recover on returning to rig and isolates post-appReady failures from fs01-boot-failed', async () => {
    const harness = installFakePaintHarness();
    const milestones: string[] = [];
    const fakeWindow = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: Event) => {
        milestones.push(evt.type);
        return true;
      }),
    };
    vi.stubGlobal('window', fakeWindow);

    const primaryMock = makeMockRenderer();
    const retryMock = makeMockRenderer();
    let factoryCount = 0;

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        factoryCount += 1;
        return factoryCount === 1 ? primaryMock.engine : retryMock.engine;
      },
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);
    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.appReady()).toBe(true);

    primaryMock.precompileAsyncSpy.mockClear();

    store.setWorkspaceMode('sweep');
    expect(store.viewport.presentationState?.()).toBe('dormant');

    primaryMock.emitContextEvent({
      kind: 'context-lost',
      backend: 'webgpu',
      reason: 'GPU device lost in background',
    });
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(primaryMock.precompileAsyncSpy).toHaveBeenCalledTimes(0);

    primaryMock.emitContextEvent({
      kind: 'recovery-ready',
      backend: 'webgpu',
      recoveryCount: 1,
    });
    expect(primaryMock.precompileAsyncSpy).toHaveBeenCalledTimes(0);

    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presentationCause?.()).toBe('recover');
    await harness.completeVisiblePaintCommit(64);
    expect(primaryMock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting?.()).toBe(true);

    store.setWorkspaceMode('sweep');
    primaryMock.emitContextEvent({
      kind: 'recovery-failed',
      backend: 'webgpu',
      reason: 'Permanent device loss while dormant',
    });
    expect(store.viewport.presentationState?.()).toBe('dormant');

    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationState?.()).toBe('failed');
    expect(store.bootError()).toContain('Permanent device loss while dormant');
    expect(milestones).not.toContain('fs01-boot-failed');

    store.viewport.retryPresentation!();
    await harness.completeVisiblePaintCommit(120);
    expect(factoryCount).toBe(2);
    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.bootError()).toBeNull();
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('performs sweep cold start with 0 createRendererEngine calls and lazily boots engine on first switch to rig without polluting boot milestones on late failure', async () => {
    const harness = installFakePaintHarness();
    const storage = new MemoryStorage();
    persistWorkstationState(
      {
        uiLayout: {
          workspaceMode: 'sweep',
          leftBenchMode: 'setup',
          oscilloscopeBottomWidgetMode: 'frictionCircles',
          activeSetupTab: null,
          activeExcitationTab: null,
        },
      },
      storage,
    );

    const mock = makeMockRenderer();
    const rendererFactory = vi.fn(async () => mock.engine);
    const store = createWorkstationStore({
      storage,
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(store.workspaceMode()).toBe('sweep');
    expect(rendererFactory).toHaveBeenCalledTimes(0);
    expect(store.viewport.presentationState?.()).toBe('dormant');
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.appReady()).toBe(true);

    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationState?.()).toBe('preparing');
    expect(store.viewport.presentationCause?.()).toBe('boot');
    await harness.completeVisiblePaintCommit(48);

    expect(rendererFactory).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.viewport.presentationState?.()).toBe('presenting');

    const failStorage = new MemoryStorage();
    persistWorkstationState(
      {
        uiLayout: {
          workspaceMode: 'sweep',
          leftBenchMode: 'setup',
          oscilloscopeBottomWidgetMode: 'frictionCircles',
          activeSetupTab: null,
          activeExcitationTab: null,
        },
      },
      failStorage,
    );
    const milestones: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: Event) => {
        milestones.push(evt.type);
        return true;
      }),
    });
    const lateFailFactory = vi.fn(async () => {
      throw new Error('Late GPU init failure after sweep boot');
    });
    const lateFailStore = createWorkstationStore({
      storage: failStorage,
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: lateFailFactory,
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(lateFailStore);

    await lateFailStore.viewport.mountViewport(makeMockContainer());
    lateFailStore.markShellMounted();
    await lateFailStore.boot();
    expect(lateFailStore.appReady()).toBe(true);
    expect(lateFailFactory).toHaveBeenCalledTimes(0);

    lateFailStore.setWorkspaceMode('rig');
    await flushMicrotasks();
    expect(lateFailFactory).toHaveBeenCalledTimes(1);
    expect(lateFailStore.viewport.presentationState?.()).toBe('failed');
    expect(lateFailStore.appReady()).toBe(true);
    expect(milestones).not.toContain('fs01-boot-failed');
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('gates #viewport pointer drag, wheel zoom, and 3D shortcuts on presenting()', async () => {
    const harness = installFakePaintHarness();
    const mock = makeMockRenderer();
    const container = makeMockContainer(1000, 600);
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(container);
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
    expect(store.permissions?.().canExportPoster).toBe(false);
    expect(container.listenerCount('pointerdown')).toBe(0);
    expect(container.listenerCount('wheel')).toBe(0);

    container.dispatch('pointerdown', {
      button: 0,
      pointerId: 1,
      clientX: 200,
      clientY: 200,
      shiftKey: false,
      preventDefault: vi.fn(),
    });
    container.dispatch('pointermove', {
      pointerId: 1,
      clientX: 280,
      clientY: 220,
      preventDefault: vi.fn(),
    });
    container.dispatch('pointerup', { pointerId: 1 });
    container.dispatch('wheel', {
      deltaY: 120,
      clientX: 300,
      clientY: 300,
      preventDefault: vi.fn(),
    });

    expect(mock.cameraController.setDragging).not.toHaveBeenCalled();
    expect(mock.cameraController.orbitBy).not.toHaveBeenCalled();
    expect(mock.cameraController.zoomAt).not.toHaveBeenCalled();

    await harness.completeVisiblePaintCommit(16);

    expect(store.viewport.presenting?.()).toBe(true);
    expect(store.permissions?.().canUseRigShortcuts).toBe(true);
    expect(store.permissions?.().canExportPoster).toBe(true);
    expect(container.listenerCount('pointerdown')).toBe(1);
    expect(container.listenerCount('wheel')).toBe(1);

    container.dispatch('pointerdown', {
      button: 0,
      pointerId: 2,
      clientX: 200,
      clientY: 200,
      shiftKey: false,
      preventDefault: vi.fn(),
    });
    container.dispatch('pointermove', {
      pointerId: 2,
      clientX: 280,
      clientY: 220,
      preventDefault: vi.fn(),
    });
    container.dispatch('pointerup', { pointerId: 2 });
    container.dispatch('wheel', {
      deltaY: -120,
      clientX: 300,
      clientY: 300,
      preventDefault: vi.fn(),
    });

    expect(mock.cameraController.setDragging).toHaveBeenCalledWith(true);
    expect(mock.cameraController.orbitBy).toHaveBeenCalledTimes(1);
    expect(mock.cameraController.setDragging).toHaveBeenCalledWith(false);
    expect(mock.cameraController.zoomAt).toHaveBeenCalledTimes(1);

    mock.cameraController.setDragging.mockClear();
    mock.cameraController.orbitBy.mockClear();
    mock.cameraController.zoomAt.mockClear();

    mock.emitContextEvent({
      kind: 'context-lost',
      backend: 'webgpu',
      reason: 'Lost mid-session',
    });
    expect(store.viewport.presenting?.()).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
    expect(container.listenerCount('pointerdown')).toBe(0);
    expect(container.listenerCount('wheel')).toBe(0);

    container.dispatch('wheel', {
      deltaY: 120,
      clientX: 300,
      clientY: 300,
      preventDefault: vi.fn(),
    });
    expect(mock.cameraController.zoomAt).not.toHaveBeenCalled();
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('emits fs01-gpu-context-ready, fs01-first-frame-fence, fs01-app-ready, and fs01-boot-failed in causal order with boot snapshot fields', async () => {
    const harness = installFakePaintHarness();
    const events: Array<{ readonly type: string; readonly detail: Record<string, unknown> }> = [];
    const fakeWindow: Record<string, unknown> = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: CustomEvent) => {
        events.push({ type: evt.type, detail: evt.detail as Record<string, unknown> });
        return true;
      }),
    };
    vi.stubGlobal('window', fakeWindow);

    const mock = makeMockRenderer({ adapterName: 'Google SwiftShader WebGPU' });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);

    const gpuEvent = events.find((e) => e.type === 'fs01-gpu-context-ready');
    const fenceEvent = events.find((e) => e.type === 'fs01-first-frame-fence');
    const appEvent = events.find((e) => e.type === 'fs01-app-ready');

    expect(gpuEvent).toBeDefined();
    expect(gpuEvent?.detail.backend).toBe('webgpu');
    expect(gpuEvent?.detail.deferredNoHwGpu).toBe(true);
    expect(gpuEvent?.detail.gpuAdapterInfo).toBe('Google SwiftShader WebGPU');
    expect(typeof gpuEvent?.detail.gpuContextReadyMs).toBe('number');

    expect(fenceEvent).toBeDefined();
    expect(typeof fenceEvent?.detail.firstFrameFenceMs).toBe('number');

    expect(appEvent).toBeDefined();
    expect(typeof appEvent?.detail.appReadyMs).toBe('number');
    expect(
      events.findIndex((e) => e.type === 'fs01-gpu-context-ready'),
    ).toBeLessThan(events.findIndex((e) => e.type === 'fs01-first-frame-fence'));
    expect(
      events.findIndex((e) => e.type === 'fs01-first-frame-fence'),
    ).toBeLessThan(events.findIndex((e) => e.type === 'fs01-app-ready'));

    const bootGlobal = fakeWindow.__FS01_BOOT__ as Record<string, unknown>;
    expect(typeof bootGlobal.firstFrameFenceMs).toBe('number');
    expect(typeof bootGlobal.gpuContextReadyMs).toBe('number');
    expect(bootGlobal.bootFailed).toBe(false);

    const failEvents: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: Event) => {
        failEvents.push(evt.type);
        return true;
      }),
    });
    const failingStore = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        throw new Error('Cold boot GPU failure');
      },
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(failingStore);

    await failingStore.viewport.mountViewport(makeMockContainer());
    failingStore.markShellMounted();
    await failingStore.boot();

    expect(failingStore.appReady()).toBe(false);
    expect(failEvents).toContain('fs01-boot-failed');
    expect(failEvents).not.toContain('fs01-app-ready');
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('derives hidden-window unmapped 0x0 initial canvas size from injected storage and .app-shell min dimensions, falling back to 800x500 only when window size is unavailable', async () => {
    const harness = installFakePaintHarness({ initialVisibility: 'hidden' });

    const mountWithDims = async (args: {
      readonly containerWidth: number;
      readonly containerHeight: number;
      readonly win?: { readonly innerWidth?: number; readonly innerHeight?: number } | undefined;
      readonly storage?: StorageLike;
      readonly localStorage?: StorageLike;
    }): Promise<RendererInitOptions> => {
      vi.stubGlobal('window', args.win);
      vi.stubGlobal('localStorage', args.localStorage);
      let captured: RendererInitOptions | null = null;
      const mock = makeMockRenderer();
      const store = createWorkstationStore({
        storage: args.storage ?? new MemoryStorage(),
        episodeSolver: makeEpisodeSolverHost(),
        rendererFactory: async (opts) => {
          captured = opts;
          return mock.engine;
        },
        autoStart: false,
      });
      activeStores.push(store);
      await store.viewport.mountViewport(makeMockContainer(args.containerWidth, args.containerHeight));
      expect(captured).not.toBeNull();
      return captured!;
    };

    const defaultTauri = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: { innerWidth: 1440, innerHeight: 900 },
    });
    expect(defaultTauri.width).toBe(774);
    expect(defaultTauri.height).toBe(384);

    const fullHd = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: { innerWidth: 1920, innerHeight: 1080 },
    });
    expect(fullHd.width).toBe(1034);
    expect(fullHd.height).toBe(478);
    expect(fullHd.width).toBeGreaterThan(defaultTauri.width!);
    expect(fullHd.height).toBeGreaterThan(defaultTauri.height!);

    const customSplitStorage = new MemoryStorage();
    customSplitStorage.setItem(
      FS01_PANE_SPLIT_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        leftColumnPct: 63.8,
        stageRowPct: 72,
        stateSpaceCollapsed: false,
      }),
    );
    const isolatedFromGlobal = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: { innerWidth: 1440, innerHeight: 900 },
      localStorage: customSplitStorage,
    });
    expect(isolatedFromGlobal.width).toBe(774);
    expect(isolatedFromGlobal.height).toBe(384);

    const persistedSplit = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: { innerWidth: 1440, innerHeight: 900 },
      storage: customSplitStorage,
    });
    expect(persistedSplit.width).toBe(915);
    expect(persistedSplit.height).toBe(554);

    const clampedToAppShellMin = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: { innerWidth: 120, innerHeight: 80 },
    });
    expect(clampedToAppShellMin.width).toBe(688);
    expect(clampedToAppShellMin.height).toBe(332);

    const clampedHigh = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: { innerWidth: 10000, innerHeight: 6000 },
    });
    expect(clampedHigh.width).toBe(4096);
    expect(clampedHigh.height).toBe(2160);

    const zeroWindow = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: { innerWidth: 0, innerHeight: 0 },
    });
    expect(zeroWindow.width).toBe(800);
    expect(zeroWindow.height).toBe(500);

    const missingWindow = await mountWithDims({
      containerWidth: 0,
      containerHeight: 0,
      win: undefined,
    });
    expect(missingWindow.width).toBe(800);
    expect(missingWindow.height).toBe(500);

    const partialContainer = await mountWithDims({
      containerWidth: 920,
      containerHeight: 0,
      win: { innerWidth: 1440, innerHeight: 900 },
    });
    expect(partialContainer.width).toBe(920);
    expect(partialContainer.height).toBe(384);

    const mappedContainer = await mountWithDims({
      containerWidth: 1024,
      containerHeight: 640,
      win: { innerWidth: 1440, innerHeight: 900 },
    });
    expect(mappedContainer.width).toBe(1024);
    expect(mappedContainer.height).toBe(640);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
    expect(harness.setIntervalSpy).not.toHaveBeenCalled();
  });

  it('enforces Decision 2 Option A across all 4 sweep -> rig paths: clean same-size activate vs hidden resize/DPR, interrupted boot/rebuild, and hidden graphics/backend mutations', async () => {
    const harness = installFakePaintHarness();
    let fakeDpr = 1;
    vi.stubGlobal('window', {
      get devicePixelRatio() {
        return fakeDpr;
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    const mock = makeMockRenderer();
    const container = makeMockContainer(1024, 640);
    const mutableContainer = container as unknown as { clientWidth: number; clientHeight: number };
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(container);
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    store.setWorkspaceMode('sweep');
    expect(store.viewport.presentationState()).toBe('dormant');

    mock.precompileAsyncSpy.mockClear();
    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationState()).toBe('preparing');
    expect(store.viewport.presentationCause()).toBe('boot');
    await harness.completeVisiblePaintCommit(16);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting()).toBe(true);

    mock.precompileAsyncSpy.mockClear();
    store.setWorkspaceMode('sweep');
    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationCause()).toBe('activate');
    await harness.completeVisiblePaintCommit(32);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(0);
    expect(store.viewport.presenting()).toBe(true);

    mock.precompileAsyncSpy.mockClear();
    store.setWorkspaceMode('sweep');
    mutableContainer.clientWidth = 1200;
    mutableContainer.clientHeight = 700;
    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationCause()).toBe('rebuild');
    await harness.completeVisiblePaintCommit(48);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting()).toBe(true);

    mock.precompileAsyncSpy.mockClear();
    store.setWorkspaceMode('sweep');
    fakeDpr = 2;
    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationCause()).toBe('rebuild');
    await harness.completeVisiblePaintCommit(64);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting()).toBe(true);

    mock.precompileAsyncSpy.mockClear();
    mock.setDisplayPreferencesSpy.mockClear();
    store.setWorkspaceMode('sweep');
    store.viewport.transitionGraphicsPreset!('extreme');
    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationCause()).toBe('rebuild');
    await harness.completeVisiblePaintCommit(80);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('extreme');
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting()).toBe(true);

    mock.precompileAsyncSpy.mockClear();
    store.setWorkspaceMode('sweep');
    await store.viewport.setRenderBackend('webgl2');
    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationCause()).toBe('rebuild');
    await harness.completeVisiblePaintCommit(96);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting()).toBe(true);

    mock.precompileAsyncSpy.mockClear();
    const pendingBackend = createDeferred<'webgpu' | 'webgl2'>();
    mock.setRenderBackendSpy.mockImplementationOnce(() => pendingBackend.promise);
    const switchTask = store.viewport.setRenderBackend('webgpu');
    expect(store.viewport.presentationCause()).toBe('rebuild');
    store.setWorkspaceMode('sweep');
    pendingBackend.resolve('webgpu');
    await switchTask;
    store.setWorkspaceMode('rig');
    expect(store.viewport.presentationCause()).toBe('rebuild');
    await harness.completeVisiblePaintCommit(112);
    expect(mock.precompileAsyncSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.presenting()).toBe(true);
    expect(harness.setTimeoutSpy).not.toHaveBeenCalled();
  });

  it('fails closed on !fenceOk, fence throw, precompileAsync rejection, and renderFrame rejection, aborts fence signal on sweep, and recovers on retryPresentation', async () => {
    const harness = installFakePaintHarness();
    const milestones: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: Event) => {
        milestones.push(evt.type);
        return true;
      }),
    });

    const fenceFalseMock = makeMockRenderer({
      fenceImpl: async () => false,
    });
    const recoveredMock = makeMockRenderer();
    let factoryIdx = 0;
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        factoryIdx += 1;
        return factoryIdx === 1 ? fenceFalseMock.engine : recoveredMock.engine;
      },
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(store.viewport.presentationState()).toBe('failed');
    expect(store.bootError()).toContain('fence');
    expect(milestones).toContain('fs01-boot-failed');
    expect(fenceFalseMock.disposeSpy).toHaveBeenCalledTimes(1);

    store.viewport.retryPresentation();
    await harness.completeVisiblePaintCommit(32);
    expect(factoryIdx).toBe(2);
    expect(store.viewport.presenting()).toBe(true);
    expect(store.bootError()).toBeNull();

    const precompileFailMock = makeMockRenderer({
      precompileImpl: async () => {
        throw new Error('PSO precompile boom');
      },
    });
    const store2 = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => precompileFailMock.engine,
      autoStart: false,
    });
    activeStores.push(store2);

    await store2.viewport.mountViewport(makeMockContainer());
    store2.markShellMounted();
    await store2.boot();
    await flushMicrotasks();

    expect(store2.viewport.presentationState()).toBe('failed');
    expect(store2.bootError()).toContain('PSO precompile boom');
    expect(precompileFailMock.disposeSpy).toHaveBeenCalledTimes(1);

    const renderFailMock = makeMockRenderer({
      renderFrameImpl: async () => {
        throw new Error('Render frame crash');
      },
    });
    const store3 = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => renderFailMock.engine,
      autoStart: false,
    });
    activeStores.push(store3);

    await store3.viewport.mountViewport(makeMockContainer());
    store3.markShellMounted();
    await store3.boot();
    await flushMicrotasks();

    expect(store3.viewport.presentationState()).toBe('failed');
    expect(store3.bootError()).toContain('Render frame crash');
    expect(renderFailMock.disposeSpy).toHaveBeenCalledTimes(1);

    const gatedFence = createDeferred<boolean>();
    let observedSignal: AbortSignal | undefined;
    const abortFenceMock = makeMockRenderer({
      fenceImpl: (opts) => {
        observedSignal = opts?.signal;
        return gatedFence.promise;
      },
    });
    const store4 = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => abortFenceMock.engine,
      autoStart: false,
    });
    activeStores.push(store4);

    await store4.viewport.mountViewport(makeMockContainer());
    store4.markShellMounted();
    await store4.boot();
    await flushMicrotasks();
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(false);

    store4.setWorkspaceMode('sweep');
    expect(observedSignal?.aborted).toBe(true);
    gatedFence.resolve(false);
    await flushMicrotasks();
    expect(store4.viewport.presentationState()).toBe('dormant');
  });

  it('clears bootError on cold-boot failure -> sweep -> rig rebuild recovery and disposes dead renderer on recovery-failed without deadlocking', async () => {
    const harness = installFakePaintHarness();
    let coldAttempts = 0;
    const recoveredColdMock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        coldAttempts += 1;
        if (coldAttempts === 1) {
          throw new Error('Transient cold GPU init failure');
        }
        return recoveredColdMock.engine;
      },
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(store.viewport.presentationState()).toBe('failed');
    expect(store.bootError()).toContain('Transient cold GPU init failure');
    expect(store.appReady()).toBe(false);

    store.setWorkspaceMode('sweep');
    expect(store.viewport.presentationState()).toBe('dormant');

    store.setWorkspaceMode('rig');
    await harness.completeVisiblePaintCommit(32);

    expect(coldAttempts).toBe(2);
    expect(store.viewport.presenting()).toBe(true);
    expect(store.bootError()).toBeNull();
    expect(store.appReady()).toBe(true);

    recoveredColdMock.emitContextEvent({
      kind: 'recovery-failed',
      backend: 'webgpu',
      reason: 'Fatal TDR in rig',
    });
    expect(store.viewport.presentationState()).toBe('failed');
    expect(store.bootError()).toContain('Fatal TDR in rig');
    expect(recoveredColdMock.disposeSpy).toHaveBeenCalledTimes(1);

    const firstMock = makeMockRenderer();
    const secondMock = makeMockRenderer();
    let idx = 0;
    const store3 = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        idx += 1;
        return idx === 1 ? firstMock.engine : secondMock.engine;
      },
      autoStart: false,
    });
    activeStores.push(store3);

    await store3.viewport.mountViewport(makeMockContainer());
    store3.markShellMounted();
    await store3.boot();
    await harness.completeVisiblePaintCommit(48);
    expect(store3.viewport.presenting()).toBe(true);

    firstMock.emitContextEvent({
      kind: 'recovery-failed',
      backend: 'webgpu',
      reason: 'Fatal device lost',
    });
    expect(store3.viewport.presentationState()).toBe('failed');
    expect(firstMock.disposeSpy).toHaveBeenCalledTimes(1);

    store3.setWorkspaceMode('sweep');
    store3.setWorkspaceMode('rig');
    await harness.completeVisiblePaintCommit(64);
    expect(idx).toBe(2);
    expect(store3.viewport.presenting()).toBe(true);
    expect(store3.bootError()).toBeNull();
  });

  it('syncs renderer size to live container dimensions in onBeforePaintInRaf strictly before renderPreparedFrameSync (H3)', async () => {
    const harness = installFakePaintHarness();
    const order: string[] = [];
    const mock = makeMockRenderer({
      onResize: (w, h) => {
        order.push(`resize:${w}x${h}`);
      },
      renderPreparedSyncImpl: () => {
        order.push('renderPreparedFrameSync');
        return mock.makeStats(24);
      },
    });
    const container = makeMockContainer(800, 500);
    const mutableContainer = container as unknown as { clientWidth: number; clientHeight: number };
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(container);
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    order.length = 0;
    mutableContainer.clientWidth = 1180;
    mutableContainer.clientHeight = 700;

    harness.stepRaf(16);
    expect(order).toEqual(['resize:1180x700', 'renderPreparedFrameSync']);
    expect(store.viewport.presentationUnveiling()).toBe(true);

    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(store.viewport.presenting()).toBe(true);
  });

  it('fails closed when onBeforePaintInRaf hits retry limit on persistent 0 drawCalls or throws (M5)', async () => {
    const harness = installFakePaintHarness();
    const zeroDrawMock = makeMockRenderer({
      renderPreparedSyncImpl: () => zeroDrawMock.makeStats(0),
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => zeroDrawMock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    for (let i = 1; i <= 120; i += 1) {
      harness.stepRaf(i * 16);
    }
    await flushMicrotasks();

    expect(store.viewport.presentationState()).toBe('failed');
    expect(store.bootError()).toContain('120');
    expect(zeroDrawMock.disposeSpy).toHaveBeenCalledTimes(1);

    const throwingMock = makeMockRenderer({
      renderPreparedSyncImpl: () => {
        throw new Error('Sync hot render exploded');
      },
    });
    const store2 = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => throwingMock.engine,
      autoStart: false,
    });
    activeStores.push(store2);

    await store2.viewport.mountViewport(makeMockContainer());
    store2.markShellMounted();
    await store2.boot();
    await flushMicrotasks();

    harness.stepRaf(16);
    await flushMicrotasks();

    expect(store2.viewport.presentationState()).toBe('failed');
    expect(store2.bootError()).toContain('Sync hot render exploded');
    expect(throwingMock.disposeSpy).toHaveBeenCalledTimes(1);

    const callsAfterFail = throwingMock.renderPreparedFrameSyncSpy.mock.calls.length;
    harness.setVisibility('hidden');
    harness.setVisibility('visible');
    harness.stepRaf(32);
    await flushMicrotasks();
    expect(throwingMock.renderPreparedFrameSyncSpy).toHaveBeenCalledTimes(callsAfterFail);
  });

  it('handles synchronous terminal recovery-failed replay on onContextLifecycle without leaking ResizeObserver or starting rAF (M10)', async () => {
    const harness = installFakePaintHarness();
    const observeSpy = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = observeSpy;
        unobserve() {}
        disconnect() {}
      },
    );
    const earlyLostMock = makeMockRenderer({
      onContextLifecycleSubscribe: (listener) => {
        listener({
          kind: 'recovery-failed',
          backend: 'webgpu',
          reason: 'Device lost during construction',
        });
      },
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => earlyLostMock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(store.viewport.presentationState()).toBe('failed');
    expect(store.bootError()).toContain('Device lost during construction');
    expect(earlyLostMock.disposeSpy).toHaveBeenCalledTimes(1);
    expect(observeSpy).not.toHaveBeenCalled();
    expect(harness.rafQueue.size).toBe(0);
  });

  it('serializes exportPoster behind active inFlightGraphicsPromise before pendingDisplayPreferences, handles precompile rejection cleanly, and guards overlapping setRenderBackend calls (M11)', async () => {
    const harness = installFakePaintHarness();
    const events: string[] = [];
    let firstPrecompileGate: ReturnType<typeof createDeferred<void>> | null = null;
    let precompileCount = 0;

    const mock = makeMockRenderer({
      onSetDisplayPreferences: (patch) => {
        events.push(`prefs:${patch.graphics?.preset ?? 'other'}`);
      },
      precompileImpl: async () => {
        precompileCount += 1;
        events.push(`precompile:${precompileCount}:start`);
        if (firstPrecompileGate) {
          const gate = firstPrecompileGate;
          firstPrecompileGate = null;
          await gate.promise;
        }
        events.push(`precompile:${precompileCount}:done`);
      },
      captureImpl: async () => {
        events.push('capture');
        return { width: 1280, height: 720 } as unknown as HTMLCanvasElement;
      },
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);

    events.length = 0;
    precompileCount = 0;
    const gate1 = createDeferred<void>();
    firstPrecompileGate = gate1;

    store.viewport.transitionGraphicsPreset!('high');
    harness.stepRaf(48);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(events).toEqual(['prefs:high', 'precompile:1:start']);

    store.viewport.transitionGraphicsPreset!('extreme');
    const exportTask = store.exportPoster({ download: false });
    harness.stepRaf(64);
    harness.stepMacrotasks();
    await flushMicrotasks();

    expect(events).toEqual(['prefs:high', 'precompile:1:start']);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    gate1.resolve();
    await flushMicrotasks();
    const exported = await exportTask;
    expect(exported).not.toBeNull();
    expect(events).toEqual([
      'prefs:high',
      'precompile:1:start',
      'precompile:1:done',
      'prefs:extreme',
      'precompile:2:start',
      'precompile:2:done',
      'capture',
    ]);

    const gate2 = createDeferred<void>();
    firstPrecompileGate = gate2;
    events.length = 0;
    precompileCount = 0;
    store.viewport.transitionGraphicsPreset!('performance');
    harness.stepRaf(96);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(events).toEqual(['prefs:performance', 'precompile:1:start']);

    store.viewport.setGraphicsPreset('high');
    const serializedExport = store.exportPoster({ download: false });
    harness.stepRaf(112);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(events).not.toContain('capture');

    gate2.resolve();
    await flushMicrotasks();
    expect(await serializedExport).not.toBeNull();
    expect(events[events.length - 1]).toBe('capture');

    mock.precompileAsyncSpy.mockRejectedValueOnce(new Error('Non-fatal graphics precompile error'));
    store.viewport.transitionGraphicsPreset!('extreme');
    harness.stepRaf(128);
    harness.stepMacrotasks();
    await flushMicrotasks();
    expect(store.viewport.graphicsBusy?.()).toBe(false);

    const firstBackendGate = createDeferred<'webgpu' | 'webgl2'>();
    const secondBackendGate = createDeferred<'webgpu' | 'webgl2'>();
    mock.setRenderBackendSpy
      .mockImplementationOnce(() => firstBackendGate.promise)
      .mockImplementationOnce(() => secondBackendGate.promise);

    store.viewport.transitionGraphicsPreset!('performance');
    const staleSwitch = store.viewport.setRenderBackend('webgl2');
    const latestSwitch = store.viewport.setRenderBackend('webgpu');

    secondBackendGate.resolve('webgpu');
    await latestSwitch;
    await harness.completeVisiblePaintCommit(160);
    expect(store.viewport.presenting()).toBe(true);
    expect(store.viewport.activeBackend()).toBe('webgpu');

    firstBackendGate.reject(new Error('Stale backend switch error'));
    await expect(staleSwitch).rejects.toThrow('Stale backend switch error');
    expect(store.viewport.presenting()).toBe(true);
    expect(store.bootError()).toBeNull();

    mock.setDisplayPreferencesSpy.mockClear();
    const rollbackGate = createDeferred<'webgpu' | 'webgl2'>();
    mock.setRenderBackendSpy.mockImplementationOnce(() => rollbackGate.promise);
    store.viewport.transitionGraphicsPreset!('high');
    const rollbackSwitch = store.viewport.setRenderBackend('webgl2');
    rollbackGate.reject(new Error('Transient backend rollback'));
    await expect(rollbackSwitch).rejects.toThrow('Transient backend rollback');
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('high');
    expect(store.viewport.presentationState()).toBe('preparing');
  });

  it('suppresses transient suspended receipt until async boot fallback finishes and preserves terminal disposed state and canExportPoster=false on dispose() (H12)', async () => {
    const harness = installFakePaintHarness();
    const milestones: string[] = [];
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: Event) => {
        milestones.push(evt.type);
        return true;
      }),
    });

    const storage = new MemoryStorage();
    const badInput = createDefaultPhysicsInputV1();
    badInput.setup.torsionRateF = 1800;
    persistWorkstationState({ physicsInput: badInput }, storage);

    const badEvalGate = createDeferred<{ feasible: boolean; violations: Array<{ id: string; margin: number; unit: string; message: string; involvedPaths: string[] }>; slices: []; evalDurationMs: number }>();
    const fallbackEvalGate = createDeferred<{ feasible: boolean; violations: []; slices: []; evalDurationMs: number }>();
    const fallbackSolveGate = createDeferred<void>();
    let evalCalls = 0;
    const solverHost: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: vi.fn(async (req) => {
        await fallbackSolveGate.promise;
        return {
          episodeEpoch: req.episodeEpoch,
          cancelled: false,
          status: 'ready' as const,
          bundle: makeSteadyBundle(req.episodeEpoch),
        };
      }),
      cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
      decodeReplay: async () => {
        throw new Error('unused');
      },
      dispose: async () => undefined,
    };

    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage,
      episodeSolver: solverHost,
      evaluateFeasibility: null,
      asyncFeasibility: {
        checkPlantPoint: async () => {
          evalCalls += 1;
          if (evalCalls === 1) {
            return badEvalGate.promise;
          }
          return fallbackEvalGate.promise;
        },
        scanPlantSlices: async () => [],
      },
      rendererFactory: async () => mock.engine,
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    const bootTask = store.boot();
    await flushMicrotasks();

    badEvalGate.resolve({
      feasible: false,
      violations: [
        {
          id: 'persisted.invalid',
          margin: -1,
          unit: 'N/mm',
          message: 'Corrupt persisted setup',
          involvedPaths: ['setup.torsionRateF'],
        },
      ],
      slices: [],
      evalDurationMs: 0.1,
    });
    await flushMicrotasks();

    expect(store.physics.suspended()).toBe(true);
    expect(milestones).not.toContain('fs01-first-frame-fence');
    expect(milestones).not.toContain('fs01-app-ready');
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(0);

    fallbackEvalGate.resolve({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 });
    fallbackSolveGate.resolve();
    await bootTask;
    expect(evalCalls).toBeGreaterThanOrEqual(2);
    expect(store.physics.suspended()).toBe(false);
    expect(store.physics.bundle()).not.toBeNull();

    await harness.completeVisiblePaintCommit(32);
    expect(store.viewport.presenting()).toBe(true);
    expect(store.permissions?.().canExportPoster).toBe(true);
    expect(milestones).toContain('fs01-first-frame-fence');
    expect(milestones).toContain('fs01-app-ready');

    await store.dispose();
    expect(store.viewport.presentationState()).toBe('disposed');
    expect(store.viewport.presenting()).toBe(false);
    expect(store.permissions?.().canExportPoster).toBe(false);
    expect(store.permissions?.().canUseRigShortcuts).toBe(false);
  });

  it('guards retryPresentation preconditions (L3) and gates hoverAt/pickAt on presenting() (L5)', async () => {
    const harness = installFakePaintHarness();
    let attempts = 0;
    const mock = makeMockRenderer();
    (mock.engine.hoverSubsystem as ReturnType<typeof vi.fn>).mockReturnValue('frontTorsion');
    (mock.engine.pickSubsystem as ReturnType<typeof vi.fn>).mockReturnValue('frontTorsion');

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('Initial mount fail');
        }
        return mock.engine;
      },
      autoStart: false,
    });
    activeStores.push(store);

    const container = makeMockContainer(1000, 600);
    await store.viewport.mountViewport(container);
    store.markShellMounted();
    await store.boot();
    await flushMicrotasks();

    expect(store.viewport.presentationState()).toBe('failed');
    expect(store.bootError()).toContain('Initial mount fail');

    store.setWorkspaceMode('sweep');
    store.viewport.retryPresentation();
    expect(store.viewport.presentationState()).toBe('dormant');
    expect(store.bootError()).toContain('Initial mount fail');

    store.setWorkspaceMode('rig');
    await harness.completeVisiblePaintCommit(16);
    expect(store.viewport.presenting()).toBe(true);

    store.viewport.unmountViewport();
    expect(store.viewport.hoverAt(200, 200)).toBeNull();
    expect(store.viewport.pickAt(200, 200)).toBeNull();

    let failSecond = true;
    const store2 = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => {
        if (failSecond) {
          failSecond = false;
          throw new Error('Mounted fail');
        }
        return mock.engine;
      },
      autoStart: false,
    });
    activeStores.push(store2);

    await store2.viewport.mountViewport(makeMockContainer(1000, 600));
    store2.markShellMounted();
    await store2.boot();
    await flushMicrotasks();
    expect(store2.viewport.presentationState()).toBe('failed');
    store2.viewport.retryPresentation();
    await flushMicrotasks();
    expect(store2.viewport.presenting()).toBe(false);
    expect(store2.viewport.hoverAt(200, 200)).toBeNull();
    expect(store2.viewport.pickAt(200, 200)).toBeNull();

    await harness.completeVisiblePaintCommit(32);
    expect(store2.viewport.presenting()).toBe(true);
    expect(store2.viewport.hoverAt(200, 200)).toBe('frontTorsion');
    expect(store2.viewport.pickAt(200, 200)).toBe('frontTorsion');
  });

  it('treats isFallbackAdapter === true as deferredNoHwGpu even with anonymized adapter name and routes store.reportBootFailure idempotently into bootError + fs01-boot-failed', async () => {
    const harness = installFakePaintHarness();
    const events: Array<{ readonly type: string; readonly detail: Record<string, unknown> }> = [];
    const fakeWindow: Record<string, unknown> = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: CustomEvent) => {
        events.push({ type: evt.type, detail: evt.detail as Record<string, unknown> });
        return true;
      }),
    };
    vi.stubGlobal('window', fakeWindow);

    const fallbackMock = makeMockRenderer({
      adapterName: 'Apple GPU',
      isFallbackAdapter: true,
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => fallbackMock.engine,
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    store.markShellMounted();
    await store.boot();
    await harness.completeVisiblePaintCommit(16);

    const gpuEvent = events.find((e) => e.type === 'fs01-gpu-context-ready');
    expect(gpuEvent?.detail.gpuAdapterInfo).toBe('Apple GPU');
    expect(gpuEvent?.detail.deferredNoHwGpu).toBe(true);
    expect((fakeWindow.__FS01_BOOT__ as Record<string, unknown>).deferredNoHwGpu).toBe(true);

    const failCountBefore = events.filter((e) => e.type === 'fs01-boot-failed').length;
    store.reportBootFailure?.('Late post-ready noise');
    expect(store.bootError()).toBeNull();
    expect(events.filter((e) => e.type === 'fs01-boot-failed').length).toBe(failCountBefore);

    const preReadyEvents: Array<{ readonly type: string; readonly detail: Record<string, unknown> }> = [];
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn((evt: CustomEvent) => {
        preReadyEvents.push({ type: evt.type, detail: evt.detail as Record<string, unknown> });
        return true;
      }),
    });

    const pendingStore = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => makeMockRenderer().engine,
      attachGlobals: true,
      autoStart: false,
    });
    activeStores.push(pendingStore);

    pendingStore.reportBootFailure?.('Uncaught startup exception');
    pendingStore.reportBootFailure?.('Duplicate exception');

    expect(pendingStore.bootError()).toBe('Uncaught startup exception');
    expect(preReadyEvents.filter((e) => e.type === 'fs01-boot-failed')).toHaveLength(1);
  });
});

describe('PR-4 main.tsx top-level uncaught boot-failure milestone hook', () => {
  afterEach(() => {
    vi.doUnmock('solid-js/web');
    vi.doUnmock('../src/App');
    vi.doUnmock('../src/app/composition/workstation');
    vi.doUnmock('../src/domain/persistence/storage');
    vi.doUnmock('../src/platform/desktop/tauri-ipc');
    vi.resetModules();
  });

  async function bootMainHarness(options: {
    readonly initialAppReady?: boolean;
    readonly renderImpl?: () => void;
    readonly missingAppRoot?: boolean;
    readonly provideReportBootFailure?: boolean;
  } = {}) {
    vi.resetModules();
    const [appReady, setAppReady] = createSignal<boolean>(options.initialAppReady ?? false);
    const listeners = new Map<string, Set<(event?: unknown) => void>>();
    const markSpy = vi.fn();
    const reportMilestoneSpy = vi.fn(async () => null);
    const renderSpy = vi.fn(() => {
      options.renderImpl?.();
    });
    const reportBootFailureSpy = vi.fn((_message: string) => {});
    const createStoreSpy = vi.fn(() => fakeStore);
    const fakeRoot = { replaceChildren: vi.fn() };
    const fakeStore: Record<string, unknown> = {
      appReady,
      bootError: () => null,
      transportMode: () => 'tauri-hybrid' as const,
      viewport: {
        activeBackend: () => 'webgpu' as const,
        graphicsTelemetry: () => ({ adapterName: 'Mock RTX GPU' }),
      },
      markShellMounted: vi.fn(),
      boot: vi.fn(() => Promise.resolve()),
      showToast: vi.fn(),
      ...(options.provideReportBootFailure === false
        ? {}
        : { reportBootFailure: reportBootFailureSpy }),
    };

    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (event?: unknown) => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (event?: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
    });
    vi.stubGlobal('document', {
      getElementById: (id: string) =>
        id === 'app' && !options.missingAppRoot ? fakeRoot : null,
    });
    vi.stubGlobal('performance', {
      now: () => 245.5,
      mark: markSpy,
    });

    vi.doMock('solid-js/web', () => ({ render: renderSpy }));
    vi.doMock('../src/App', () => ({ default: () => null }));
    vi.doMock('../src/app/composition/workstation', () => ({
      createWorkstationStore: createStoreSpy,
    }));
    vi.doMock('../src/domain/persistence/storage', () => ({
      resolveBrowserStorage: () => null,
    }));
    vi.doMock('../src/platform/desktop/tauri-ipc', () => ({
      reportDesktopMilestone: reportMilestoneSpy,
    }));

    const dispatch = (type: string, event?: Record<string, unknown>) => {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(event);
      }
    };

    return {
      loadMain: () => import('../src/main'),
      dispatch,
      setAppReady,
      listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
      markSpy,
      reportMilestoneSpy,
      reportBootFailureSpy,
      createStoreSpy,
      fakeStore,
    };
  }

  it('routes post-store uncaught error through store.reportBootFailure once without duplicate reportDesktopMilestone and falls back directly when reportBootFailure is absent', async () => {
    const h = await bootMainHarness();
    await h.loadMain();

    expect(h.listenerCount('error')).toBe(1);
    expect(h.listenerCount('unhandledrejection')).toBe(1);

    h.dispatch('error', { message: 'Fatal boot crash', error: new Error('Fatal boot crash') });
    h.dispatch('error', { message: 'Second crash' });
    h.dispatch('unhandledrejection', { reason: new Error('Ignored after latch') });

    expect(h.reportBootFailureSpy).toHaveBeenCalledTimes(1);
    expect(h.reportBootFailureSpy).toHaveBeenCalledWith(expect.stringContaining('Fatal boot crash'));
    expect(h.reportMilestoneSpy).not.toHaveBeenCalled();
    expect(h.listenerCount('error')).toBe(0);
    expect(h.listenerCount('unhandledrejection')).toBe(0);

    const hFallback = await bootMainHarness({ provideReportBootFailure: false });
    await hFallback.loadMain();

    hFallback.dispatch('error', { message: 'Fallback direct crash' });
    hFallback.dispatch('unhandledrejection', { reason: new Error('Duplicate') });

    expect(hFallback.markSpy).toHaveBeenCalledTimes(1);
    expect(hFallback.markSpy).toHaveBeenCalledWith('fs01-boot-failed');
    expect(hFallback.reportMilestoneSpy).toHaveBeenCalledTimes(1);
    expect(hFallback.reportMilestoneSpy).toHaveBeenCalledWith({
      milestone: 'fs01-boot-failed',
      webElapsedMs: 245.5,
      transport: 'tauri-hybrid',
      backend: 'webgpu',
      gpuAdapterInfo: 'Mock RTX GPU',
    });
    expect(hFallback.listenerCount('error')).toBe(0);
    expect(hFallback.listenerCount('unhandledrejection')).toBe(0);
  });

  it('immediately detaches both boot-failure window listeners when store.appReady() transitions to true', async () => {
    const h = await bootMainHarness();
    await h.loadMain();

    expect(h.listenerCount('error')).toBe(1);
    expect(h.listenerCount('unhandledrejection')).toBe(1);

    h.setAppReady(true);

    expect(h.listenerCount('error')).toBe(0);
    expect(h.listenerCount('unhandledrejection')).toBe(0);
    expect(h.reportBootFailureSpy).not.toHaveBeenCalled();
    expect(h.reportMilestoneSpy).not.toHaveBeenCalled();
    expect(h.markSpy).not.toHaveBeenCalled();

    h.dispatch('error', { message: 'Post-ready error' });
    h.dispatch('unhandledrejection', { reason: new Error('Post-ready rejection') });
    expect(h.reportBootFailureSpy).not.toHaveBeenCalled();
    expect(h.reportMilestoneSpy).not.toHaveBeenCalled();
  });

  it('ignores benign ResizeObserver loop and AbortError noise without emitting failure or detaching listeners', async () => {
    const h = await bootMainHarness();
    await h.loadMain();

    h.dispatch('error', {
      message: 'ResizeObserver loop completed with undelivered notifications.',
    });
    h.dispatch('error', {
      message: 'ResizeObserver loop limit exceeded',
    });
    const abortErr = Object.assign(new Error('Request aborted'), { name: 'AbortError' });
    h.dispatch('error', { message: 'AbortError', error: abortErr });
    h.dispatch('unhandledrejection', { reason: abortErr });
    h.dispatch('unhandledrejection', {
      reason: { name: 'AbortError', message: 'The operation was aborted.' },
    });

    expect(h.reportBootFailureSpy).not.toHaveBeenCalled();
    expect(h.reportMilestoneSpy).not.toHaveBeenCalled();
    expect(h.markSpy).not.toHaveBeenCalled();
    expect(h.listenerCount('error')).toBe(1);
    expect(h.listenerCount('unhandledrejection')).toBe(1);

    h.dispatch('unhandledrejection', { reason: new Error('Real fatal rejection') });
    expect(h.reportBootFailureSpy).toHaveBeenCalledTimes(1);
    expect(h.reportBootFailureSpy).toHaveBeenCalledWith(
      expect.stringContaining('Real fatal rejection'),
    );
    expect(h.listenerCount('error')).toBe(0);
    expect(h.listenerCount('unhandledrejection')).toBe(0);
  });

  it('reports fatal fs01-boot-failed and never calls createWorkstationStore or store.boot when #app root is missing', async () => {
    const h = await bootMainHarness({ missingAppRoot: true });

    await expect(h.loadMain()).rejects.toThrow('#app');

    expect(h.createStoreSpy).not.toHaveBeenCalled();
    expect(h.fakeStore.boot).not.toHaveBeenCalled();
    expect(h.markSpy).toHaveBeenCalledTimes(1);
    expect(h.markSpy).toHaveBeenCalledWith('fs01-boot-failed');
    expect(h.reportMilestoneSpy).toHaveBeenCalledTimes(1);
    expect(h.reportMilestoneSpy).toHaveBeenCalledWith({
      milestone: 'fs01-boot-failed',
      webElapsedMs: 245.5,
      transport: null,
      backend: null,
      gpuAdapterInfo: null,
    });
    expect(h.listenerCount('error')).toBe(0);
    expect(h.listenerCount('unhandledrejection')).toBe(0);
  });

  it('routes synchronous mount throw through store.reportBootFailure once without duplicate milestone emission', async () => {
    const h = await bootMainHarness({
      renderImpl: () => {
        throw new Error('Synthetic mount crash');
      },
    });

    await expect(h.loadMain()).rejects.toThrow('Synthetic mount crash');

    h.dispatch('error', { message: 'Follow-up error' });
    h.dispatch('unhandledrejection', { reason: new Error('Follow-up rejection') });

    expect(h.reportBootFailureSpy).toHaveBeenCalledTimes(1);
    expect(h.reportBootFailureSpy).toHaveBeenCalledWith(
      expect.stringContaining('Synthetic mount crash'),
    );
    expect(h.reportMilestoneSpy).not.toHaveBeenCalled();
    expect(h.listenerCount('error')).toBe(0);
    expect(h.listenerCount('unhandledrejection')).toBe(0);
  });
});
