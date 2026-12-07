import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
  CACHE_PREFIX,
  ISOLATION_HEADERS,
  buildPrecacheManifest,
  canonicalizeCachePathname,
  hasIsolationHeaders,
  injectPrecacheManifest,
  isRemoteUrl,
  isTauriHost,
  normalizeLocalAssetUrl,
  scheduleDeferredServiceWorkerRegistration,
  shouldRegisterServiceWorker,
  withIsolationHeaders,
} from '../src/platform/pwa';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = resolve(HERE, '..');
const PUBLIC_DIR = join(WEB_DIR, 'public');

describe('PWA host detection & Tauri mutual exclusion (§8.6.4)', () => {
  it('detects all Tauri desktop host variants and skips SW registration', () => {
    const tauriCases = [
      { protocol: 'tauri:', hostname: 'localhost', href: 'tauri://localhost/', hasServiceWorkerApi: true },
      { protocol: 'http:', hostname: 'tauri.localhost', href: 'http://tauri.localhost/', hasServiceWorkerApi: true },
      { protocol: 'https:', hostname: 'tauri.localhost', href: 'https://tauri.localhost/', hasServiceWorkerApi: true },
      { protocol: 'https:', hostname: 'app.tauri.localhost', href: 'https://app.tauri.localhost/', hasServiceWorkerApi: true },
      { protocol: 'https:', hostname: 'fs01.local', hasTauriInternals: true, hasServiceWorkerApi: true, isSecureContext: true },
      { protocol: 'https:', hostname: 'fs01.local', hasTauriGlobal: true, hasServiceWorkerApi: true, isSecureContext: true },
    ];

    for (const env of tauriCases) {
      expect(isTauriHost(env)).toBe(true);
      expect(shouldRegisterServiceWorker(env)).toEqual({ allowed: false, reason: 'tauri-host' });

      const register = vi.fn();
      const handle = scheduleDeferredServiceWorkerRegistration({
        env,
        serviceWorker: { register },
        windowTarget: {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
      });
      expect(handle.getSnapshot().state).toBe('skipped');
      expect(handle.getSnapshot().reason).toBe('tauri-host');
      expect(register).not.toHaveBeenCalled();
    }
  });

  it('allows HTTPS and localhost HTTP web origins while rejecting file: and insecure remote HTTP', () => {
    expect(
      shouldRegisterServiceWorker({
        protocol: 'https:',
        hostname: 'sim.example.org',
        isSecureContext: true,
        hasServiceWorkerApi: true,
      }),
    ).toEqual({ allowed: true, reason: 'ok' });

    expect(
      shouldRegisterServiceWorker({
        protocol: 'http:',
        hostname: '127.0.0.1',
        isSecureContext: true,
        hasServiceWorkerApi: true,
      }),
    ).toEqual({ allowed: true, reason: 'ok' });

    expect(
      shouldRegisterServiceWorker({
        protocol: 'http:',
        hostname: 'localhost',
        isSecureContext: true,
        hasServiceWorkerApi: true,
      }),
    ).toEqual({ allowed: true, reason: 'ok' });

    expect(
      shouldRegisterServiceWorker({
        protocol: 'file:',
        hostname: '',
        isSecureContext: false,
        hasServiceWorkerApi: true,
      }),
    ).toEqual({ allowed: false, reason: 'unsupported-protocol' });

    expect(
      shouldRegisterServiceWorker({
        protocol: 'http:',
        hostname: 'example.com',
        isSecureContext: false,
        hasServiceWorkerApi: true,
      }),
    ).toEqual({ allowed: false, reason: 'insecure-context' });

    expect(
      shouldRegisterServiceWorker({
        protocol: 'https:',
        hostname: 'sim.example.org',
        isSecureContext: true,
        hasServiceWorkerApi: false,
      }),
    ).toEqual({ allowed: false, reason: 'unsupported-api' });
  });
});

describe('Deferred idle Service Worker registration (R5-G07)', () => {
  it('never registers before fs01-app-ready, then defers via timer + requestIdleCallback', async () => {
    const listeners = new Map<string, Set<() => void>>();
    const timers: Array<{ id: number; fn: () => void; ms: number }> = [];
    const idleQueue: Array<{ id: number; fn: () => void; timeout: number }> = [];
    let clock = 100;
    let nextId = 1;

    const register = vi.fn(async () => ({} as ServiceWorkerRegistration));
    const win = {
      addEventListener(type: string, listener: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
      requestIdleCallback(cb: () => void, opts?: { timeout: number }) {
        const id = nextId++;
        idleQueue.push({ id, fn: cb, timeout: opts?.timeout ?? 0 });
        return id;
      },
      cancelIdleCallback(id: number) {
        const idx = idleQueue.findIndex((item) => item.id === id);
        if (idx >= 0) idleQueue.splice(idx, 1);
      },
      __FS01_BOOT__: { appReadyMs: null as number | null },
      __FS01_PWA__: undefined,
    };

    const handle = scheduleDeferredServiceWorkerRegistration({
      env: { protocol: 'http:', hostname: '127.0.0.1', isSecureContext: true, hasServiceWorkerApi: true },
      windowTarget: win,
      serviceWorker: { register },
      now: () => clock,
      minDelayAfterAppReadyMs: 60,
      idleTimeoutMs: 500,
      setTimeoutFn: ((fn: () => void, ms?: number) => {
        const id = nextId++;
        timers.push({ id, fn, ms: ms ?? 0 });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutFn: ((id: ReturnType<typeof setTimeout>) => {
        const idx = timers.findIndex((t) => t.id === (id as unknown as number));
        if (idx >= 0) timers.splice(idx, 1);
      }) as typeof clearTimeout,
    });

    expect(handle.getSnapshot().state).toBe('waiting-app-ready');
    expect(register).not.toHaveBeenCalled();
    expect(timers).toHaveLength(0);

    // Emit fs01-app-ready at t = 420 ms
    clock = 420;
    win.__FS01_BOOT__.appReadyMs = 420;
    for (const cb of listeners.get('fs01-app-ready') ?? []) cb();

    expect(handle.getSnapshot().state).toBe('scheduled-idle');
    expect(handle.getSnapshot().appReadyObservedAtMs).toBe(420);
    expect(register).not.toHaveBeenCalled();
    expect(timers).toHaveLength(1);
    expect(timers[0]!.ms).toBe(60);

    // Fire macrotask delay -> schedules idle callback
    clock = 480;
    timers.shift()!.fn();
    expect(register).not.toHaveBeenCalled();
    expect(idleQueue).toHaveLength(1);
    expect(idleQueue[0]!.timeout).toBe(500);

    // Fire idle callback -> invokes navigator.serviceWorker.register strictly after app-ready
    clock = 515;
    idleQueue.shift()!.fn();
    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/', updateViaCache: 'none' });

    await Promise.resolve();
    await Promise.resolve();

    const snap = handle.getSnapshot();
    expect(snap.state).toBe('registered');
    expect(snap.registerCalledAtMs).toBe(515);
    expect(snap.registerCalledAtMs!).toBeGreaterThan(snap.appReadyObservedAtMs!);
    expect(snap.registeredAtMs).toBeGreaterThanOrEqual(515);
  });

  it('cancels pending registration cleanly on dispose()', () => {
    const timers: Array<{ id: number; fn: () => void }> = [];
    let nextId = 1;
    const register = vi.fn();
    const win = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __FS01_BOOT__: { appReadyMs: 250 },
    };

    const handle = scheduleDeferredServiceWorkerRegistration({
      env: { protocol: 'https:', hostname: 'fs01.app', isSecureContext: true, hasServiceWorkerApi: true },
      windowTarget: win,
      serviceWorker: { register },
      setTimeoutFn: ((fn: () => void) => {
        const id = nextId++;
        timers.push({ id, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      }) as typeof setTimeout,
      clearTimeoutFn: ((id: ReturnType<typeof setTimeout>) => {
        const idx = timers.findIndex((t) => t.id === (id as unknown as number));
        if (idx >= 0) timers.splice(idx, 1);
      }) as typeof clearTimeout,
    });

    expect(timers).toHaveLength(1);
    handle.dispose();
    expect(timers).toHaveLength(0);
    expect(register).not.toHaveBeenCalled();
  });
});

describe('COOP/COEP/CORP response header preservation & precache manifest', () => {
  it('preserves content headers and ensures COOP/COEP/CORP on cached/fallback responses', async () => {
    const raw = new Response('<html>ok</html>', {
      status: 200,
      statusText: 'OK',
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Custom-Tag': 'fs01',
      },
    });
    expect(hasIsolationHeaders(raw.headers)).toBe(false);

    const wrapped = withIsolationHeaders(raw);
    expect(hasIsolationHeaders(wrapped.headers)).toBe(true);
    expect(wrapped.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(wrapped.headers.get('x-custom-tag')).toBe('fs01');
    expect(wrapped.headers.get('cross-origin-opener-policy')).toBe(ISOLATION_HEADERS['Cross-Origin-Opener-Policy']);
    expect(wrapped.headers.get('cross-origin-embedder-policy')).toBe(ISOLATION_HEADERS['Cross-Origin-Embedder-Policy']);
    expect(wrapped.headers.get('cross-origin-resource-policy')).toBe(ISOLATION_HEADERS['Cross-Origin-Resource-Policy']);
    expect(await wrapped.text()).toBe('<html>ok</html>');

    const empty = withIsolationHeaders(new Response(null, { status: 204 }));
    expect(empty.status).toBe(204);
    expect(hasIsolationHeaders(empty.headers)).toBe(true);
  });

  it('builds deterministic local-only precache manifests and rejects remote URLs', () => {
    const entriesA = [
      { path: 'assets/studio-env.bin', sha256: 'a'.repeat(64), bytes: 416514 },
      { path: 'index.html', sha256: 'b'.repeat(64), bytes: 700 },
      { path: 'sw.js', sha256: 'c'.repeat(64), bytes: 5000 },
      { path: 'assets/app.js.map', sha256: 'd'.repeat(64), bytes: 999 },
      { path: 'manifest.webmanifest', sha256: 'e'.repeat(64), bytes: 800 },
    ];
    const entriesB = [...entriesA].reverse();

    const mA = buildPrecacheManifest(entriesA);
    const mB = buildPrecacheManifest(entriesB);
    expect(mA).toEqual(mB);
    expect(mA.cacheName).toBe(`${CACHE_PREFIX}${mA.version}`);
    expect(mA.assets).toEqual(['/assets/studio-env.bin', '/index.html', '/manifest.webmanifest']);
    expect(mA.totalBytes).toBe(416514 + 700 + 800);

    expect(isRemoteUrl('https://cdn.example.com/a.js')).toBe(true);
    expect(isRemoteUrl('//cdn.example.com/a.js')).toBe(true);
    expect(isRemoteUrl('/assets/index.js')).toBe(false);
    expect(() => normalizeLocalAssetUrl('https://cdn.example.com/font.woff2')).toThrow(/Remote URL/);
    expect(() => normalizeLocalAssetUrl('../secret.txt')).toThrow(/Unsafe/);
    expect(canonicalizeCachePathname('/')).toBe('/index.html');
    expect(canonicalizeCachePathname('/assets/a.wasm')).toBe('/assets/a.wasm');
  });

  it('executes injected public/sw.js offline lifecycle with COOP/COEP/CORP intact', async () => {
    const template = readFileSync(join(PUBLIC_DIR, 'sw.js'), 'utf8');
    const injected = injectPrecacheManifest(template, {
      version: 'v0.8.0-0123456789abcdef',
      assets: ['/index.html', '/assets/app.js', '/manifest.webmanifest'],
    });
    expect(injected).toContain('v0.8.0-0123456789abcdef');
    expect(injected).not.toContain('__FS01_PRECACHE_VERSION__');
    expect(injected).not.toContain('__FS01_PRECACHE_MANIFEST__');

    // Minimal ServiceWorkerGlobalScope sandbox to verify install, activate, offline fetch & status message.
    const cacheStorageMap = new Map<string, Map<string, Response>>();
    cacheStorageMap.set('fs01-pwa-precache-stale-oldest', new Map());
    cacheStorageMap.set('fs01-pwa-precache-prev-release', new Map([
      [
        'http://127.0.0.1:4173/assets/physics.worker-a1b2c3d4.js',
        new Response('/* prev worker */', {
          status: 200,
          headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
        }),
      ],
    ]));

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
          return found ? found.clone() : undefined;
        },
        async keys() {
          return Array.from(store.keys()).map((url) => new Request(url));
        },
      };
    };

    const listeners = new Map<string, Array<(e: any) => void>>();
    const precacheFetchInitLog: Array<{ url: string; init: RequestInit | undefined }> = [];
    let online = true;
    let skipWaitingCalled = false;
    let claimCalled = false;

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
      fetch: async (input: string | Request, init?: RequestInit) => {
        if (!online) throw new TypeError('Failed to fetch (offline)');
        const url = typeof input === 'string' ? input : input.url;
        if (typeof input === 'string') {
          precacheFetchInitLog.push({ url, init });
        }
        if (url.endsWith('/index.html')) {
          return new Response('<!doctype html><title>FS-01</title>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          });
        }
        return new Response(`asset:${url}`, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      },
      location: { origin: 'http://127.0.0.1:4173' },
      addEventListener: (type: string, fn: (e: any) => void) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type)!.push(fn);
      },
      skipWaiting: async () => { skipWaitingCalled = true; },
      clients: {
        claim: async () => { claimCalled = true; },
      },
    };
    sandbox.self = sandbox;

    vm.runInNewContext(injected, sandbox);

    // 1. Install -> precaches all 3 assets with cache: 'reload' and COOP/COEP/CORP
    const installPromises: Promise<unknown>[] = [];
    for (const fn of listeners.get('install') ?? []) {
      fn({ waitUntil: (p: Promise<unknown>) => installPromises.push(p) });
    }
    await Promise.all(installPromises);
    expect(skipWaitingCalled).toBe(true);
    expect(precacheFetchInitLog).toHaveLength(3);
    for (const entry of precacheFetchInitLog) {
      expect(entry.init).toEqual({ credentials: 'same-origin', cache: 'reload' });
    }

    // 2. Activate -> retains at most 1 preceding cache (two-gen buffer), prunes older caches, and claims clients
    const activatePromises: Promise<unknown>[] = [];
    for (const fn of listeners.get('activate') ?? []) {
      fn({ waitUntil: (p: Promise<unknown>) => activatePromises.push(p) });
    }
    await Promise.all(activatePromises);
    expect(claimCalled).toBe(true);
    expect(cacheStorageMap.has('fs01-pwa-precache-stale-oldest')).toBe(false);
    expect(cacheStorageMap.has('fs01-pwa-precache-prev-release')).toBe(true);
    expect(cacheStorageMap.get('fs01-pwa-precache-v0.8.0-0123456789abcdef')?.size).toBe(3);

    // 3. Go offline and test root navigation & subresource fetch
    online = false;
    let navResponsePromise: Promise<Response> | null = null;
    for (const fn of listeners.get('fetch') ?? []) {
      fn({
        request: new Request('http://127.0.0.1:4173/', { method: 'GET' }),
        respondWith: (p: Promise<Response>) => { navResponsePromise = p; },
      });
    }
    const navRes = await navResponsePromise!;
    expect(navRes.status).toBe(200);
    expect(hasIsolationHeaders(navRes.headers)).toBe(true);
    expect(await navRes.text()).toContain('FS-01');

    // 4. Offline SPA navigation fallback for unknown route -> cached /index.html with isolation headers
    let fallbackPromise: Promise<Response> | null = null;
    for (const fn of listeners.get('fetch') ?? []) {
      fn({
        request: {
          url: 'http://127.0.0.1:4173/session/offline',
          method: 'GET',
          mode: 'navigate',
          destination: 'document',
        },
        respondWith: (p: Promise<Response>) => { fallbackPromise = p; },
      });
    }
    const fallbackRes = await fallbackPromise!;
    expect(fallbackRes.status).toBe(200);
    expect(hasIsolationHeaders(fallbackRes.headers)).toBe(true);

    // 5. Status message probe
    const reply = await new Promise<any>((resolveReply) => {
      for (const fn of listeners.get('message') ?? []) {
        fn({
          data: { type: 'FS01_SW_STATUS' },
          ports: [{ postMessage: (msg: any) => resolveReply(msg) }],
        });
      }
    });
    expect(reply).toMatchObject({
      type: 'FS01_SW_STATUS_REPLY',
      version: 'v0.8.0-0123456789abcdef',
      expectedCount: 3,
      cachedCount: 3,
      maxRetainedPreviousCaches: 1,
      retainedPreviousCaches: ['fs01-pwa-precache-prev-release'],
    });
  });

  it('HOST-03: retains immediately preceding hashed chunks across A->B upgrade while keeping navigation strictly on active version, then prunes A on B->C', async () => {
    const template = readFileSync(join(PUBLIC_DIR, 'sw.js'), 'utf8');
    const cacheStorageMap = new Map<string, Map<string, Response>>();
    const originFiles = new Map<string, { body: string; contentType: string }>([
      ['/index.html', { body: '<!doctype html><title>FS-01 vA</title>', contentType: 'text/html; charset=utf-8' }],
      ['/assets/index-aaaa1111.js', { body: 'export const ver = "A";', contentType: 'text/javascript; charset=utf-8' }],
      ['/assets/physics.worker-aaaa1111.js', { body: 'self.postMessage("worker-A");', contentType: 'text/javascript; charset=utf-8' }],
      ['/assets/fs01_wasm_bg-aaaa1111.wasm', { body: 'WASM-A', contentType: 'application/wasm' }],
      ['/assets/manifest.v1.json', { body: '{"ver":"A"}', contentType: 'application/json' }],
    ]);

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
          return found ? found.clone() : undefined;
        },
        async keys() {
          return Array.from(store.keys()).map((url) => new Request(url));
        },
      };
    };

    const bootSw = (version: string, assets: string[]) => {
      const injected = injectPrecacheManifest(template, { version, assets });
      const listeners = new Map<string, Array<(e: any) => void>>();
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
        fetch: async (input: string | Request) => {
          const rawUrl = typeof input === 'string' ? input : input.url;
          const pathname = new URL(rawUrl).pathname;
          const file = originFiles.get(pathname);
          if (!file) {
            return new Response('Not Found', { status: 404, statusText: 'Not Found' });
          }
          return new Response(file.body, {
            status: 200,
            headers: { 'Content-Type': file.contentType },
          });
        },
        location: { origin: 'http://127.0.0.1:4173' },
        addEventListener: (type: string, fn: (e: any) => void) => {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type)!.push(fn);
        },
        skipWaiting: async () => undefined,
        clients: { claim: async () => undefined },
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
      const handleFetch = async (request: Request | Record<string, unknown>): Promise<Response> => {
        let responsePromise: Promise<Response> | null = null;
        for (const fn of listeners.get('fetch') ?? []) {
          fn({
            request,
            respondWith: (p: Promise<Response>) => { responsePromise = p; },
          });
        }
        expect(responsePromise).not.toBeNull();
        return responsePromise!;
      };
      return { triggerLifecycle, handleFetch };
    };

    // Deploy A & activate
    const swA = bootSw('v0.10.0-aaaa1111', Array.from(originFiles.keys()));
    await swA.triggerLifecycle('install');
    await swA.triggerLifecycle('activate');
    expect(Array.from(cacheStorageMap.keys())).toEqual(['fs01-pwa-precache-v0.10.0-aaaa1111']);

    // Deploy B: origin removes A's hashed chunks and publishes B's files
    originFiles.clear();
    originFiles.set('/index.html', { body: '<!doctype html><title>FS-01 vB</title>', contentType: 'text/html; charset=utf-8' });
    originFiles.set('/assets/index-bbbb2222.js', { body: 'export const ver = "B";', contentType: 'text/javascript; charset=utf-8' });
    originFiles.set('/assets/physics.worker-bbbb2222.js', { body: 'self.postMessage("worker-B");', contentType: 'text/javascript; charset=utf-8' });
    originFiles.set('/assets/fs01_wasm_bg-bbbb2222.wasm', { body: 'WASM-B', contentType: 'application/wasm' });
    originFiles.set('/assets/manifest.v1.json', { body: '{"ver":"B"}', contentType: 'application/json' });

    const swB = bootSw('v0.10.1-bbbb2222', Array.from(originFiles.keys()));
    await swB.triggerLifecycle('install');
    await swB.triggerLifecycle('activate');

    // Two-generation buffer: both A (previous) and B (active) exist
    expect(Array.from(cacheStorageMap.keys())).toEqual([
      'fs01-pwa-precache-v0.10.0-aaaa1111',
      'fs01-pwa-precache-v0.10.1-bbbb2222',
    ]);

    // Already-open vA tab lazily requests vA worker & wasm chunks -> read-only fallback hits A cache with isolation headers!
    const oldWorkerRes = await swB.handleFetch(
      new Request('http://127.0.0.1:4173/assets/physics.worker-aaaa1111.js', { method: 'GET' }),
    );
    expect(oldWorkerRes.status).toBe(200);
    expect(hasIsolationHeaders(oldWorkerRes.headers)).toBe(true);
    expect(await oldWorkerRes.text()).toBe('self.postMessage("worker-A");');

    const oldWasmRes = await swB.handleFetch(
      new Request('http://127.0.0.1:4173/assets/fs01_wasm_bg-aaaa1111.wasm', { method: 'GET' }),
    );
    expect(oldWasmRes.status).toBe(200);
    expect(hasIsolationHeaders(oldWasmRes.headers)).toBe(true);
    expect(await oldWasmRes.text()).toBe('WASM-A');

    // Strictly read-only: vB cache must NOT be polluted by vA hashed chunks
    expect(cacheStorageMap.get('fs01-pwa-precache-v0.10.1-bbbb2222')?.has('http://127.0.0.1:4173/assets/physics.worker-aaaa1111.js')).toBe(false);

    // Document navigation MUST ALWAYS use active vB cache, never vA
    const navRes = await swB.handleFetch({
      url: 'http://127.0.0.1:4173/',
      method: 'GET',
      mode: 'navigate',
      destination: 'document',
    });
    expect(navRes.status).toBe(200);
    expect(await navRes.text()).toContain('FS-01 vB');

    // Mutable /assets/manifest.v1.json MUST ALWAYS serve active vB
    const manifestRes = await swB.handleFetch(
      new Request('http://127.0.0.1:4173/assets/manifest.v1.json', { method: 'GET' }),
    );
    expect(await manifestRes.text()).toBe('{"ver":"B"}');

    // Deploy C -> A is pruned, only B (previous) + C (active) remain; missing A chunk returns 404 (never cached)
    originFiles.clear();
    originFiles.set('/index.html', { body: '<!doctype html><title>FS-01 vC</title>', contentType: 'text/html; charset=utf-8' });
    originFiles.set('/assets/physics.worker-cccc3333.js', { body: 'self.postMessage("worker-C");', contentType: 'text/javascript; charset=utf-8' });
    const swC = bootSw('v0.10.2-cccc3333', Array.from(originFiles.keys()));
    await swC.triggerLifecycle('install');
    await swC.triggerLifecycle('activate');

    expect(Array.from(cacheStorageMap.keys())).toEqual([
      'fs01-pwa-precache-v0.10.1-bbbb2222',
      'fs01-pwa-precache-v0.10.2-cccc3333',
    ]);
    const expiredChunkRes = await swC.handleFetch(
      new Request('http://127.0.0.1:4173/assets/physics.worker-aaaa1111.js', { method: 'GET' }),
    );
    expect(expiredChunkRes.status).toBe(404);
    expect(cacheStorageMap.get('fs01-pwa-precache-v0.10.2-cccc3333')?.has('http://127.0.0.1:4173/assets/physics.worker-aaaa1111.js')).toBe(false);
  });

  it('guards runtime cache.put against 206, Range, Vary: *, non-static paths, and QuotaExceededError', async () => {
    const template = readFileSync(join(PUBLIC_DIR, 'sw.js'), 'utf8');
    const cacheVersion = 'v0.8.0-fedcba9876543210';
    const cacheName = `fs01-pwa-precache-${cacheVersion}`;
    const injected = injectPrecacheManifest(template, {
      version: cacheVersion,
      assets: ['/index.html', '/manifest.webmanifest'],
    });

    const cacheStorageMap = new Map<string, Map<string, Response>>();
    let failPutWith: Error | null = null;
    const putKeys: string[] = [];

    const openCache = async (name: string) => {
      if (!cacheStorageMap.has(name)) cacheStorageMap.set(name, new Map());
      const store = cacheStorageMap.get(name)!;
      return {
        async put(req: string | Request, res: Response) {
          const key = typeof req === 'string' ? req : req.url;
          putKeys.push(key);
          if (failPutWith) {
            throw failPutWith;
          }
          store.set(key, res);
        },
        async match(req: string | Request) {
          const rawKey = typeof req === 'string' ? req : req.url;
          const cleanKey = rawKey.split('?')[0]!;
          const found = store.get(rawKey) ?? store.get(cleanKey);
          return found ? found.clone() : undefined;
        },
        async keys() {
          return Array.from(store.keys()).map((url) => new Request(url));
        },
      };
    };

    const listeners = new Map<string, Array<(e: any) => void>>();
    const fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];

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
      fetch: async (input: string | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.url;
        fetchCalls.push({ url, init });
        if (url.endsWith('/assets/partial.bin')) {
          return new Response('part', {
            status: 206,
            statusText: 'Partial Content',
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Range': 'bytes 0-3/100',
            },
          });
        }
        if (url.endsWith('/assets/vary-star.js')) {
          return new Response('export const v = 1;', {
            status: 200,
            headers: {
              'Content-Type': 'text/javascript; charset=utf-8',
              Vary: 'Accept-Encoding, *',
            },
          });
        }
        if (url.endsWith('/assets/range-ok.bin')) {
          return new Response('full-or-range', {
            status: 200,
            headers: { 'Content-Type': 'application/octet-stream' },
          });
        }
        if (url.includes('/assets/cacheable-chunk.js')) {
          return new Response('export const chunk = true;', {
            status: 200,
            headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
          });
        }
        if (url.includes('/assets/quota-chunk.js')) {
          return new Response('export const quota = true;', {
            status: 200,
            headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
          });
        }
        return new Response(`ok:${url}`, {
          status: 200,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      },
      location: { origin: 'http://127.0.0.1:4173' },
      addEventListener: (type: string, fn: (e: any) => void) => {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type)!.push(fn);
      },
      skipWaiting: async () => undefined,
      clients: { claim: async () => undefined },
    };
    sandbox.self = sandbox;

    vm.runInNewContext(injected, sandbox);

    const runFetch = async (request: Request): Promise<Response> => {
      let responsePromise: Promise<Response> | null = null;
      for (const fn of listeners.get('fetch') ?? []) {
        fn({
          request,
          respondWith: (p: Promise<Response>) => { responsePromise = p; },
        });
      }
      expect(responsePromise).not.toBeNull();
      return responsePromise!;
    };

    // 1. Install verifies precacheAll uses cache: 'reload'
    const installPromises: Promise<unknown>[] = [];
    for (const fn of listeners.get('install') ?? []) {
      fn({ waitUntil: (p: Promise<unknown>) => installPromises.push(p) });
    }
    await Promise.all(installPromises);
    expect(fetchCalls).toHaveLength(2);
    for (const call of fetchCalls) {
      expect(call.init).toEqual({ credentials: 'same-origin', cache: 'reload' });
    }
    putKeys.length = 0;

    // 2. 206 Partial Content -> returns isolated response, never written to cache
    const partialRes = await runFetch(new Request('http://127.0.0.1:4173/assets/partial.bin', { method: 'GET' }));
    expect(partialRes.status).toBe(206);
    expect(hasIsolationHeaders(partialRes.headers)).toBe(true);
    expect(await partialRes.text()).toBe('part');
    expect(putKeys).toHaveLength(0);
    expect(cacheStorageMap.get(cacheName)?.has('http://127.0.0.1:4173/assets/partial.bin')).toBe(false);

    // 3. Request with Range header -> bypasses cache lookup and never writes to cache
    const rangeRes = await runFetch(
      new Request('http://127.0.0.1:4173/assets/range-ok.bin', {
        method: 'GET',
        headers: { Range: 'bytes=0-3' },
      }),
    );
    expect(rangeRes.status).toBe(200);
    expect(hasIsolationHeaders(rangeRes.headers)).toBe(true);
    expect(putKeys).toHaveLength(0);

    // 4. Vary: * response -> returns isolated response, never written to cache
    const varyRes = await runFetch(new Request('http://127.0.0.1:4173/assets/vary-star.js', { method: 'GET' }));
    expect(varyRes.status).toBe(200);
    expect(hasIsolationHeaders(varyRes.headers)).toBe(true);
    expect(await varyRes.text()).toBe('export const v = 1;');
    expect(putKeys).toHaveLength(0);

    // 5. Query-parameterized & non-static paths -> never cached (prevents unbounded growth)
    const queryRes = await runFetch(new Request('http://127.0.0.1:4173/assets/cacheable-chunk.js?v=123', { method: 'GET' }));
    expect(queryRes.status).toBe(200);
    expect(hasIsolationHeaders(queryRes.headers)).toBe(true);
    const dynamicRes = await runFetch(new Request('http://127.0.0.1:4173/api/session/42', { method: 'GET' }));
    expect(dynamicRes.status).toBe(200);
    expect(hasIsolationHeaders(dynamicRes.headers)).toBe(true);
    expect(putKeys).toHaveLength(0);

    // 6. Clean static same-origin 200 asset -> cached cleanly
    const cleanRes = await runFetch(new Request('http://127.0.0.1:4173/assets/cacheable-chunk.js', { method: 'GET' }));
    expect(cleanRes.status).toBe(200);
    expect(hasIsolationHeaders(cleanRes.headers)).toBe(true);
    expect(await cleanRes.text()).toBe('export const chunk = true;');
    expect(putKeys).toEqual(['http://127.0.0.1:4173/assets/cacheable-chunk.js']);
    expect(cacheStorageMap.get(cacheName)?.has('http://127.0.0.1:4173/assets/cacheable-chunk.js')).toBe(true);

    // 7. cache.put throwing QuotaExceededError -> swallowed, isolated 200 response still succeeds
    const quotaErr = new Error('Storage quota exceeded');
    quotaErr.name = 'QuotaExceededError';
    failPutWith = quotaErr;
    const quotaRes = await runFetch(new Request('http://127.0.0.1:4173/assets/quota-chunk.js', { method: 'GET' }));
    expect(quotaRes.status).toBe(200);
    expect(hasIsolationHeaders(quotaRes.headers)).toBe(true);
    expect(await quotaRes.text()).toBe('export const quota = true;');
    expect(cacheStorageMap.get(cacheName)?.has('http://127.0.0.1:4173/assets/quota-chunk.js')).toBe(false);
  });
});

describe('Local PWA manifest & index.html zero-CDN hygiene', () => {
  it('verifies manifest.webmanifest references only existing local icons and zero remote URLs', () => {
    const rawManifest = readFileSync(join(PUBLIC_DIR, 'manifest.webmanifest'), 'utf8');
    expect(rawManifest).not.toMatch(/https?:\/\//i);
    const manifest = JSON.parse(rawManifest) as {
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{ src: string; type: string }>;
    };
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);
    for (const icon of manifest.icons) {
      expect(icon.src.startsWith('/')).toBe(true);
      expect(isRemoteUrl(icon.src)).toBe(false);
      const localPath = join(PUBLIC_DIR, icon.src.replace(/^\/+/, ''));
      expect(existsSync(localPath)).toBe(true);
      if (icon.type === 'image/png') {
        const bytes = readFileSync(localPath);
        expect(bytes[0]).toBe(0x89);
        expect(bytes[1]).toBe(0x50);
        expect(bytes[2]).toBe(0x4e);
        expect(bytes[3]).toBe(0x47);
      }
    }
  });

  it('verifies index.html links local manifest & icons with zero external CDN URLs', () => {
    const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    expect(html).toContain('<meta name="theme-color" content="#111214" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(html).not.toMatch(/https?:\/\//i);
  });
});
