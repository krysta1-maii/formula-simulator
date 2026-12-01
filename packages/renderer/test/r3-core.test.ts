import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { describe, expect, it, vi } from 'vitest';
import {
  validateCondition,
  validateInput,
  validateRigConfig,
  validateSetup,
  validateSpec,
  validateView,
} from '@fs01/protocol';
import {
  DEFAULT_RIG_CONFIG,
  EXPECTED_TEXTURE_NAMES,
  applyManifestTextureMetadata,
  createCameraController,
  createLifecycleTracker,
  createStudioEnvDataTexture,
  createStudioEnvironmentHook,
  decompressGzipBytes,
  normalizeKtx2WorkerConfig,
  parseStudioEnvBinary,
  resolveBackendSelection,
  resolveLocalAssetUrl,
  sampleStudioEnvCpu,
  validateManifestV1,
  verifyStudioEnvLuminance,
  RendererEngine,
} from '../src/index';
import type { LoadedR2Assets, ManifestV1 } from '../src/types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(TEST_DIR, '../../asset-pipeline/assets');

describe('R3-1 core engine, asset loader, studio-env, camera & lifecycle', () => {
  it('parses real R2 studio-env.bin (FS01ENV1), verifies +Y > -Y luminance & forbids PMREMNode', async () => {
    const gzBytes = await readFile(path.join(ASSETS_DIR, 'studio-env.bin'));
    const rawBytes = await decompressGzipBytes(gzBytes);
    const parsed = parseStudioEnvBinary(rawBytes);

    expect(parsed.width).toBe(768);
    expect(parsed.height).toBe(1024);
    expect(parsed.cubeUvHalfFloatData.length).toBe(768 * 1024 * 4);
    expect(parsed.sh9Coefficients.length).toBe(27);
    expect(parsed.sh9Vectors.length).toBe(9);
    expect(parsed.cubeUvMaxMip).toBe(8);
    expect(parsed.cubeUvTexelWidth).toBeCloseTo(1 / 768, 12);
    expect(parsed.cubeUvTexelHeight).toBeCloseTo(1 / 1024, 12);

    // SH9 band 0 DC must be strictly positive
    expect(parsed.sh9Vectors[0]![0]).toBeGreaterThan(0);
    expect(parsed.sh9Vectors[0]![1]).toBeGreaterThan(0);
    expect(parsed.sh9Vectors[0]![2]).toBeGreaterThan(0);

    // §12.1 assertion: +Y ceiling lightbox luminance > -Y floor luminance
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

  it('validates real manifest.v1.json contracts (20 textures, sRGB, wrap, flipY=false, atlasRegions, uvQuantization)', async () => {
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

    // Check decalAtlas regions & uvQuantization on GLB nodes
    const atlas = byName.get('decalAtlas');
    expect(atlas?.atlas?.regions.length).toBe(8);
    expect(atlas?.atlas?.width).toBe(1024);
    expect(atlas?.atlas?.height).toBe(2048);

    const rearWingDecal = manifest.nodes.find((n) => n.name === 'rear-wing-decal');
    expect(rearWingDecal?.zoneId).toBe(255);
    expect(rearWingDecal?.uvTopDown).toBe(true);

    const stays = manifest.nodes.find((n) => n.name === 'rear-floor-stays');
    expect(stays?.zoneId).toBe(254);
    expect(stays?.dualZone?.mode).toBe('dual-anchor-sweep');

    // Local-only URL guard rejects external CDNs and path traversal
    expect(() => resolveLocalAssetUrl('/assets', 'https://unpkg.com/three')).toThrow();
    expect(() => resolveLocalAssetUrl('/assets', '../secret.json')).toThrow();
    expect(resolveLocalAssetUrl('/assets', 'textures/carbon.ktx2')).toBe('/assets/textures/carbon.ktx2');

    // Portable BC compression preference when bptc+dxt are available (WebGPU <-> WebGL2 compatibility)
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

  it('supports presets 1-5 (ortho/persp), 4 internal cutaway follow cameras, followOrbit & chase', () => {
    const changes: string[] = [];
    const cam = createCameraController({
      width: 1280,
      height: 720,
      reducedMotion: true,
      onChange: (r) => changes.push(r),
    });

    expect(cam.preset).toBe('threeQuarter');
    expect(cam.projection).toBe('perspective');
    expect(cam.mode).toBe('preset');

    cam.setPreset('side', { immediate: true });
    expect(cam.projection).toBe('orthographic');
    expect(cam.camera.isOrthographicCamera).toBe(true);

    cam.setPreset('front', { immediate: true });
    expect(cam.projection).toBe('orthographic');
    cam.setPreset('rear', { immediate: true });
    expect(cam.projection).toBe('orthographic');
    cam.setPreset('top', { immediate: true });
    expect(cam.projection).toBe('orthographic');
    expect(cam.getSnapshot().phi).toBeCloseTo(0.002, 5);

    // Mechanics anchors drive cutaway follow presets
    cam.setMechanicsAnchors({
      steeringPoint: [1.72, 0.34, 0],
      diffPoint: [-1.8, 0.28, 0],
      arbFront: [1.65, 0.4, 0],
      arbRear: [-1.45, 0.27, 0],
    });
    cam.setPreset('inspectSteering', { immediate: true });
    expect(cam.projection).toBe('perspective');
    expect(cam.getSnapshot().target[0]).toBeCloseTo(1.72, 5);

    cam.setPreset('inspectDrivetrain', { immediate: true });
    expect(cam.getSnapshot().target[0]).toBeCloseTo(-1.72, 5);

    cam.setPreset('inspectArb', { immediate: true });
    expect(cam.getSnapshot().target[0]).toBeCloseTo(1.575, 5);

    cam.setPreset('inspectArbRear', { immediate: true });
    expect(cam.getSnapshot().target[0]).toBeCloseTo(-1.515, 5);

    // Follow Orbit & Chase modes
    cam.setCarPose([10, 0.55, -4], Math.PI / 4);
    cam.setMode('followOrbit', { immediate: true });
    expect(cam.mode).toBe('followOrbit');
    expect(cam.preset).toBeNull();
    expect(cam.getSnapshot().target).toEqual([10, 0.55, -4]);

    cam.setMode('chase', { immediate: true });
    expect(cam.mode).toBe('chase');
    expect(cam.getSnapshot().theta).toBeCloseTo(Math.PI - Math.PI / 4, 5);

    // Proving ground preset heading lock
    cam.setVenue('provingGround');
    cam.setPreset('side', { immediate: true });
    expect(cam.getSnapshot().headingLocked).toBe(true);
    cam.setCarPose([20, 0.55, 5], 0.5);
    cam.update(0.016);
    expect(cam.getSnapshot().theta).toBeCloseTo(Math.PI / 2 - 0.5, 4);

    // Orbit / zoom / safe area
    cam.orbitBy(0.2, -0.1);
    expect(cam.preset).toBeNull();
    cam.setSafeArea({ left: 100, top: 40, width: 1000, height: 600 });
    expect(changes.length).toBeGreaterThan(3);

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

      // Double-tracking same object must not inflate counts
      tracker.trackGeometry(geo);
      tracker.trackMaterial(mat);
      tracker.trackTexture(tex);
      tracker.trackRenderTarget(rt);

      expect(tracker.getStats().totalActive).toBe(5);
      tracker.dispose();
      tracker.dispose(); // idempotent second call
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

    // Test RendererEngine fallback when WebGPURenderer.init() throws on first attempt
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

    // Should have fallen back to WebGL2 cleanly with preserveDrawingBuffer:false & alpha:false
    expect(engine.backend).toBe('webgl2');
    expect(capturedParams.length).toBeGreaterThanOrEqual(1);
    for (const p of capturedParams) {
      expect(p.preserveDrawingBuffer).toBe(false);
      expect(p.alpha).toBe(false);
      expect(p.trackTimestamp).toBe(true);
    }
    // Must NEVER attach studio-env via scene.environment (forbidPMREMNode)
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
    core[CORE_INDEX_BODY_QUAT] = 1; // body_quat.w = 1
    core[138] = 850; // brake_disc_temp_c FL = 850C -> active brake glow

    const statsNormal = await engine.renderFrame(
      { frameSeq: 1, simTime: 0.01, core, extension: ext },
      0.016,
      DEFAULT_RIG_CONFIG,
    );
    expect(statsNormal.backend).toBe('webgl2');
    expect(engine.getVisibleDrawCallCount()).toBeLessThanOrEqual(28);

    const xrayConfig = {
      ...DEFAULT_RIG_CONFIG,
      view: { ...DEFAULT_RIG_CONFIG.view, xray: true },
    };
    await engine.renderFrame(
      { frameSeq: 2, simTime: 0.02, core, extension: ext },
      0.016,
      xrayConfig,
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
      // Simulates leftover RenderObject.onMaterialDispose firing on dead renderer after backend swap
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

  it('aligns DEFAULT_RIG_CONFIG with frozen contract §2.1-§2.5 and passes all protocol validators', () => {
    expect(validateSpec(DEFAULT_RIG_CONFIG.spec)).toBe(DEFAULT_RIG_CONFIG.spec);
    expect(validateSetup(DEFAULT_RIG_CONFIG.setup)).toBe(DEFAULT_RIG_CONFIG.setup);
    expect(validateCondition(DEFAULT_RIG_CONFIG.condition)).toBe(DEFAULT_RIG_CONFIG.condition);
    expect(validateInput(DEFAULT_RIG_CONFIG.input)).toBe(DEFAULT_RIG_CONFIG.input);
    expect(validateView(DEFAULT_RIG_CONFIG.view)).toBe(DEFAULT_RIG_CONFIG.view);
    expect(validateRigConfig(DEFAULT_RIG_CONFIG)).toBe(DEFAULT_RIG_CONFIG);

    expect(DEFAULT_RIG_CONFIG).toEqual({
      spec: {
        chassisPreset: 'modern',
        wheelbase: 3.40,
        trackFront: 1.60,
        trackRear: 1.51,
        wheelRadius: 0.355,
        tireWidthF: 0.280,
        tireWidthR: 0.375,
        dryMass: 798,
        inertiaScale: 1.00,
        maxDriveTorque: 4200,
        maxBrakeTorque: 14000,
        aeroRefClA: 3.60,
        aeroRefCdA: 1.10,
      },
      setup: {
        fuelMass: 0,
        frontWeightPct: 45.5,
        cgHeight: 0.30,
        cgLateral: 0.00,
        wheelRateF: 140,
        wheelRateR: 160,
        dampingF: 0.35,
        dampingR: 0.38,
        arbFront: 60,
        arbRear: 60,
        rideHeightF: 30,
        rideHeightR: 45,
        bumpStopGapF: 50,
        bumpStopGapR: 55,
        tireCompound: 'C3',
        brakeBias: 56,
        aeroLevel: 65,
        aeroBalance: 44.0,
      },
      condition: {
        venue: 'rig',
        regime: 'static',
        slope: 0,
        bank: 0,
        surfaceGrip: 1.40,
        speedKph: 0,
        targetLatG: 0,
        turnRadiusM: 0,
        speedHold: false,
      },
      input: {
        steerDeg: 0,
        steerHold: true,
        throttle: 0,
        brake: 0,
        excitationLoop: false,
        excitation: null,
      },
      view: {
        units: 'N',
        xray: false,
        showLoads: true,
        showTireForces: true,
        showAeroCoP: true,
        showCG: true,
        showLabels: false,
        showParts: true,
        showTires: true,
        cameraMode: 'preset',
        playbackRate: 1,
        renderBackend: 'auto',
        qualityPreset: 'balanced',
        showBrakeGlow: true,
        showSparks: true,
        showTireMarks: true,
        showAeroFlow: true,
      },
    });
  });
});

const CORE_INDEX_BODY_QUAT = 8;
