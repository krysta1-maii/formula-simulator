import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three/webgpu';
import {
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEFAULT_GRAPHICS_SETTINGS,
  FRAME_EXTENSION_OFFSETS,
  FRAME_EXTENSION_WORD_COUNT,
  GRAPHICS_SETTINGS_PRESETS,
} from '@fs01/protocol';
import {
  createRendererEngine,
  type LoadedR2Assets,
} from '../src/index';
import { createCameraController } from '../src/camera';
import {
  extractBodyYawRad,
  isFramePoseFinite,
  SOLVER_FLAG_FINITE,
} from '../src/engine';
import {
  TireMarksFx,
  TIRE_STATUS_LOCK,
  reconstructViewSpaceZFromDepth,
  computeSmokeSoftDepthFade,
} from '../src/fx/tireMarks';
import { createLifecycleTracker } from '../src/lifecycle';
import {
  createPostProcessingPipeline,
  getSharedViewportDepthTexture,
} from '../src/postprocessing';
import { REF_DIMS } from '../src/shaders/bodyDeform';
import type {
  CarAssemblyHandle,
  FxControllerHandle,
  PbrMaterialLibrary,
  RendererContextLifecycleEvent,
} from '../src/types';
import { createVenue } from '../src/venue';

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
  const envTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  return {
    manifest: {
      version: 1,
      sourceHash: 'stage2c-test',
      activeNodes: [],
      artifacts: [],
      nodes: [],
      environment: {},
    },
    manifestByNodeName: new Map(),
    manifestByArtifactName: new Map(),
    atlasRegions: new Map(),
    carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
    textures: {} as LoadedR2Assets['textures'],
    studioEnv: {
      header: {},
      width: 2,
      height: 2,
      cubeUvMaxMip: 0,
      cubeUvTexelWidth: 0.5,
      cubeUvTexelHeight: 0.5,
      cubeUvHalfFloatData: new Uint16Array(16),
      sh9Coefficients: new Float32Array(27),
      sh9Vectors: Array.from({ length: 9 }, () => [0.5, 0.5, 0.5] as const),
      texture: envTex,
    },
    dispose() {
      envTex.dispose();
    },
  };
}

function createStatefulRenderStatsMock(opts?: {
  readonly drawCallsPerRender?: number;
  readonly trianglesPerRender?: number;
  readonly shouldEmitDraws?: () => boolean;
}) {
  const drawCallsPerRender = opts?.drawCallsPerRender ?? 1;
  const trianglesPerRender = opts?.trianglesPerRender ?? 12;
  const shouldEmitDraws = opts?.shouldEmitDraws ?? (() => true);
  const renderCounts = { calls: 0, drawCalls: 0, triangles: 0 };
  const reset = vi.fn(() => {
    renderCounts.calls = 0;
    renderCounts.drawCalls = 0;
    renderCounts.triangles = 0;
  });
  const recordRenderPass = (): void => {
    if (!shouldEmitDraws()) {
      return;
    }
    renderCounts.calls += drawCallsPerRender;
    renderCounts.drawCalls += drawCallsPerRender;
    renderCounts.triangles += trianglesPerRender;
  };
  return {
    info: {
      render: renderCounts,
      reset,
    },
    recordRenderPass,
  };
}

function makeMockWebGpuRenderer(opts?: {
  maxTextureDimension2D?: number;
  renderAsyncImpl?: () => Promise<void>;
  drawCallsPerRender?: number;
  trianglesPerRender?: number;
  shouldEmitDraws?: () => boolean;
}) {
  const events: string[] = [];
  let pixelRatio = 1;
  let width = 1280;
  let height = 720;
  const statsMock = createStatefulRenderStatsMock({
    drawCallsPerRender: opts?.drawCallsPerRender ?? 1,
    trianglesPerRender: opts?.trianglesPerRender ?? 12,
    ...(opts?.shouldEmitDraws ? { shouldEmitDraws: opts.shouldEmitDraws } : {}),
  });
  const gpuDevice = {
    limits: { maxTextureDimension2D: opts?.maxTextureDimension2D ?? 8192 },
    destroy: vi.fn(() => {
      events.push('gpuDevice.destroy');
    }),
  };
  const gpuContext = {
    unconfigure: vi.fn(() => {
      events.push('gpuContext.unconfigure');
    }),
  };
  const backend = {
    isWebGPUBackend: true,
    isWebGLBackend: false,
    trackTimestamp: true,
    hasFeature: (f: string) => f === 'timestamp-query',
    device: gpuDevice,
    context: gpuContext,
  };
  let clearColor = new THREE.Color(0x0c131d);
  let clearAlpha = 1;
  let currentRt: any = null;
  let currentMrt: any = null;
  const renderer: any = {
    isWebGPURenderer: true,
    backend,
    samples: 0,
    xr: { enabled: false },
    shadowMap: { enabled: true },
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    domElement: { width: 1280, height: 720, parentNode: null },
    info: statsMock.info,
    init: vi.fn(async () => undefined),
    getClearColor: (out: THREE.Color) => out.copy(clearColor),
    getClearAlpha: () => clearAlpha,
    setClearColor: (c: any, a?: number) => {
      clearColor.set(c);
      if (typeof a === 'number') clearAlpha = a;
    },
    getRenderTarget: () => currentRt,
    setRenderTarget: (rt: any) => {
      currentRt = rt;
    },
    getOutputRenderTarget: () => null,
    getMRT: () => currentMrt,
    setMRT: (m: any) => {
      currentMrt = m;
    },
    setPixelRatio: vi.fn((r: number) => {
      pixelRatio = r;
    }),
    getPixelRatio: vi.fn(() => pixelRatio),
    setSize: vi.fn((w: number, h: number) => {
      width = w;
      height = h;
      renderer.domElement.width = Math.max(1, Math.floor(w * pixelRatio));
      renderer.domElement.height = Math.max(1, Math.floor(h * pixelRatio));
    }),
    getSize: vi.fn((out: THREE.Vector2) => out.set(width, height)),
    render: vi.fn(() => {
      statsMock.recordRenderPass();
    }),
    renderAsync: vi.fn(async () => {
      if (opts?.renderAsyncImpl) {
        await opts.renderAsyncImpl();
      }
      statsMock.recordRenderPass();
    }),
    resolveTimestampsAsync: vi.fn(async () => 0.8),
    dispose: vi.fn(() => {
      events.push('renderer.dispose');
    }),
  };
  return { renderer, backend, gpuDevice, gpuContext, events };
}

function assertAllFinite(arr: ArrayLike<number>): void {
  for (let i = 0; i < arr.length; i += 1) {
    expect(Number.isFinite(arr[i]!)).toBe(true);
  }
}

describe('Stage 2C renderer FX, postprocessing, camera & lifecycle remediation', () => {
  it('G-P1-09: reconstructs projection-independent view-space smoke depth in both perspective and orthographic views without linearDepth()', () => {
    const group = new THREE.Group();
    const tracker = createLifecycleTracker();
    const marks = new TireMarksFx(group, true, tracker);

    const smokeMesh = group.getObjectByName('fx-tire-smoke') as THREE.InstancedMesh | undefined;
    expect(smokeMesh).toBeDefined();
    const smokeMat = smokeMesh!.material as any;
    expect(smokeMat.colorNode).toBeTruthy();

    const visited = new Set<unknown>();
    const nodeTypes = new Set<string>();
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object' || visited.has(node)) return;
      visited.add(node);
      if (typeof node.type === 'string') nodeTypes.add(node.type);
      if (typeof node.constructor?.type === 'string') nodeTypes.add(node.constructor.type);
      for (const value of Object.values(node)) {
        if (value && typeof value === 'object') walk(value);
      }
    };
    walk(smokeMat.colorNode);

    expect(nodeTypes.has('ViewportDepthNode')).toBe(false);
    expect(nodeTypes.has('ViewportDepthTextureNode')).toBe(true);

    const camCtrl = createCameraController({ width: 1280, height: 720, reducedMotion: true });
    camCtrl.setSafeArea({ left: 160, top: 48, width: 960, height: 620 });

    const verifyActiveCamera = (isWebGpu: boolean, fragViewZ: number, sceneViewZ: number) => {
      camCtrl.camera.coordinateSystem = isWebGpu
        ? THREE.WebGPUCoordinateSystem
        : THREE.WebGLCoordinateSystem;
      camCtrl.camera.updateProjectionMatrix();
      const proj = camCtrl.camera.projectionMatrix as THREE.Matrix4;
      const projInv = camCtrl.camera.projectionMatrixInverse as THREE.Matrix4;
      const pe = proj.elements;
      const vx = 0.25;
      const vy = -0.15;
      const vz = sceneViewZ;
      const clipX = pe[0]! * vx + pe[4]! * vy + pe[8]! * vz + pe[12]!;
      const clipY = pe[1]! * vx + pe[5]! * vy + pe[9]! * vz + pe[13]!;
      const clipZ = pe[2]! * vx + pe[6]! * vy + pe[10]! * vz + pe[14]!;
      const clipW = pe[3]! * vx + pe[7]! * vy + pe[11]! * vz + pe[15]!;
      const ndcX = clipX / clipW;
      const ndcY = clipY / clipW;
      const ndcZ = clipZ / clipW;
      const rawDepth = isWebGpu ? ndcZ : ndcZ * 0.5 + 0.5;
      const screenU = ndcX * 0.5 + 0.5;
      const screenV = 1 - (ndcY * 0.5 + 0.5);

      const reconZ = reconstructViewSpaceZFromDepth(screenU, screenV, rawDepth, projInv, isWebGpu);
      expect(reconZ).toBeCloseTo(sceneViewZ, 5);
      const fade = computeSmokeSoftDepthFade(fragViewZ, reconZ);
      expect(fade).toBeGreaterThan(0.8);
      expect(fade).toBeLessThanOrEqual(1);
    };

    camCtrl.driveToAnchor('threeQuarter', { immediate: true });
    expect(camCtrl.projection).toBe('perspective');
    verifyActiveCamera(true, -5.0, -5.28);
    verifyActiveCamera(false, -5.0, -5.28);

    for (const orthoAnchor of ['front', 'rear', 'side', 'top', 'bottom'] as const) {
      camCtrl.driveToAnchor(orthoAnchor, { immediate: true });
      expect(camCtrl.projection).toBe('orthographic');
      verifyActiveCamera(true, -12.0, -12.28);
      verifyActiveCamera(false, -12.0, -12.28);
    }

    expect(computeSmokeSoftDepthFade(-5.0, -5.0)).toBe(0);
    expect(computeSmokeSoftDepthFade(-5.0, -4.8)).toBe(0);
    expect(computeSmokeSoftDepthFade(-5.0, -5.4)).toBe(1);

    camCtrl.dispose();
    marks.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('G-P1-10: refreshes shared viewport depth texture and material cache keys on msaaSamples 0 <-> 4 switches with 0 leaks', () => {
    const scene = new THREE.Scene();
    const smokeGroup = new THREE.Group();
    scene.add(smokeGroup);
    const tracker = createLifecycleTracker();
    const marks = new TireMarksFx(smokeGroup, true, tracker);
    const smokeMesh = smokeGroup.getObjectByName('fx-tire-smoke') as THREE.InstancedMesh;
    const smokeMat = smokeMesh.material as any;
    const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 200);
    const { renderer } = makeMockWebGpuRenderer();

    const sharedDepth = getSharedViewportDepthTexture();
    expect(sharedDepth).toBeTruthy();
    const versionBeforeInit = sharedDepth.version;

    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'balanced',
      width: 1280,
      height: 720,
      dpr: 1,
      lifecycle: tracker,
    });

    expect(pp.getMsaaSamples?.()).toBe(0);
    expect(sharedDepth.version).toBeGreaterThan(versionBeforeInit);
    const keyMsaa0 = smokeMat.customProgramCacheKey();
    expect(keyMsaa0).toContain('mrt1');
    expect(keyMsaa0).not.toContain('msaa4');

    const v0 = sharedDepth.version;
    const matVer0 = smokeMat.version;
    pp.applyGraphicsSettings?.({
      ...DEFAULT_GRAPHICS_SETTINGS,
      antiAliasing: 'msaa_smaa',
    });

    expect(pp.getMsaaSamples?.()).toBe(4);
    expect(sharedDepth.version).toBeGreaterThan(v0);
    expect(smokeMat.version).toBeGreaterThan(matVer0);
    const keyMsaa4 = smokeMat.customProgramCacheKey();
    expect(keyMsaa4).toContain('msaa4');
    expect(keyMsaa4).not.toBe(keyMsaa0);

    const v4 = sharedDepth.version;
    const matVer4 = smokeMat.version;
    pp.applyGraphicsSettings?.({
      ...DEFAULT_GRAPHICS_SETTINGS,
      antiAliasing: 'smaa',
    });

    expect(pp.getMsaaSamples?.()).toBe(0);
    expect(sharedDepth.version).toBeGreaterThan(v4);
    expect(smokeMat.version).toBeGreaterThan(matVer4);
    expect(smokeMat.customProgramCacheKey()).toBe(keyMsaa0);

    const vOffBefore = sharedDepth.version;
    pp.applyGraphicsSettings?.({
      ...DEFAULT_GRAPHICS_SETTINGS,
      antiAliasing: 'msaa_smaa',
    });
    expect(pp.getMsaaSamples?.()).toBe(4);
    expect(sharedDepth.version).toBeGreaterThan(vOffBefore);

    pp.applyGraphicsSettings?.({
      ...DEFAULT_GRAPHICS_SETTINGS,
      antiAliasing: 'off',
    });
    expect(pp.getMsaaSamples?.()).toBe(0);

    pp.dispose();
    marks.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('GA-P2-06: postprocessing defaults align with 2026 F1 REF_DIMS and respect asymmetric (frontAxleX, rearAxleX)', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 200);
    const { renderer } = makeMockWebGpuRenderer();
    const tracker = createLifecycleTracker();

    const pp = createPostProcessingPipeline({
      renderer,
      scene,
      camera,
      preset: 'balanced',
      lifecycle: tracker,
    });

    const core = new Float64Array(CORE_FRAME_WORD_COUNT);
    core[CORE_FRAME_OFFSETS.body_quat] = 1;
    core[CORE_FRAME_OFFSETS.ride_height_mm] = 30;
    core[CORE_FRAME_OFFSETS.ride_height_mm + 1] = 45;
    for (let i = 0; i < 4; i += 1) {
      core[CORE_FRAME_OFFSETS.normal_load + i] = 1800;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3] = i < 2 ? REF_DIMS.xF : REF_DIMS.xR;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 1] = 0;
      core[CORE_FRAME_OFFSETS.contact_road + i * 3 + 2] = i % 2 === 0 ? -0.8 : 0.8;
      core[CORE_FRAME_OFFSETS.wheel_pos + i * 3 + 1] = REF_DIMS.R;
    }

    pp.updateContactShadows(core, { showTires: true });
    const shadowMesh = scene.getObjectByName('fs01-tire-contact-shadows') as THREE.InstancedMesh;
    const mRear = new THREE.Matrix4();
    const mBody = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scaleRear = new THREE.Vector3();
    const scaleBody = new THREE.Vector3();
    shadowMesh.getMatrixAt(2, mRear);
    mRear.decompose(pos, quat, scaleRear);
    expect(scaleRear.z).toBeCloseTo(REF_DIMS.wR * 1.45, 5);
    expect(scaleRear.x).toBeCloseTo(0.58, 5);

    shadowMesh.getMatrixAt(4, mBody);
    mBody.decompose(pos, quat, scaleBody);
    expect(pos.x).toBeCloseTo(0, 5);
    expect(scaleBody.x).toBeLessThan((3.6 + 1.2) * 1.04);

    pp.updateDims?.({
      wheelbase: 3.4,
      frontAxleX: 1.9,
      rearAxleX: -1.5,
      trackFront: REF_DIMS.tf,
      trackRear: REF_DIMS.tr,
      wheelRadius: REF_DIMS.R,
      tireWidthF: REF_DIMS.wF,
      tireWidthR: REF_DIMS.wR,
    });
    pp.updateContactShadows(core, { showTires: true });
    shadowMesh.getMatrixAt(4, mBody);
    mBody.decompose(pos, quat, scaleBody);
    expect(pos.x).toBeCloseTo(0.2, 5);

    pp.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('G-P2-11: rejects NaN/Infinity across engine, venue, postprocessing, tireMarks, and camera lengthSq guards', () => {
    expect(extractBodyYawRad(Number.NaN, 0, 0, 0)).toBe(0);
    expect(extractBodyYawRad(Number.POSITIVE_INFINITY, 0, 0, 0)).toBe(0);
    expect(extractBodyYawRad(1e200, 0, 0, 0)).toBe(0);
    expect(extractBodyYawRad(0, 0, 0, 0)).toBe(0);

    const validCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    validCore[CORE_FRAME_OFFSETS.solver_flags] = SOLVER_FLAG_FINITE;
    validCore[CORE_FRAME_OFFSETS.body_quat] = 1;
    expect(isFramePoseFinite(validCore)).toBe(true);

    const overflowQuatCore = new Float64Array(validCore);
    overflowQuatCore[CORE_FRAME_OFFSETS.body_quat] = 1e200;
    expect(isFramePoseFinite(overflowQuatCore)).toBe(false);

    const nanWheelQuatCore = new Float64Array(validCore);
    nanWheelQuatCore[CORE_FRAME_OFFSETS.wheel_quat + 5] = Number.NaN;
    expect(isFramePoseFinite(nanWheelQuatCore)).toBe(false);

    const infContactCore = new Float64Array(validCore);
    infContactCore[CORE_FRAME_OFFSETS.contact_road + 2] = Number.NEGATIVE_INFINITY;
    expect(isFramePoseFinite(infContactCore)).toBe(false);

    const tracker = createLifecycleTracker();
    const venue = createVenue({ textures: {}, lifecycle: tracker });
    venue.applyView({
      showLoads: true,
      showTireForces: true,
      showCG: true,
      showAeroCoP: true,
    });

    const poisonedCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    poisonedCore[CORE_FRAME_OFFSETS.body_quat] = Number.NaN;
    poisonedCore[CORE_FRAME_OFFSETS.body_quat + 1] = Number.POSITIVE_INFINITY;
    poisonedCore[CORE_FRAME_OFFSETS.normal_load] = Number.POSITIVE_INFINITY;
    poisonedCore[CORE_FRAME_OFFSETS.normal_load + 1] = Number.NaN;
    poisonedCore[CORE_FRAME_OFFSETS.normal_load + 2] = 2000;
    poisonedCore[CORE_FRAME_OFFSETS.tire_fx + 2] = Number.NaN;
    poisonedCore[CORE_FRAME_OFFSETS.tire_fy + 2] = Number.POSITIVE_INFINITY;
    poisonedCore[CORE_FRAME_OFFSETS.wheel_quat + 8] = Number.NaN;
    poisonedCore[CORE_FRAME_OFFSETS.aero_downforce_n] = Number.POSITIVE_INFINITY;

    const poisonedExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    poisonedExt[FRAME_EXTENSION_OFFSETS.cg_world] = Number.NaN;
    poisonedExt[FRAME_EXTENSION_OFFSETS.proj_world + 1] = Number.POSITIVE_INFINITY;
    poisonedExt[FRAME_EXTENSION_OFFSETS.aero_cop_road + 2] = Number.NaN;

    venue.applyFrame(poisonedCore, poisonedExt);

    for (const meshName of [
      'venue-shaker-discs',
      'venue-loads',
      'venue-tireForces',
      'venue-cg',
      'venue-aeroCoP',
    ]) {
      const mesh = venue.root.getObjectByName(meshName) as THREE.InstancedMesh;
      expect(mesh).toBeDefined();
      assertAllFinite(mesh.instanceMatrix.array as Float32Array);
    }

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, 16 / 9, 0.05, 200);
    const { renderer } = makeMockWebGpuRenderer();
    const pp = createPostProcessingPipeline({ renderer, scene, camera, lifecycle: tracker });
    poisonedCore[CORE_FRAME_OFFSETS.body_pos] = Number.NaN;
    poisonedCore[CORE_FRAME_OFFSETS.wheel_quat] = Number.NaN;
    pp.updateContactShadows(poisonedCore, { showTires: true });
    const shadowMesh = scene.getObjectByName('fs01-tire-contact-shadows') as THREE.InstancedMesh;
    assertAllFinite(shadowMesh.instanceMatrix.array as Float32Array);
    assertAllFinite(shadowMesh.geometry.getAttribute('aShadowAlpha').array as Float32Array);

    const fxGroup = new THREE.Group();
    const marks = new TireMarksFx(fxGroup, true, tracker);
    marks.update({
      frameSeq: 1,
      dtS: 1 / 60,
      tireWidthF: REF_DIMS.wF,
      tireWidthR: REF_DIMS.wR,
      bodyQuatWxyz: [Number.NaN, 0, 0, 0],
      wheelQuatWxyz: [
        [Number.NaN, 0, 0, 0],
        [1, 0, 0, 0],
        [1, 0, 0, 0],
        [1, 0, 0, 0],
      ],
      velRoad: [Number.NaN, 0, 0],
      wheelOmega: [Number.POSITIVE_INFINITY, 10, 0, 0],
      contactRoad: [
        [1.7, 0, -0.8],
        [1.7, 0, 0.8],
        [-1.7, 0, -0.755],
        [-1.7, 0, 0.755],
      ],
      tireUsage: [1, 1, 0, 0],
      tireStatusCode: [TIRE_STATUS_LOCK, TIRE_STATUS_LOCK, 0, 0],
    });
    const smokeMesh = fxGroup.getObjectByName('fx-tire-smoke') as THREE.InstancedMesh;
    assertAllFinite(smokeMesh.instanceMatrix.array as Float32Array);

    const cam = createCameraController({ width: 1280, height: 720, reducedMotion: false });
    cam.camera.projectionMatrixInverse.elements.fill(Number.NaN);
    cam.zoomAt(640, 360, 0.8);
    const snap = cam.getSnapshot();
    assertAllFinite(snap.goal.target);
    expect(Number.isFinite(snap.goal.zoom)).toBe(true);

    cam.dispose();
    marks.dispose();
    pp.dispose();
    venue.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('G-P2-12: engine.dispose() awaits inFlightRender completion before tearing down GPU modules and renderer', async () => {
    const renderDeferred = createDeferred<void>();
    const { renderer, events } = makeMockWebGpuRenderer({
      renderAsyncImpl: async () => {
        events.push('renderAsync.start');
        await renderDeferred.promise;
        events.push('renderAsync.done');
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
      rendererFactory: { create: () => renderer },
    });

    const pp = createPostProcessingPipeline({
      renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'performance',
      lifecycle: engine.lifecycle,
    });
    const origPpDispose = pp.dispose.bind(pp);
    const ppDisposeSpy = vi.fn(() => {
      events.push('postProcessing.dispose');
      origPpDispose();
    });
    pp.dispose = ppDisposeSpy;

    const fxMock: FxControllerHandle = {
      root: new THREE.Group(),
      getBrakeGlowHook: () => null,
      applyView: () => {},
      update: () => {},
      reset: () => {},
      getActivePassCount: () => 0,
      getActiveDrawCalls: () => 0,
      getStats: () => ({
        activePassCount: 0,
        activeDrawCalls: 0,
        brakeGlowIntensities: [0, 0, 0, 0],
        activeSparks: 0,
        activeTireMarks: 0,
        activeSmokePuffs: 0,
        activeStreamlines: 0,
      }),
      dispose: vi.fn(() => {
        events.push('fx.dispose');
      }),
    };

    const materialsMock = {
      dispose: vi.fn(() => {
        events.push('materials.dispose');
      }),
      setBrakeGlowHook: () => {},
    } as unknown as PbrMaterialLibrary;

    engine.attachModules({
      postProcessing: pp,
      fx: fxMock,
      materials: materialsMock,
    });

    const framePromise = engine.renderFrame(null, 1 / 60);
    await Promise.resolve();
    expect(events).toEqual(['renderAsync.start']);

    engine.dispose();
    expect(fxMock.dispose).not.toHaveBeenCalled();
    expect(ppDisposeSpy).not.toHaveBeenCalled();
    expect(materialsMock.dispose).not.toHaveBeenCalled();
    expect(renderer.dispose).not.toHaveBeenCalled();
    expect(engine.lifecycle.getStats().leakCount).toBeGreaterThan(0);

    renderDeferred.resolve();
    await framePromise;
    await engine.getPendingDisposePromise();

    expect(fxMock.dispose).toHaveBeenCalledTimes(1);
    expect(ppDisposeSpy).toHaveBeenCalledTimes(1);
    expect(materialsMock.dispose).toHaveBeenCalledTimes(1);
    expect(renderer.dispose).toHaveBeenCalledTimes(1);
    expect(engine.lifecycle.getStats().leakCount).toBe(0);

    const renderDoneIdx = events.indexOf('renderAsync.done');
    expect(renderDoneIdx).toBeGreaterThan(0);
    expect(events.indexOf('fx.dispose')).toBeGreaterThan(renderDoneIdx);
    expect(events.indexOf('postProcessing.dispose')).toBeGreaterThan(renderDoneIdx);
    expect(events.indexOf('materials.dispose')).toBeGreaterThan(renderDoneIdx);
    expect(events.indexOf('renderer.dispose')).toBeGreaterThan(events.indexOf('postProcessing.dispose'));

    assets.dispose();
  });

  it('G-P2-13: emits pose snapshot in setMechanicsAnchors and disables damping inertia under prefers-reduced-motion', () => {
    const events: Array<{ reason: string; rev: number }> = [];
    const cam = createCameraController({
      width: 1280,
      height: 720,
      reducedMotion: true,
      onPoseChange: (snap, reason) => events.push({ reason, rev: snap.poseRevision }),
    });

    const revBefore = cam.getPoseRevision();
    cam.setMechanicsAnchors({ frontAxleX: 1.92, rearAxleX: -1.58 });
    expect(cam.getPoseRevision()).toBe(revBefore + 1);
    expect(events.length).toBe(1);
    expect(events[0]!.reason).toBe('anchor');

    events.length = 0;
    cam.setMechanicsAnchors({ frontAxleX: 1.92, rearAxleX: -1.58 });
    expect(events.length).toBe(0);

    cam.setDragging(true);
    cam.orbitBy(0.35, -0.18);
    const afterOrbit = cam.getSnapshot();
    expect(afterOrbit.current.theta).toBeCloseTo(afterOrbit.goal.theta, 10);
    expect(afterOrbit.current.phi).toBeCloseTo(afterOrbit.goal.phi, 10);

    cam.panBy(60, -40);
    const afterPan = cam.getSnapshot();
    expect(afterPan.current.target[0]).toBeCloseTo(afterPan.goal.target[0], 10);
    expect(afterPan.current.target[1]).toBeCloseTo(afterPan.goal.target[1], 10);
    expect(afterPan.current.target[2]).toBeCloseTo(afterPan.goal.target[2], 10);

    cam.zoomBy(0.75);
    const afterZoom = cam.getSnapshot();
    expect(afterZoom.current.zoom).toBeCloseTo(afterZoom.goal.zoom, 10);

    cam.zoomAt(800, 260, 0.85);
    const afterZoomAt = cam.getSnapshot();
    expect(afterZoomAt.current.zoom).toBeCloseTo(afterZoomAt.goal.zoom, 10);
    expect(afterZoomAt.current.target[0]).toBeCloseTo(afterZoomAt.goal.target[0], 10);
    expect(afterZoomAt.current.target[1]).toBeCloseTo(afterZoomAt.goal.target[1], 10);
    expect(afterZoomAt.current.target[2]).toBeCloseTo(afterZoomAt.goal.target[2], 10);

    cam.setDragging(false);
    expect(cam.isSettled()).toBe(true);
    const settledSnap = cam.getSnapshot();
    cam.update(1 / 60);
    expect(cam.getSnapshot().current).toEqual(settledSnap.current);
    cam.dispose();

    const origWindow = (globalThis as any).window;
    const mediaListeners: Array<(ev: { matches: boolean }) => void> = [];
    const removeListenerSpy = vi.fn();
    (globalThis as any).window = {
      matchMedia: vi.fn(() => ({
        matches: true,
        addEventListener: (_type: string, fn: (ev: { matches: boolean }) => void) => {
          mediaListeners.push(fn);
        },
        removeEventListener: removeListenerSpy,
      })),
    };
    try {
      const autoCam = createCameraController({ width: 1280, height: 720 });
      autoCam.orbitBy(0.22, 0.1);
      const snap = autoCam.getSnapshot();
      expect(snap.current.theta).toBeCloseTo(snap.goal.theta, 10);
      expect(snap.current.phi).toBeCloseTo(snap.goal.phi, 10);
      expect(autoCam.isSettled()).toBe(true);

      for (const fn of mediaListeners) fn({ matches: false });
      autoCam.orbitBy(0.22, 0.1);
      expect(autoCam.isSettled()).toBe(false);

      autoCam.dispose();
      expect(removeListenerSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as any).window;
      } else {
        (globalThis as any).window = origWindow;
      }
    }
  });

  it('G-P2-14: setQualityPreset() fully synchronizes graphicsSettings, shadow resolution, and geometry tier', async () => {
    const { renderer } = makeMockWebGpuRenderer({ maxTextureDimension2D: 8192 });
    const assets = makeMinimalAssets();
    const engine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'balanced',
      width: 1280,
      height: 720,
      devicePixelRatio: 2,
      rendererFactory: { create: () => renderer },
    });

    let activeTier: 'standard' | 'highPoly' = 'standard';
    const setGeometryTierSpy = vi.fn((tier: 'standard' | 'highPoly') => {
      activeTier = tier;
    });
    const carMock = {
      root: new THREE.Group(),
      bodyPivot: new THREE.Group(),
      setGeometryTier: setGeometryTierSpy,
      getGeometryTier: () => activeTier,
      getMechanicsPoints: () => ({
        steeringPoint: [1.58, 0.34, 0] as const,
        diffPoint: [-1.64, 0.28, 0] as const,
        arbFront: [1.515, 0.4, 0] as const,
        arbRear: [-1.275, 0.27, 0] as const,
        frontAxleX: 1.7,
        rearAxleX: -1.7,
      }),
      dispose: vi.fn(),
    } as unknown as CarAssemblyHandle;

    const pp = createPostProcessingPipeline({
      renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'balanced',
      width: 1280,
      height: 720,
      dpr: 2,
      lifecycle: engine.lifecycle,
    });
    engine.attachModules({ car: carMock, postProcessing: pp });

    engine.applyGraphicsSettings(GRAPHICS_SETTINGS_PRESETS.extreme);
    expect(engine.getGraphicsSettings().shadowResolution).toBe(8192);
    expect(engine.getGraphicsTelemetry().shadowResolution).toBe(8192);
    expect(engine.getGraphicsTelemetry().geometryTier).toBe('highPoly');

    engine.setQualityPreset('performance');
    expect(engine.isGraphicsOverrideActive()).toBe(false);
    expect(engine.getGraphicsSettings()).toEqual(GRAPHICS_SETTINGS_PRESETS.performance);
    expect(engine.getDisplayPreferences().graphics).toEqual(GRAPHICS_SETTINGS_PRESETS.performance);
    expect(engine.getGraphicsTelemetry().shadowResolution).toBe(1024);
    expect(engine.getGraphicsTelemetry().geometryTier).toBe('standard');
    expect(engine.getSceneLights()?.key.shadow.mapSize.x).toBe(1024);
    expect(engine.getSceneLights()?.key.shadow.mapSize.y).toBe(1024);
    expect(setGeometryTierSpy).toHaveBeenLastCalledWith('standard');
    expect(engine.getPostProcessing()?.preset).toBe('performance');

    engine.setQualityPreset('ultra');
    expect(engine.getGraphicsSettings()).toEqual(GRAPHICS_SETTINGS_PRESETS.high);
    expect(engine.getDisplayPreferences().graphics).toEqual(GRAPHICS_SETTINGS_PRESETS.high);
    expect(engine.getGraphicsTelemetry().shadowResolution).toBe(4096);
    expect(engine.getGraphicsTelemetry().geometryTier).toBe('highPoly');
    expect(engine.getSceneLights()?.key.shadow.mapSize.x).toBe(4096);
    expect(engine.getSceneLights()?.key.shadow.mapSize.y).toBe(4096);
    expect(setGeometryTierSpy).toHaveBeenLastCalledWith('highPoly');
    expect(engine.getPostProcessing()?.preset).toBe('ultra');

    engine.setQualityPreset('balanced');
    expect(engine.getGraphicsSettings()).toEqual(GRAPHICS_SETTINGS_PRESETS.balanced);
    expect(engine.getGraphicsTelemetry().shadowResolution).toBe(2048);
    expect(engine.getGraphicsTelemetry().geometryTier).toBe('standard');
    expect(engine.getSceneLights()?.key.shadow.mapSize.x).toBe(2048);
    expect(engine.getSceneLights()?.key.shadow.mapSize.y).toBe(2048);
    expect(setGeometryTierSpy).toHaveBeenLastCalledWith('standard');
    expect(engine.getPostProcessing()?.preset).toBe('balanced');

    engine.dispose();
    assets.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('PR1-01: WebGPU precompileAsync waits for SMAA image decode, runs full-pipeline async compilation with 0 sync createRenderPipeline and drawCalls > 1 on first frame, and short-circuits on WebGL2', async () => {
    const savedGlobals: Record<
      string,
      { existed: boolean; descriptor: PropertyDescriptor | undefined; value: unknown }
    > = {};
    const patchGlobal = (key: string, value: unknown): void => {
      const existed = Object.prototype.hasOwnProperty.call(globalThis, key);
      const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
      savedGlobals[key] = { existed, descriptor, value: (globalThis as Record<string, unknown>)[key] };
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    };

    const navExisted = typeof globalThis.navigator !== 'undefined';
    const savedNavGpuDesc = navExisted
      ? Object.getOwnPropertyDescriptor(globalThis.navigator, 'gpu')
      : undefined;

    const pendingImageControllers: Array<{
      readonly img: any;
      readonly triggerLoad: () => void;
    }> = [];

    class DeferredTestImage {
      complete = false;
      naturalWidth = 0;
      naturalHeight = 0;
      width = 0;
      height = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = '';
      private readonly listeners = new Map<string, Set<() => void>>();

      addEventListener(type: string, fn: () => void): void {
        let set = this.listeners.get(type);
        if (!set) {
          set = new Set();
          this.listeners.set(type, set);
        }
        set.add(fn);
      }

      removeEventListener(type: string, fn: () => void): void {
        this.listeners.get(type)?.delete(fn);
      }

      decode(): Promise<void> {
        return Promise.resolve();
      }

      set src(v: string) {
        this._src = v;
        pendingImageControllers.push({
          img: this,
          triggerLoad: () => {
            this.complete = true;
            this.naturalWidth = 160;
            this.naturalHeight = 560;
            this.width = 160;
            this.height = 560;
            this.onload?.();
            for (const fn of [...(this.listeners.get('load') ?? [])]) {
              fn();
            }
          },
        });
      }

      get src(): string {
        return this._src;
      }
    }

    patchGlobal('self', globalThis);
    patchGlobal('requestAnimationFrame', () => 1);
    patchGlobal('cancelAnimationFrame', () => {});
    patchGlobal('HTMLVideoElement', class {});
    patchGlobal('VideoFrame', class {});
    patchGlobal('HTMLCanvasElement', class {});
    patchGlobal('OffscreenCanvas', class {});
    patchGlobal('ImageBitmap', class {});
    patchGlobal('Image', DeferredTestImage);
    patchGlobal('GPUTextureUsage', {
      COPY_SRC: 1,
      COPY_DST: 2,
      TEXTURE_BINDING: 4,
      STORAGE_BINDING: 8,
      RENDER_ATTACHMENT: 16,
    });
    patchGlobal('GPUBufferUsage', {
      MAP_READ: 1,
      MAP_WRITE: 2,
      COPY_SRC: 4,
      COPY_DST: 8,
      INDEX: 16,
      VERTEX: 32,
      UNIFORM: 64,
      STORAGE: 128,
      INDIRECT: 256,
      QUERY_RESOLVE: 512,
    });
    patchGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 });
    patchGlobal('GPUColorWrite', { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 });
    patchGlobal('GPUMapMode', { READ: 1, WRITE: 2 });
    if (navExisted) {
      Object.defineProperty(globalThis.navigator, 'gpu', {
        value: { getPreferredCanvasFormat: () => 'bgra8unorm' },
        configurable: true,
      });
    } else {
      patchGlobal('navigator', { gpu: { getPreferredCanvasFormat: () => 'bgra8unorm' } });
    }

    const gpuCounters = {
      syncPipelines: 0,
      asyncPipelines: 0,
      syncLabels: [] as string[],
      draws: 0,
      swapchain: 0,
    };

    const makePassEncoder = () => ({
      setViewport() {},
      setScissorRect() {},
      setBlendConstant() {},
      setStencilReference() {},
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      draw() {
        gpuCounters.draws += 1;
      },
      drawIndexed() {
        gpuCounters.draws += 1;
      },
      executeBundles() {},
      end() {},
    });

    const fakeDevice: any = {
      features: new Set<string>(),
      limits: {
        maxTextureDimension2D: 8192,
        maxColorAttachments: 8,
        maxBindGroups: 4,
        maxUniformBufferBindingSize: 65536,
        maxStorageBufferBindingSize: 134217728,
        maxTextureArrayLayers: 256,
        maxSampledTexturesPerShaderStage: 16,
      },
      lost: new Promise(() => {}),
      queue: {
        submit() {},
        writeBuffer() {},
        writeTexture() {},
        copyExternalImageToTexture() {},
        onSubmittedWorkDone: vi.fn(async () => undefined),
      },
      createShaderModule: (d: unknown) => ({ d }),
      createBindGroupLayout: (d: unknown) => ({ d }),
      createBindGroup: (d: unknown) => ({ d }),
      createPipelineLayout: (d: unknown) => ({ d }),
      createSampler: (d: unknown) => ({ d }),
      createBuffer: (d: { size: number; usage: number }) => ({
        size: d.size,
        usage: d.usage,
        getMappedRange: () => new ArrayBuffer(d.size),
        unmap() {},
        destroy() {},
      }),
      createTexture: (d: Record<string, unknown>) => ({
        ...d,
        createView: () => ({}),
        destroy() {},
      }),
      createRenderPipeline: (d: { label?: string }) => {
        gpuCounters.syncPipelines += 1;
        gpuCounters.syncLabels.push(d.label ?? 'unknown');
        return { label: d.label };
      },
      createRenderPipelineAsync: async (d: { label?: string }) => {
        gpuCounters.asyncPipelines += 1;
        return { label: d.label };
      },
      createComputePipeline: (d: unknown) => ({ d }),
      createComputePipelineAsync: async (d: unknown) => ({ d }),
      createCommandEncoder: () => ({
        beginRenderPass: () => makePassEncoder(),
        beginComputePass: () => ({
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          end() {},
        }),
        copyTextureToTexture() {},
        copyBufferToBuffer() {},
        finish: () => ({}),
      }),
      destroy: vi.fn(),
    };

    const fakeCanvas: any = {
      width: 640,
      height: 360,
      style: {},
      parentNode: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      getContext: () => fakeContext,
    };
    const fakeContext: any = {
      canvas: fakeCanvas,
      configure: vi.fn(),
      unconfigure: vi.fn(),
      getCurrentTexture: () => {
        gpuCounters.swapchain += 1;
        return { createView: () => ({}), destroy() {} };
      },
    };

    const assets = makeMinimalAssets();
    let engine: Awaited<ReturnType<typeof createRendererEngine>> | null = null;
    try {
      const realRenderer = new THREE.WebGPURenderer({
        canvas: fakeCanvas,
        context: fakeContext,
        device: fakeDevice,
        antialias: false,
      } as any);
      (realRenderer as any).toneMapping = THREE.ACESFilmicToneMapping;
      (realRenderer as any).outputColorSpace = THREE.SRGBColorSpace;
      const origXrEnabled = Boolean((realRenderer as any).xr?.enabled);

      engine = await createRendererEngine({
        container: {} as HTMLElement,
        assets,
        autoAssemble: false,
        renderBackend: 'webgpu',
        qualityPreset: 'ultra',
        width: 640,
        height: 360,
        devicePixelRatio: 1,
        rendererFactory: { create: () => realRenderer },
      });

      const testMesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardNodeMaterial({ color: 0xcc2222 }),
      );
      testMesh.castShadow = true;
      testMesh.receiveShadow = true;
      engine.lifecycle.trackGeometry(testMesh.geometry, 'geo:pr1-box');
      engine.lifecycle.trackMaterial(testMesh.material, 'mat:pr1-box');
      engine.roadGroup.add(testMesh);

      const pp = createPostProcessingPipeline({
        renderer: realRenderer,
        scene: engine.scene,
        camera: engine.cameraController.camera,
        preset: 'ultra',
        width: 640,
        height: 360,
        dpr: 1,
        lifecycle: engine.lifecycle,
      });
      engine.attachModules({ postProcessing: pp });
      engine.applyGraphicsSettings(GRAPHICS_SETTINGS_PRESETS.extreme);

      expect(pendingImageControllers.length).toBeGreaterThanOrEqual(2);
      const smaaImages = pendingImageControllers.slice(-2);

      let precompileFinished = false;
      const precompilePromise = engine.precompileAsync().then(() => {
        precompileFinished = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(precompileFinished).toBe(false);
      expect(gpuCounters.asyncPipelines).toBe(0);

      smaaImages[0]!.triggerLoad();
      await Promise.resolve();
      expect(precompileFinished).toBe(false);

      smaaImages[1]!.triggerLoad();
      await precompilePromise;
      expect(precompileFinished).toBe(true);

      expect(gpuCounters.syncPipelines).toBe(0);
      expect(gpuCounters.asyncPipelines).toBeGreaterThan(10);
      expect(gpuCounters.draws).toBe(0);
      expect(gpuCounters.swapchain).toBe(0);
      expect((realRenderer as any).toneMapping).toBe(THREE.ACESFilmicToneMapping);
      expect((realRenderer as any).outputColorSpace).toBe(THREE.SRGBColorSpace);
      expect(Boolean((realRenderer as any).xr?.enabled)).toBe(origXrEnabled);

      gpuCounters.syncPipelines = 0;
      gpuCounters.syncLabels.length = 0;
      gpuCounters.asyncPipelines = 0;
      gpuCounters.draws = 0;
      gpuCounters.swapchain = 0;

      const firstFrameStats = await engine.renderFrame(null, 0);
      expect(gpuCounters.syncLabels).toEqual([]);
      expect(gpuCounters.syncPipelines).toBe(0);
      expect(gpuCounters.draws).toBeGreaterThan(1);
      expect(firstFrameStats.drawCalls).toBeGreaterThan(1);
      expect(gpuCounters.swapchain).toBe(1);

      gpuCounters.syncPipelines = 0;
      gpuCounters.syncLabels.length = 0;
      gpuCounters.draws = 0;
      gpuCounters.swapchain = 0;
      const syncHotStats = engine.renderPreparedFrameSync(null, { force: true });
      expect(syncHotStats).not.toBeNull();
      expect(gpuCounters.syncLabels).toEqual([]);
      expect(gpuCounters.syncPipelines).toBe(0);
      expect(gpuCounters.draws).toBeGreaterThan(1);
      expect(syncHotStats!.drawCalls).toBeGreaterThan(1);
      expect(gpuCounters.swapchain).toBe(1);

      engine.dispose();
      await engine.getPendingDisposePromise();
      expect(engine.lifecycle.getStats().leakCount).toBe(0);
      engine = null;

      pendingImageControllers.length = 0;
      const webglCompileAsyncSpy = vi.fn(async () => {
        throw new Error('WebGLBackend.compileAsync must not be called');
      });
      const webglStatsMock = createStatefulRenderStatsMock({
        drawCallsPerRender: 4,
        trianglesPerRender: 24,
      });
      const webglRenderer: any = {
        isWebGPURenderer: true,
        backend: { isWebGPUBackend: false, isWebGLBackend: true },
        xr: { enabled: false },
        shadowMap: { enabled: true },
        toneMapping: THREE.ACESFilmicToneMapping,
        outputColorSpace: THREE.SRGBColorSpace,
        domElement: { width: 640, height: 360, parentNode: null },
        info: webglStatsMock.info,
        init: vi.fn(async () => undefined),
        compileAsync: webglCompileAsyncSpy,
        setPixelRatio: vi.fn(),
        setSize: vi.fn(),
        getSize: vi.fn((out: THREE.Vector2) => out.set(640, 360)),
        render: vi.fn(() => {
          webglStatsMock.recordRenderPass();
        }),
        renderAsync: vi.fn(async () => {
          webglStatsMock.recordRenderPass();
        }),
        dispose: vi.fn(),
      };

      const webglEngine = await createRendererEngine({
        container: {} as HTMLElement,
        assets,
        autoAssemble: false,
        renderBackend: 'webgl2',
        qualityPreset: 'balanced',
        width: 640,
        height: 360,
        rendererFactory: { create: () => webglRenderer },
      });
      const webglPp = createPostProcessingPipeline({
        renderer: webglRenderer,
        scene: webglEngine.scene,
        camera: webglEngine.cameraController.camera,
        preset: 'balanced',
        width: 640,
        height: 360,
        dpr: 1,
        lifecycle: webglEngine.lifecycle,
      });
      webglEngine.attachModules({ postProcessing: webglPp });

      expect(pendingImageControllers.length).toBeGreaterThanOrEqual(2);
      const glSmaaImages = pendingImageControllers.slice(-2);
      let glPrecompileDone = false;
      const glPrecompilePromise = webglEngine.precompileAsync().then(() => {
        glPrecompileDone = true;
      });
      await Promise.resolve();
      expect(glPrecompileDone).toBe(false);
      glSmaaImages[0]!.triggerLoad();
      glSmaaImages[1]!.triggerLoad();
      await glPrecompilePromise;
      expect(glPrecompileDone).toBe(true);
      expect(webglCompileAsyncSpy).not.toHaveBeenCalled();
      expect(webglRenderer.info.render.calls).toBe(0);
      expect(webglRenderer.info.render.drawCalls).toBe(0);

      const glFirstFrame = await webglEngine.renderFrame(null, 0);
      expect(webglRenderer.info.reset).toHaveBeenCalledTimes(1);
      expect(webglRenderer.renderAsync).toHaveBeenCalledTimes(1);
      expect(glFirstFrame.drawCalls).toBe(4);
      expect(glFirstFrame.triangles).toBe(24);
      expect(webglRenderer.info.render.calls).toBe(4);

      const glSyncFrame = webglEngine.renderPreparedFrameSync(null, { force: true });
      expect(glSyncFrame).not.toBeNull();
      expect(webglRenderer.info.reset).toHaveBeenCalledTimes(2);
      expect(webglRenderer.render).toHaveBeenCalledTimes(1);
      expect(glSyncFrame!.drawCalls).toBe(4);
      expect(glSyncFrame!.triangles).toBe(24);

      webglEngine.dispose();
      await webglEngine.getPendingDisposePromise();
      expect(webglEngine.lifecycle.getStats().leakCount).toBe(0);
    } finally {
      if (engine) {
        engine.dispose();
        await engine.getPendingDisposePromise();
      }
      assets.dispose();
      if (navExisted) {
        if (savedNavGpuDesc) {
          Object.defineProperty(globalThis.navigator, 'gpu', savedNavGpuDesc);
        } else {
          delete (globalThis.navigator as unknown as Record<string, unknown>).gpu;
        }
      }
      for (const [key, entry] of Object.entries(savedGlobals)) {
        if (entry.existed && entry.descriptor) {
          Object.defineProperty(globalThis, key, entry.descriptor);
        } else {
          delete (globalThis as Record<string, unknown>)[key];
        }
      }
    }
  });

  it('PR1-02: renderPreparedFrameSync updates pose and submits synchronously on the same call stack, returning null when busy or unavailable', async () => {
    const renderDeferred = createDeferred<void>();
    const { renderer } = makeMockWebGpuRenderer({
      renderAsyncImpl: () => renderDeferred.promise,
      drawCallsPerRender: 7,
      trianglesPerRender: 420,
    });
    renderer._initialized = true;
    renderer.hasInitialized = () => renderer._initialized;
    expect(renderer.info.render.calls).toBe(0);
    expect(renderer.info.render.drawCalls).toBe(0);
    expect(renderer.info.render.triangles).toBe(0);

    const assets = makeMinimalAssets();
    const engine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'performance',
      width: 800,
      height: 450,
      rendererFactory: { create: () => renderer },
    });

    const carApplyFrameSpy = vi.fn();
    const carMock = {
      root: new THREE.Group(),
      bodyPivot: new THREE.Group(),
      applyFrame: carApplyFrameSpy,
      applyView: () => {},
      updateDims: () => {},
      setTrackGeometry: () => {},
      getTrackGeometry: () => engine.getTrackGeometry(),
      getMechanicsPoints: () => ({
        steeringPoint: [1.58, 0.34, 0] as const,
        diffPoint: [-1.64, 0.28, 0] as const,
        arbFront: [1.515, 0.4, 0] as const,
        arbRear: [-1.275, 0.27, 0] as const,
        frontAxleX: 1.7,
        rearAxleX: -1.7,
      }),
      getDrawCallEstimate: () => ({ normal: 7, xray: 7, breakdown: {} }),
      dispose: vi.fn(),
    } as unknown as CarAssemblyHandle;

    const pp = createPostProcessingPipeline({
      renderer,
      scene: engine.scene,
      camera: engine.cameraController.camera,
      preset: 'performance',
      lifecycle: engine.lifecycle,
    });
    engine.attachModules({ car: carMock, postProcessing: pp });

    const core = new Float64Array(CORE_FRAME_WORD_COUNT);
    core[CORE_FRAME_OFFSETS.solver_flags] = SOLVER_FLAG_FINITE;
    core[CORE_FRAME_OFFSETS.body_quat] = 1;
    const ext = new Float64Array(FRAME_EXTENSION_WORD_COUNT);

    renderer.render.mockClear();
    renderer.renderAsync.mockClear();
    renderer.info.reset.mockClear();

    const syncStats = engine.renderPreparedFrameSync(
      { frameSeq: 12, simTime: 0.25, core, extension: ext },
      { force: true },
    );
    expect(syncStats).not.toBeNull();
    expect(syncStats!.frameSeq).toBe(12);
    expect(syncStats!.simTime).toBeCloseTo(0.25, 6);
    expect(syncStats!.drawCalls).toBe(7);
    expect(syncStats!.triangles).toBe(420);
    expect(renderer.info.reset).toHaveBeenCalledTimes(1);
    expect(renderer.info.render.calls).toBe(7);
    expect(carApplyFrameSpy).toHaveBeenCalledTimes(1);
    expect(renderer.render).toHaveBeenCalledTimes(1);
    expect(renderer.renderAsync).not.toHaveBeenCalled();

    renderer._initialized = false;
    expect(engine.renderPreparedFrameSync(null)).toBeNull();
    renderer._initialized = true;

    const inFlight = engine.renderFrame(null, 1 / 60);
    await Promise.resolve();
    expect(renderer.info.reset).toHaveBeenCalledTimes(2);
    expect(renderer.info.render.calls).toBe(0);
    expect(renderer.info.render.drawCalls).toBe(0);
    expect(engine.renderPreparedFrameSync(null)).toBeNull();
    renderDeferred.resolve();
    const inFlightStats = await inFlight;
    expect(inFlightStats.drawCalls).toBe(7);
    expect(inFlightStats.triangles).toBe(420);
    expect(renderer.info.render.calls).toBe(7);

    const afterDrain = engine.renderPreparedFrameSync(null);
    expect(afterDrain).not.toBeNull();
    expect(renderer.info.reset).toHaveBeenCalledTimes(3);
    expect(afterDrain!.drawCalls).toBe(7);
    expect(afterDrain!.triangles).toBe(420);
    expect(renderer.info.render.calls).toBe(7);

    engine.dispose();
    await engine.getPendingDisposePromise();
    expect(engine.renderPreparedFrameSync(null)).toBeNull();
    assets.dispose();
  });

  it('PR1-03: waitForGpuFrameFence completes rAF-free and timer-free on WebGL2 via MessageChannel fenceSync polling and honors WebGPU queue fence', async () => {
    const savedRafDesc = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
    const rafSpy = vi.fn(() => {
      throw new Error('requestAnimationFrame must not be called by waitForGpuFrameFence');
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      value: rafSpy,
      configurable: true,
      writable: true,
    });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const assets = makeMinimalAssets();
    try {
      const domListeners = new Map<string, Set<(ev: any) => void>>();
      const domElement: any = {
        width: 640,
        height: 360,
        parentNode: null,
        addEventListener(type: string, fn: (ev: any) => void) {
          let set = domListeners.get(type);
          if (!set) {
            set = new Set();
            domListeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener(type: string, fn: (ev: any) => void) {
          domListeners.get(type)?.delete(fn);
        },
        dispatch(type: string, ev: any = {}) {
          for (const fn of [...(domListeners.get(type) ?? [])]) fn(ev);
        },
      };

      const syncToken = { id: 'sync-1' };
      let pollMode: 'succeed-after-3' | 'lose-context-on-2' | 'wait-failed' = 'succeed-after-3';
      let pollCalls = 0;
      const gl: any = {
        SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
        SIGNALED: 0x9119,
        ALREADY_SIGNALED: 0x911a,
        TIMEOUT_EXPIRED: 0x911b,
        CONDITION_SATISFIED: 0x911c,
        WAIT_FAILED: 0x911d,
        isContextLost: vi.fn(() => false),
        fenceSync: vi.fn(() => syncToken),
        flush: vi.fn(),
        finish: vi.fn(),
        deleteSync: vi.fn(),
        clientWaitSync: vi.fn(() => {
          pollCalls += 1;
          if (pollMode === 'wait-failed') {
            return gl.WAIT_FAILED;
          }
          if (pollMode === 'lose-context-on-2') {
            if (pollCalls === 2) {
              domElement.dispatch('webglcontextlost', { preventDefault: vi.fn(), statusMessage: 'mid-fence-loss' });
            }
            return gl.TIMEOUT_EXPIRED;
          }
          return pollCalls >= 3 ? gl.CONDITION_SATISFIED : gl.TIMEOUT_EXPIRED;
        }),
      };

      const glStatsMock = createStatefulRenderStatsMock({
        drawCallsPerRender: 5,
        trianglesPerRender: 100,
        shouldEmitDraws: () => !gl.isContextLost(),
      });
      const glRenderer: any = {
        backend: { isWebGPUBackend: false, isWebGLBackend: true, gl },
        domElement,
        shadowMap: { enabled: false },
        info: glStatsMock.info,
        onDeviceLost: vi.fn(),
        init: vi.fn(async () => undefined),
        setPixelRatio: vi.fn(),
        setSize: vi.fn(),
        render: vi.fn(() => {
          glStatsMock.recordRenderPass();
        }),
        dispose: vi.fn(),
      };

      const glEngine = await createRendererEngine({
        container: {} as HTMLElement,
        assets,
        autoAssemble: false,
        renderBackend: 'webgl2',
        width: 640,
        height: 360,
        rendererFactory: { create: () => glRenderer },
      });

      expect(glRenderer.info.render.calls).toBe(0);
      expect(glRenderer.info.render.drawCalls).toBe(0);
      expect(await glEngine.waitForGpuFrameFence()).toBe(false);
      expect(gl.fenceSync).not.toHaveBeenCalled();

      const glFrame1 = await glEngine.renderFrame(null, 0);
      expect(glFrame1.drawCalls).toBe(5);
      expect(glFrame1.triangles).toBe(100);
      expect(glRenderer.info.reset).toHaveBeenCalledTimes(1);
      expect(glRenderer.render).toHaveBeenCalledTimes(1);
      setTimeoutSpy.mockClear();

      const ok = await glEngine.waitForGpuFrameFence();
      expect(ok).toBe(true);
      expect(gl.fenceSync).toHaveBeenCalledWith(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      expect(gl.flush).toHaveBeenCalledTimes(1);
      expect(pollCalls).toBe(3);
      expect(gl.clientWaitSync).toHaveBeenCalledWith(syncToken, 0, 0);
      expect(gl.deleteSync).toHaveBeenCalledWith(syncToken);
      expect(gl.finish).not.toHaveBeenCalled();
      expect(rafSpy).not.toHaveBeenCalled();
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      const glFrame2 = await glEngine.renderFrame(null, 0);
      expect(glFrame2.drawCalls).toBe(5);
      expect(glRenderer.info.reset).toHaveBeenCalledTimes(2);
      expect(glRenderer.render).toHaveBeenCalledTimes(2);
      pollMode = 'wait-failed';
      pollCalls = 0;
      gl.deleteSync.mockClear();
      expect(await glEngine.waitForGpuFrameFence()).toBe(false);
      expect(gl.deleteSync).toHaveBeenCalledWith(syncToken);

      const glFrame3 = await glEngine.renderFrame(null, 0);
      expect(glFrame3.drawCalls).toBe(5);
      expect(glRenderer.info.reset).toHaveBeenCalledTimes(3);
      expect(glRenderer.render).toHaveBeenCalledTimes(3);
      pollMode = 'lose-context-on-2';
      pollCalls = 0;
      gl.deleteSync.mockClear();
      expect(await glEngine.waitForGpuFrameFence()).toBe(false);
      expect(gl.deleteSync).toHaveBeenCalledWith(syncToken);

      glEngine.dispose();
      await glEngine.getPendingDisposePromise();

      const workDoneDeferred = createDeferred<undefined>();
      const { renderer: gpuRenderer, gpuDevice } = makeMockWebGpuRenderer({
        drawCallsPerRender: 4,
        trianglesPerRender: 80,
      });
      (gpuDevice as any).queue = {
        onSubmittedWorkDone: vi.fn(() => workDoneDeferred.promise),
      };

      const gpuEngine = await createRendererEngine({
        container: {} as HTMLElement,
        assets,
        autoAssemble: false,
        renderBackend: 'webgpu',
        width: 640,
        height: 360,
        rendererFactory: { create: () => gpuRenderer },
      });

      expect(gpuRenderer.info.render.calls).toBe(0);
      expect(gpuRenderer.info.render.drawCalls).toBe(0);
      expect(await gpuEngine.waitForGpuFrameFence()).toBe(false);
      const gpuFrame1 = await gpuEngine.renderFrame(null, 0);
      expect(gpuFrame1.drawCalls).toBe(4);
      expect(gpuFrame1.triangles).toBe(80);
      expect(gpuRenderer.info.reset).toHaveBeenCalledTimes(1);
      expect(gpuRenderer.renderAsync).toHaveBeenCalledTimes(1);
      const gpuFencePromise = gpuEngine.waitForGpuFrameFence();
      workDoneDeferred.resolve(undefined);
      expect(await gpuFencePromise).toBe(true);
      expect((gpuDevice as any).queue.onSubmittedWorkDone).toHaveBeenCalledTimes(1);

      const gpuFrame2 = await gpuEngine.renderFrame(null, 0);
      expect(gpuFrame2.drawCalls).toBe(4);
      expect(gpuRenderer.info.reset).toHaveBeenCalledTimes(2);
      expect(gpuRenderer.renderAsync).toHaveBeenCalledTimes(2);
      const failDeferred = createDeferred<undefined>();
      (gpuDevice as any).queue.onSubmittedWorkDone = vi.fn(() => failDeferred.promise);
      const lostFencePromise = gpuEngine.waitForGpuFrameFence();
      gpuEngine.dispose();
      failDeferred.resolve(undefined);
      expect(await lostFencePromise).toBe(false);
      await gpuEngine.getPendingDisposePromise();
    } finally {
      setTimeoutSpy.mockRestore();
      if (savedRafDesc) {
        Object.defineProperty(globalThis, 'requestAnimationFrame', savedRafDesc);
      } else {
        delete (globalThis as Record<string, unknown>).requestAnimationFrame;
      }
      assets.dispose();
    }
  });

  it('PR1-04: deduplicates WebGL2 context-lost across onDeviceLost and webglcontextlost, emits recovery-ready/failed, and removes 50ms rebuild sleep', async () => {
    const savedDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', {
      value: {},
      configurable: true,
      writable: true,
    });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const assets = makeMinimalAssets();
    let failNextInit = false;
    const created: Array<{
      readonly renderer: any;
      readonly dispatch: (type: string, ev?: any) => void;
    }> = [];

    const rendererFactory = {
      create(params: Record<string, unknown>) {
        const isWebGL = Boolean(params.forceWebGL);
        const listeners = new Map<string, Set<(ev: any) => void>>();
        const domElement: any = {
          width: 640,
          height: 360,
          parentNode: null,
          addEventListener(type: string, fn: (ev: any) => void) {
            let set = listeners.get(type);
            if (!set) {
              set = new Set();
              listeners.set(type, set);
            }
            set.add(fn);
          },
          removeEventListener(type: string, fn: (ev: any) => void) {
            listeners.get(type)?.delete(fn);
          },
        };
        const dispatch = (type: string, ev: any = {}): void => {
          for (const fn of [...(listeners.get(type) ?? [])]) {
            fn(ev);
          }
        };
        const statsMock = createStatefulRenderStatsMock({
          drawCallsPerRender: 3,
          trianglesPerRender: 60,
          shouldEmitDraws: () => !renderer._isDeviceLost,
        });
        const renderer: any = {
          domElement,
          _isDeviceLost: false,
          backend: { isWebGPUBackend: !isWebGL, isWebGLBackend: isWebGL },
          shadowMap: { enabled: false },
          info: statsMock.info,
          onDeviceLost: vi.fn(),
          init: vi.fn(async () => {
            if (failNextInit) {
              throw new Error('simulated-recovery-failure');
            }
          }),
          setPixelRatio: vi.fn(),
          setSize: vi.fn(),
          render: vi.fn(() => {
            statsMock.recordRenderPass();
          }),
          dispose: vi.fn(),
        };
        created.push({ renderer, dispatch });
        return renderer;
      },
    };

    try {
      const engine = await createRendererEngine({
        container: {} as HTMLElement,
        assets,
        autoAssemble: false,
        renderBackend: 'webgl2',
        width: 640,
        height: 360,
        rendererFactory,
      });

      const events: RendererContextLifecycleEvent[] = [];
      let stateDuringReady: { lost: boolean; recovering: boolean } | null = null;
      const unsubscribe = engine.onContextLifecycle((event) => {
        events.push(event);
        if (event.kind === 'recovery-ready') {
          const st = engine.getContextRecoveryState();
          stateDuringReady = { lost: st.contextLost, recovering: st.recovering };
        }
      });

      const first = created[0]!;
      expect(first.renderer.info.render.calls).toBe(0);
      expect(first.renderer.info.render.drawCalls).toBe(0);
      first.renderer.onDeviceLost({ api: 'WebGL', message: 'gpu-hang-1', reason: null });
      first.dispatch('webglcontextlost', { preventDefault: vi.fn(), statusMessage: 'gpu-hang-1' });
      expect(events).toEqual([
        { kind: 'context-lost', backend: 'webgl2', reason: 'gpu-hang-1' },
      ]);

      setTimeoutSpy.mockClear();
      first.dispatch('webglcontextrestored');
      const recoveredGlStats = await engine.renderFrame(null, 0);
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(recoveredGlStats.drawCalls).toBe(3);
      expect(recoveredGlStats.triangles).toBe(60);
      expect(created[1]!.renderer.info.reset).toHaveBeenCalledTimes(1);
      expect(created[1]!.renderer.render).toHaveBeenCalledTimes(1);
      expect(events).toEqual([
        { kind: 'context-lost', backend: 'webgl2', reason: 'gpu-hang-1' },
        { kind: 'recovery-ready', backend: 'webgl2', recoveryCount: 1 },
      ]);
      expect(stateDuringReady).toEqual({ lost: false, recovering: false });

      const second = created[1]!;
      second.dispatch('webglcontextlost', { preventDefault: vi.fn(), statusMessage: 'gpu-hang-2' });
      second.renderer.onDeviceLost({ api: 'WebGL', message: 'Unknown reason', reason: null });
      expect(events).toEqual([
        { kind: 'context-lost', backend: 'webgl2', reason: 'gpu-hang-1' },
        { kind: 'recovery-ready', backend: 'webgl2', recoveryCount: 1 },
        { kind: 'context-lost', backend: 'webgl2', reason: 'gpu-hang-2' },
      ]);

      failNextInit = true;
      second.dispatch('webglcontextrestored');
      const failedGlStats = await engine.renderFrame(null, 0);
      expect(failedGlStats.drawCalls).toBe(0);
      expect(events).toEqual([
        { kind: 'context-lost', backend: 'webgl2', reason: 'gpu-hang-1' },
        { kind: 'recovery-ready', backend: 'webgl2', recoveryCount: 1 },
        { kind: 'context-lost', backend: 'webgl2', reason: 'gpu-hang-2' },
        { kind: 'recovery-failed', backend: 'webgl2', reason: 'simulated-recovery-failure' },
      ]);

      failNextInit = false;
      setTimeoutSpy.mockClear();
      await engine.setRenderBackend('webgl2');
      expect(setTimeoutSpy).not.toHaveBeenCalled();

      const third = created[created.length - 1]!;
      unsubscribe();
      third.dispatch('webglcontextlost', { preventDefault: vi.fn(), statusMessage: 'after-unsub' });
      expect(events.length).toBe(4);

      engine.dispose();
      await engine.getPendingDisposePromise();

      const navExisted = typeof globalThis.navigator !== 'undefined';
      const savedNavGpuDesc = navExisted
        ? Object.getOwnPropertyDescriptor(globalThis.navigator, 'gpu')
        : undefined;
      if (navExisted) {
        Object.defineProperty(globalThis.navigator, 'gpu', { value: {}, configurable: true });
      }
      try {
        created.length = 0;
        failNextInit = false;
        const gpuEngine = await createRendererEngine({
          container: {} as HTMLElement,
          assets,
          autoAssemble: false,
          renderBackend: 'webgpu',
          width: 640,
          height: 360,
          rendererFactory,
        });
        const gpuEvents: RendererContextLifecycleEvent[] = [];
        gpuEngine.onContextLifecycle((event) => gpuEvents.push(event));

        created[0]!.renderer.onDeviceLost({
          api: 'WebGPU',
          reason: 'destroyed',
          message: 'intentional teardown',
        });
        expect(gpuEvents).toEqual([]);

        created[0]!.renderer.onDeviceLost({
          api: 'WebGPU',
          reason: 'unknown',
          message: 'tdr-reset',
        });
        const recoveredGpuStats = await gpuEngine.renderFrame(null, 0);
        expect(recoveredGpuStats.drawCalls).toBe(3);
        expect(recoveredGpuStats.triangles).toBe(60);
        expect(created[1]!.renderer.info.reset).toHaveBeenCalledTimes(1);
        expect(created[1]!.renderer.render).toHaveBeenCalledTimes(1);
        expect(gpuEvents).toEqual([
          { kind: 'context-lost', backend: 'webgpu', reason: 'unknown' },
          { kind: 'recovery-ready', backend: 'webgpu', recoveryCount: 1 },
        ]);

        failNextInit = true;
        gpuEngine.getRenderer().onDeviceLost({
          api: 'WebGPU',
          reason: 'unknown',
          message: 'tdr-fatal',
        });
        const failedGpuStats = await gpuEngine.renderFrame(null, 0);
        expect(failedGpuStats.drawCalls).toBe(0);
        expect(gpuEvents).toEqual([
          { kind: 'context-lost', backend: 'webgpu', reason: 'unknown' },
          { kind: 'recovery-ready', backend: 'webgpu', recoveryCount: 1 },
          { kind: 'context-lost', backend: 'webgpu', reason: 'unknown' },
          { kind: 'recovery-failed', backend: 'webgpu', reason: 'simulated-recovery-failure' },
        ]);

        gpuEngine.dispose();
        await gpuEngine.getPendingDisposePromise();
      } finally {
        if (navExisted) {
          if (savedNavGpuDesc) {
            Object.defineProperty(globalThis.navigator, 'gpu', savedNavGpuDesc);
          } else {
            delete (globalThis.navigator as unknown as Record<string, unknown>).gpu;
          }
        }
      }
    } finally {
      setTimeoutSpy.mockRestore();
      if (savedDocDesc) {
        Object.defineProperty(globalThis, 'document', savedDocDesc);
      } else {
        delete (globalThis as Record<string, unknown>).document;
      }
      assets.dispose();
    }
  });

  it('PR1-05: stateful info.reset clears stale drawCalls so no-op render / renderSync fails drawCalls > 0 and waitForGpuFrameFence fail-closed', async () => {
    const assets = makeMinimalAssets();
    let emitGpuDraws = false;
    let emitGlDraws = false;
    const onSubmittedWorkDoneSpy = vi.fn(async () => undefined);
    const { renderer: gpuRenderer, gpuDevice } = makeMockWebGpuRenderer({
      drawCallsPerRender: 6,
      trianglesPerRender: 360,
      shouldEmitDraws: () => emitGpuDraws,
    });
    gpuRenderer._initialized = true;
    gpuRenderer.hasInitialized = () => gpuRenderer._initialized;
    (gpuDevice as any).queue = {
      onSubmittedWorkDone: onSubmittedWorkDoneSpy,
    };

    const syncToken = { id: 'pr1-05-sync' };
    const gl: any = {
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      SIGNALED: 0x9119,
      ALREADY_SIGNALED: 0x911a,
      TIMEOUT_EXPIRED: 0x911b,
      CONDITION_SATISFIED: 0x911c,
      WAIT_FAILED: 0x911d,
      isContextLost: vi.fn(() => false),
      fenceSync: vi.fn(() => syncToken),
      flush: vi.fn(),
      finish: vi.fn(),
      deleteSync: vi.fn(),
      clientWaitSync: vi.fn(() => 0x911a),
    };
    const glStatsMock = createStatefulRenderStatsMock({
      drawCallsPerRender: 5,
      trianglesPerRender: 100,
      shouldEmitDraws: () => emitGlDraws,
    });
    const glRenderer: any = {
      backend: { isWebGPUBackend: false, isWebGLBackend: true, gl },
      domElement: {
        width: 640,
        height: 360,
        parentNode: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      shadowMap: { enabled: false },
      info: glStatsMock.info,
      onDeviceLost: vi.fn(),
      init: vi.fn(async () => undefined),
      setPixelRatio: vi.fn(),
      setSize: vi.fn(),
      render: vi.fn(() => {
        glStatsMock.recordRenderPass();
      }),
      dispose: vi.fn(),
    };

    const gpuEngine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgpu',
      qualityPreset: 'performance',
      width: 640,
      height: 360,
      rendererFactory: { create: () => gpuRenderer },
    });
    const pp = createPostProcessingPipeline({
      renderer: gpuRenderer,
      scene: gpuEngine.scene,
      camera: gpuEngine.cameraController.camera,
      preset: 'performance',
      lifecycle: gpuEngine.lifecycle,
    });
    gpuEngine.attachModules({ postProcessing: pp });

    const glEngine = await createRendererEngine({
      container: {} as HTMLElement,
      assets,
      autoAssemble: false,
      renderBackend: 'webgl2',
      width: 640,
      height: 360,
      rendererFactory: { create: () => glRenderer },
    });

    try {
      gpuRenderer.info.render.calls = 9;
      gpuRenderer.info.render.drawCalls = 9;
      gpuRenderer.info.render.triangles = 540;
      const noopAsyncStats = await gpuEngine.renderFrame(null, 0);
      expect(gpuRenderer.info.reset).toHaveBeenCalledTimes(1);
      expect(gpuRenderer.info.render.calls).toBe(0);
      expect(gpuRenderer.info.render.drawCalls).toBe(0);
      expect(gpuRenderer.info.render.triangles).toBe(0);
      expect(noopAsyncStats.drawCalls).toBe(0);
      expect(noopAsyncStats.triangles).toBe(0);
      onSubmittedWorkDoneSpy.mockClear();
      expect(await gpuEngine.waitForGpuFrameFence()).toBe(false);
      expect(onSubmittedWorkDoneSpy).not.toHaveBeenCalled();

      gpuRenderer.info.render.calls = 9;
      gpuRenderer.info.render.drawCalls = 9;
      gpuRenderer.info.render.triangles = 540;
      const noopSyncStats = gpuEngine.renderPreparedFrameSync(null, { force: true });
      expect(noopSyncStats).not.toBeNull();
      expect(gpuRenderer.info.reset).toHaveBeenCalledTimes(2);
      expect(gpuRenderer.info.render.calls).toBe(0);
      expect(gpuRenderer.info.render.drawCalls).toBe(0);
      expect(gpuRenderer.info.render.triangles).toBe(0);
      expect(noopSyncStats!.drawCalls).toBe(0);
      expect(noopSyncStats!.triangles).toBe(0);
      onSubmittedWorkDoneSpy.mockClear();
      expect(await gpuEngine.waitForGpuFrameFence()).toBe(false);
      expect(onSubmittedWorkDoneSpy).not.toHaveBeenCalled();

      emitGpuDraws = true;
      const drawnAsyncStats = await gpuEngine.renderFrame(null, 0);
      expect(drawnAsyncStats.drawCalls).toBe(6);
      expect(drawnAsyncStats.triangles).toBe(360);
      expect(gpuRenderer.info.render.calls).toBe(6);
      onSubmittedWorkDoneSpy.mockClear();
      expect(await gpuEngine.waitForGpuFrameFence()).toBe(true);
      expect(onSubmittedWorkDoneSpy).toHaveBeenCalledTimes(1);

      const drawnSyncStats = gpuEngine.renderPreparedFrameSync(null, { force: true });
      expect(drawnSyncStats).not.toBeNull();
      expect(drawnSyncStats!.drawCalls).toBe(6);
      expect(drawnSyncStats!.triangles).toBe(360);
      expect(gpuRenderer.info.render.calls).toBe(6);
      onSubmittedWorkDoneSpy.mockClear();
      expect(await gpuEngine.waitForGpuFrameFence()).toBe(true);
      expect(onSubmittedWorkDoneSpy).toHaveBeenCalledTimes(1);

      emitGpuDraws = false;
      const droppedNextFrame = await gpuEngine.renderFrame(null, 0);
      expect(droppedNextFrame.drawCalls).toBe(0);
      expect(droppedNextFrame.triangles).toBe(0);
      expect(gpuRenderer.info.render.calls).toBe(0);
      onSubmittedWorkDoneSpy.mockClear();
      expect(await gpuEngine.waitForGpuFrameFence()).toBe(false);
      expect(onSubmittedWorkDoneSpy).not.toHaveBeenCalled();

      glRenderer.info.render.calls = 5;
      glRenderer.info.render.drawCalls = 5;
      glRenderer.info.render.triangles = 100;
      const noopGlStats = await glEngine.renderFrame(null, 0);
      expect(glRenderer.info.reset).toHaveBeenCalledTimes(1);
      expect(glRenderer.info.render.calls).toBe(0);
      expect(glRenderer.info.render.drawCalls).toBe(0);
      expect(glRenderer.info.render.triangles).toBe(0);
      expect(noopGlStats.drawCalls).toBe(0);
      expect(noopGlStats.triangles).toBe(0);
      expect(await glEngine.waitForGpuFrameFence()).toBe(false);
      expect(gl.fenceSync).not.toHaveBeenCalled();

      emitGlDraws = true;
      const drawnGlStats = await glEngine.renderFrame(null, 0);
      expect(drawnGlStats.drawCalls).toBe(5);
      expect(drawnGlStats.triangles).toBe(100);
      expect(glRenderer.info.render.calls).toBe(5);
      expect(await glEngine.waitForGpuFrameFence()).toBe(true);
      expect(gl.fenceSync).toHaveBeenCalledTimes(1);
    } finally {
      gpuEngine.dispose();
      await gpuEngine.getPendingDisposePromise();
      expect(gpuEngine.lifecycle.getStats().leakCount).toBe(0);
      glEngine.dispose();
      await glEngine.getPendingDisposePromise();
      expect(glEngine.lifecycle.getStats().leakCount).toBe(0);
      assets.dispose();
    }
  });
});
