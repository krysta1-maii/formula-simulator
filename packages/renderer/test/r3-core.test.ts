import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { describe, expect, it, vi } from 'vitest';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CAMERA_BOUNDS,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
  validateDisplayPreferences,
  validatePhysicsInput,
  validateSceneOverlays,
} from '@fs01/protocol';
import {
  assertTrackGeometrySnapshotFields,
} from '../../protocol/src/episode-bundle-constants';
import {
  loadR2Assets,
  RendererEngine,
} from '../src/index';
import {
  EXPECTED_TEXTURE_NAMES,
  applyManifestTextureMetadata,
  createStudioEnvDataTexture,
  decompressGzipBytes,
  normalizeKtx2WorkerConfig,
  parseStudioEnvBinary,
  resolveLocalAssetUrl,
  validateManifestV1,
} from '../src/assets';
import {
  CAMERA_FAR,
  CAMERA_MAX_ZOOM,
  CAMERA_MIN_ZOOM,
  CAMERA_NEAR,
  CAMERA_PHI_MAX,
  CAMERA_PHI_MIN,
  createCameraController,
} from '../src/camera';
import {
  SOLVER_FLAG_FINITE,
  createSceneLights,
  extractBodyYawRad,
  isFramePoseFinite,
  resolveBackendSelection,
} from '../src/engine';
import {
  createStudioEnvironmentHook,
  rec709Luminance,
  sampleStudioEnvCpu,
  verifyStudioEnvLuminance,
} from '../src/environment';
import { createLifecycleTracker } from '../src/lifecycle';
import {
  computeBackgroundSphereScale,
  createPostProcessingPipeline,
  installOrthoBackgroundHook,
} from '../src/postprocessing';
import {
  createDefaultTrackGeometrySnapshot,
  translateTrackGeometrySnapshotForDims,
} from '../src/suspension';
import type { LoadedR2Assets, ManifestV1 } from '../src/types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(TEST_DIR, '../../asset-pipeline/assets');

describe('R3-1 core engine, asset loader, studio-env, camera & lifecycle', () => {
  it('parses real R2 studio-env.bin (FS01ENV1), verifies +Y > -Y luminance & forbids PMREMNode', async () => {
    const gzBytes = await readFile(path.join(ASSETS_DIR, 'studio-env.bin'));
    const rawBytes = await decompressGzipBytes(gzBytes);
    const parsed = parseStudioEnvBinary(rawBytes);

    expect(parsed.width).toBe(1536);
    expect(parsed.height).toBe(2048);
    expect(parsed.cubeUvHalfFloatData.length).toBe(1536 * 2048 * 4);
    expect(parsed.sh9Coefficients.length).toBe(27);
    expect(parsed.sh9Vectors.length).toBe(9);
    expect(parsed.cubeUvMaxMip).toBe(9);
    expect(parsed.cubeUvTexelWidth).toBeCloseTo(1 / 1536, 12);
    expect(parsed.cubeUvTexelHeight).toBeCloseTo(1 / 2048, 12);

    expect(parsed.sh9Vectors[0]![0]).toBeGreaterThan(0);
    expect(parsed.sh9Vectors[0]![1]).toBeGreaterThan(0);
    expect(parsed.sh9Vectors[0]![2]).toBeGreaterThan(0);

    const lumCheck = verifyStudioEnvLuminance(parsed);
    expect(lumCheck.passed).toBe(true);
    expect(lumCheck.plusY).toBeGreaterThan(lumCheck.minusY * 5);

    const plusRgb = sampleStudioEnvCpu(parsed, [0, 1, 0], 0);
    const minusRgb = sampleStudioEnvCpu(parsed, [0, -1, 0], 0);
    expect(plusRgb[0]).toBeGreaterThan(minusRgb[0]);

    const tex = createStudioEnvDataTexture(parsed);
    expect(tex.isPMREMTexture).toBe(true);
    expect(tex.flipY).toBe(false);
    expect(tex.generateMipmaps).toBe(false);
    expect(tex.mapping).toBe(THREE.CubeUVReflectionMapping);
    expect(tex.type).toBe(THREE.HalfFloatType);
    expect(tex.format).toBe(THREE.RGBAFormat);
    expect(tex.colorSpace).toBe(THREE.LinearSRGBColorSpace);
    expect(tex.userData.forbidPMREMNode).toBe(true);

    const hook = createStudioEnvironmentHook({ ...parsed, texture: tex });
    expect(hook.environmentNode).toBeDefined();
    expect(hook.environmentNode.constructor.type).toBe('StudioCubeUVEnvironmentNode');
    expect(hook.verifyLuminanceUpGreaterThanDown().passed).toBe(true);
    expect(hook.sampleStudioEnv([0, 1, 0], 0.2)).toBeDefined();
    expect(hook.sampleStudioIrradiance([0, 1, 0])).toBeDefined();
    hook.dispose();
    tex.dispose();
  });

  it('validates real manifest.v1.json contracts (14 textures, sRGB, wrap, flipY=false, atlasRegions, uvQuantization)', async () => {
    const manifestRaw = await readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as ManifestV1;
    validateManifestV1(manifest);

    const byName = new Map(manifest.artifacts.map((a) => [a.name, a]));
    for (const texName of EXPECTED_TEXTURE_NAMES) {
      const artifact = byName.get(texName);
      expect(artifact).toBeDefined();
      expect(artifact!.flipY).toBe(false);
      expect(artifact!.texelOrigin).toBe('top-left');

      const dummyTex = new THREE.Texture();
      applyManifestTextureMetadata(dummyTex, artifact!);
      expect(dummyTex.flipY).toBe(false);
      expect(dummyTex.colorSpace).toBe(
        artifact!.sRGB ? THREE.SRGBColorSpace : THREE.LinearSRGBColorSpace,
      );
      if (artifact!.sampler?.wrapS === 'repeat') {
        expect(dummyTex.wrapS).toBe(THREE.RepeatWrapping);
      } else {
        expect(dummyTex.wrapS).toBe(THREE.ClampToEdgeWrapping);
      }
      dummyTex.dispose();
    }

    const atlas = byName.get('decalAtlas');
    expect(atlas?.atlas?.regions.length).toBe(7);
    expect(atlas?.atlas?.width).toBe(1024);
    expect(atlas?.atlas?.height).toBe(2048);

    const rearWingDecal = manifest.nodes.find((n) => n.name === 'rear-wing-decal');
    expect(rearWingDecal?.zoneId).toBe(255);
    expect(rearWingDecal?.uvTopDown).toBe(true);

    const stays = manifest.nodes.find((n) => n.name === 'rear-floor-stays');
    expect(stays?.zoneId).toBe(254);
    expect(stays?.dualZone?.mode).toBe('dual-anchor-sweep');

    expect(() => resolveLocalAssetUrl('/assets', 'https://unpkg.com/three')).toThrow();
    expect(() => resolveLocalAssetUrl('/assets', '../secret.json')).toThrow();
    expect(resolveLocalAssetUrl('/assets', 'textures/carbon.ktx2')).toBe('/assets/textures/carbon.ktx2');

    expect(
      normalizeKtx2WorkerConfig({
        astcSupported: true,
        astcHDRSupported: false,
        etc1Supported: true,
        etc2Supported: true,
        dxtSupported: true,
        bptcSupported: true,
        pvrtcSupported: false,
      }),
    ).toEqual({
      astcSupported: false,
      astcHDRSupported: false,
      etc1Supported: false,
      etc2Supported: false,
      dxtSupported: true,
      bptcSupported: true,
      pvrtcSupported: false,
    });
  });

  it('supports all 14 named anchors (6 standard incl. bottom + 8 macro), full-sphere polar range, 3-state alignment, 3-layer pruning, and 0x0 viewport freeze', () => {
    const reasons: string[] = [];
    const cam = createCameraController({
      width: 1280,
      height: 720,
      reducedMotion: false,
      onPoseChange: (_snap, reason) => reasons.push(reason),
    });

    expect(CAMERA_ANCHOR_IDS.length).toBe(14);
    expect(cam.getAnchorAlignment('threeQuarter')).toBe('aligned');
    expect(cam.projection).toBe('perspective');
    expect(cam.camera.near).toBeCloseTo(CAMERA_NEAR, 6);
    expect(cam.camera.far).toBeCloseTo(CAMERA_FAR, 6);

    for (const anchorId of CAMERA_ANCHOR_IDS) {
      cam.driveToAnchor(anchorId, { immediate: true });
      const spec = CAMERA_ANCHOR_SPECS[anchorId];
      expect(cam.projection).toBe(spec.projection);
      expect(cam.camera.isOrthographicCamera).toBe(spec.projection === 'orthographic');
      expect(cam.getAnchorAlignment(anchorId)).toBe('aligned');
    }

    cam.driveToAnchor('bottom', { immediate: true });
    const bottomSnap = cam.getSnapshot();
    expect(bottomSnap.current.projection).toBe('orthographic');
    expect(bottomSnap.current.phi).toBeCloseTo(CAMERA_PHI_MAX, 5);
    expect(bottomSnap.position[1]).toBeLessThan(0);

    cam.driveToAnchor('macroUnderfloorDiffuser', { immediate: true });
    expect(cam.getSnapshot().current.phi).toBeGreaterThan(Math.PI / 2);
    expect(cam.getSnapshot().position[1]).toBeLessThan(0);

    cam.driveToAnchor('threeQuarter', { immediate: true });
    cam.driveToAnchor('side', { immediate: false });
    expect(cam.getAnchorAlignment('side')).toBe('transitioning');
    expect(cam.getAnchorAlignment('threeQuarter')).toBe('idle');
    cam.update(0.3);
    expect(cam.getAnchorAlignment('side')).toBe('transitioning');
    cam.setDragging(true);
    expect(cam.getAnchorAlignment('side')).toBe('idle');
    cam.setDragging(false);

    cam.driveToAnchor('rear', { immediate: false });
    expect(cam.getAnchorAlignment('rear')).toBe('transitioning');
    cam.update(0.9);
    expect(cam.getAnchorAlignment('rear')).toBe('aligned');
    expect(reasons).toContain('settled');

    cam.setProjection('perspective');
    expect(cam.getAnchorAlignment('rear')).toBe('idle');

    cam.orbitBy(4 * Math.PI + 0.5, 10);
    cam.update(2.0);
    const orbitSnap = cam.getSnapshot();
    expect(orbitSnap.current.theta).toBeGreaterThan(-Math.PI);
    expect(orbitSnap.current.theta).toBeLessThanOrEqual(Math.PI);
    expect(orbitSnap.current.phi).toBeCloseTo(CAMERA_PHI_MAX, 5);

    cam.orbitBy(0, -10);
    cam.update(2.0);
    expect(cam.getSnapshot().current.phi).toBeCloseTo(CAMERA_PHI_MIN, 5);

    cam.zoomBy(100);
    cam.update(2.0);
    expect(cam.getSnapshot().current.zoom).toBeCloseTo(CAMERA_MAX_ZOOM, 5);
    cam.zoomBy(0.001);
    cam.update(2.0);
    expect(cam.getSnapshot().current.zoom).toBeCloseTo(CAMERA_MIN_ZOOM, 5);

    cam.panBy(-1e6, 1e6);
    cam.update(2.0);
    const clampedTarget = cam.getSnapshot().current.target;
    expect(clampedTarget[0]).toBeGreaterThanOrEqual(CAMERA_BOUNDS.targetMin[0] - 1e-6);
    expect(clampedTarget[0]).toBeLessThanOrEqual(CAMERA_BOUNDS.targetMax[0] + 1e-6);
    expect(clampedTarget[1]).toBeGreaterThanOrEqual(CAMERA_BOUNDS.targetMin[1] - 1e-6);
    expect(clampedTarget[1]).toBeLessThanOrEqual(CAMERA_BOUNDS.targetMax[1] + 1e-6);
    expect(clampedTarget[2]).toBeGreaterThanOrEqual(CAMERA_BOUNDS.targetMin[2] - 1e-6);
    expect(clampedTarget[2]).toBeLessThanOrEqual(CAMERA_BOUNDS.targetMax[2] + 1e-6);

    cam.driveToAnchor('threeQuarter', { immediate: true });
    const beforeZeroResize = cam.getSnapshot();
    cam.setViewportSize(0, 0);
    cam.setViewportSize(1280, 0);
    cam.setViewportSize(0, 720);
    cam.setSafeArea({ left: 0, top: 0, width: 0, height: 0 });
    expect(cam.getSnapshot()).toEqual(beforeZeroResize);
    expect(cam.getSafeArea()).toEqual({ left: 0, top: 0, width: 1280, height: 720 });

    cam.setMechanicsAnchors({
      frontAxleX: 1.85,
      rearAxleX: -1.85,
    });
    const shiftedFront = cam.resolveAnchorPose('macroFrontOutboard');
    const shiftedRear = cam.resolveAnchorPose('macroRearOutboard');
    expect(shiftedFront.target[0]).toBeCloseTo(CAMERA_ANCHOR_SPECS.macroFrontOutboard.target[0] + 0.15, 5);
    expect(shiftedRear.target[0]).toBeCloseTo(CAMERA_ANCHOR_SPECS.macroRearOutboard.target[0] - 0.15, 5);

    cam.setSafeArea({ left: 100, top: 40, width: 1000, height: 600 });
    expect(reasons.length).toBeGreaterThan(5);

    cam.dispose();
  });

  it('guarantees 20x destroy/rebuild lifecycle leak count === 0 with idempotent dispose()', () => {
    const tracker = createLifecycleTracker();

    for (let iter = 0; iter < 20; iter += 1) {
      const geo = tracker.trackGeometry(new THREE.BoxGeometry(1, 1, 1), `box-${iter}`);
      const mat = tracker.trackMaterial(new THREE.MeshBasicMaterial(), `mat-${iter}`);
      const tex = tracker.trackTexture(new THREE.DataTexture(new Uint8Array(4), 1, 1), `tex-${iter}`);
      const rt = tracker.trackRenderTarget(new THREE.RenderTarget(8, 8), `rt-${iter}`);
      const passDispose = vi.fn();
      tracker.trackGpuPass({ dispose: passDispose }, `pass-${iter}`);

      tracker.trackGeometry(geo);
      tracker.trackMaterial(mat);
      tracker.trackTexture(tex);
      tracker.trackRenderTarget(rt);

      expect(tracker.getStats().totalActive).toBe(5);
      tracker.dispose();
      tracker.dispose();
      expect(passDispose).toHaveBeenCalledTimes(1);
      expect(tracker.getStats().leakCount).toBe(0);
      expect(tracker.getStats().totalActive).toBe(0);
    }

    expect(tracker.getStats().totalCreated).toBe(100);
    expect(tracker.getStats().totalDisposed).toBe(100);
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('resolves backend selection and falls back seamlessly from WebGPU to WebGL2 with preserveDrawingBuffer:false & alpha:false', async () => {
    expect(resolveBackendSelection('auto', true)).toEqual({
      requested: 'auto',
      selected: 'webgpu',
      forceWebGL: false,
      fallbackReason: null,
    });
    expect(resolveBackendSelection('auto', false).selected).toBe('webgl2');
    expect(resolveBackendSelection('auto', false).forceWebGL).toBe(true);
    expect(resolveBackendSelection('webgl2', true).forceWebGL).toBe(true);
    expect(resolveBackendSelection('webgpu', false).selected).toBe('webgl2');

    const gzBytes = await readFile(path.join(ASSETS_DIR, 'studio-env.bin'));
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(
      await readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: () => envTex.dispose(),
    };

    const capturedParams: Record<string, unknown>[] = [];
    const rendererFactory = {
      create(params: Record<string, unknown>) {
        capturedParams.push(params);
        const isForceWebGL = Boolean(params.forceWebGL);
        return {
          domElement: { parentNode: null },
          backend: { isWebGPUBackend: !isForceWebGL, isWebGLBackend: isForceWebGL },
          shadowMap: { enabled: false },
          info: { render: { calls: 12, triangles: 1500 } },
          init: async () => {
            if (!isForceWebGL) {
              throw new Error('No WebGPU adapter');
            }
          },
          setPixelRatio: () => {},
          setSize: () => {},
          render: () => {},
          dispose: () => {},
        };
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'auto',
      assets: fakeAssets,
      rendererFactory,
      autoAssemble: false,
    });

    expect(engine.backend).toBe('webgl2');
    expect(capturedParams.length).toBeGreaterThanOrEqual(1);
    for (const p of capturedParams) {
      expect(p.preserveDrawingBuffer).toBe(false);
      expect(p.alpha).toBe(false);
      expect(p.trackTimestamp).toBe(true);
    }
    expect(engine.scene.environment).toBeNull();
    expect(engine.scene.environmentNode).toBeDefined();

    engine.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('decodes real fs01-2026-car.glb with MeshoptDecoder and tracks GLB tree with 0 leaks', async () => {
    const glbBytes = await readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb'));
    const manifest = JSON.parse(
      await readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ) as ManifestV1;

    await MeshoptDecoder.ready;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const ab = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength);
    const gltf = await loader.parseAsync(ab, ASSETS_DIR);

    const meshNodes = new Set<string>();
    gltf.scene.traverse((obj: any) => {
      if (obj.isMesh && obj.name) {
        meshNodes.add(obj.name);
      }
    });
    expect(meshNodes.size).toBe(manifest.nodes.length);
    expect(meshNodes.has('rear-wing-decal')).toBe(true);
    expect(meshNodes.has('rear-floor-stays')).toBe(true);

    const tracker = createLifecycleTracker();
    tracker.trackObjectTree(gltf.scene, 'glb');
    expect(tracker.getStats().geometries).toBe(manifest.nodes.length);
    tracker.dispose();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('integrates R3-2/R3-3/R3-4 modules in RendererEngine on real GLB+env with <=28 draw calls & 0 leaks', async () => {
    const [gzBytes, glbBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);

    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    await MeshoptDecoder.ready;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const ab = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength);
    const carGltf = await loader.parseAsync(ab, ASSETS_DIR);

    const realAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf,
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: () => {
        envTex.dispose();
        carGltf.scene.traverse((obj: any) => {
          obj.geometry?.dispose?.();
          if (obj.material) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) m?.dispose?.();
          }
        });
      },
    };

    const rendererFactory = {
      create() {
        return {
          isWebGPURenderer: false,
          domElement: { parentNode: null },
          backend: { isWebGPUBackend: false, isWebGLBackend: true },
          shadowMap: { enabled: false },
          info: { render: { calls: 0, triangles: 0 } },
          init: async () => {},
          setPixelRatio: () => {},
          setSize: () => {},
          render: () => {},
          dispose: () => {},
        };
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'webgl2',
      assets: realAssets,
      rendererFactory,
      autoAssemble: true,
    });

    const core = new Float64Array(144);
    const ext = new Float64Array(30);
    core[CORE_INDEX_BODY_QUAT] = 1;
    core[138] = 850;

    const statsNormal = await engine.renderFrame(
      { frameSeq: 1, simTime: 0.01, core, extension: ext },
      0.016,
    );
    expect(statsNormal.backend).toBe('webgl2');
    expect(engine.getVisibleDrawCallCount()).toBeLessThanOrEqual(28);

    engine.setSceneOverlays({ opaqueBody: false });
    await engine.renderFrame(
      { frameSeq: 2, simTime: 0.02, core, extension: ext },
      0.016,
    );
    expect(engine.getVisibleDrawCallCount()).toBeLessThanOrEqual(28);

    const sceneRes = engine.runSceneProbe();
    expect(sceneRes.passed).toBe(true);
    expect(sceneRes.drawCallsNormal).toBeLessThanOrEqual(28);
    expect(sceneRes.drawCallsXray).toBeLessThanOrEqual(28);

    const pkgRes = engine.runSuspensionPackagingProbe();
    expect(pkgRes.passed).toBe(true);
    expect(pkgRes.outside).toBe(0);

    engine.dispose();
    expect(engine.lifecycle.getStats().leakCount).toBe(0);
  });

  it('switches backends cleanly (webgpu -> webgl2 -> webgpu) silencing intentional onDeviceLost', async () => {
    const gzBytes = await readFile(path.join(ASSETS_DIR, 'studio-env.bin'));
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(
      await readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: () => envTex.dispose(),
    };

    const deviceLostCalls: string[] = [];
    const loseContextCalls: number[] = [];
    const origNavGpu = (globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
    const hadNav = typeof globalThis.navigator !== 'undefined';
    if (hadNav) {
      Object.defineProperty(globalThis.navigator, 'gpu', { value: {}, configurable: true });
    }

    const rendererFactory = {
      create(params: Record<string, unknown>) {
        const isWebGL = Boolean(params.forceWebGL);
        const nodesState = new WeakMap<object, { nodeBuilderState?: { usedTimes: number } }>();
        const fakeRenderObj = { isRenderObject: true };
        nodesState.set(fakeRenderObj, { nodeBuilderState: { usedTimes: 1 } });
        const r: any = {
          domElement: { parentNode: null },
          _nodes: {
            delete(obj: object) {
              const entry = nodesState.get(obj);
              entry!.nodeBuilderState!.usedTimes -= 1;
              return null;
            },
          },
          backend: {
            isWebGPUBackend: !isWebGL,
            isWebGLBackend: isWebGL,
            trackTimestamp: true,
            gl: isWebGL
              ? {
                  getExtension: (ext: string) =>
                    ext === 'WEBGL_lose_context'
                      ? { loseContext: () => loseContextCalls.push(1) }
                      : null,
                }
              : undefined,
          },
          shadowMap: { enabled: false },
          info: { render: { calls: 0, triangles: 0 } },
          onDeviceLost: () => deviceLostCalls.push(isWebGL ? 'webgl2' : 'webgpu'),
          init: async () => {},
          setPixelRatio: () => {},
          setSize: () => {},
          render: () => {},
          dispose: () => {
            nodesState.delete(fakeRenderObj);
            r.onDeviceLost?.();
          },
        };
        createdRenderers.push({ r, fakeRenderObj });
        return r;
      },
    };
    const createdRenderers: Array<{ r: any; fakeRenderObj: object }> = [];

    try {
      const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
      const engine = await RendererEngine.create({
        container,
        renderBackend: 'auto',
        assets: fakeAssets,
        rendererFactory,
        autoAssemble: false,
      });

      expect(engine.backend).toBe('webgpu');
      expect(await engine.setRenderBackend('webgl2')).toBe('webgl2');
      expect(() =>
        createdRenderers[0]!.r._nodes.delete(createdRenderers[0]!.fakeRenderObj),
      ).not.toThrow();
      expect(await engine.setRenderBackend('webgpu')).toBe('webgpu');
      expect(createdRenderers[0]!.r.backend.trackTimestamp).toBe(false);
      expect(loseContextCalls.length).toBe(1);
      expect(deviceLostCalls.length).toBe(0);

      engine.dispose();
      expect(deviceLostCalls.length).toBe(0);
      expect(engine.lifecycle.getStats().leakCount).toBe(0);
    } finally {
      if (hadNav) {
        if (origNavGpu === undefined) {
          delete (globalThis.navigator as { gpu?: unknown }).gpu;
        } else {
          Object.defineProperty(globalThis.navigator, 'gpu', { value: origNavGpu, configurable: true });
        }
      }
    }
  });

  it('compiles default TrackGeometrySnapshot from validated PhysicsInputV1 and passes protocol snapshot/overlay validators', () => {
    const input = createDefaultPhysicsInputV1();
    expect(validatePhysicsInput(input)).toBe(input);
    const snap = createDefaultTrackGeometrySnapshot();
    expect(() => assertTrackGeometrySnapshotFields(snap, 'snap')).not.toThrow();
    expect(snap.dims.wheelbase).toBeCloseTo(3.4, 4);
    expect(snap.dims.trackFront).toBeCloseTo(1.6, 4);
    expect(snap.dims.trackRear).toBeCloseTo(1.51, 4);
    expect(snap.corners[0].restHubCenter[1]).toBeCloseTo(
      input.vehicle.wheelRadius * Math.cos(snap.corners[0].staticCamberRad),
      10,
    );
    expect(snap.corners.length).toBe(4);
    expect(snap.cartridges.length).toBe(2);
    const overlays = createDefaultSceneOverlays();
    expect(validateSceneOverlays(overlays)).toBe(overlays);
    const prefs = createDefaultDisplayPreferences();
    expect(validateDisplayPreferences(prefs)).toBe(prefs);
    const cam = createCameraController({ width: 1280, height: 720 });
    const camSnap = cam.getSnapshot();
    expect(Number.isFinite(camSnap.current.theta)).toBe(true);
    expect(camSnap.current.phi).toBeGreaterThan(0);
    expect(camSnap.current.phi).toBeLessThan(Math.PI);
    expect(camSnap.current.zoom).toBeGreaterThan(0);
    expect(camSnap.poseRevision).toBeGreaterThanOrEqual(0);
    cam.dispose();
  });

  it('tracks single-frame info.render.drawCalls (not cumulative calls) and splits main/shadow/postprocessing counts', async () => {
    const [gzBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: vi.fn(() => envTex.dispose()),
    };

    let resetCount = 0;
    const mockInfo = {
      autoReset: true,
      render: { calls: 4100, drawCalls: 999, triangles: 999999 },
      reset() {
        resetCount += 1;
        this.render.drawCalls = 0;
        this.render.triangles = 0;
      },
    };
    const rendererFactory = {
      create() {
        return {
          domElement: { parentNode: null },
          backend: { isWebGPUBackend: false, isWebGLBackend: true },
          shadowMap: { enabled: false },
          info: mockInfo,
          init: async () => {},
          setPixelRatio: () => {},
          setSize: () => {},
          render: () => {
            mockInfo.render.calls += 25;
            mockInfo.render.drawCalls += 25;
            mockInfo.render.triangles += 180000;
          },
          dispose: () => {},
        };
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'webgl2',
      assets: fakeAssets,
      rendererFactory,
      autoAssemble: false,
    });

    expect(mockInfo.autoReset).toBe(false);

    const geo = engine.lifecycle.trackGeometry(new THREE.BoxGeometry(1, 1, 1), 'test-box');
    const mat = engine.lifecycle.trackMaterial(new THREE.MeshBasicMaterial(), 'test-mat');
    for (let i = 0; i < 3; i += 1) {
      const m = new THREE.Mesh(geo, mat);
      m.castShadow = i < 2;
      engine.roadGroup.add(m);
    }

    const s1 = await engine.renderFrame(null, 1 / 60);
    const s2 = await engine.renderFrame(null, 1 / 60);

    expect(resetCount).toBe(2);
    expect(s1.drawCalls).toBe(25);
    expect(s2.drawCalls).toBe(25);
    expect(s2.triangles).toBe(180000);
    expect(s2.mainSceneDrawCalls).toBe(3);
    expect(s2.shadowDrawCalls).toBe(2);
    expect(s2.postProcessingPasses).toBe(0);
    expect(s2.drawCallBreakdown).toEqual({
      mainScene: 3,
      shadow: 2,
      postProcessing: 0,
      total: 25,
    });

    engine.dispose();
    expect(fakeAssets.dispose).not.toHaveBeenCalled();
    envTex.dispose();
  });

  it('recreates fresh light instances, disposes runtime shadow.map + depthTexture, enforces serial mutex & rolls back on backend switch failure', async () => {
    const [gzBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: vi.fn(() => envTex.dispose()),
    };

    const origNavGpu = (globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
    const hadNav = typeof globalThis.navigator !== 'undefined';
    if (hadNav) {
      Object.defineProperty(globalThis.navigator, 'gpu', { value: {}, configurable: true });
    }

    let createCount = 0;
    let inFlightInits = 0;
    let maxConcurrentInits = 0;
    let failNextWebGL = false;
    const disposedRenderers: number[] = [];

    const rendererFactory = {
      create(params: Record<string, unknown>) {
        const id = ++createCount;
        const isWebGL = Boolean(params.forceWebGL);
        return {
          id,
          domElement: { parentNode: null },
          backend: { isWebGPUBackend: !isWebGL, isWebGLBackend: isWebGL },
          shadowMap: { enabled: false },
          info: { autoReset: true, render: { calls: 0, drawCalls: 0, triangles: 0 }, reset() {} },
          init: async () => {
            inFlightInits += 1;
            maxConcurrentInits = Math.max(maxConcurrentInits, inFlightInits);
            await new Promise((resolve) => setTimeout(resolve, 15));
            inFlightInits -= 1;
            if (isWebGL && failNextWebGL) {
              failNextWebGL = false;
              throw new Error('Simulated WebGL2 context loss during switch');
            }
          },
          setPixelRatio: () => {},
          setSize: () => {},
          render: () => {},
          dispose: () => {
            disposedRenderers.push(id);
          },
        };
      },
    };

    try {
      const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
      const engine = await RendererEngine.create({
        container,
        renderBackend: 'auto',
        assets: fakeAssets,
        rendererFactory,
        autoAssemble: false,
      });

      expect(engine.backend).toBe('webgpu');
      expect(createCount).toBe(1);

      expect(await engine.setRenderBackend('webgpu')).toBe('webgpu');
      expect(await engine.setRenderBackend('auto')).toBe('webgpu');
      expect(createCount).toBe(1);

      const oldLights = engine.getSceneLights()!;
      const oldKey = oldLights.key;
      const oldHemi = oldLights.hemi;
      const depthDispose = vi.fn();
      const mapDispose = vi.fn();
      const keyDisposeSpy = vi.spyOn(oldKey, 'dispose');
      oldKey.shadow.map = {
        depthTexture: { dispose: depthDispose },
        dispose: mapDispose,
      };

      const [r1, r2] = await Promise.all([
        engine.setRenderBackend('webgl2'),
        engine.setRenderBackend('webgpu'),
      ]);
      expect(r1).toBe('webgl2');
      expect(r2).toBe('webgpu');
      expect(maxConcurrentInits).toBe(1);

      expect(depthDispose).toHaveBeenCalledTimes(1);
      expect(mapDispose).toHaveBeenCalledTimes(1);
      expect(keyDisposeSpy).toHaveBeenCalledTimes(1);
      expect(oldKey.parent).toBeNull();
      expect(oldHemi.parent).toBeNull();

      const newLights = engine.getSceneLights()!;
      expect(newLights.key).not.toBe(oldKey);
      expect(newLights.hemi).not.toBe(oldHemi);
      expect(newLights.key.parent).toBe(engine.scene);
      expect(newLights.hemi.parent).toBe(engine.scene);

      failNextWebGL = true;
      const failedCountBefore = disposedRenderers.length;
      await expect(engine.setRenderBackend('webgl2')).rejects.toThrow(
        'Simulated WebGL2 context loss during switch',
      );
      expect(engine.backend).toBe('webgpu');
      expect(engine.getRenderer()).not.toBeNull();
      expect(engine.getSceneLights()).not.toBeNull();
      expect(disposedRenderers.length).toBeGreaterThan(failedCountBefore);

      engine.dispose();
      expect(engine.lifecycle.getStats().leakCount).toBe(0);
    } finally {
      envTex.dispose();
      if (hadNav) {
        if (origNavGpu === undefined) {
          delete (globalThis.navigator as { gpu?: unknown }).gpu;
        } else {
          Object.defineProperty(globalThis.navigator, 'gpu', {
            value: origNavGpu,
            configurable: true,
          });
        }
      }
    }
  });

  it('lifecycle.dispose() iterates in reverse without pre-clearing active, isolates per-item errors, and disposeTrackedOrDirect() disposes lazy untracked materials', () => {
    const tracker = createLifecycleTracker();
    const order: string[] = [];
    let activeDuringFirstDispose = -1;

    const r0 = tracker.trackOther({ dispose: () => { order.push('r0'); } }, 'r0');
    const r1 = tracker.trackOther({ dispose: () => { order.push('r1'); } }, 'r1');
    tracker.trackOther(
      {
        dispose: () => {
          order.push('r2:throw');
          throw new Error('simulated GPU dispose fault');
        },
      },
      'r2',
    );
    tracker.trackOther(
      {
        dispose: () => {
          activeDuringFirstDispose = tracker.getStats().totalActive;
          order.push('r3');
        },
      },
      'r3',
    );

    expect(() => tracker.dispose()).not.toThrow();
    expect(activeDuringFirstDispose).toBe(4);
    expect(order).toEqual(['r3', 'r2:throw', 'r1', 'r0']);
    expect(tracker.getDisposeErrors().length).toBe(1);
    expect(tracker.getStats().leakCount).toBe(0);
    expect(r0).toBeDefined();
    expect(r1).toBeDefined();

    const lazyDisposes = Array.from({ length: 7 }, () => vi.fn());
    const lazyMats = lazyDisposes.map((fn) => ({ dispose: fn }));
    for (const m of lazyMats) {
      expect(tracker.disposeTrackedOrDirect(m)).toBe(true);
      expect(tracker.disposeTrackedOrDirect(m)).toBe(false);
    }
    for (const fn of lazyDisposes) {
      expect(fn).toHaveBeenCalledTimes(1);
    }

    const ppTracker = createLifecycleTracker();
    const scene = new THREE.Scene();
    const cam = new THREE.PerspectiveCamera(36, 16 / 9, 0.1, 120);
    const fakeRenderer = {
      isWebGPURenderer: true,
      setPixelRatio: () => {},
      setSize: () => {},
      hasFeature: () => false,
    };
    const pp = createPostProcessingPipeline({
      renderer: fakeRenderer,
      scene,
      camera: cam,
      preset: 'performance',
      width: 640,
      height: 360,
      dpr: 1,
      lifecycle: ppTracker,
    });
    expect(pp.getPassCount?.()).toBeGreaterThan(0);
    pp.dispose();
    expect(ppTracker.getStats().leakCount).toBe(0);
  });

  it('preserves external options.assets on create() rollback and rolls back loadR2Assets() partial failures with 0 leaks', async () => {
    const [gzBytes, glbBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const envTexDisposeSpy = vi.spyOn(envTex, 'dispose');
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    const loadTracker = createLifecycleTracker();
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: loadTracker,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) {
            return new TextEncoder().encode(manifestRaw).buffer;
          }
          if (url.endsWith('.glb')) {
            return glbBytes.buffer.slice(
              glbBytes.byteOffset,
              glbBytes.byteOffset + glbBytes.byteLength,
            );
          }
          if (url.endsWith('studio-env.bin')) {
            throw new Error('Simulated studio-env fetch failure');
          }
          throw new Error(`Unexpected url ${url}`);
        },
      }),
    ).rejects.toThrow('Simulated studio-env fetch failure');
    expect(loadTracker.getStats().totalCreated).toBeGreaterThan(0);
    expect(loadTracker.getStats().leakCount).toBe(0);

    const externalDispose = vi.fn();
    const externalAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: null as unknown as LoadedR2Assets['carGltf'],
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: externalDispose,
    };

    const rendererDispose = vi.fn();
    const rendererFactory = {
      create() {
        return {
          domElement: { parentNode: null },
          backend: { isWebGPUBackend: false, isWebGLBackend: true },
          shadowMap: { enabled: false },
          info: { autoReset: true, render: { calls: 0, drawCalls: 0, triangles: 0 }, reset() {} },
          init: async () => {},
          setPixelRatio: () => {},
          setSize: () => {},
          render: () => {},
          dispose: rendererDispose,
        };
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    await expect(
      RendererEngine.create({
        container,
        renderBackend: 'webgl2',
        assets: externalAssets,
        rendererFactory,
        autoAssemble: true,
      }),
    ).rejects.toThrow();

    expect(rendererDispose).toHaveBeenCalledTimes(1);
    expect(externalDispose).not.toHaveBeenCalled();
    expect(envTexDisposeSpy).not.toHaveBeenCalled();
    envTex.dispose();
  });

  it('extracts body yaw with correct sign, rotates roadGroup for slope/bank, follows rig shadow, updates track geometry & guards non-finite frames', async () => {
    const euler = new THREE.Euler(0.18, 0.65, -0.14, 'YXZ');
    const q = new THREE.Quaternion().setFromEuler(euler);
    const fwd = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
    const expectedYaw = Math.atan2(-fwd.z, fwd.x);
    expect(extractBodyYawRad(q.w, q.x, q.y, q.z)).toBeCloseTo(expectedYaw, 12);

    const goodCore = new Float64Array(144);
    goodCore[4] = SOLVER_FLAG_FINITE;
    goodCore[8] = 1;
    expect(isFramePoseFinite(goodCore)).toBe(true);

    const badFlagCore = new Float64Array(goodCore);
    badFlagCore[4] = 2;
    expect(isFramePoseFinite(badFlagCore)).toBe(false);

    const nanPosCore = new Float64Array(goodCore);
    nanPosCore[5] = Number.NaN;
    expect(isFramePoseFinite(nanPosCore)).toBe(false);

    const infWheelCore = new Float64Array(goodCore);
    infWheelCore[25] = Number.POSITIVE_INFINITY;
    expect(isFramePoseFinite(infWheelCore)).toBe(false);

    const [gzBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: vi.fn(),
    };

    const rendererFactory = {
      create() {
        return {
          domElement: { parentNode: null },
          backend: { isWebGPUBackend: false, isWebGLBackend: true },
          shadowMap: { enabled: false },
          info: { autoReset: true, render: { calls: 0, drawCalls: 1, triangles: 12 }, reset() {} },
          init: async () => {},
          setPixelRatio: () => {},
          setSize: () => {},
          render: () => {},
          dispose: () => {},
        };
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'webgl2',
      assets: fakeAssets,
      rendererFactory,
      autoAssemble: false,
    });

    const defaultSnap = createDefaultTrackGeometrySnapshot();
    let mockSnap = defaultSnap;
    const setTrackGeometrySpy = vi.fn((next: any) => {
      mockSnap = next;
    });
    const updateDimsSpy = vi.fn();
    const applyViewSpy = vi.fn();
    const applyFrameSpy = vi.fn();
    engine.attachModules({
      car: {
        root: new THREE.Group(),
        bodyPivot: new THREE.Group(),
        deformHooks: {} as any,
        fxAnchors: {} as any,
        updateDims: updateDimsSpy,
        setTrackGeometry: setTrackGeometrySpy,
        getTrackGeometry: () => mockSnap,
        applyFrame: applyFrameSpy,
        applyView: applyViewSpy,
        getDrawCallEstimate: () => ({ normal: 1, xray: 1, breakdown: {} }),
        getMechanicsPoints: () => ({
          steeringPoint: [1.58, 0.34, 0],
          diffPoint: [-1.64, 0.28, 0],
          arbFront: [1.515, 0.4, 0],
          arbRear: [-1.275, 0.27, 0],
        }),
        dispose: () => {},
      },
    });
    const camUpdateSpy = vi.spyOn(engine.cameraController, 'update');

    const slopedGeom = {
      ...translateTrackGeometrySnapshotForDims(defaultSnap, {
        ...defaultSnap.dims,
        wheelbase: 3.65,
        frontAxleX: 1.825,
        rearAxleX: -1.825,
      }),
      slopeDeg: 8,
      bankDeg: -5,
    };

    const frame1Core = new Float64Array(144);
    frame1Core[4] = SOLVER_FLAG_FINITE;
    frame1Core[5] = 120;
    frame1Core[6] = 0.55;
    frame1Core[7] = -45;
    frame1Core[8] = 1;

    engine.setSceneOverlays({ opaqueBody: false });
    await engine.renderFrame(
      { frameSeq: 1, simTime: 1.0, core: frame1Core, extension: new Float64Array(30) },
      0.016,
      { trackGeometry: slopedGeom },
    );

    const expectedRoadQ = new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(0, 0, 1), (8 * Math.PI) / 180)
      .multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), (-5 * Math.PI) / 180));
    expect(engine.roadGroup.quaternion.angleTo(expectedRoadQ)).toBeLessThan(1e-6);

    expect(setTrackGeometrySpy).toHaveBeenCalledTimes(1);
    expect(applyViewSpy).toHaveBeenCalledTimes(1);

    const keyLight = engine.getSceneLights()!.key;
    expect(keyLight.target.position.x).toBeCloseTo(0, 6);
    expect(keyLight.target.position.y).toBeCloseTo(0.3, 6);
    expect(keyLight.target.position.z).toBeCloseTo(0, 6);
    expect(keyLight.position.x).toBeCloseTo(6.4, 6);
    expect(keyLight.position.y).toBeCloseTo(9.2, 6);
    expect(keyLight.position.z).toBeCloseTo(5.6, 6);
    expect(keyLight.shadow.camera.right - keyLight.shadow.camera.left).toBeCloseTo(4.5, 5);
    expect(keyLight.shadow.camera.top - keyLight.shadow.camera.bottom).toBeCloseTo(4.5, 5);

    await engine.renderFrame(
      { frameSeq: 2, simTime: 1.05, core: frame1Core, extension: new Float64Array(30) },
      0.016,
    );
    expect(camUpdateSpy).toHaveBeenLastCalledWith(0.016);
    expect(applyFrameSpy).toHaveBeenCalledTimes(2);

    await engine.renderFrame(
      { frameSeq: 3, simTime: 1.1, core: badFlagCore, extension: new Float64Array(30) },
      0.016,
    );
    expect(applyFrameSpy).toHaveBeenCalledTimes(2);
    const snap = engine.cameraController.getSnapshot();
    expect(snap.position.every(Number.isFinite)).toBe(true);
    expect(snap.current.target.every(Number.isFinite)).toBe(true);

    engine.resize(0, 0);
    expect(engine.getViewportSize()).toEqual({ width: 1280, height: 720 });
    expect(engine.cameraController.getSnapshot().current.zoom).toBeCloseTo(snap.current.zoom, 9);

    await engine.renderFrame(null, 0.016, { trackGeometry: defaultSnap });
    expect(keyLight.target.position.x).toBeCloseTo(0, 6);
    expect(keyLight.target.position.y).toBeCloseTo(0.3, 6);
    expect(keyLight.target.position.z).toBeCloseTo(0, 6);
    expect(keyLight.position.x).toBeCloseTo(6.4, 6);
    expect(keyLight.position.y).toBeCloseTo(9.2, 6);
    expect(keyLight.position.z).toBeCloseTo(5.6, 6);

    engine.dispose();
    envTex.dispose();
  });

  it('camera preserves safeArea across setViewportSize, keeps stable camera ref across persp/ortho, maintains WebGPU NDC, and handles zoomAt & NaN safely', () => {
    const cam = createCameraController({ width: 1280, height: 720, reducedMotion: false });
    const initialCameraRef = cam.camera;

    cam.driveToAnchor('side', { immediate: true });
    expect(cam.camera).toBe(initialCameraRef);
    expect(cam.camera.isOrthographicCamera).toBe(true);
    expect(cam.camera.isPerspectiveCamera).toBe(false);

    cam.driveToAnchor('threeQuarter', { immediate: true });
    expect(cam.camera).toBe(initialCameraRef);
    expect(cam.camera.isPerspectiveCamera).toBe(true);
    expect(cam.camera.isOrthographicCamera).toBe(false);

    cam.camera.coordinateSystem = THREE.WebGPUCoordinateSystem;
    cam.camera.updateProjectionMatrix();
    const assertWebGpuPerspNdc = () => {
      const near = cam.camera.near;
      const far = cam.camera.far;
      const e = cam.camera.projectionMatrix.elements;
      expect(e[15]).toBeCloseTo(0, 6);
      expect(e[10]).toBeCloseTo(-far / (far - near), 6);
      expect(e[14]).toBeCloseTo((-far * near) / (far - near), 6);
    };
    const assertWebGpuOrthoNdc = () => {
      const near = cam.camera.near;
      const far = cam.camera.far;
      const e = cam.camera.projectionMatrix.elements;
      expect(e[15]).toBeCloseTo(1, 6);
      expect(e[10]).toBeCloseTo(-1 / (far - near), 6);
      expect(e[14]).toBeCloseTo(-near / (far - near), 6);
    };

    assertWebGpuPerspNdc();
    cam.setViewportSize(1440, 810);
    assertWebGpuPerspNdc();
    cam.update(1 / 60);
    assertWebGpuPerspNdc();

    cam.driveToAnchor('side', { immediate: true });
    expect(cam.camera).toBe(initialCameraRef);
    assertWebGpuOrthoNdc();
    cam.camera.updateProjectionMatrix();
    assertWebGpuOrthoNdc();
    cam.setViewportSize(1280, 720);
    assertWebGpuOrthoNdc();
    cam.update(1 / 60);
    assertWebGpuOrthoNdc();
    cam.driveToAnchor('threeQuarter', { immediate: true });
    assertWebGpuPerspNdc();

    cam.setSafeArea({ left: 100, top: 40, width: 1000, height: 600 });
    cam.setViewportSize(1480, 820);
    expect(cam.getSafeArea()).toEqual({ left: 100, top: 40, width: 1200, height: 700 });

    const thetaBefore = cam.getSnapshot().current.theta;
    cam.setDragging(true);
    expect(cam.dragging).toBe(true);
    cam.setCarPose([1, 0.55, 0], 1.0);
    cam.update(0.1);
    expect(cam.getSnapshot().current.theta).toBeCloseTo(thetaBefore, 5);

    cam.setDragging(false);
    expect(cam.dragging).toBe(false);
    cam.update(0.2);
    expect(cam.getSnapshot().current.theta).toBeCloseTo(thetaBefore, 5);

    cam.driveToAnchor('threeQuarter', { immediate: true });
    const [bx, by, bz] = cam.getSnapshot().current.target;
    cam.zoomAt(1100, 360, 0.65);
    cam.update(0.5);
    const [ax, ay, az] = cam.getSnapshot().current.target;
    expect(Math.hypot(ax - bx, ay - by, az - bz)).toBeGreaterThan(0.05);

    cam.setCarPose([Number.NaN, Number.POSITIVE_INFINITY, 0], Number.NaN);
    cam.orbitBy(Number.NaN, Number.NaN);
    cam.zoomBy(Number.NaN);
    cam.zoomAt(Number.NaN, 100, 0.8);
    cam.panBy(Number.POSITIVE_INFINITY, Number.NaN);
    cam.update(Number.NaN);
    const safeSnap = cam.getSnapshot();
    expect(safeSnap.position.every(Number.isFinite)).toBe(true);
    expect(safeSnap.current.target.every(Number.isFinite)).toBe(true);
    expect(Number.isFinite(safeSnap.current.theta)).toBe(true);
    expect(Number.isFinite(safeSnap.current.phi)).toBe(true);
    expect(Number.isFinite(safeSnap.current.zoom)).toBe(true);

    cam.dispose();
  });

  it('sampleStudioEnvCpu removes spurious +4 mip offset across roughness range while keeping +Y/-Y luminance ratio', async () => {
    const gzBytes = await readFile(path.join(ASSETS_DIR, 'studio-env.bin'));
    const parsed = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));

    const lumCheck = verifyStudioEnvLuminance(parsed);
    expect(lumCheck.passed).toBe(true);
    expect(lumCheck.ratio).toBeGreaterThan(30);

    const sharpPlus = rec709Luminance(sampleStudioEnvCpu(parsed, [0, 1, 0], 0));
    const sharpMinus = rec709Luminance(sampleStudioEnvCpu(parsed, [0, -1, 0], 0));
    const midPlus = rec709Luminance(sampleStudioEnvCpu(parsed, [0, 1, 0], 0.21));
    const roughPlus = rec709Luminance(sampleStudioEnvCpu(parsed, [0, 1, 0], 1.0));
    const roughMinus = rec709Luminance(sampleStudioEnvCpu(parsed, [0, -1, 0], 1.0));

    expect(sharpPlus / Math.max(1e-6, sharpMinus)).toBeCloseTo(lumCheck.ratio, 3);
    expect(midPlus).not.toBeCloseTo(sharpPlus, 2);
    expect(roughPlus / Math.max(1e-6, roughMinus)).toBeLessThan(lumCheck.ratio * 0.5);

    const tracker = createLifecycleTracker();
    const lights = createSceneLights(tracker);
    const scene = new THREE.Scene();
    lights.mount(scene);
    expect(lights.key.parent).toBe(scene);
    lights.dispose(tracker);
    expect(lights.key.parent).toBeNull();
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('exercises real shadow + postprocessing pipeline inside RendererEngine and enforces dispose() idempotence + post-dispose guards (R3-F29)', async () => {
    const [gzBytes, glbBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    await MeshoptDecoder.ready;
    const loader = new GLTFLoader();
    loader.setMeshoptDecoder(MeshoptDecoder);
    const ab = glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength);
    const carGltf = await loader.parseAsync(ab, ASSETS_DIR);

    const realAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf,
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: () => {
        envTex.dispose();
        carGltf.scene.traverse((obj: any) => {
          obj.geometry?.dispose?.();
          if (obj.material) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) m?.dispose?.();
          }
        });
      },
    };

    const renderAsyncSpy = vi.fn(async () => {});
    const disposeSpy = vi.fn();
    let curDpr = 1;
    let curW = 1280;
    let curH = 720;
    let curRt: any = null;
    const clearColor = new THREE.Color(0x0c131d);
    let clearAlpha = 1;
    const mockRenderer = {
      isWebGPURenderer: true,
      toneMapping: 0,
      outputColorSpace: THREE.SRGBColorSpace,
      samples: 0,
      xr: { enabled: false },
      domElement: { parentNode: null },
      backend: { isWebGPUBackend: true, isWebGLBackend: false, trackTimestamp: false },
      shadowMap: { enabled: false },
      info: {
        autoReset: true,
        render: { calls: 0, drawCalls: 24, triangles: 120000 },
        reset() {
          this.render.drawCalls = 24;
          this.render.triangles = 120000;
        },
      },
      hasFeature: () => false,
      init: async () => {},
      setPixelRatio: (dpr: number) => {
        curDpr = dpr;
      },
      getPixelRatio: () => curDpr,
      setSize: (w: number, h: number) => {
        curW = w;
        curH = h;
      },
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
      renderAsync: renderAsyncSpy,
      dispose: disposeSpy,
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'auto',
      qualityPreset: 'balanced',
      assets: realAssets,
      rendererFactory: { create: () => mockRenderer },
      autoAssemble: true,
    });

    expect(mockRenderer.shadowMap.enabled).toBe(true);
    expect(engine.getPostProcessing()).not.toBeNull();
    expect(engine.getShadowDrawCallCount()).toBeGreaterThan(0);

    const balPasses = engine.getPostProcessing()!.getPassCount!();
    expect(balPasses).toBeGreaterThan(10);

    engine.setQualityPreset('performance');
    const perfPasses = engine.getPostProcessing()!.getPassCount!();
    expect(perfPasses).toBeLessThan(balPasses);

    engine.setQualityPreset('ultra');
    const ultraPasses = engine.getPostProcessing()!.getPassCount!();
    expect(ultraPasses).toBe(balPasses);

    engine.setQualityPreset('balanced');
    const stats = await engine.renderFrame(null, 1 / 60);
    expect(stats.shadowDrawCalls).toBeGreaterThan(0);
    expect(stats.postProcessingPasses).toBeGreaterThan(10);
    expect(stats.mainSceneDrawCalls).toBeLessThanOrEqual(28);

    engine.dispose();
    engine.dispose();
    expect(disposeSpy).toHaveBeenCalledTimes(1);
    expect(engine.lifecycle.getStats().leakCount).toBe(0);

    await expect(engine.renderFrame(null, 1 / 60)).rejects.toThrow(
      'RendererEngine is disposed',
    );
    await expect(engine.setRenderBackend('webgl2')).rejects.toThrow('RendererEngine is disposed');
    expect(() => engine.setQualityPreset('performance')).not.toThrow();
    expect(() => engine.resize(640, 360, 1)).not.toThrow();
    expect(() => engine.setSceneOverlays({ opaqueBody: false })).not.toThrow();
    expect(() => engine.setTrackGeometry(createDefaultTrackGeometrySnapshot())).not.toThrow();

    realAssets.dispose();
  });

  it('negative tests: rejects corrupted GLB & corrupted studio-env.bin magic and rolls back partially created resources with 0 leaks (R3-F29)', async () => {
    const [glbBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);

    expect(() => parseStudioEnvBinary(new Uint8Array(4))).toThrow(/Invalid studio-env payload length/);
    const badMagic = new Uint8Array(64);
    badMagic.set(new TextEncoder().encode('BADMAGIC'), 0);
    expect(() => parseStudioEnvBinary(badMagic)).toThrow(/Invalid studio-env magic/);

    const truncatedHeader = new Uint8Array(32);
    truncatedHeader.set(new TextEncoder().encode('FS01ENV1'), 0);
    new DataView(truncatedHeader.buffer).setUint32(8, 9999, true);
    expect(() => parseStudioEnvBinary(truncatedHeader)).toThrow(/header length out of bounds/);

    const corruptGlbTracker = createLifecycleTracker();
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: corruptGlbTracker,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) {
            return new TextEncoder().encode(manifestRaw).buffer;
          }
          if (url.endsWith('.glb')) {
            return new Uint8Array([0x00, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]).buffer;
          }
          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    ).rejects.toThrow();
    expect(corruptGlbTracker.getStats().leakCount).toBe(0);

    const corruptEnvGz = gzipSync(Buffer.from(badMagic));
    const corruptEnvTracker = createLifecycleTracker();
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: corruptEnvTracker,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) {
            return new TextEncoder().encode(manifestRaw).buffer;
          }
          if (url.endsWith('.glb')) {
            return glbBytes.buffer.slice(glbBytes.byteOffset, glbBytes.byteOffset + glbBytes.byteLength);
          }
          if (url.endsWith('studio-env.bin')) {
            return corruptEnvGz.buffer.slice(
              corruptEnvGz.byteOffset,
              corruptEnvGz.byteOffset + corruptEnvGz.byteLength,
            );
          }
          throw new Error(`Unexpected fetch ${url}`);
        },
      }),
    ).rejects.toThrow(/Invalid studio-env magic/);
    expect(corruptEnvTracker.getStats().totalCreated).toBeGreaterThan(0);
    expect(corruptEnvTracker.getStats().totalActive).toBe(0);
    expect(corruptEnvTracker.getStats().leakCount).toBe(0);
  });

  it('handles webglcontextlost/webglcontextrestored safely, skips renderFrame while lost, recovers on restore, and detaches listeners on switch/dispose (V-P1-5)', async () => {
    const [gzBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: vi.fn(),
    };

    const createEventTargetCanvas = () => {
      const listeners = new Map<string, Set<(ev: any) => void>>();
      return {
        parentNode: null as unknown,
        listeners,
        addEventListener: vi.fn((type: string, fn: (ev: any) => void) => {
          let set = listeners.get(type);
          if (!set) {
            set = new Set();
            listeners.set(type, set);
          }
          set.add(fn);
        }),
        removeEventListener: vi.fn((type: string, fn: (ev: any) => void) => {
          listeners.get(type)?.delete(fn);
        }),
        dispatch(type: string, event: Record<string, unknown> = {}) {
          for (const fn of [...(listeners.get(type) ?? [])]) {
            fn(event);
          }
        },
        listenerCount(type: string) {
          return listeners.get(type)?.size ?? 0;
        },
      };
    };

    const created: Array<{
      id: number;
      domElement: ReturnType<typeof createEventTargetCanvas>;
      renderSpy: ReturnType<typeof vi.fn>;
      setSizeSpy: ReturnType<typeof vi.fn>;
      setPixelRatioSpy: ReturnType<typeof vi.fn>;
      disposeSpy: ReturnType<typeof vi.fn>;
      renderer: any;
    }> = [];

    const rendererFactory = {
      create(params: Record<string, unknown>) {
        const id = created.length + 1;
        const isWebGL = Boolean(params.forceWebGL);
        const domElement = createEventTargetCanvas();
        const renderSpy = vi.fn();
        const setSizeSpy = vi.fn();
        const setPixelRatioSpy = vi.fn();
        const disposeSpy = vi.fn();
        const renderer: any = {
          id,
          domElement,
          _isDeviceLost: false,
          backend: { isWebGPUBackend: !isWebGL, isWebGLBackend: isWebGL },
          shadowMap: { enabled: false },
          info: { autoReset: true, render: { calls: 0, drawCalls: 4, triangles: 120 }, reset() {} },
          onDeviceLost: vi.fn(),
          init: async () => {},
          setPixelRatio: setPixelRatioSpy,
          setSize: setSizeSpy,
          render: renderSpy,
          dispose: disposeSpy,
        };
        created.push({ id, domElement, renderSpy, setSizeSpy, setPixelRatioSpy, disposeSpy, renderer });
        return renderer;
      },
    };

    const container = {
      clientWidth: 1280,
      clientHeight: 720,
      appendChild: vi.fn((el: any) => {
        el.parentNode = container;
      }),
      removeChild: vi.fn((el: any) => {
        el.parentNode = null;
      }),
    } as unknown as HTMLElement;

    const engine = await RendererEngine.create({
      container,
      renderBackend: 'webgl2',
      assets: fakeAssets,
      rendererFactory,
      autoAssemble: false,
    });

    try {
      expect(created.length).toBe(1);
      const first = created[0]!;
      expect(first.domElement.listenerCount('webglcontextlost')).toBe(1);
      expect(first.domElement.listenerCount('webglcontextrestored')).toBe(1);
      expect(engine.isContextLost()).toBe(false);

      const preventDefault = vi.fn();
      first.domElement.dispatch('webglcontextlost', {
        preventDefault,
        statusMessage: 'Simulated GPU reset',
      });
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(engine.isContextLost()).toBe(true);
      expect(engine.getContextRecoveryState().lastLossReason).toBe('Simulated GPU reset');

      const lostStats = await engine.renderFrame(null, 1 / 60);
      expect(first.renderSpy).not.toHaveBeenCalled();
      expect(lostStats.drawCalls).toBe(0);

      first.domElement.dispatch('webglcontextrestored');
      const restoredStats = await engine.renderFrame(null, 1 / 60);
      expect(created.length).toBe(2);
      const second = created[1]!;

      expect(engine.isContextLost()).toBe(false);
      expect(engine.getContextRecoveryState().recoveryCount).toBe(1);
      expect(engine.getRenderer()).toBe(second.renderer);
      expect(first.disposeSpy).toHaveBeenCalledTimes(1);
      expect(first.domElement.listenerCount('webglcontextlost')).toBe(0);
      expect(first.domElement.listenerCount('webglcontextrestored')).toBe(0);
      expect(second.domElement.listenerCount('webglcontextlost')).toBe(1);
      expect(second.domElement.listenerCount('webglcontextrestored')).toBe(1);
      expect(second.setSizeSpy).toHaveBeenCalledWith(1280, 720, true);
      expect(second.setPixelRatioSpy).toHaveBeenCalled();
      expect(second.renderSpy).toHaveBeenCalledTimes(1);
      expect(restoredStats.drawCalls).toBe(4);

      engine.dispose();
      expect(second.domElement.listenerCount('webglcontextlost')).toBe(0);
      expect(second.domElement.listenerCount('webglcontextrestored')).toBe(0);
      expect(engine.lifecycle.getStats().leakCount).toBe(0);
    } finally {
      engine.dispose();
      envTex.dispose();
    }
  });

  it('handles WebGPU onDeviceLost: silently ignores reason==="destroyed" and recovers/falls back to webgl2 on unexpected loss without uncaught errors (V-P1-5)', async () => {
    const [gzBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: vi.fn(),
    };

    const origNavGpu = (globalThis as { navigator?: { gpu?: unknown } }).navigator?.gpu;
    const hadNav = typeof globalThis.navigator !== 'undefined';
    if (hadNav) {
      Object.defineProperty(globalThis.navigator, 'gpu', { value: {}, configurable: true });
    }

    let failWebGpuInit = false;
    let failAllInits = false;
    const created: Array<{
      id: number;
      backend: 'webgpu' | 'webgl2';
      renderSpy: ReturnType<typeof vi.fn>;
      disposeSpy: ReturnType<typeof vi.fn>;
      listeners: Map<string, Set<unknown>>;
      renderer: any;
    }> = [];

    const rendererFactory = {
      create(params: Record<string, unknown>) {
        const id = created.length + 1;
        const isWebGL = Boolean(params.forceWebGL);
        const listeners = new Map<string, Set<unknown>>();
        const renderSpy = vi.fn();
        const disposeSpy = vi.fn();
        const renderer: any = {
          id,
          _isDeviceLost: false,
          domElement: {
            parentNode: null,
            addEventListener(type: string, fn: unknown) {
              let set = listeners.get(type);
              if (!set) {
                set = new Set();
                listeners.set(type, set);
              }
              set.add(fn);
            },
            removeEventListener(type: string, fn: unknown) {
              listeners.get(type)?.delete(fn);
            },
          },
          backend: { isWebGPUBackend: !isWebGL, isWebGLBackend: isWebGL },
          shadowMap: { enabled: false },
          info: { autoReset: true, render: { calls: 0, drawCalls: 6, triangles: 240 }, reset() {} },
          onDeviceLost: vi.fn(),
          init: async () => {
            if (failAllInits) {
              throw new Error('All GPU backends unavailable');
            }
            if (!isWebGL && failWebGpuInit) {
              throw new Error('WebGPU adapter lost after TDR');
            }
          },
          setPixelRatio: () => {},
          setSize: () => {},
          render: renderSpy,
          dispose: disposeSpy,
        };
        created.push({
          id,
          backend: isWebGL ? 'webgl2' : 'webgpu',
          renderSpy,
          disposeSpy,
          listeners,
          renderer,
        });
        return renderer;
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'auto',
      assets: fakeAssets,
      rendererFactory,
      autoAssemble: false,
    });

    try {
      expect(engine.backend).toBe('webgpu');
      const first = created[0]!;
      expect(typeof first.renderer.onDeviceLost).toBe('function');

      expect(() =>
        first.renderer.onDeviceLost({
          api: 'WebGPU',
          reason: 'destroyed',
          message: 'Device was destroyed intentionally',
        }),
      ).not.toThrow();
      expect(engine.isContextLost()).toBe(false);
      expect(engine.getContextRecoveryState().recoveryCount).toBe(0);
      expect(engine.getRenderer()).toBe(first.renderer);
      await engine.renderFrame(null, 1 / 60);
      expect(first.renderSpy).toHaveBeenCalledTimes(1);

      failWebGpuInit = true;
      expect(() =>
        first.renderer.onDeviceLost({
          api: 'WebGPU',
          reason: 'unknown',
          message: 'GPU device reset',
        }),
      ).not.toThrow();

      const recoveredStats = await engine.renderFrame(null, 1 / 60);
      expect(engine.backend).toBe('webgl2');
      expect(engine.isContextLost()).toBe(false);
      expect(engine.getContextRecoveryState().recoveryCount).toBe(1);
      expect(engine.getContextRecoveryState().lastLossReason).toBe('unknown');
      expect(first.disposeSpy).toHaveBeenCalledTimes(1);
      expect(first.listeners.get('webglcontextlost')?.size ?? 0).toBe(0);
      expect(first.listeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
      expect(recoveredStats.backend).toBe('webgl2');
      expect(recoveredStats.drawCalls).toBe(6);

      const recoveredWebGlEntry = created.find((entry) => entry.renderer === engine.getRenderer())!;
      expect(recoveredWebGlEntry.listeners.get('webglcontextlost')?.size ?? 0).toBe(1);
      failWebGpuInit = false;
      expect(await engine.setRenderBackend('webgpu')).toBe('webgpu');
      expect(recoveredWebGlEntry.listeners.get('webglcontextlost')?.size ?? 0).toBe(0);
      expect(recoveredWebGlEntry.listeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
      const webgpuAfterSwitch = engine.getRenderer();

      webgpuAfterSwitch.onDeviceLost({ api: 'WebGPU', reason: 'unknown', message: 'Transient reset 1' });
      await engine.renderFrame(null, 1 / 60);
      expect(engine.backend).toBe('webgpu');
      expect(engine.getRenderer()).not.toBe(webgpuAfterSwitch);
      expect(engine.getContextRecoveryState().recoveryCount).toBe(2);

      const secondWebgpu = engine.getRenderer();
      secondWebgpu.onDeviceLost({ api: 'WebGPU', reason: 'unknown', message: 'Transient reset 2' });
      await engine.renderFrame(null, 1 / 60);
      expect(engine.backend).toBe('webgl2');
      expect(engine.isContextLost()).toBe(false);
      expect(engine.getContextRecoveryState().recoveryCount).toBe(3);

      expect(await engine.setRenderBackend('webgpu')).toBe('webgpu');
      failAllInits = true;
      engine.getRenderer().onDeviceLost({ api: 'WebGPU', reason: 'unknown', message: 'Total GPU failure' });
      const safeStats = await engine.renderFrame(null, 1 / 60);
      expect(engine.isContextLost()).toBe(true);
      expect(safeStats.drawCalls).toBe(0);

      engine.dispose();
      for (const entry of created) {
        expect(entry.listeners.get('webglcontextlost')?.size ?? 0).toBe(0);
        expect(entry.listeners.get('webglcontextrestored')?.size ?? 0).toBe(0);
      }
      expect(engine.lifecycle.getStats().leakCount).toBe(0);
    } finally {
      engine.dispose();
      envTex.dispose();
      if (hadNav) {
        if (origNavGpu === undefined) {
          delete (globalThis.navigator as { gpu?: unknown }).gpu;
        } else {
          Object.defineProperty(globalThis.navigator, 'gpu', {
            value: origNavGpu,
            configurable: true,
          });
        }
      }
    }
  });

  it('keeps camera target strictly inside compact vehicle envelope and settles macro anchor flights cleanly', () => {
    const cam = createCameraController({ width: 1280, height: 720, reducedMotion: false });

    cam.driveToAnchor('front', { immediate: true });
    cam.setCarPose([320, 0.55, 18], 0.35);
    cam.update(0.1);
    cam.panBy(1200, -400);
    cam.update(0.5);
    const panned = cam.getSnapshot();
    expect(panned.current.target[0]).toBeGreaterThanOrEqual(CAMERA_BOUNDS.targetMin[0] - 1e-6);
    expect(panned.current.target[0]).toBeLessThanOrEqual(CAMERA_BOUNDS.targetMax[0] + 1e-6);
    expect(panned.current.target[1]).toBeGreaterThanOrEqual(CAMERA_BOUNDS.targetMin[1] - 1e-6);
    expect(panned.current.target[1]).toBeLessThanOrEqual(CAMERA_BOUNDS.targetMax[1] + 1e-6);
    expect(panned.current.target[2]).toBeGreaterThanOrEqual(CAMERA_BOUNDS.targetMin[2] - 1e-6);
    expect(panned.current.target[2]).toBeLessThanOrEqual(CAMERA_BOUNDS.targetMax[2] + 1e-6);

    cam.driveToAnchor('macroSteeringRack', { immediate: false });
    expect(cam.getAnchorAlignment('macroSteeringRack')).toBe('transitioning');
    cam.update(0.15);
    expect(cam.getAnchorAlignment('macroSteeringRack')).toBe('transitioning');
    cam.update(1.0);
    expect(cam.getAnchorAlignment('macroSteeringRack')).toBe('aligned');
    expect(cam.getSnapshot().current.target[0]).toBeCloseTo(1.58, 3);
    expect(Math.abs(cam.getSnapshot().current.target[2])).toBeLessThan(0.05);

    cam.dispose();
  });

  it('scales Three.js internal Background.mesh sphere to cover orthographic frustum corners (incl. bottom view) and restores cleanly on release', () => {
    const cam = createCameraController({ width: 1280, height: 720, reducedMotion: true });
    cam.setSafeArea({ left: 320, top: 48, width: 960, height: 620 });

    cam.driveToAnchor('threeQuarter', { immediate: true });
    expect(computeBackgroundSphereScale(cam.camera)).toBe(1);

    for (const anchor of ['front', 'rear', 'side', 'top', 'bottom'] as const) {
      cam.driveToAnchor(anchor, { immediate: true });
      const scale = computeBackgroundSphereScale(cam.camera);
      expect(scale).toBeGreaterThan(2.0);
      const e = cam.camera.projectionMatrix.elements;
      const cornerX = (1 + Math.abs(e[12])) / Math.abs(e[0]);
      const cornerY = (1 + Math.abs(e[13])) / Math.abs(e[5]);
      expect(scale).toBeGreaterThan(Math.hypot(cornerX, cornerY));
    }

    const bgMesh = {
      matrixWorld: new THREE.Matrix4(),
      onBeforeRender(this: any, _r: any, _s: any, camera: any) {
        this.matrixWorld.copyPosition(camera.matrixWorld);
      },
    };
    const origMeshHook = bgMesh.onBeforeRender;
    const sceneMap = new Map<any, any>();
    const fakeScene = { name: 'test-scene' };
    const origUpdate = vi.fn(function (this: any, scene: any, _renderList?: any, _renderContext?: any) {
      if (!sceneMap.has(scene)) {
        sceneMap.set(scene, { backgroundMesh: bgMesh });
      }
    });
    const fakeRenderer = {
      _background: {
        get: (s: any) => sceneMap.get(s),
        update: origUpdate,
      },
    };

    const release = installOrthoBackgroundHook(fakeRenderer);
    fakeRenderer._background.update(fakeScene, null, null);
    expect(origUpdate).toHaveBeenCalledTimes(1);
    expect(bgMesh.onBeforeRender).not.toBe(origMeshHook);

    cam.driveToAnchor('front', { immediate: true });
    bgMesh.onBeforeRender.call(bgMesh, fakeRenderer, fakeScene, cam.camera);
    const orthoScale = computeBackgroundSphereScale(cam.camera);
    expect(bgMesh.matrixWorld.elements[0]).toBeCloseTo(orthoScale, 6);
    expect(bgMesh.matrixWorld.elements[5]).toBeCloseTo(orthoScale, 6);
    expect(bgMesh.matrixWorld.elements[10]).toBeCloseTo(orthoScale, 6);
    expect(bgMesh.matrixWorld.elements[12]).toBeCloseTo(cam.camera.position.x, 5);
    expect(bgMesh.matrixWorld.elements[13]).toBeCloseTo(cam.camera.position.y, 5);
    expect(bgMesh.matrixWorld.elements[14]).toBeCloseTo(cam.camera.position.z, 5);

    cam.driveToAnchor('threeQuarter', { immediate: true });
    bgMesh.onBeforeRender.call(bgMesh, fakeRenderer, fakeScene, cam.camera);
    expect(bgMesh.matrixWorld.elements[0]).toBeCloseTo(1, 6);
    expect(bgMesh.matrixWorld.elements[12]).toBeCloseTo(cam.camera.position.x, 5);

    release();
    expect(fakeRenderer._background.update).toBe(origUpdate);
    expect(bgMesh.onBeforeRender).toBe(origMeshHook);

    cam.dispose();
  });

  it('serializes overlapping async renderFrame() calls so renderAsync never executes concurrently', async () => {
    const [gzBytes, manifestRaw] = await Promise.all([
      readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
      readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    ]);
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(gzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
    const manifest = JSON.parse(manifestRaw) as ManifestV1;

    const fakeAssets: LoadedR2Assets = {
      manifest,
      manifestByNodeName: new Map(manifest.nodes.map((n) => [n.name, n])),
      manifestByArtifactName: new Map(manifest.artifacts.map((a) => [a.name, a])),
      atlasRegions: new Map(),
      carGltf: { scene: new THREE.Group(), scenes: [], animations: [], asset: {} },
      textures: {} as LoadedR2Assets['textures'],
      studioEnv: { ...parsedEnv, texture: envTex },
      dispose: vi.fn(),
    };

    let activeRenders = 0;
    let maxConcurrent = 0;
    let totalStarts = 0;
    const renderResolvers: Array<() => void> = [];

    const rendererFactory = {
      create() {
        return {
          domElement: { parentNode: null },
          backend: { isWebGPUBackend: true, isWebGLBackend: false },
          shadowMap: { enabled: false },
          info: { autoReset: true, render: { calls: 0, drawCalls: 4, triangles: 120 }, reset() {} },
          init: async () => {},
          setPixelRatio: () => {},
          setSize: () => {},
          renderAsync: async () => {
            totalStarts += 1;
            activeRenders += 1;
            maxConcurrent = Math.max(maxConcurrent, activeRenders);
            await new Promise<void>((resolve) => {
              renderResolvers.push(resolve);
            });
            activeRenders -= 1;
          },
          dispose: () => {},
        };
      },
    };

    const container = { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement;
    const engine = await RendererEngine.create({
      container,
      renderBackend: 'webgl2',
      assets: fakeAssets,
      rendererFactory,
      autoAssemble: false,
    });

    try {
      const first = engine.renderFrame(null, 1 / 60);
      const second = engine.renderFrame(null, 1 / 60);

      await vi.waitFor(() => {
        expect(totalStarts).toBeGreaterThanOrEqual(1);
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(activeRenders).toBe(1);
      expect(maxConcurrent).toBe(1);
      expect(totalStarts).toBe(1);

      renderResolvers.shift()!();
      await vi.waitFor(() => {
        expect(totalStarts).toBe(2);
      });
      expect(maxConcurrent).toBe(1);

      renderResolvers.shift()!();
      await Promise.all([first, second]);

      expect(activeRenders).toBe(0);
      expect(maxConcurrent).toBe(1);
      expect(totalStarts).toBe(2);
    } finally {
      while (renderResolvers.length > 0) {
        renderResolvers.shift()!();
      }
      engine.dispose();
      envTex.dispose();
    }
  });
});

const CORE_INDEX_BODY_QUAT = 8;
