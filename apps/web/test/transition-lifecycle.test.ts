import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_SPECS,
  DEFAULT_GRAPHICS_SETTINGS,
  computeFpsCapIntervalMs,
  createDefaultCameraPoseSnapshot,
  createDefaultSceneOverlays,
  type CameraAnchorId,
  type CameraPoseSnapshotV1,
  type CameraPoseV1,
  type CameraProjectionMode,
  type DisplayPreferencesV1,
  type GraphicsSettingsV1,
  type RenderBackend,
  type SceneOverlaysV1,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import type { RendererEngine } from '@fs01/renderer';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';

type CameraPoseChangeListener = Parameters<RendererEngine['onCameraPoseChange']>[0];
type GraphicsTelemetryStats = ReturnType<RendererEngine['getGraphicsTelemetry']>;
type PickingStats = ReturnType<RendererEngine['getPickingStats']>;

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

function installFakePaintQueue() {
  vi.useFakeTimers();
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

  const stepNextRaf = (nowMs: number): boolean => {
    const first = rafQueue.entries().next();
    if (first.done) return false;
    const [id, cb] = first.value;
    rafQueue.delete(id);
    cb(nowMs);
    return true;
  };

  return {
    rafQueue,
    stepRaf,
    stepNextRaf,
  };
}

function installMockPosterDocument() {
  const mockDoc = {
    createElement(tag: string) {
      if (tag !== 'canvas') throw new Error(`Unexpected tag: ${tag}`);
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
    },
  };
  vi.stubGlobal('document', mockDoc);
}

function makeMockContainer(width = 1000, height = 600): HTMLElement {
  return {
    clientWidth: width,
    clientHeight: height,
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
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setPointerCapture: () => undefined,
    releasePointerCapture: () => undefined,
    hasPointerCapture: () => false,
    style: {},
  } as unknown as HTMLElement;
}

function makeEpisodeSolverHost(): EpisodeSolverHost {
  return {
    backendKind: 'custom',
    evaluateFeasibilitySync: () => ({ feasible: true, violations: [], slices: [], evalDurationMs: 0.1 }),
    solve: vi.fn(),
    cancel: async (episodeEpoch) => ({ episodeEpoch, cancelled: true }),
    decodeReplay: async () => {
      throw new Error('unused');
    },
    dispose: async () => undefined,
  };
}

function makeMockRenderer(options: {
  readonly onSetDisplayPreferences?: (patch: Partial<DisplayPreferencesV1>) => void;
  readonly captureImpl?: () => Promise<HTMLCanvasElement>;
  readonly setRenderBackendImpl?: (backend: RenderBackend) => Promise<'webgpu' | 'webgl2'>;
} = {}) {
  let graphics: GraphicsSettingsV1 = { ...DEFAULT_GRAPHICS_SETTINGS };
  let overlays: SceneOverlaysV1 = createDefaultSceneOverlays();
  let trackGeometry: TrackGeometrySnapshot | null = null;
  let activeBackend: 'webgpu' | 'webgl2' = 'webgpu';
  let poseSnapshot: CameraPoseSnapshotV1 = createDefaultCameraPoseSnapshot();
  const poseListeners = new Set<CameraPoseChangeListener>();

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
      activeBackend = await options.setRenderBackendImpl(backend);
      return activeBackend;
    }
    activeBackend = backend === 'webgl2' ? 'webgl2' : 'webgpu';
    return activeBackend;
  });

  const resizeSpy = vi.fn();
  const renderFrameSpy = vi.fn();
  const disposeSpy = vi.fn();

  const engine = {
    cameraController: {
      setDragging: vi.fn(),
      orbitBy: vi.fn(),
      panBy: vi.fn(),
      zoomAt: vi.fn(),
    },
    getActiveBackend: () => activeBackend,
    setRenderBackend: setRenderBackendSpy,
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
      adapterName: 'PR2 Mock GPU',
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
    resize: resizeSpy,
    captureFrameCanvas: captureFrameCanvasSpy,
    getCanvas: vi.fn(() => null),
    dispose: disposeSpy,
  } as unknown as RendererEngine;

  return {
    engine,
    getGraphics: () => graphics,
    setDisplayPreferencesSpy,
    captureFrameCanvasSpy,
    setRenderBackendSpy,
    resizeSpy,
    renderFrameSpy,
    disposeSpy,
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

describe('PR-2 deferred GPU flush, busy contracts, and workspace transition scheduling', () => {
  it('commits target graphics signal immediately on transitionGraphicsPreset and defers renderer flush to next paint', async () => {
    const { stepRaf } = installFakePaintQueue();
    const mock = makeMockRenderer();
    const storage = new MemoryStorage();
    const store = createWorkstationStore({
      storage,
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    mock.setDisplayPreferencesSpy.mockClear();

    expect(store.viewport.graphicsBusy?.()).toBe(false);

    const returned = store.viewport.transitionGraphicsPreset!('high');
    expect(returned.preset).toBe('high');
    expect(returned.shadowResolution).toBe(4096);
    expect(store.viewport.graphics().shadowResolution).toBe(4096);
    expect(store.viewport.graphics().geometryTier).toBe('highPoly');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    stepRaf(100);

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('high');
    expect(mock.getGraphics().shadowResolution).toBe(4096);
    expect(store.viewport.graphicsTelemetry().shadowResolution).toBe(4096);
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces 3 rapid same-frame transitionGraphicsPreset calls into a single renderer flush for the final tier', async () => {
    const { stepRaf } = installFakePaintQueue();
    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    mock.setDisplayPreferencesSpy.mockClear();

    store.viewport.transitionGraphicsPreset!('performance');
    store.viewport.transitionGraphicsPreset!('high');
    const finalSettings = store.viewport.transitionGraphicsPreset!('extreme');

    expect(finalSettings.preset).toBe('extreme');
    expect(store.viewport.graphics().preset).toBe('extreme');
    expect(store.viewport.graphics().shadowResolution).toBe(8192);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    stepRaf(100);

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('extreme');
    expect(mock.getGraphics().shadowResolution).toBe(8192);
    expect(mock.getGraphics().geometryTier).toBe('highPoly');
    expect(mock.getGraphics().gtaoTier).toBe('full_32');
    expect(store.viewport.graphicsBusy?.()).toBe(false);

    vi.advanceTimersByTime(50);
    stepRaf(160);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
  });

  it('applies lightweight transitionGraphicsSettings synchronously without graphicsBusy and preserves lightweight edits during a pending heavy flush', async () => {
    const { stepRaf } = installFakePaintQueue();
    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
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

    stepRaf(100);

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().geometryTier).toBe('highPoly');
    expect(mock.getGraphics().renderScalePct).toBe(140);
    expect(mock.getGraphics().bloomIntensity).toBeCloseTo(1.1, 6);
    expect(store.viewport.graphicsBusy?.()).toBe(false);
  });

  it('keeps synchronous setGraphicsPreset immediate while cancelling pending deferred flushes and maintains graphicsBusy across setRenderBackend', async () => {
    const { stepRaf } = installFakePaintQueue();
    const backendGate = createDeferred<'webgpu' | 'webgl2'>();
    const mock = makeMockRenderer({
      setRenderBackendImpl: () => backendGate.promise,
    });
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    mock.setDisplayPreferencesSpy.mockClear();

    store.viewport.transitionGraphicsPreset!('extreme');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    store.viewport.setGraphicsPreset('performance');
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('performance');
    expect(vi.getTimerCount()).toBe(0);

    stepRaf(100);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);

    mock.setDisplayPreferencesSpy.mockClear();
    store.viewport.transitionGraphicsPreset!('high');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    const switchPromise = store.viewport.setRenderBackend('webgl2');
    expect(vi.getTimerCount()).toBe(0);
    expect(store.viewport.graphicsBusy?.()).toBe(true);

    backendGate.resolve('webgl2');
    const resolvedBackend = await switchPromise;

    expect(resolvedBackend).toBe('webgl2');
    expect(store.viewport.activeBackend()).toBe('webgl2');
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('high');

    const failBackendGate = createDeferred<'webgpu' | 'webgl2'>();
    mock.setRenderBackendSpy.mockImplementationOnce(() => failBackendGate.promise);
    const failedSwitch = store.viewport.setRenderBackend('webgpu');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    const switchRejection = expect(failedSwitch).rejects.toThrow('Simulated backend failure');
    failBackendGate.reject(new Error('Simulated backend failure'));
    await switchRejection;
    expect(store.viewport.graphicsBusy?.()).toBe(false);
  });

  it('flushes via 20 ms timer fallback when requestAnimationFrame is unavailable', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    vi.stubGlobal('cancelAnimationFrame', undefined);

    const mock = makeMockRenderer();
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    mock.setDisplayPreferencesSpy.mockClear();

    store.viewport.transitionGraphicsPreset!('high');
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(19);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().shadowResolution).toBe(4096);
    expect(store.viewport.graphicsBusy?.()).toBe(false);
  });

  it('toggles exportingPoster around poster capture, flushes pending deferred graphics prior to capture, and deduplicates concurrent exports', async () => {
    const { stepRaf, stepNextRaf } = installFakePaintQueue();
    installMockPosterDocument();

    const events: string[] = [];
    let captureGate = createDeferred<HTMLCanvasElement>();
    const mock = makeMockRenderer({
      onSetDisplayPreferences: (patch) => {
        events.push(`setDisplayPreferences:${patch.graphics?.preset ?? 'unknown'}`);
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
    mock.setDisplayPreferencesSpy.mockClear();
    mock.captureFrameCanvasSpy.mockClear();
    events.length = 0;

    expect(store.viewport.exportingPoster?.()).toBe(false);

    store.viewport.transitionGraphicsPreset!('extreme');
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    const firstExport = store.exportPoster({ download: false });
    const duplicateExport = store.exportPoster({ download: false });
    expect(duplicateExport).toBe(firstExport);
    expect(store.viewport.exportingPoster?.()).toBe(true);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    stepRaf(100);
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);
    expect(mock.getGraphics().preset).toBe('extreme');
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(0);
    await Promise.resolve();
    await Promise.resolve();

    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['setDisplayPreferences:extreme', 'captureFrameCanvas']);
    expect(store.viewport.exportingPoster?.()).toBe(true);

    captureGate.resolve({ width: 1280, height: 720 } as unknown as HTMLCanvasElement);
    const [res1, res2] = await Promise.all([firstExport, duplicateExport]);

    expect(res1).not.toBeNull();
    expect(res2).toBe(res1);
    expect(res1?.width).toBe(1280);
    expect(res1?.height).toBe(720);
    expect(res1?.blob.size).toBeGreaterThan(0);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(1);
    expect(store.viewport.exportingPoster?.()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    mock.setDisplayPreferencesSpy.mockClear();
    mock.captureFrameCanvasSpy.mockClear();
    events.length = 0;
    captureGate = createDeferred<HTMLCanvasElement>();

    const orderedExport = store.exportPoster({ download: false });
    store.viewport.transitionGraphicsPreset!('high');
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);

    let steps = 0;
    while (events.length < 2 && steps < 10 && stepNextRaf(132)) {
      steps += 1;
      vi.advanceTimersByTime(0);
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(events).toEqual(['setDisplayPreferences:high', 'captureFrameCanvas']);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);

    captureGate.resolve({ width: 1280, height: 720 } as unknown as HTMLCanvasElement);
    const orderedResult = await orderedExport;
    expect(orderedResult).not.toBeNull();
    expect(store.viewport.exportingPoster?.()).toBe(false);
    expect(store.viewport.graphicsBusy?.()).toBe(false);

    stepRaf(150);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(1);

    captureGate = createDeferred<HTMLCanvasElement>();
    const failingExport = store.exportPoster({ download: false });
    expect(store.viewport.exportingPoster?.()).toBe(true);
    stepRaf(166);
    vi.advanceTimersByTime(0);
    await Promise.resolve();
    await Promise.resolve();
    const captureRejection = expect(failingExport).rejects.toThrow('Simulated capture error');
    captureGate.reject(new Error('Simulated capture error'));
    await captureRejection;
    expect(store.viewport.exportingPoster?.()).toBe(false);
  });

  it('awaits in-flight renderFrame and skips concurrent renderFrame submissions while exportPoster is active', async () => {
    const { stepRaf } = installFakePaintQueue();
    installMockPosterDocument();

    const events: string[] = [];
    const renderGate = createDeferred<void>();
    let firstRender = true;
    const mock = makeMockRenderer({
      captureImpl: async () => {
        events.push('captureFrameCanvas');
        return { width: 1280, height: 720 } as unknown as HTMLCanvasElement;
      },
    });
    mock.renderFrameSpy.mockImplementation(() => {
      events.push('renderFrame');
      if (firstRender) {
        firstRender = false;
        return renderGate.promise;
      }
      return undefined;
    });

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer());
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);

    const exportPromise = store.exportPoster({ download: false });
    expect(store.viewport.exportingPoster?.()).toBe(true);

    stepRaf(100);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    stepRaf(116);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);

    renderGate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const result = await exportPromise;
    expect(result).not.toBeNull();
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(1);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['renderFrame', 'captureFrameCanvas']);
    expect(store.viewport.exportingPoster?.()).toBe(false);

    stepRaf(132);
    expect(mock.renderFrameSpy).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('defers handleWorkspaceModeChange on sweep -> rig via transitionWorkspaceMode, clears workspaceTransitioning, and leaves zero dangling timers on dispose', async () => {
    const { rafQueue, stepRaf } = installFakePaintQueue();
    const mock = makeMockRenderer();
    const storage = new MemoryStorage();
    const store = createWorkstationStore({
      storage,
      episodeSolver: makeEpisodeSolverHost(),
      rendererFactory: async () => mock.engine,
      autoStart: false,
    });
    activeStores.push(store);

    await store.viewport.mountViewport(makeMockContainer(1024, 640));
    mock.resizeSpy.mockClear();

    expect(store.workspaceMode()).toBe('rig');
    expect(store.workspaceTransitioning?.()).toBe(false);

    store.transitionWorkspaceMode!('sweep');
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.workspaceTransitioning?.()).toBe(false);
    expect(rafQueue.size).toBe(0);

    store.transitionWorkspaceMode!('rig');
    expect(store.workspaceMode()).toBe('rig');
    expect(store.workspaceTransitioning?.()).toBe(true);
    expect(mock.resizeSpy).toHaveBeenCalledTimes(0);
    expect(rafQueue.size).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    stepRaf(100);
    expect(mock.resizeSpy).toHaveBeenCalledTimes(1);
    expect(mock.resizeSpy).toHaveBeenCalledWith(1024, 640);
    expect(store.workspaceTransitioning?.()).toBe(true);

    stepRaf(116);
    expect(store.workspaceTransitioning?.()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    mock.resizeSpy.mockClear();
    store.transitionWorkspaceMode!('sweep');
    store.transitionWorkspaceMode!('rig');
    expect(store.workspaceTransitioning?.()).toBe(true);
    store.transitionWorkspaceMode!('sweep');
    expect(store.workspaceMode()).toBe('sweep');
    expect(store.workspaceTransitioning?.()).toBe(false);
    expect(rafQueue.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(50);
    stepRaf(140);
    expect(mock.resizeSpy).toHaveBeenCalledTimes(0);

    mock.resizeSpy.mockClear();
    mock.setDisplayPreferencesSpy.mockClear();
    mock.captureFrameCanvasSpy.mockClear();

    store.transitionWorkspaceMode!('rig');
    store.viewport.transitionGraphicsPreset!('extreme');
    const cancelledExport = store.exportPoster({ download: false });

    expect(store.workspaceTransitioning?.()).toBe(true);
    expect(store.viewport.graphicsBusy?.()).toBe(true);
    expect(store.viewport.exportingPoster?.()).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    expect(rafQueue.size).toBeGreaterThan(0);

    await store.dispose();
    expect(await cancelledExport).toBeNull();
    expect(store.workspaceTransitioning?.()).toBe(false);
    expect(store.viewport.graphicsBusy?.()).toBe(false);
    expect(store.viewport.exportingPoster?.()).toBe(false);
    expect(rafQueue.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    vi.advanceTimersByTime(100);
    stepRaf(220);
    expect(mock.resizeSpy).toHaveBeenCalledTimes(0);
    expect(mock.setDisplayPreferencesSpy).toHaveBeenCalledTimes(0);
    expect(mock.captureFrameCanvasSpy).toHaveBeenCalledTimes(0);
  });
});
