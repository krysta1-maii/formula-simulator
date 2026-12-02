import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as THREE from 'three/webgpu';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLifecycleTracker, disposeSharedKtx2Loaders, loadR2Assets } from '../src/index';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(TEST_DIR, '../../asset-pipeline/assets');

afterEach(() => {
  disposeSharedKtx2Loaders();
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
  return { manifestBuf, glbBytes, envGzBytes, toArrayBuffer };
}

describe('R2 asset loader failure short-circuit and immediate texture tracking (R4-F37)', () => {
  it('short-circuits remaining KTX2 fetches/transcodes when GLB fails early', async () => {
    const { manifestBuf, envGzBytes, toArrayBuffer } = await loadFixtures();
    let ktx2FetchCount = 0;
    let ktx2ParseCount = 0;

    vi.spyOn(KTX2Loader.prototype, 'parse').mockImplementation(async (_buffer, onLoad) => {
      ktx2ParseCount += 1;
      setTimeout(() => {
        onLoad?.(new THREE.Texture() as any);
      }, 15);
    });

    const tracker = createLifecycleTracker();
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: tracker,
        ktx2Concurrency: 2,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) return manifestBuf.slice(0);
          if (url.endsWith('.glb')) {
            throw new Error('Early GLB fetch failure');
          }
          if (url.endsWith('studio-env.bin')) return toArrayBuffer(envGzBytes);
          if (url.endsWith('.ktx2')) {
            ktx2FetchCount += 1;
            await new Promise((r) => setTimeout(r, 15));
            return new ArrayBuffer(4);
          }
          throw new Error(`Unexpected URL ${url}`);
        },
      }),
    ).rejects.toThrow('Early GLB fetch failure');

    // Only the initial concurrency batch should have started before GLB failure stopped the KTX2 workers.
    expect(ktx2FetchCount).toBeLessThanOrEqual(4);
    expect(ktx2ParseCount).toBeLessThanOrEqual(4);
    expect(tracker.getStats().totalActive).toBe(0);
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('registers newly parsed KTX2 texture for rollback before trackTexture/metadata so throw leaks 0 textures', async () => {
    const { manifestBuf, glbBytes, envGzBytes, toArrayBuffer } = await loadFixtures();
    const disposedTextures: unknown[] = [];

    vi.spyOn(KTX2Loader.prototype, 'parse').mockImplementation(async (_buffer, onLoad) => {
      const tex = new THREE.Texture();
      const origDispose = tex.dispose.bind(tex);
      tex.dispose = () => {
        disposedTextures.push(tex);
        origDispose();
      };
      onLoad?.(tex as any);
    });

    const tracker = createLifecycleTracker();
    const origTrackTexture = tracker.trackTexture.bind(tracker);
    let trackCount = 0;
    vi.spyOn(tracker, 'trackTexture').mockImplementation((tex: any, label?: string) => {
      trackCount += 1;
      if (label?.startsWith('r2:') && label !== 'r2:studio-env' && trackCount >= 2) {
        throw new Error('Simulated trackTexture failure');
      }
      return origTrackTexture(tex, label);
    });

    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: tracker,
        ktx2Concurrency: 1,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) return manifestBuf.slice(0);
          if (url.endsWith('.glb')) return toArrayBuffer(glbBytes);
          if (url.endsWith('studio-env.bin')) return toArrayBuffer(envGzBytes);
          if (url.endsWith('.ktx2')) return new ArrayBuffer(4);
          throw new Error(`Unexpected URL ${url}`);
        },
      }),
    ).rejects.toThrow('Simulated trackTexture failure');

    // The texture that threw during trackTexture MUST still have been disposed during rollback.
    expect(disposedTextures.length).toBeGreaterThanOrEqual(1);
    expect(tracker.getStats().totalActive).toBe(0);
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('rejects stalled KTX2 transcodes on timeout and disposes any late texture with 0 leaks', async () => {
    const { manifestBuf, glbBytes, envGzBytes, toArrayBuffer } = await loadFixtures();
    const lateDisposed: unknown[] = [];
    let lateResolve: ((tex: any) => void) | null = null;

    vi.spyOn(KTX2Loader.prototype, 'parse').mockImplementation((_buffer, onLoad) => {
      // Simulate basis_transcoder.js Embind failing inside a blob worker without invoking onError.
      if (!lateResolve && onLoad) {
        lateResolve = onLoad;
      }
      return undefined as any;
    });

    const tracker = createLifecycleTracker();
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: tracker,
        ktx2Concurrency: 2,
        ktx2TimeoutMs: 40,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) return manifestBuf.slice(0);
          if (url.endsWith('.glb')) return toArrayBuffer(glbBytes);
          if (url.endsWith('studio-env.bin')) return toArrayBuffer(envGzBytes);
          if (url.endsWith('.ktx2')) return new ArrayBuffer(4);
          throw new Error(`Unexpected URL ${url}`);
        },
      }),
    ).rejects.toThrow(/KTX2 texture transcode timed out after 40 ms/);

    // A late-arriving texture after timeout must be immediately disposed rather than leaked.
    const lateTex = new THREE.Texture();
    const origDispose = lateTex.dispose.bind(lateTex);
    lateTex.dispose = () => {
      lateDisposed.push(lateTex);
      origDispose();
    };
    (lateResolve as ((tex: any) => void) | null)?.(lateTex);
    expect(lateDisposed).toContain(lateTex);
    expect(tracker.getStats().totalActive).toBe(0);
    expect(tracker.getStats().leakCount).toBe(0);
  });

  it('fails fast when a KTX2 worker emits an error event instead of hanging forever', async () => {
    const { manifestBuf, glbBytes, envGzBytes, toArrayBuffer } = await loadFixtures();

    vi.spyOn(KTX2Loader.prototype, 'parse').mockImplementation(function (this: any) {
      const listeners = new Map<string, Array<(ev: any) => void>>();
      const fakeWorker = {
        addEventListener(type: string, cb: (ev: any) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        postMessage() {},
        terminate() {},
      };
      this.workerPool.setWorkerCreator(() => fakeWorker);
      const created = this.workerPool.workerCreator();
      queueMicrotask(() => {
        for (const cb of listeners.get('error') ?? []) {
          cb({ message: "EvalError: Refused to evaluate a string as JavaScript ('unsafe-eval')" });
        }
      });
      void created;
      return undefined as any;
    });

    const tracker = createLifecycleTracker();
    await expect(
      loadR2Assets({
        assetBaseUrl: '/assets',
        lifecycle: tracker,
        ktx2Concurrency: 1,
        ktx2TimeoutMs: 5_000,
        fetcher: async (url: string) => {
          if (url.endsWith('manifest.v1.json')) return manifestBuf.slice(0);
          if (url.endsWith('.glb')) return toArrayBuffer(glbBytes);
          if (url.endsWith('studio-env.bin')) return toArrayBuffer(envGzBytes);
          if (url.endsWith('.ktx2')) return new ArrayBuffer(4);
          throw new Error(`Unexpected URL ${url}`);
        },
      }),
    ).rejects.toThrow(/KTX2 transcoder worker failed: EvalError/);

    expect(tracker.getStats().totalActive).toBe(0);
    expect(tracker.getStats().leakCount).toBe(0);
  });
});
