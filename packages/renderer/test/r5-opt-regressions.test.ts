import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import { CORE_FRAME_OFFSETS } from '@fs01/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RIG_CONFIG,
  DYNAMIC_ZONE_ID,
  RendererEngine,
  TORSION_REF_RATIO_FRONT,
  ZONE,
  computeBarReferenceParams,
  computeWheelContactShadow,
  createDeformHooks,
  createDeformUniforms,
  createLifecycleTracker,
  createPostProcessingPipeline,
  createStudioEnvDataTexture,
  createVenue,
  decompressGzipBytes,
  deformVertexCPU,
  disposeSharedKtx2Loaders,
  parseStudioEnvBinary,
} from '../src/index';
import type { LoadedR2Assets, ManifestNode, ManifestV1 } from '../src/types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(TEST_DIR, '../../asset-pipeline/assets');

async function loadFakeAssets(): Promise<{ assets: LoadedR2Assets; disposeEnv: () => void }> {
  const [gzBytes, manifestRaw] = await Promise.all([
    readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
    readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
  ]);
  const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
  const envTex = createStudioEnvDataTexture(parsedEnv);
  const manifest = JSON.parse(manifestRaw) as ManifestV1;

  const assets: LoadedR2Assets = {
    manifest,
    manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
    manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
    atlasRegions: new Map(),
    carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
    textures: {} as LoadedR2Assets['textures'],
    studioEnv: { ...parsedEnv, texture: envTex },
    dispose: vi.fn(),
  };
  return { assets, disposeEnv: () => envTex.dispose() };
}

function createMockWebGPURenderer() {
  let curW = 1280;
  let curH = 720;
  let curDpr = 1;
  let curRt: any = null;
  const clearColor = new THREE.Color(0x000000);
  let clearAlpha = 1;
  const setPixelRatio = vi.fn((dpr: number) => {
    curDpr = dpr;
  });
  const setSize = vi.fn((w: number, h: number) => {
    curW = w;
    curH = h;
  });
  const renderAsync = vi.fn(async () => {});
  const dispose = vi.fn();
  const domElement = {
    width: 1280,
    height: 720,
    parentNode: null as any,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const renderer: any = {
    isWebGPURenderer: true,
    outputColorSpace: THREE.SRGBColorSpace,
    samples: 0,
    xr: { enabled: false },
    domElement,
    backend: { isWebGPUBackend: true, isWebGLBackend: false, trackTimestamp: false },
    shadowMap: { enabled: false },
    info: {
      autoReset: true,
      render: { calls: 0, drawCalls: 12, triangles: 1000 },
      reset() {
        this.render.drawCalls = 12;
        this.render.triangles = 1000;
      },
    },
    hasFeature: () => false,
    init: async () => {},
    setPixelRatio,
    getPixelRatio: () => curDpr,
    setSize,
    getSize: (t: { width: number; height: number }) => {
      t.width = curW;
      t.height = curH;
      return t;
    },
    getDrawingBufferSize: (t: { width: number; height: number; set?: (x: number, y: number) => any }) => {
      const w = Math.round(curW * curDpr);
      const h = Math.round(curH * curDpr);
      if (typeof t?.set === 'function') return t.set(w, h);
      t.width = w;
      t.height = h;
      return t;
    },
    getColorBufferType: () => 1016,
    getRenderTarget: () => curRt,
    setRenderTarget: (rt: any) => {
      curRt = rt;
    },
    getClearColor: (t: THREE.Color) => t.copy(clearColor),
    setClearColor: (c: THREE.Color, a = 1) => {
      clearColor.copy(c);
      clearAlpha = a;
    },
    getClearAlpha: () => clearAlpha,
    setClearAlpha: (a: number) => {
      clearAlpha = a;
    },
    getMRT: () => null,
    setMRT: () => {},
    render: () => {},
    renderAsync,
    dispose,
  };
  return { renderer, setPixelRatio, setSize, renderAsync, dispose };
}

describe('R5-opt-1 renderer regressions', () => {
  it('P2-3: prevents double .dispose() and inflated totalDisposedCount across disposeResource/dispose + disposeTrackedOrDirect', () => {
    const tracker = createLifecycleTracker();
    const resA = { dispose: vi.fn() };
    const resB = { dispose: vi.fn() };
    const directRes = { dispose: vi.fn() };

    tracker.trackGeometry(resA, 'geo-a');
    tracker.trackMaterial(resB, 'mat-b');

    expect(tracker.disposeResource(resA)).toBe(true);
    expect(resA.dispose).toHaveBeenCalledTimes(1);
    expect(tracker.getStats().totalDisposed).toBe(1);

    // Subsequent disposeTrackedOrDirect on an already-disposed tracked resource must be a no-op
    expect(tracker.disposeTrackedOrDirect(resA)).toBe(false);
    expect(resA.dispose).toHaveBeenCalledTimes(1);
    expect(tracker.getStats().totalDisposed).toBe(1);

    // Full tracker.dispose() must also record resB as disposed so later disposeTrackedOrDirect is a no-op
    tracker.dispose();
    expect(resB.dispose).toHaveBeenCalledTimes(1);
    expect(tracker.getStats().totalDisposed).toBe(2);
    expect(tracker.disposeTrackedOrDirect(resB)).toBe(false);
    expect(resB.dispose).toHaveBeenCalledTimes(1);
    expect(tracker.getStats().totalDisposed).toBe(2);

    // Untracked direct disposal remains idempotent
    expect(tracker.disposeTrackedOrDirect(directRes)).toBe(true);
    expect(tracker.disposeTrackedOrDirect(directRes)).toBe(false);
    expect(directRes.dispose).toHaveBeenCalledTimes(1);
    expect(tracker.getStats().totalDisposed).toBe(3);
  });

  it('P2-3: disposes venue overlay InstancedMeshes and postprocessing contactShadowRig.mesh', () => {
    const lifecycle = createLifecycleTracker();
    const venue = createVenue({ textures: {}, lifecycle });
    const instancedDisposeSpies: Array<ReturnType<typeof vi.spyOn>> = [];
    venue.root.traverse((obj: any) => {
      if (obj.isInstancedMesh) {
        instancedDisposeSpies.push(vi.spyOn(obj, 'dispose'));
      }
    });
    expect(instancedDisposeSpies.length).toBe(4);
    venue.dispose();
    for (const spy of instancedDisposeSpies) {
      expect(spy).toHaveBeenCalledTimes(1);
    }

    const { renderer } = createMockWebGPURenderer();
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(36, 16 / 9, 0.1, 100);
    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'performance',
      lifecycle,
    });
    const shadowMesh = scene.getObjectByName('fs01-tire-contact-shadows') as THREE.InstancedMesh | undefined;
    expect(shadowMesh).toBeDefined();
    const shadowDisposeSpy = vi.spyOn(shadowMesh!, 'dispose');
    pp.dispose();
    expect(shadowDisposeSpy).toHaveBeenCalledTimes(1);
    expect(lifecycle.getStats().leakCount).toBe(0);
  });

  it('P2-7: supports DYNAMIC_ZONE_ID and nodeMatrices fallback in normalNodeForNode/tangentNodeForNode and guards degenerate tangents across all zones', () => {
    const uniforms = createDeformUniforms(DEFAULT_RIG_CONFIG.spec);
    const hooks = createDeformHooks(uniforms);

    const dynamicNode: ManifestNode = {
      name: 'merged-dynamic-shell',
      nodeName: 'merged-dynamic-shell',
      parentNode: 'bodywork',
      primitiveRole: 'closedShell',
      coordinateSpace: 'merged-reference',
      deformationMode: 'dynamic-zone-attribute',
      zone: 'dynamic',
      zoneId: DYNAMIC_ZONE_ID,
      localPivot: [0, 0, 0],
      vertexCount: 10,
      triangleCount: 4,
      uvQuantization: { scale: [1, 1], offset: [0, 0] },
    };

    expect(() => hooks.positionNodeForNode(dynamicNode.name, dynamicNode, null)).not.toThrow();
    const dynNormal = hooks.normalNodeForNode(dynamicNode.name, dynamicNode, null);
    const dynTangent = hooks.tangentNodeForNode(dynamicNode.name, dynamicNode, null);
    expect(dynNormal).toBeDefined();
    expect(dynTangent).toBeDefined();

    // Standard zone nodeMatrix fallback from registered nodeMatrices
    const staticNode: ManifestNode = {
      ...dynamicNode,
      name: 'floor-venturi',
      nodeName: 'floor-venturi',
      zone: 'bridge',
      zoneId: ZONE.bridge,
    };
    const mat = new THREE.Matrix4().makeTranslation(0.1, 0.2, 0.3);
    hooks.registerNodeMatrix('floor-venturi', mat);
    expect(() => hooks.normalNodeForNode('floor-venturi', staticNode, null)).not.toThrow();
    expect(() => hooks.tangentNodeForNode('floor-venturi', staticNode, null)).not.toThrow();

    // Degenerate tangent (collinear with normal or zero vector) in standard, flap, and stay zones:
    // must produce finite unit-length orthogonal tangents with zero NaNs.
    for (const zone of [ZONE.front, ZONE.bridge, ZONE.frontFlap1, ZONE.rearWingFlap2Local, ZONE.dualAnchorStay]) {
      for (const degenerateT of [
        [0, 1, 0] as const,
        [0, 0, 0] as const,
      ]) {
        const res = deformVertexCPU(zone, [0.2, 0.25, 0.45], DEFAULT_RIG_CONFIG.spec, {
          normal: [0, 1, 0],
          tangent: degenerateT,
          weight: 0.5,
          aeroFlapRad: [0.1, -0.1],
        });
        const [tx, ty, tz] = res.tangent;
        const [nx, ny, nz] = res.normal;
        expect(Number.isFinite(tx) && Number.isFinite(ty) && Number.isFinite(tz)).toBe(true);
        expect(Math.hypot(tx, ty, tz)).toBeCloseTo(1, 5);
        expect(Math.abs(tx * nx + ty * ny + tz * nz)).toBeLessThan(1e-5);
      }
    }
  });

  it('P2-1 & P2-2: skips steady-state full scene traversals, preserves uncapped baseDpr across resize/preset switches, and merges duplicate resize calls', async () => {
    const { assets, disposeEnv } = await loadFakeAssets();
    const mock = createMockWebGPURenderer();
    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;

    const engine = await RendererEngine.create({
      container,
      renderBackend: 'auto',
      qualityPreset: 'performance',
      devicePixelRatio: 2,
      assets,
      rendererFactory: { create: () => mock.renderer },
      autoAssemble: false,
    });

    try {
      const pp = createPostProcessingPipeline({
        renderer: mock.renderer,
        scene: engine.scene,
        camera: engine.getCamera(),
        preset: 'performance',
        width: 1280,
        height: 720,
        dpr: 2,
        lifecycle: engine.lifecycle,
      });
      const venue = createVenue({ textures: {}, lifecycle: engine.lifecycle, initialVenue: 'rig' });
      const applyVenueSpy = vi.spyOn(venue, 'applyVenue');

      engine.attachModules({ postProcessing: pp, venue });
      engine.applyConfig({
        ...DEFAULT_RIG_CONFIG,
        view: { ...DEFAULT_RIG_CONFIG.view, qualityPreset: 'performance' },
      });

      // P2-2: resize() calls renderer.setSize() exactly once and does NOT pollute postProcessing raw DPR
      mock.setSize.mockClear();
      mock.setPixelRatio.mockClear();
      engine.resize(1600, 900, 2);
      expect(mock.setSize).toHaveBeenCalledTimes(1);
      expect(mock.setSize).toHaveBeenCalledWith(1600, 900, true);
      expect(mock.renderer.getPixelRatio()).toBe(1); // capped to 1.0 under performance

      // Switching from performance -> ultra must restore full DPR 2.0 (proving baseDpr was not polluted to 1.0)
      engine.setQualityPreset('ultra');
      expect(mock.renderer.getPixelRatio()).toBe(2);

      // Warmup frame syncs materials & cached draw calls
      const core = new Float64Array(144);
      const ext = new Float64Array(30);
      core[CORE_FRAME_OFFSETS.body_quat] = 1;
      const cfg = {
        ...DEFAULT_RIG_CONFIG,
        view: { ...DEFAULT_RIG_CONFIG.view, qualityPreset: 'ultra' as const },
      };
      await engine.renderFrame({ frameSeq: 1, simTime: 0.01, core, extension: ext }, 1 / 60, cfg);

      // Steady-state frames: zero scene.traverse() calls and zero redundant venue.applyVenue() calls
      const traverseSpy = vi.spyOn(engine.scene, 'traverse');
      applyVenueSpy.mockClear();
      const s1 = await engine.renderFrame({ frameSeq: 2, simTime: 0.02, core, extension: ext }, 1 / 60, cfg);
      const s2 = await engine.renderFrame({ frameSeq: 3, simTime: 0.03, core, extension: ext }, 1 / 60, cfg);
      expect(traverseSpy).not.toHaveBeenCalled();
      expect(applyVenueSpy).not.toHaveBeenCalled();
      expect(s1.mainSceneDrawCalls).toBe(engine.getVisibleDrawCallCount());
      expect(s2.mainSceneDrawCalls).toBe(engine.getVisibleDrawCallCount());

      // Switching view marks dirty and updates stats accurately
      const nextCfg = {
        ...cfg,
        view: { ...cfg.view, showLoads: false, showTireForces: false, showAeroCoP: false, showCG: false },
      };
      const s3 = await engine.renderFrame({ frameSeq: 4, simTime: 0.04, core, extension: ext }, 1 / 60, nextCfg);
      expect(s3.mainSceneDrawCalls).toBe(engine.getVisibleDrawCallCount());
      expect(s3.mainSceneDrawCalls).toBeLessThan(s2.mainSceneDrawCalls);

      // Zero-alloc computeWheelContactShadow scratch reuse
      const scratch = { opacity: -1, scaleX: 0, scaleZ: 0, liftM: 0 };
      const out = computeWheelContactShadow(2000, 0.36, 0, 0.36, 0.35, scratch);
      expect(out).toBe(scratch);
      expect(out.opacity).toBeGreaterThan(0);
    } finally {
      engine.dispose();
      disposeEnv();
    }
  });

  it('P2-2: coordinates captureFrameCanvas() and renderFrame() concurrently with setRenderBackend() without canvas-unavailable error', async () => {
    const { assets, disposeEnv } = await loadFakeAssets();
    const origDocument = (globalThis as any).document;
    const drawImageSpy = vi.fn();
    (globalThis as any).document = {
      createElement: (tag: string) => {
        if (tag === 'canvas') {
          return {
            width: 0,
            height: 0,
            getContext: () => ({ drawImage: drawImageSpy }),
          };
        }
        return {};
      },
    };

    const origNavGpu = (globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
    const hadNav = typeof globalThis.navigator !== 'undefined';
    if (hadNav) {
      Object.defineProperty(globalThis.navigator, 'gpu', { value: {}, configurable: true });
    }

    let createCount = 0;
    const rendererFactory = {
      create(params: Record<string, unknown>) {
        createCount += 1;
        const isWebGL = Boolean(params.forceWebGL);
        const mock = createMockWebGPURenderer();
        mock.renderer.isWebGPURenderer = !isWebGL;
        mock.renderer.backend = { isWebGPUBackend: !isWebGL, isWebGLBackend: isWebGL, trackTimestamp: false };
        mock.renderer.init = async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        };
        return mock.renderer;
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'webgpu',
      assets,
      rendererFactory,
      autoAssemble: false,
    });

    try {
      const switchPromise = engine.setRenderBackend('webgl2');
      // Immediately invoke captureFrameCanvas and renderFrame during the async swap window
      const capturePromise = engine.captureFrameCanvas({ width: 320, height: 180 });
      const framePromise = engine.renderFrame(null, 1 / 60, DEFAULT_RIG_CONFIG);

      const [nextBackend, captured, stats] = await Promise.all([
        switchPromise,
        capturePromise,
        framePromise,
      ]);
      expect(createCount).toBe(2);
      expect(nextBackend).toBe('webgl2');
      expect(captured.width).toBe(320);
      expect(captured.height).toBe(180);
      expect(drawImageSpy).toHaveBeenCalledTimes(1);
      expect(stats.backend).toBe('webgl2');
    } finally {
      engine.dispose();
      disposeEnv();
      (globalThis as any).document = origDocument;
      if (hadNav) {
        if (origNavGpu === undefined) {
          delete (globalThis.navigator as { gpu?: unknown }).gpu;
        } else {
          Object.defineProperty(globalThis.navigator, 'gpu', { value: origNavGpu, configurable: true });
        }
      }
    }
  });

  it('P3-3: uses GRAVITY=9.80665 in torsionBar, flags SLIDE(4) tire force saturation in venue, and exposes disposeSharedKtx2Loaders', () => {
    const params = computeBarReferenceParams(
      { dryMass: 798, trackFront: 1.6, trackRear: 1.51 },
      { fuelMass: 0, frontWeightPct: 45.5, cgLateral: 0 },
    );
    const expectedFlLoad = 0.5 * (798 * 9.80665 * 0.455);
    expect(params.cornerRefTorqueNm[0]).toBeCloseTo(expectedFlLoad / TORSION_REF_RATIO_FRONT, 6);

    // Venue tire force saturation must recognize status === 4 (SLIDE) even when usage < 0.85
    const venue = createVenue({ textures: {}, initialVenue: 'rig' });
    venue.applyView({
      ...DEFAULT_RIG_CONFIG.view,
      showTireForces: true,
      showLoads: false,
      showAeroCoP: false,
      showCG: false,
    });
    const core = new Float64Array(144);
    const ext = new Float64Array(30);
    core[CORE_FRAME_OFFSETS.body_quat] = 1;
    // Wheel 0: status=0 (GRIP), usage=0.5; Wheel 1: status=4 (SLIDE), usage=0.5
    core[CORE_FRAME_OFFSETS.normal_load + 0] = 2000;
    core[CORE_FRAME_OFFSETS.normal_load + 1] = 2000;
    core[CORE_FRAME_OFFSETS.tire_fx + 0] = 500;
    core[CORE_FRAME_OFFSETS.tire_fx + 1] = 500;
    core[CORE_FRAME_OFFSETS.tire_usage + 0] = 0.5;
    core[CORE_FRAME_OFFSETS.tire_usage + 1] = 0.5;
    core[CORE_FRAME_OFFSETS.tire_status_code + 0] = 0;
    core[CORE_FRAME_OFFSETS.tire_status_code + 1] = 4;
    venue.applyFrame(core, ext, DEFAULT_RIG_CONFIG.spec);

    let tiresMesh: any = null;
    venue.root.traverse((o: any) => {
      if (o.name === 'venue-tireForces') tiresMesh = o;
    });
    expect(tiresMesh).not.toBeNull();
    const dataAttr = tiresMesh.geometry.getAttribute('iData') as THREE.InstancedBufferAttribute;
    // Normal opacity is 0.88, saturated opacity is 0.94
    expect(dataAttr.array[0 * 4 + 1]).toBeCloseTo(0.88, 5);
    expect(dataAttr.array[1 * 4 + 1]).toBeCloseTo(0.94, 5);
    venue.dispose();

    expect(() => disposeSharedKtx2Loaders()).not.toThrow();
  });
});
