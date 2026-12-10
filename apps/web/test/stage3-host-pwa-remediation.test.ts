import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtocolException } from '@fs01/protocol';
import {
  CACHE_PREFIX,
  ISOLATION_HEADERS,
  hasIsolationHeaders,
  injectPrecacheManifest,
  scheduleDeferredServiceWorkerRegistration,
} from '../src/platform/pwa';
import {
  SWEEP_FINAL_FRAME_VERSION,
  SWEEP_FRAME_CELL_BATCH,
  SWEEP_FRAME_FINAL_RESULT,
  decodeSweepCellBatchFrame,
  decodeSweepFinalResultFrame,
  finishDesktopSmoke,
  startDesktopSmokeDriverIfConfigured,
  tauriInvoke,
  tauriInvokeRaw,
  type WorkbenchSmokeHost,
} from '../src/platform/desktop';
import { getRuntimeDesktopHostBridge } from '../src/runtime/desktop-host-bridge';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(HERE, '..');
const REPO_ROOT = resolve(WEB_DIR, '../..');
const PUBLIC_SW_PATH = join(WEB_DIR, 'public/sw.js');

function createSwHarness() {
  const template = readFileSync(PUBLIC_SW_PATH, 'utf8');
  const cacheStorageMap = new Map<string, Map<string, Response>>();
  const matchReturnedInstances = new Map<string, Response>();

  const openCache = async (name: string) => {
    if (!cacheStorageMap.has(name)) cacheStorageMap.set(name, new Map());
    const store = cacheStorageMap.get(name)!;
    return {
      async put(req: string | Request, res: Response) {
        const key = typeof req === 'string' ? req : req.url;
        store.set(key, res);
      },
      async match(req: string | Request) {
        const rawKey = typeof req === 'string' ? req : req.url;
        const cleanKey = rawKey.split('?')[0]!;
        const found = store.get(rawKey) ?? store.get(cleanKey);
        if (!found) return undefined;
        const cloned = found.clone();
        matchReturnedInstances.set(`${name}::${cleanKey}`, cloned);
        return cloned;
      },
      async keys() {
        return Array.from(store.keys()).map((url) => new Request(url));
      },
    };
  };

  const boot = (
    version: string,
    assets: string[],
    fetcher: (input: string | Request, init?: RequestInit) => Promise<Response>,
  ) => {
    const injected = injectPrecacheManifest(template, { version, assets });
    const listeners = new Map<string, Array<(e: any) => void>>();
    let skipWaitingCount = 0;
    let claimCount = 0;
    const sandbox: Record<string, unknown> = {
      URL,
      Request,
      Response,
      Headers,
      Set,
      Promise,
      Array,
      Object,
      Error,
      caches: {
        open: openCache,
        keys: async () => Array.from(cacheStorageMap.keys()),
        delete: async (k: string) => cacheStorageMap.delete(k),
      },
      fetch: fetcher,
      location: { origin: 'http://127.0.0.1:4173' },
      addEventListener: (type: string, fn: (e: any) => void) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type)!.push(fn);
      },
      skipWaiting: async () => {
        skipWaitingCount += 1;
      },
      clients: {
        claim: async () => {
          claimCount += 1;
        },
      },
    };
    sandbox.self = sandbox;
    vm.runInNewContext(injected, sandbox);

    const triggerLifecycle = async (type: 'install' | 'activate') => {
      const pending: Promise<unknown>[] = [];
      for (const fn of listeners.get(type) ?? []) {
        fn({ waitUntil: (p: Promise<unknown>) => pending.push(p) });
      }
      await Promise.all(pending);
    };

    const sendMessage = async (data: unknown, withPort = false) => {
      const pending: Promise<unknown>[] = [];
      let reply: unknown = null;
      const ports = withPort ? [{ postMessage: (msg: unknown) => { reply = msg; } }] : [];
      for (const fn of listeners.get('message') ?? []) {
        fn({
          data,
          ports,
          waitUntil: (p: Promise<unknown>) => pending.push(p),
        });
      }
      await Promise.all(pending);
      return reply;
    };

    const handleFetch = async (
      request: Request | Record<string, unknown>,
      opts: { captureWaitUntil?: boolean } = {},
    ): Promise<{ response: Response; waitUntilPromises: Promise<unknown>[] }> => {
      let responsePromise: Promise<Response> | null = null;
      const waitUntilPromises: Promise<unknown>[] = [];
      for (const fn of listeners.get('fetch') ?? []) {
        const event: Record<string, unknown> = {
          request,
          respondWith: (p: Promise<Response>) => {
            responsePromise = p;
          },
        };
        if (opts.captureWaitUntil) {
          event.waitUntil = (p: Promise<unknown>) => {
            waitUntilPromises.push(p);
          };
        }
        fn(event);
      }
      expect(responsePromise).not.toBeNull();
      const response = await responsePromise!;
      return { response, waitUntilPromises };
    };

    return {
      triggerLifecycle,
      sendMessage,
      handleFetch,
      getSkipWaitingCount: () => skipWaitingCount,
      getClaimCount: () => claimCount,
    };
  };

  return {
    cacheStorageMap,
    matchReturnedInstances,
    boot,
    precacheKeys: () =>
      Array.from(cacheStorageMap.keys()).filter((key) => key.startsWith(CACHE_PREFIX)),
  };
}

function makeIsolatedResponse(body: string, contentType: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': contentType,
      ...ISOLATION_HEADERS,
    },
  });
}

describe('DH-P1-02 & DH-P1-03: PWA controlled 2-gen update lifecycle & CodeCache preservation', () => {
  it('survives v1 -> v2 -> v1 -> v3 rollback chain via explicit generation metadata and retains hashed media/fonts only', async () => {
    const harness = createSwHarness();
    const files = new Map<string, Response>();
    const setFiles = (entries: Record<string, [string, string]>) => {
      files.clear();
      for (const [path, [body, ct]] of Object.entries(entries)) {
        files.set(path, makeIsolatedResponse(body, ct));
      }
    };
    const fetcher = async (input: string | Request) => {
      const url = typeof input === 'string' ? input : input.url;
      const path = new URL(url).pathname;
      const found = files.get(path);
      return found ? found.clone() : makeIsolatedResponse('Not Found', 'text/plain', 404);
    };

    setFiles({
      '/index.html': ['<html>v1</html>', 'text/html; charset=utf-8'],
      '/assets/font-aaaa1111.woff2': ['FONT-V1', 'font/woff2'],
      '/assets/plate-aaaa1111.mp4': ['VIDEO-V1', 'video/mp4'],
      '/assets/hero-aaaa1111.webp': ['IMG-V1', 'image/webp'],
      '/assets/fs01-2026-car.glb': ['GLB-V1', 'model/gltf-binary'],
      '/assets/basis/basis_transcoder.wasm': ['BASIS-V1', 'application/wasm'],
      '/assets/manifest.v1.json': ['{"ver":"v1"}', 'application/json'],
    });
    const sw1 = harness.boot('v0.12.0-11111111', Array.from(files.keys()), fetcher);
    await sw1.triggerLifecycle('install');
    expect(sw1.getSkipWaitingCount()).toBe(0);
    await sw1.triggerLifecycle('activate');
    expect(harness.precacheKeys()).toEqual(['fs01-pwa-precache-v0.12.0-11111111']);

    setFiles({
      '/index.html': ['<html>v2</html>', 'text/html; charset=utf-8'],
      '/assets/font-bbbb2222.woff2': ['FONT-V2', 'font/woff2'],
      '/assets/fs01-2026-car.glb': ['GLB-V2', 'model/gltf-binary'],
      '/assets/manifest.v1.json': ['{"ver":"v2"}', 'application/json'],
    });
    const sw2 = harness.boot('v0.12.1-22222222', Array.from(files.keys()), fetcher);
    await sw2.triggerLifecycle('install');
    expect(sw2.getSkipWaitingCount()).toBe(0);
    const ack2 = await sw2.sendMessage({ type: 'FS01_SW_SKIP_WAITING' }, true);
    expect(sw2.getSkipWaitingCount()).toBe(1);
    expect(ack2).toMatchObject({ type: 'FS01_SW_SKIP_WAITING_ACK', version: 'v0.12.1-22222222' });
    await sw2.triggerLifecycle('activate');

    setFiles({
      '/index.html': ['<html>v1</html>', 'text/html; charset=utf-8'],
      '/assets/font-aaaa1111.woff2': ['FONT-V1', 'font/woff2'],
      '/assets/plate-aaaa1111.mp4': ['VIDEO-V1', 'video/mp4'],
      '/assets/hero-aaaa1111.webp': ['IMG-V1', 'image/webp'],
      '/assets/fs01-2026-car.glb': ['GLB-V1', 'model/gltf-binary'],
      '/assets/basis/basis_transcoder.wasm': ['BASIS-V1', 'application/wasm'],
      '/assets/manifest.v1.json': ['{"ver":"v1"}', 'application/json'],
    });
    const sw1Rollback = harness.boot('v0.12.0-11111111', Array.from(files.keys()), fetcher);
    await sw1Rollback.triggerLifecycle('install');
    await sw1Rollback.triggerLifecycle('activate');

    setFiles({
      '/index.html': ['<html>v3</html>', 'text/html; charset=utf-8'],
      '/assets/font-cccc3333.woff2': ['FONT-V3', 'font/woff2'],
      '/assets/manifest.v1.json': ['{"ver":"v3"}', 'application/json'],
    });
    const sw3 = harness.boot('v0.12.2-33333333', Array.from(files.keys()), fetcher);
    await sw3.triggerLifecycle('install');
    await sw3.triggerLifecycle('activate');

    expect(harness.precacheKeys()).toEqual([
      'fs01-pwa-precache-v0.12.0-11111111',
      'fs01-pwa-precache-v0.12.2-33333333',
    ]);
    expect(harness.cacheStorageMap.has('fs01-pwa-precache-v0.12.1-22222222')).toBe(false);

    const prevFont = await sw3.handleFetch(new Request('http://127.0.0.1:4173/assets/font-aaaa1111.woff2'));
    expect(prevFont.response.status).toBe(200);
    expect(await prevFont.response.text()).toBe('FONT-V1');

    const prevVideo = await sw3.handleFetch(new Request('http://127.0.0.1:4173/assets/plate-aaaa1111.mp4'));
    expect(prevVideo.response.status).toBe(200);
    expect(await prevVideo.response.text()).toBe('VIDEO-V1');

    const prevImg = await sw3.handleFetch(new Request('http://127.0.0.1:4173/assets/hero-aaaa1111.webp'));
    expect(prevImg.response.status).toBe(200);
    expect(await prevImg.response.text()).toBe('IMG-V1');

    const unhashedGlb = await sw3.handleFetch(new Request('http://127.0.0.1:4173/assets/fs01-2026-car.glb'));
    expect(unhashedGlb.response.status).toBe(404);

    const unhashedBasis = await sw3.handleFetch(new Request('http://127.0.0.1:4173/assets/basis/basis_transcoder.wasm'));
    expect(unhashedBasis.response.status).toBe(404);
  });

  it('preserves exact cached Response identity for CodeCache and avoids unnecessary clone/tee on network fallback', async () => {
    const harness = createSwHarness();
    let cloneCalls = 0;
    const rawNetworkResponses = new Map<string, Response>();

    const fetcher = async (input: string | Request) => {
      const url = typeof input === 'string' ? input : input.url;
      const res = makeIsolatedResponse(`payload:${url}`, 'application/wasm');
      const origClone = res.clone.bind(res);
      res.clone = () => {
        cloneCalls += 1;
        return origClone();
      };
      rawNetworkResponses.set(url, res);
      return res;
    };

    const sw = harness.boot(
      'v0.12.0-codecache1',
      ['/index.html', '/assets/app-1234abcd.wasm'],
      fetcher,
    );
    await sw.triggerLifecycle('install');
    await sw.triggerLifecycle('activate');

    const cachedFetch = await sw.handleFetch(new Request('http://127.0.0.1:4173/assets/app-1234abcd.wasm'));
    const expectedInstance = harness.matchReturnedInstances.get(
      'fs01-pwa-precache-v0.12.0-codecache1::http://127.0.0.1:4173/assets/app-1234abcd.wasm',
    );
    expect(cachedFetch.response).toBe(expectedInstance);
    expect(hasIsolationHeaders(cachedFetch.response.headers)).toBe(true);

    cloneCalls = 0;
    const dynamicUrl = 'http://127.0.0.1:4173/api/live';
    const nonCacheable = await sw.handleFetch(new Request(dynamicUrl), { captureWaitUntil: true });
    expect(cloneCalls).toBe(0);
    expect(nonCacheable.response).toBe(rawNetworkResponses.get(dynamicUrl));
    expect(nonCacheable.waitUntilPromises).toHaveLength(0);

    cloneCalls = 0;
    const lazyUrl = 'http://127.0.0.1:4173/assets/lazy-chunk-abcd1234.js';
    const runtimeCacheable = await sw.handleFetch(new Request(lazyUrl), { captureWaitUntil: true });
    expect(cloneCalls).toBe(1);
    expect(runtimeCacheable.response).toBe(rawNetworkResponses.get(lazyUrl));
    expect(runtimeCacheable.waitUntilPromises).toHaveLength(1);
    await Promise.all(runtimeCacheable.waitUntilPromises);
    expect(harness.cacheStorageMap.get('fs01-pwa-precache-v0.12.0-codecache1')?.has(lazyUrl)).toBe(true);
  });

  it('register.ts coordinates updatefound, waiting handshake, controllerchange, and listener cleanup', async () => {
    const swListeners = new Map<string, Set<() => void>>();
    const regListeners = new Map<string, Set<() => void>>();
    const workerListeners = new Map<string, Set<() => void>>();
    const postedMessages: unknown[] = [];

    const installingWorker = {
      state: 'installing',
      postMessage: vi.fn((msg: unknown) => {
        postedMessages.push(msg);
      }),
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!workerListeners.has(type)) workerListeners.set(type, new Set());
        workerListeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        workerListeners.get(type)?.delete(fn);
      }),
    };

    const registration = {
      installing: null as unknown,
      waiting: null as unknown,
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!regListeners.has(type)) regListeners.set(type, new Set());
        regListeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        regListeners.get(type)?.delete(fn);
      }),
    };

    const swContainer = {
      controller: {} as ServiceWorker,
      register: vi.fn(async () => registration as unknown as ServiceWorkerRegistration),
      addEventListener: vi.fn((type: string, fn: () => void) => {
        if (!swListeners.has(type)) swListeners.set(type, new Set());
        swListeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: () => void) => {
        swListeners.get(type)?.delete(fn);
      }),
    };

    const onUpdateAvailable = vi.fn();
    const onControllerChange = vi.fn();
    const timers: Array<() => void> = [];
    let clock = 500;

    const handle = scheduleDeferredServiceWorkerRegistration({
      env: { protocol: 'https:', hostname: 'fs01.app', isSecureContext: true, hasServiceWorkerApi: true },
      windowTarget: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        __FS01_BOOT__: { appReadyMs: 400 },
      },
      serviceWorker: swContainer,
      now: () => clock,
      setTimeoutFn: ((fn: () => void) => {
        timers.push(fn);
        return 1 as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutFn: vi.fn() as unknown as typeof clearTimeout,
      onUpdateAvailable,
      onControllerChange,
    });

    timers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(handle.getSnapshot().state).toBe('registered');
    expect(handle.getSnapshot().updateStatus).toBe('none');
    expect(await handle.applyUpdate()).toBe(false);

    registration.installing = installingWorker;
    for (const fn of regListeners.get('updatefound') ?? []) fn();
    expect(handle.getSnapshot().updateStatus).toBe('installing');
    expect(handle.getSnapshot().updateAvailable).toBe(false);

    installingWorker.state = 'installed';
    registration.waiting = installingWorker;
    for (const fn of workerListeners.get('statechange') ?? []) fn();
    expect(handle.getSnapshot().updateStatus).toBe('waiting');
    expect(handle.getSnapshot().updateAvailable).toBe(true);
    expect(onUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(postedMessages).toHaveLength(0);

    expect(await handle.applyUpdate()).toBe(true);
    expect(postedMessages).toEqual([{ type: 'FS01_SW_SKIP_WAITING' }]);
    expect(handle.getSnapshot().updateStatus).toBe('activating');
    expect(await handle.applyUpdate()).toBe(false);

    clock = 900;
    for (const fn of swListeners.get('controllerchange') ?? []) fn();
    expect(handle.getSnapshot().updateStatus).toBe('activated');
    expect(handle.getSnapshot().updateAvailable).toBe(false);
    expect(handle.getSnapshot().controllerChangedAtMs).toBe(900);
    expect(onControllerChange).toHaveBeenCalledTimes(1);

    handle.dispose();
    expect(regListeners.get('updatefound')?.size ?? 0).toBe(0);
    expect(swListeners.get('controllerchange')?.size ?? 0).toBe(0);
  });
});

describe('DH-P1-04, HOST-01, DH-P2-09, DH-P2-10, CI-P2-03: Desktop security & bounds hardening', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('honors timeoutMs in tauriInvoke, tauriInvokeRaw, and RuntimeDesktopHostBridge without forwarding timeoutMs to internals', async () => {
    vi.useFakeTimers();
    const invokeSpy = vi.fn(() => new Promise(() => undefined));
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: invokeSpy,
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
      },
      location: { protocol: 'tauri:', hostname: 'localhost' },
    };

    const p1 = tauriInvoke('fs01_run_preset_comparison', { requestJson: '{}' }, { timeoutMs: 120 });
    const p1Expect = expect(p1).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: expect.stringContaining('timed out after 120ms'),
    });
    await vi.advanceTimersByTimeAsync(121);
    await p1Expect;
    expect(invokeSpy).toHaveBeenCalledWith('fs01_run_preset_comparison', { requestJson: '{}' }, undefined);

    const p2 = tauriInvokeRaw('fs01_save_binary_file', new Uint8Array([1, 2, 3]), { 'x-fs01-format': 'csv' }, 75);
    const p2Expect = expect(p2).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: expect.stringContaining('timed out after 75ms'),
    });
    await vi.advanceTimersByTimeAsync(76);
    await p2Expect;

    const bridge = getRuntimeDesktopHostBridge();
    expect(bridge).not.toBeNull();
    const p3 = bridge!.invoke('fs01_run_preset_comparison', { requestJson: '{}' }, { timeoutMs: 50 });
    const p3Expect = expect(p3).rejects.toMatchObject({
      code: 'E_INTERNAL',
      message: expect.stringContaining('timed out after 50ms'),
    });
    await vi.advanceTimersByTimeAsync(51);
    await p3Expect;
  });

  it('rejects nx * ny overflow, truncated frames, and malformed metadata before allocation in native sweep decoder', () => {
    const overflowBuf = new ArrayBuffer(64);
    const ov = new DataView(overflowBuf);
    ov.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
    ov.setUint8(1, 0);
    ov.setUint16(2, SWEEP_FINAL_FRAME_VERSION, true);
    ov.setUint32(4, 0x4000_0000, true);
    ov.setUint32(8, 0x4000_0000, true);
    ov.setUint32(12, 1, true);
    ov.setUint32(16, 0, true);
    ov.setUint32(20, 500, true);
    ov.setUint32(24, 2, true);
    new Uint8Array(overflowBuf, 32, 2).set(new TextEncoder().encode('{}'));
    expect(() => decodeSweepFinalResultFrame(overflowBuf)).toThrow(ProtocolException);

    const hugeAllocBuf = new ArrayBuffer(64);
    const hv = new DataView(hugeAllocBuf);
    hv.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
    hv.setUint8(1, 0);
    hv.setUint16(2, SWEEP_FINAL_FRAME_VERSION, true);
    hv.setUint32(4, 65536, true);
    hv.setUint32(8, 65536, true);
    hv.setUint32(12, 4, true);
    hv.setUint32(16, 0, true);
    hv.setUint32(20, 500, true);
    hv.setUint32(24, 2, true);
    new Uint8Array(hugeAllocBuf, 32, 2).set(new TextEncoder().encode('{}'));
    expect(() => decodeSweepFinalResultFrame(hugeAllocBuf)).toThrow(/Truncated|overflow/i);

    const badStatusBuf = new ArrayBuffer(64);
    const sv = new DataView(badStatusBuf);
    sv.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
    sv.setUint8(1, 9);
    sv.setUint16(2, SWEEP_FINAL_FRAME_VERSION, true);
    expect(() => decodeSweepFinalResultFrame(badStatusBuf)).toThrow(/status byte/i);

    const badBatchBuf = new ArrayBuffer(24);
    const bv = new DataView(badBatchBuf);
    bv.setUint8(0, SWEEP_FRAME_CELL_BATCH);
    bv.setUint16(2, 1, true);
    bv.setUint32(4, 1, true);
    bv.setUint32(8, 1, true);
    bv.setUint32(12, 1024, true);
    expect(() => decodeSweepCellBatchFrame(badBatchBuf)).toThrow(ProtocolException);
  });

  it('disables desktop smoke driver and finishDesktopSmoke unless VITE_FS01_DESKTOP_SMOKE === "1"', async () => {
    const invokeSpy = vi.fn();
    (globalThis as { window?: unknown }).window = {
      __TAURI_INTERNALS__: {
        invoke: invokeSpy,
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
      },
      location: { protocol: 'tauri:', hostname: 'localhost' },
    };

    const dummyHost = {} as WorkbenchSmokeHost;
    startDesktopSmokeDriverIfConfigured(dummyHost);
    await finishDesktopSmoke({ ok: true }, 0);
    expect(invokeSpy).not.toHaveBeenCalled();
  });

  it('locks Decision 6, HOST-01, and CI-P2-03 static configuration invariants across desktop & CI files', () => {
    const cargoToml = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/Cargo.toml'), 'utf8');
    expect(cargoToml).toMatch(/^\s*desktop-smoke\s*=\s*\[\s*\]/m);
    const defaultLine = cargoToml.match(/^\s*default\s*=\s*\[[^\]]*\]/m)?.[0] ?? '';
    expect(defaultLine).not.toContain('desktop-smoke');

    const buildRs = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/build.rs'), 'utf8');
    expect(buildRs).toContain('AppManifest::new()');
    expect(buildRs).toContain('.commands(APP_COMMANDS)');
    expect(buildRs).toContain('#[cfg(not(feature = "desktop-smoke"))]');
    expect(buildRs).toContain('#[cfg(feature = "desktop-smoke")]');

    const capJson = JSON.parse(
      readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/capabilities/default.json'), 'utf8'),
    ) as { permissions: string[] };
    expect(capJson.permissions).toContain('default');

    const libRs = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8');
    expect(libRs).toMatch(/#\[cfg\(feature = "desktop-smoke"\)\]\s*#\[tauri::command\]\s*fn fs01_finish_smoke/);
    expect(libRs).toContain('sweep_for_page_load.reset_session();');
    expect(libRs).toContain('episode_for_page_load.reset_session();');
    expect(libRs).toContain('preset_compare_for_page_load.reset_session();');

    const fileIoRs = readFileSync(join(REPO_ROOT, 'apps/desktop/src-tauri/src/file_io.rs'), 'utf8');
    expect(fileIoRs).not.toContain('std::env::temp_dir');
    expect(fileIoRs).toContain('symlink_metadata');
    expect(fileIoRs).toContain('sync_parent_dir');

    const ciYml = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(ciYml).toContain('pnpm --dir packages/asset-pipeline test');
    expect(ciYml).toContain('--features desktop-smoke');
  });
});
