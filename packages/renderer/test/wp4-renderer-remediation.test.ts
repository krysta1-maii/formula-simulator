import type { FpsCapMode } from '@fs01/protocol';
import * as THREE from 'three/webgpu';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRendererEngine,
  type LoadedR2Assets,
} from '../src/index';
import {
  CAMERA_ANCHOR_SPECS,
  createCameraController,
} from '../src/camera';
import {
  fpsCapToIntervalMs,
  projectWorldPointToScreen,
} from '../src/engine';
import { AnalyticSubsystemPicker } from '../src/picking';
import { createPostProcessingPipeline } from '../src/postprocessing';
import { createDefaultTrackGeometrySnapshot } from '../src/suspension';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMinimalAssets(): LoadedR2Assets {
  const studioTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  studioTex.needsUpdate = true;
  return {
    manifest: {
      version: 1,
      sourceHash: 'wp4-test',
      activeNodes: [],
      artifacts: [],
      nodes: [],
      environment: { background: [0.05, 0.07, 0.1] },
    } as any,
    manifestByNodeName: new Map(),
    manifestByArtifactName: new Map(),
    atlasRegions: new Map(),
    carGltf: {
      scene: new THREE.Group(),
      scenes: [],
      animations: [],
      asset: {},
    },
    textures: {} as any,
    studioEnv: {
      texture: studioTex,
      sh9: new Float32Array(27),
      sh9Vectors: Array.from({ length: 9 }, () => [0, 0, 0] as [number, number, number]),
      cubeUvTexelWidth: 1 / 64,
      cubeUvTexelHeight: 1 / 64,
      cubeUvMaxMip: 4,
    } as any,
    dispose() {
      studioTex.dispose();
    },
  };
}

function makeWebGpuTimestampMockRenderer(opts: {
  resolveTimestampsAsync: (type?: unknown) => Promise<number>;
  queryPoolPendingResolve?: Promise<unknown> | null;
  onSubmittedWorkDone?: () => Promise<unknown>;
}) {
  const events: string[] = [];
  const gpuContext = {
    unconfigure: vi.fn(() => {
      events.push('gpuContext.unconfigure');
    }),
  };
  const gpuQueue = opts.onSubmittedWorkDone
    ? {
        onSubmittedWorkDone: vi.fn(opts.onSubmittedWorkDone),
      }
    : undefined;
  const gpuDevice = {
    features: new Set(['timestamp-query', 'texture-compression-bc']),
    limits: { maxTextureDimension2D: 8192 },
    ...(gpuQueue ? { queue: gpuQueue } : {}),
    destroy: vi.fn(() => {
      events.push('gpuDevice.destroy');
    }),
    lost: new Promise(() => {}),
  };
  const queryPool = {
    trackTimestamp: true,
    pendingResolve: opts.queryPoolPendingResolve ?? null,
    dispose: vi.fn(),
  };
  const backend = {
    isWebGPUBackend: true,
    isWebGLBackend: false,
    trackTimestamp: true,
    context: gpuContext,
    device: gpuDevice,
    timestampQueryPool: {
      render: queryPool,
      compute: null,
    },
    getContext: () => gpuContext,
    hasFeature: (f: string) => gpuDevice.features.has(f),
  };
  const canvas = {
    width: 800,
    height: 450,
    style: {},
    parentNode: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  let pixelRatio = 1;
  let width = 800;
  let height = 450;
  let clearColor = new THREE.Color(0x0c131d);
  let clearAlpha = 1;
  let currentRt: any = null;
  const renderer = {
    isWebGPURenderer: true,
    domElement: canvas,
    backend,
    samples: 0,
    xr: { enabled: false },
    shadowMap: { enabled: true },
    info: { autoReset: false, reset: vi.fn(), render: { calls: 1, triangles: 12 } },
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    init: vi.fn(async () => {}),
    hasFeature: vi.fn((f: string) => gpuDevice.features.has(f)),
    hasFeatureAsync: vi.fn(async (f: string) => gpuDevice.features.has(f)),
    setPixelRatio: vi.fn((dpr: number) => { pixelRatio = dpr; }),
    getPixelRatio: () => pixelRatio,
    setSize: vi.fn((w: number, h: number) => { width = w; height = h; }),
    getSize: (t: { width: number; height: number }) => { t.width = width; t.height = height; return t; },
    getDrawingBufferSize: vi.fn((t: THREE.Vector2) => t.set(Math.round(width * pixelRatio), Math.round(height * pixelRatio))),
    getColorBufferType: () => 1016,
    getRenderTarget: () => currentRt,
    setRenderTarget: vi.fn((rt: any) => { currentRt = rt; }),
    getClearColor: (target: THREE.Color) => target.copy(clearColor),
    setClearColor: vi.fn((c: THREE.Color, a = 1) => { clearColor.copy(c); clearAlpha = a; }),
    getClearAlpha: () => clearAlpha,
    setClearAlpha: vi.fn((a: number) => { clearAlpha = a; }),
    getMRT: () => null,
    setMRT: vi.fn(),
    render: vi.fn(),
    renderAsync: vi.fn(async () => {}),
    resolveTimestampsAsync: vi.fn(opts.resolveTimestampsAsync),
    dispose: vi.fn(() => {
      events.push('renderer.dispose');
    }),
  };
  return { renderer, backend, gpuDevice, gpuContext, queryPool, events };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('VIEW-01 local canvas picking coordinate alignment & bounds', () => {
  it('hits brakesAndTires at local FL wheel coordinates while +44 px top-bar offset shifts off-target', () => {
    const width = 800;
    const height = 400;
    const topBarOffsetPx = 44;

    const camCtrl = createCameraController({ width, height });
    camCtrl.driveToAnchor('threeQuarter', { immediate: true });
    expect(camCtrl.getAnchorAlignment('threeQuarter')).toBe('aligned');
    expect(CAMERA_ANCHOR_SPECS.threeQuarter.projection).toBe('perspective');

    const picker = new AnalyticSubsystemPicker(createDefaultTrackGeometrySnapshot());
    const chassisMatrix = new THREE.Matrix4().identity();
    const flObb = picker.getObbs().find((o) => o.id === 'brakes-tires-fl')!;
    const projected = projectWorldPointToScreen(
      flObb.center,
      camCtrl.camera,
      width,
      height,
    );

    expect(projected.visible).toBe(true);
    const localHit = picker.pickSubsystem(
      projected.x,
      projected.y,
      width,
      height,
      camCtrl.camera,
      chassisMatrix,
      false,
    );
    expect(localHit).toBe('brakesAndTires');

    const unOffsetHit = picker.pickSubsystem(
      projected.x,
      projected.y + topBarOffsetPx,
      width,
      height,
      camCtrl.camera,
      chassisMatrix,
      false,
    );
    expect(unOffsetHit).not.toBe('brakesAndTires');
    expect(unOffsetHit).toBe('aeroWings');

    expect(
      picker.hoverSubsystem(-1, projected.y, width, height, camCtrl.camera, chassisMatrix, false),
    ).toBeNull();
    expect(
      picker.hoverSubsystem(width + 1, projected.y, width, height, camCtrl.camera, chassisMatrix, false),
    ).toBeNull();
    expect(
      picker.hoverSubsystem(projected.x, -1, width, height, camCtrl.camera, chassisMatrix, false),
    ).toBeNull();
    expect(
      picker.hoverSubsystem(projected.x, height + 1, width, height, camCtrl.camera, chassisMatrix, false),
    ).toBeNull();

    camCtrl.dispose();
  });
});

describe('VIEW-03 renderer fpsCap interval helper', () => {
  it('maps 30/60/120/144/240 and vsync/uncapped accurately', () => {
    expect(fpsCapToIntervalMs('30' as unknown as FpsCapMode)).toBeCloseTo(1000 / 30, 5);
    expect(fpsCapToIntervalMs('60')).toBeCloseTo(1000 / 60, 5);
    expect(fpsCapToIntervalMs('120')).toBeCloseTo(1000 / 120, 5);
    expect(fpsCapToIntervalMs('144')).toBeCloseTo(1000 / 144, 5);
    expect(fpsCapToIntervalMs('240')).toBeCloseTo(1000 / 240, 5);
    expect(fpsCapToIntervalMs('vsync')).toBe(0);
    expect(fpsCapToIntervalMs('uncapped')).toBe(0);
  });
});

describe('VIEW-07 WebGPU in-flight timestamp draining on dispose & backend switch', () => {
  it('tracks in-flight resolveTimestampsAsync in postprocessing and stops new queries on dispose', async () => {
    const deferred = createDeferred<number>();
    const mock = makeWebGpuTimestampMockRenderer({
      resolveTimestampsAsync: () => deferred.promise,
    });
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.1, 100);

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene,
      camera,
      preset: 'performance',
    });

    await pp.render(scene, camera);
    expect(mock.renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(1);
    const pending = pp.getPendingTimestampPromise?.();
    expect(pending).not.toBeNull();

    pp.dispose();
    expect(pp.getPendingTimestampPromise?.()).toBe(pending);
    await pp.render(scene, camera);
    expect(mock.renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(1);

    deferred.resolve(3.42);
    await pending;
    expect(pp.getPendingTimestampPromise?.()).toBeNull();
    expect(pp.getTimingStats().gpuFrameMs).toBeNull();
  });

  it('drains in-flight resolveTimestampsAsync before calling renderer.dispose() and gpuDevice.destroy() in RendererEngine.dispose()', async () => {
    const deferred = createDeferred<number>();
    const mock = makeWebGpuTimestampMockRenderer({
      resolveTimestampsAsync: () => {
        mock.events.push('resolveTimestampsAsync.start');
        return deferred.promise.then((ms) => {
          mock.events.push('resolveTimestampsAsync.done');
          return ms;
        });
      },
    });

    const assets = makeMinimalAssets();
    const engine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'performance',
      width: 800,
      height: 450,
      rendererFactory: { create: () => mock.renderer },
    });

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'performance',
      lifecycle: engine.lifecycle,
    });
    engine.attachModules({ postProcessing: pp });

    await engine.renderFrame(null, 1 / 60);
    expect(mock.renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(1);
    expect(pp.getPendingTimestampPromise?.()).not.toBeNull();

    engine.dispose();

    expect(mock.backend.trackTimestamp).toBe(false);
    expect(mock.queryPool.trackTimestamp).toBe(false);
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
    expect(mock.renderer.dispose).not.toHaveBeenCalled();
    expect(mock.gpuDevice.destroy).not.toHaveBeenCalled();

    deferred.resolve(1.85);
    await engine.getPendingDisposePromise();

    expect(mock.renderer.dispose).toHaveBeenCalledTimes(1);
    expect(mock.gpuContext.unconfigure).toHaveBeenCalledTimes(1);
    expect(mock.gpuDevice.destroy).toHaveBeenCalledTimes(1);
    expect(mock.events).toEqual([
      'resolveTimestampsAsync.start',
      'resolveTimestampsAsync.done',
      'renderer.dispose',
      'gpuContext.unconfigure',
      'gpuDevice.destroy',
    ]);

    assets.dispose();
  });

  it('enforces a safe timeout guard so a stalled resolveTimestampsAsync never leaks GPUDevice on dispose', async () => {
    vi.useFakeTimers();
    const neverSettling = new Promise<number>(() => {});
    const mock = makeWebGpuTimestampMockRenderer({
      resolveTimestampsAsync: () => neverSettling,
    });

    const assets = makeMinimalAssets();
    const engine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'performance',
      width: 800,
      height: 450,
      rendererFactory: { create: () => mock.renderer },
    });

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'performance',
      lifecycle: engine.lifecycle,
    });
    engine.attachModules({ postProcessing: pp });

    await engine.renderFrame(null, 1 / 60);
    engine.dispose();

    expect(mock.renderer.dispose).not.toHaveBeenCalled();
    expect(mock.gpuDevice.destroy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);
    await engine.getPendingDisposePromise();

    expect(mock.renderer.dispose).toHaveBeenCalledTimes(1);
    expect(mock.gpuDevice.destroy).toHaveBeenCalledTimes(1);

    assets.dispose();
  });

  it('awaits in-flight WebGPU timestamp drain before destroying old device during setRenderBackend switch', async () => {
    const deferred = createDeferred<number>();
    const mock1 = makeWebGpuTimestampMockRenderer({
      resolveTimestampsAsync: () => {
        mock1.events.push('resolveTimestampsAsync.start');
        return deferred.promise.then((ms) => {
          mock1.events.push('resolveTimestampsAsync.done');
          return ms;
        });
      },
    });
    const mock2 = makeWebGpuTimestampMockRenderer({
      resolveTimestampsAsync: async () => 1.0,
    });
    mock2.backend.isWebGPUBackend = false;
    mock2.backend.isWebGLBackend = true;

    let call = 0;
    const assets = makeMinimalAssets();
    const engine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'performance',
      width: 800,
      height: 450,
      rendererFactory: {
        create: () => {
          call += 1;
          return call === 1 ? mock1.renderer : mock2.renderer;
        },
      },
    });

    const pp = createPostProcessingPipeline({
      renderer: mock1.renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'performance',
      lifecycle: engine.lifecycle,
    });
    engine.attachModules({ postProcessing: pp });

    await engine.renderFrame(null, 1 / 60);
    const switchPromise = engine.setRenderBackend('webgl2');

    await Promise.resolve();
    await Promise.resolve();
    expect(mock1.gpuDevice.destroy).not.toHaveBeenCalled();

    deferred.resolve(2.0);
    const nextBackend = await switchPromise;
    expect(nextBackend).toBe('webgl2');
    expect(mock1.events).toEqual([
      'resolveTimestampsAsync.start',
      'resolveTimestampsAsync.done',
      'renderer.dispose',
      'gpuContext.unconfigure',
      'gpuDevice.destroy',
    ]);

    engine.dispose();
    await engine.getPendingDisposePromise();
    assets.dispose();
  });

  it('drains in-flight renderAsync() before tearing down renderer/GPUDevice when dispose() fires mid-render and issues 0 new timestamp queries', async () => {
    const renderDeferred = createDeferred<void>();
    const mock = makeWebGpuTimestampMockRenderer({
      resolveTimestampsAsync: async () => 1.5,
    });
    mock.renderer.renderAsync = vi.fn(async () => {
      mock.events.push('renderAsync.start');
      await renderDeferred.promise;
      mock.events.push('renderAsync.done');
    });

    const assets = makeMinimalAssets();
    const engine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'performance',
      width: 800,
      height: 450,
      rendererFactory: { create: () => mock.renderer },
    });

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'performance',
      lifecycle: engine.lifecycle,
    });
    engine.attachModules({ postProcessing: pp });

    const framePromise = engine.renderFrame(null, 1 / 60);
    await Promise.resolve();
    expect(mock.events).toEqual(['renderAsync.start']);

    engine.dispose();
    expect(mock.backend.trackTimestamp).toBe(false);
    expect(engine.lifecycle.getStats().leakCount).toBeGreaterThan(0);
    expect(mock.renderer.dispose).not.toHaveBeenCalled();
    expect(mock.gpuDevice.destroy).not.toHaveBeenCalled();

    renderDeferred.resolve();
    await framePromise;
    await engine.getPendingDisposePromise();

    expect(engine.lifecycle.getStats().leakCount).toBe(0);

    expect(mock.renderer.resolveTimestampsAsync).not.toHaveBeenCalled();
    expect(mock.renderer.dispose).toHaveBeenCalledTimes(1);
    expect(mock.gpuContext.unconfigure).toHaveBeenCalledTimes(1);
    expect(mock.gpuDevice.destroy).toHaveBeenCalledTimes(1);
    expect(mock.events).toEqual([
      'renderAsync.start',
      'renderAsync.done',
      'renderer.dispose',
      'gpuContext.unconfigure',
      'gpuDevice.destroy',
    ]);

    assets.dispose();
  });

  it('awaits queue.onSubmittedWorkDone() before first-frame resolveTimestampsAsync and skips readback if disposed during wait', async () => {
    const workDone = createDeferred<void>();
    const mock = makeWebGpuTimestampMockRenderer({
      onSubmittedWorkDone: () => workDone.promise,
      resolveTimestampsAsync: async () => 2.25,
    });
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.1, 100);

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene,
      camera,
      preset: 'performance',
    });

    await pp.render(scene, camera);
    expect(mock.gpuDevice.queue?.onSubmittedWorkDone).toHaveBeenCalledTimes(1);
    expect(mock.renderer.resolveTimestampsAsync).not.toHaveBeenCalled();
    const pending = pp.getPendingTimestampPromise?.();
    expect(pending).not.toBeNull();

    pp.dispose();
    workDone.resolve();
    await pending;

    expect(mock.renderer.resolveTimestampsAsync).not.toHaveBeenCalled();
    expect(pp.getPendingTimestampPromise?.()).toBeNull();
    expect(pp.getTimingStats().gpuFrameMs).toBeNull();
  });

  it('drains first-frame onSubmittedWorkDone() in RendererEngine.dispose() and skips resolveTimestampsAsync cleanly', async () => {
    const workDone = createDeferred<void>();
    const mock = makeWebGpuTimestampMockRenderer({
      onSubmittedWorkDone: () => {
        mock.events.push('onSubmittedWorkDone.start');
        return workDone.promise.then(() => {
          mock.events.push('onSubmittedWorkDone.done');
        });
      },
      resolveTimestampsAsync: async () => {
        mock.events.push('resolveTimestampsAsync.start');
        return 1.9;
      },
    });

    const assets = makeMinimalAssets();
    const engine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'performance',
      width: 800,
      height: 450,
      rendererFactory: { create: () => mock.renderer },
    });

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'performance',
      lifecycle: engine.lifecycle,
    });
    engine.attachModules({ postProcessing: pp });

    await engine.renderFrame(null, 1 / 60);
    expect(mock.gpuDevice.queue?.onSubmittedWorkDone).toHaveBeenCalledTimes(1);
    expect(mock.renderer.resolveTimestampsAsync).not.toHaveBeenCalled();
    expect(pp.getPendingTimestampPromise?.()).not.toBeNull();

    engine.dispose();
    expect(mock.renderer.dispose).not.toHaveBeenCalled();
    expect(mock.gpuDevice.destroy).not.toHaveBeenCalled();

    workDone.resolve();
    await engine.getPendingDisposePromise();

    expect(mock.renderer.resolveTimestampsAsync).not.toHaveBeenCalled();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
    expect(mock.events).toEqual([
      'onSubmittedWorkDone.start',
      'onSubmittedWorkDone.done',
      'renderer.dispose',
      'gpuContext.unconfigure',
      'gpuDevice.destroy',
    ]);

    assets.dispose();
  });

  it('waits onSubmittedWorkDone() only on frame 1 and collects >=30 valid GPU timestamp samples during normal rendering', async () => {
    const workDone = createDeferred<void>();
    let resolveCount = 0;
    const mock = makeWebGpuTimestampMockRenderer({
      onSubmittedWorkDone: () => workDone.promise,
      resolveTimestampsAsync: async () => {
        resolveCount += 1;
        return 1.2 + resolveCount * 0.01;
      },
    });
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.1, 100);

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene,
      camera,
      preset: 'performance',
    });

    await pp.render(scene, camera);
    expect(mock.gpuDevice.queue?.onSubmittedWorkDone).toHaveBeenCalledTimes(1);
    expect(mock.renderer.resolveTimestampsAsync).not.toHaveBeenCalled();

    workDone.resolve();
    await pp.getPendingTimestampPromise?.();
    expect(mock.renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(1);
    expect(pp.getTimingStats().gpuFrameMs).toBeCloseTo(1.21, 5);

    const samples: number[] = [];
    for (let i = 0; i < 30; i += 1) {
      await pp.render(scene, camera);
      await pp.getPendingTimestampPromise?.();
      const gpuMs = pp.getTimingStats().gpuFrameMs;
      if (gpuMs !== null && Number.isFinite(gpuMs)) {
        samples.push(gpuMs);
      }
    }

    expect(mock.gpuDevice.queue?.onSubmittedWorkDone).toHaveBeenCalledTimes(1);
    expect(mock.renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(31);
    expect(samples).toHaveLength(30);
    expect(samples[samples.length - 1]).toBeCloseTo(1.51, 5);

    pp.dispose();
  });

  it('recovers cleanly if first-frame onSubmittedWorkDone() rejects', async () => {
    let attempts = 0;
    const mock = makeWebGpuTimestampMockRenderer({
      onSubmittedWorkDone: async () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('transient queue wait failure');
        }
      },
      resolveTimestampsAsync: async () => 2.75,
    });
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.1, 100);

    const pp = createPostProcessingPipeline({
      renderer: mock.renderer,
      scene,
      camera,
      preset: 'performance',
    });

    await pp.render(scene, camera);
    await pp.getPendingTimestampPromise?.();
    expect(mock.renderer.resolveTimestampsAsync).not.toHaveBeenCalled();
    expect(pp.getPendingTimestampPromise?.()).toBeNull();
    expect(pp.getTimingStats().gpuFrameMs).toBeNull();

    await pp.render(scene, camera);
    await pp.getPendingTimestampPromise?.();
    expect(attempts).toBe(2);
    expect(mock.renderer.resolveTimestampsAsync).toHaveBeenCalledTimes(1);
    expect(pp.getTimingStats().gpuFrameMs).toBeCloseTo(2.75, 5);

    pp.dispose();
  });
});
