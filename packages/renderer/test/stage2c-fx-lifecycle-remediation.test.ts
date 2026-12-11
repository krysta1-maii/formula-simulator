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

function makeMockWebGpuRenderer(opts?: {
  maxTextureDimension2D?: number;
  renderAsyncImpl?: () => Promise<void>;
}) {
  const events: string[] = [];
  let pixelRatio = 1;
  let width = 1280;
  let height = 720;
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
    info: { render: { drawCalls: 1, triangles: 12 }, reset: vi.fn() },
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
    render: vi.fn(),
    renderAsync: vi.fn(async () => {
      if (opts?.renderAsyncImpl) {
        await opts.renderAsyncImpl();
      }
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
});
