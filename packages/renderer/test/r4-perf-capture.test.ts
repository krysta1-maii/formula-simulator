import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RIG_CONFIG,
  EXPECTED_TEXTURE_NAMES,
  FS01Renderer,
  RendererEngine,
  createLifecycleTracker,
  createStudioEnvDataTexture,
  decompressGzipBytes,
  loadR2Assets,
  parseStudioEnvBinary,
  projectWorldPointToScreen,
} from '../src/index';
import type { LoadedR2Assets, ManifestV1, ProjectedScreenPoint } from '../src/types';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(TEST_DIR, '../../asset-pipeline/assets');

afterEach(() => {
  vi.restoreAllMocks();
});

async function loadFixtures() {
  const [manifestRaw, glbBytes, envGzBytes] = await Promise.all([
    readFile(path.join(ASSETS_DIR, 'manifest.v1.json'), 'utf8'),
    readFile(path.join(ASSETS_DIR, 'fs01-2026-car.glb')),
    readFile(path.join(ASSETS_DIR, 'studio-env.bin')),
  ]);
  const manifestBuf = new TextEncoder().encode(manifestRaw).buffer;
  const toArrayBuffer = (buf: Buffer): ArrayBuffer => {
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    return out.buffer;
  };
  return {
    manifestRaw,
    manifest: JSON.parse(manifestRaw) as ManifestV1,
    manifestBuf,
    glbBytes,
    envGzBytes,
    toArrayBuffer,
  };
}

describe('R4-1 parallel R2 asset pipeline, frame capture & projection helpers', () => {
  it('runs GLB, studio-env.bin, and 20 KTX2 textures concurrently with bounded KTX2 concurrency and deterministic key order', async () => {
    const { manifestBuf, glbBytes, envGzBytes, toArrayBuffer } = await loadFixtures();

    // 3-way barrier: GLB, studio-env.bin, and the first .ktx2 fetch MUST overlap in-flight simultaneously.
    const startedBranches = new Set<'glb' | 'env' | 'ktx2'>();
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const markStarted = (branch: 'glb' | 'env' | 'ktx2') => {
      startedBranches.add(branch);
      if (startedBranches.size === 3) {
        releaseBarrier();
      }
    };

    let activeKtx2 = 0;
    let maxActiveKtx2 = 0;
    let ktx2Index = 0;

    vi.spyOn(KTX2Loader.prototype, 'parse').mockImplementation(async (buffer, onLoad) => {
      const idx = new DataView(buffer).getUint32(0, true);
      // Reverse completion delay so later textures finish before earlier ones.
      const delayMs = Math.max(1, 20 - idx);
      setTimeout(() => {
        const tex = new THREE.Texture();
        tex.userData = { mockIdx: idx };
        onLoad?.(tex as any);
      }, delayMs);
    });

    const tracker = createLifecycleTracker();
    const assets = await loadR2Assets({
      assetBaseUrl: '/assets',
      lifecycle: tracker,
      ktx2Concurrency: 3,
      fetcher: async (url: string) => {
        if (url.endsWith('manifest.v1.json')) {
          return manifestBuf.slice(0);
        }
        if (url.endsWith('.glb')) {
          markStarted('glb');
          await barrier;
          return toArrayBuffer(glbBytes);
        }
        if (url.endsWith('studio-env.bin')) {
          markStarted('env');
          await barrier;
          return toArrayBuffer(envGzBytes);
        }
        if (url.endsWith('.ktx2')) {
          activeKtx2 += 1;
          maxActiveKtx2 = Math.max(maxActiveKtx2, activeKtx2);
          const myIdx = ktx2Index;
          ktx2Index += 1;
          markStarted('ktx2');
          await barrier;
          await new Promise((r) => setTimeout(r, 2));
          activeKtx2 -= 1;
          const payload = new ArrayBuffer(4);
          new DataView(payload).setUint32(0, myIdx, true);
          return payload;
        }
        throw new Error(`Unexpected asset URL ${url}`);
      },
    });

    expect(startedBranches.size).toBe(3);
    expect(maxActiveKtx2).toBeLessThanOrEqual(3);
    expect(maxActiveKtx2).toBeGreaterThanOrEqual(2);

    // Deterministic canonical binding order despite out-of-order KTX2 completion
    expect(Object.keys(assets.textures)).toEqual([...EXPECTED_TEXTURE_NAMES]);
    expect(assets.carGltf.scene).toBeDefined();
    expect(assets.studioEnv.texture).toBeDefined();
    expect(assets.studioEnv.texture.userData.forbidPMREMNode).toBe(true);

    assets.dispose();
    // Idempotent second dispose
    assets.dispose();
    expect(tracker.getStats().totalCreated).toBeGreaterThan(20);
    expect(tracker.getStats().totalActive).toBe(0);
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('rolls back all resources with 0 leaks across 20x parallel load/dispose cycles, mid-flight KTX2 error, and AbortSignal', async () => {
    const { manifestBuf, glbBytes, envGzBytes, toArrayBuffer } = await loadFixtures();

    vi.spyOn(KTX2Loader.prototype, 'parse').mockImplementation(async (buffer, onLoad, onError) => {
      const code = new DataView(buffer).getUint32(0, true);
      setTimeout(() => {
        if (code === 0xdeadbeef) {
          onError?.(new Error('Simulated KTX2 transcode failure'));
          return;
        }
        onLoad?.(new THREE.Texture() as any);
      }, 1);
    });

    // 1. Mid-flight KTX2 error after GLB, studio-env, and early KTX2 textures complete
    const failTracker = createLifecycleTracker();
    let ktx2Seen = 0;
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: failTracker,
        ktx2Concurrency: 4,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) return manifestBuf.slice(0);
          if (url.endsWith('.glb')) return toArrayBuffer(glbBytes);
          if (url.endsWith('studio-env.bin')) return toArrayBuffer(envGzBytes);
          if (url.endsWith('.ktx2')) {
            ktx2Seen += 1;
            const ab = new ArrayBuffer(4);
            new DataView(ab).setUint32(0, ktx2Seen === 8 ? 0xdeadbeef : ktx2Seen, true);
            return ab;
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      }),
    ).rejects.toThrow('Simulated KTX2 transcode failure');
    expect(failTracker.getStats().totalCreated).toBeGreaterThan(0);
    expect(failTracker.getStats().totalActive).toBe(0);
    expect(failTracker.getStats().leakCount).toBe(0);

    // 2. AbortSignal cancellation mid-flight leaves 0 leaks
    const ac = new AbortController();
    const abortTracker = createLifecycleTracker();
    let abortKtx2Count = 0;
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: abortTracker,
        ktx2Concurrency: 2,
        signal: ac.signal,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) return manifestBuf.slice(0);
          if (url.endsWith('.glb')) return toArrayBuffer(glbBytes);
          if (url.endsWith('studio-env.bin')) return toArrayBuffer(envGzBytes);
          if (url.endsWith('.ktx2')) {
            abortKtx2Count += 1;
            if (abortKtx2Count === 3) {
              ac.abort('cancelled-by-test');
            }
            return new ArrayBuffer(4);
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      }),
    ).rejects.toThrow(/cancelled-by-test|aborted/i);
    expect(abortTracker.getStats().totalActive).toBe(0);
    expect(abortTracker.getStats().leakCount).toBe(0);

    // 3. 20x parallel load/dispose cycles leak 0 resources
    const cycleTracker = createLifecycleTracker();
    for (let i = 0; i < 20; i += 1) {
      const loaded = await loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: cycleTracker,
        ktx2Concurrency: 6,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) return manifestBuf.slice(0);
          if (url.endsWith('.glb')) return toArrayBuffer(glbBytes);
          if (url.endsWith('studio-env.bin')) return toArrayBuffer(envGzBytes);
          if (url.endsWith('.ktx2')) return new ArrayBuffer(4);
          throw new Error(`Unexpected URL ${url}`);
        },
      });
      loaded.dispose();
    }
    expect(cycleTracker.getStats().totalActive).toBe(0);
    expect(cycleTracker.getStats().leakCount).toBe(0);
  }, 30_000);

  it('exposes FS01Renderer alias, read-only helpers, zero-alloc world/road projection (WebGL & WebGPU), and same-tick preserveDrawingBuffer:false capture', async () => {
    expect(FS01Renderer).toBe(RendererEngine);

    const { manifest, envGzBytes } = await loadFixtures();
    const parsedEnv = parseStudioEnvBinary(await decompressGzipBytes(envGzBytes));
    const envTex = createStudioEnvDataTexture(parsedEnv);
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

    const callOrder: string[] = [];
    const createdParams: Record<string, unknown>[] = [];
    const fakeDomCanvas = {
      width: 1280,
      height: 720,
      parentNode: null,
      toBlob: vi.fn((cb: (blob: Blob | null) => void, mime = 'image/png') => {
        callOrder.push(`source.toBlob:${mime}`);
        cb(new Blob(['direct-pixels'], { type: mime }));
      }),
    };

    const mockRenderer = {
      domElement: fakeDomCanvas,
      backend: { isWebGPUBackend: false, isWebGLBackend: true },
      shadowMap: { enabled: false },
      info: { autoReset: true, render: { calls: 0, drawCalls: 12, triangles: 5000 }, reset() {} },
      init: async () => {},
      setPixelRatio: () => {},
      setSize: () => {},
      renderAsync: vi.fn(async () => {
        callOrder.push('render');
      }),
      render: vi.fn(() => {
        callOrder.push('render');
      }),
      dispose: vi.fn(),
    };

    const engine = await FS01Renderer.create({
      container: { clientWidth: 1280, clientHeight: 720 } as unknown as HTMLElement,
      renderBackend: 'webgl2',
      width: 1280,
      height: 720,
      assets: fakeAssets,
      rendererFactory: {
        create(params) {
          createdParams.push(params);
          return mockRenderer;
        },
      },
      autoAssemble: false,
    });

    // preserveDrawingBuffer must remain false
    expect(createdParams[0]?.preserveDrawingBuffer).toBe(false);

    // Read-only helpers
    expect(engine.getActiveBackend()).toBe('webgl2');
    expect(engine.getCanvas()).toBe(fakeDomCanvas);
    expect(engine.getCamera()).toBe(engine.cameraController.camera);
    expect(engine.getViewportSize()).toEqual({ width: 1280, height: 720 });
    expect(engine.getLastFrameStats().backend).toBe('webgl2');

    // Zero-alloc projection: target center maps to viewport center
    engine.cameraController.setPreset('threeQuarter', { immediate: true });
    engine.cameraController.update(0);
    const snap = engine.cameraController.getSnapshot();
    const out: ProjectedScreenPoint = { x: -1, y: -1, z: -1, visible: false };
    const projected = engine.projectWorldToScreen(snap.target, out);
    expect(projected).toBe(out);
    expect(projected.visible).toBe(true);
    expect(projected.x).toBeCloseTo(640, 0);
    expect(projected.y).toBeCloseTo(360, 0);

    // Point behind camera is marked invisible
    const camPos = snap.position;
    const camTarget = snap.target;
    const behindPoint: readonly [number, number, number] = [
      camPos[0] + (camPos[0] - camTarget[0]) * 2,
      camPos[1] + (camPos[1] - camTarget[1]) * 2,
      camPos[2] + (camPos[2] - camTarget[2]) * 2,
    ];
    expect(engine.projectWorldToScreen(behindPoint, out).visible).toBe(false);

    // Non-finite guard
    expect(engine.projectWorldToScreen([Number.NaN, 0, 0], out)).toEqual({
      x: 0,
      y: 0,
      z: 2,
      visible: false,
    });

    // WebGPU [0, 1] clip-space Z convention works identically
    const cam = engine.getCamera();
    cam.coordinateSystem = THREE.WebGPUCoordinateSystem;
    cam.updateProjectionMatrix();
    const gpuProjected = projectWorldPointToScreen(snap.target, cam, 1280, 720, out);
    expect(gpuProjected.visible).toBe(true);
    expect(gpuProjected.z).toBeGreaterThanOrEqual(0);
    expect(gpuProjected.z).toBeLessThanOrEqual(1);
    expect(projectWorldPointToScreen(behindPoint, cam, 1280, 720, out).visible).toBe(false);

    // Road-frame projection respects roadGroup slope/bank tilt
    await engine.renderFrame(null, 0, DEFAULT_RIG_CONFIG);
    const flatFront = engine.projectRoadToScreen([1.7, 0.355, 0]);
    await engine.renderFrame(null, 0, {
      ...DEFAULT_RIG_CONFIG,
      condition: { ...DEFAULT_RIG_CONFIG.condition, slope: 12 },
    });
    const slopedFront = engine.projectRoadToScreen([1.7, 0.355, 0]);
    expect(slopedFront.visible).toBe(true);
    expect(slopedFront.y).toBeLessThan(flatFront.y - 5);

    // Frame capture fallback when document is undefined (Node): renders before source.toBlob
    callOrder.length = 0;
    const directBlob = await engine.captureFrameBlob('image/png');
    expect(directBlob.type).toBe('image/png');
    expect(callOrder).toEqual(['render', 'source.toBlob:image/png']);

    // Frame capture with DOM 2D canvas snapshot (browser path): renders -> drawImage -> toBlob -> releases temp canvas
    const drawImageSpy = vi.fn((_src: unknown, _x: number, _y: number, _w: number, _h: number) => {
      callOrder.push('drawImage');
    });
    const createdCanvases: Array<{
      width: number;
      height: number;
      getContext: (kind: string) => { drawImage: typeof drawImageSpy } | null;
      toBlob: (cb: (b: Blob | null) => void, mime?: string, quality?: number) => void;
    }> = [];
    const origDocument = (globalThis as { document?: unknown }).document;
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: (tag: string) => {
          if (tag !== 'canvas') throw new Error(`Unexpected tag ${tag}`);
          const c = {
            width: 0,
            height: 0,
            getContext: (kind: string) => (kind === '2d' ? { drawImage: drawImageSpy } : null),
            toBlob: (cb: (b: Blob | null) => void, mime = 'image/png', quality?: number) => {
              callOrder.push(`snapshot.toBlob:${mime}:${quality ?? 'default'}`);
              cb(new Blob(['png-bytes'], { type: mime }));
            },
          };
          createdCanvases.push(c);
          return c;
        },
      },
    });

    try {
      callOrder.length = 0;
      const snapCanvas = await engine.captureFrameCanvas({ width: 640, height: 360 });
      expect(snapCanvas.width).toBe(640);
      expect(snapCanvas.height).toBe(360);
      expect(drawImageSpy).toHaveBeenCalledWith(fakeDomCanvas, 0, 0, 640, 360);
      expect(callOrder).toEqual(['render', 'drawImage']);

      callOrder.length = 0;
      const blob = await engine.captureFrameBlob('image/webp', 0.9);
      expect(blob.type).toBe('image/webp');
      expect(callOrder).toEqual(['render', 'drawImage', 'snapshot.toBlob:image/webp:0.9']);
      // Temporary snapshot canvas released after toBlob encoding
      const tempCanvas = createdCanvases[createdCanvases.length - 1]!;
      expect(tempCanvas.width).toBe(0);
      expect(tempCanvas.height).toBe(0);
    } finally {
      if (origDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument });
      }
    }

    // Post-dispose guards
    engine.dispose();
    await expect(engine.captureFrameCanvas()).rejects.toThrow('RendererEngine is disposed');
    await expect(engine.captureFrameBlob()).rejects.toThrow('RendererEngine is disposed');
    expect(engine.projectWorldToScreen([0, 0, 0], out).visible).toBe(false);
    expect(engine.projectRoadToScreen([0, 0, 0], out).visible).toBe(false);

    envTex.dispose();
  });
});
