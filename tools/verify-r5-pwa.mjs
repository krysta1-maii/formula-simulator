#!/usr/bin/env node
/**
 * R5-2 Incremental PWA Offline & Persistence Gate (v5.4 / R5-G06 / R5-G07)
 *
 * Verifies without duplicating full R3/R4 suites or adding external dependencies:
 * 1. Static dist/sw.js precache manifest completeness, determinism, and zero remote URLs.
 * 2. Strict deferred SW registration (R5-G07): navigator.serviceWorker.register() is NEVER
 *    called before fs01-shell-ready / fs01-app-ready, and occurs strictly after fs01-app-ready.
 * 3. True offline reload (CDP Network.emulateNetworkConditions({ offline: true }) + upstream
 *    HTTP server shut down) preserves COOP/COEP/CORP -> crossOriginIsolated === true &
 *    SharedArrayBuffer usable & transportMode === 'shared', restores persisted setup/condition/view
 *    100%, and runs live physics stepping, replay seek, oscilloscope 100 Hz sampling, and
 *    .fs01replay round-trip offline with 0 page/console/worker errors and 0 external requests.
 * 4. Non-isolated static host (no COOP/COEP headers) automatically falls back to §6.3
 *    transportMode === 'transferable' with full simulation functionality.
 * 5. Local production preview entry (`vite preview`) smoke test + zero external network requests.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserGate, sleep } from './browser-runner.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r5-pwa-report.json');

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.json', 'application/json; charset=utf-8'],
  ['.webmanifest', 'application/manifest+json; charset=utf-8'],
  ['.glb', 'model/gltf-binary'],
  ['.ktx2', 'image/ktx2'],
  ['.bin', 'application/octet-stream'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
  ['.ttf', 'font/ttf'],
]);

const checks = [];
function recordCheck(name, ok, detail = null) {
  const passed = Boolean(ok);
  checks.push({ name, ok: passed, detail });
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + JSON.stringify(detail) : ''}`);
  return passed;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

/**
 * Injected via Page.addScriptToEvaluateOnNewDocument before any page script executes.
 * Captures exact timing & boot-milestone state whenever navigator.serviceWorker.register() runs.
 */
const SW_TIMING_PROBE = `(() => {
  const probe = {
    calls: [],
    snapshot() {
      return {
        calls: this.calls.map((c) => ({ ...c })),
      };
    },
  };
  if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
    const origRegister = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = function (scriptURL, options) {
      const boot = window.__FS01_BOOT__ || null;
      const shellMarks = performance.getEntriesByName('fs01-shell-ready');
      const appMarks = performance.getEntriesByName('fs01-app-ready');
      probe.calls.push({
        calledAtMs: performance.now(),
        scriptURL: String(scriptURL),
        scope: options && options.scope ? String(options.scope) : null,
        shellReadyMsAtCall: boot && typeof boot.shellReadyMs === 'number' ? boot.shellReadyMs : null,
        appReadyMsAtCall: boot && typeof boot.appReadyMs === 'number' ? boot.appReadyMs : null,
        hasShellReadyMarkAtCall: shellMarks.length > 0,
        hasAppReadyMarkAtCall: appMarks.length > 0,
      });
      return origRegister(scriptURL, options);
    };
  }
  Object.defineProperty(window, '__FS01_R5_SW_PROBE__', {
    value: probe,
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;

async function walkFiles(dir, root = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(abs, root)));
    } else if (entry.isFile()) {
      out.push('/' + relative(root, abs).split(sep).join('/'));
    }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function startStaticServer(rootDir, { crossOriginIsolation = true } = {}) {
  const sockets = new Set();
  const serverErrors = [];
  let requestCount = 0;

  const server = createServer(async (req, res) => {
    requestCount += 1;
    const method = req.method || 'GET';
    let pathname = '/';
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = resolve(rootDir, rel);
      if (target !== rootDir && !target.startsWith(rootDir + sep)) {
        serverErrors.push({ method, pathname, status: 403 });
        res.writeHead(403).end('Forbidden');
        return;
      }
      const info = await stat(target);
      if (!info.isFile()) {
        serverErrors.push({ method, pathname, status: 404 });
        res.writeHead(404).end('Not found');
        return;
      }
      const body = await readFile(target);
      const headers = {
        'Content-Type': MIME.get(extname(target)) || 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': pathname === '/sw.js' ? 'no-cache' : 'public, max-age=60',
        'X-Content-Type-Options': 'nosniff',
      };
      if (pathname === '/sw.js') {
        headers['Service-Worker-Allowed'] = '/';
      }
      if (crossOriginIsolation) {
        headers['Cross-Origin-Opener-Policy'] = 'same-origin';
        headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
        headers['Cross-Origin-Resource-Policy'] = 'same-origin';
      }
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? null : body);
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 404 : 500;
      serverErrors.push({ method, pathname, status });
      res.writeHead(status).end(status === 404 ? 'Not found' : 'Server error');
    }
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });

  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rej);
      res();
    });
  });

  const addr = server.address();
  let closed = false;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    getRequestCount: () => requestCount,
    serverErrors,
    async close() {
      if (closed) return;
      closed = true;
      await new Promise((res) => {
        server.close(() => res());
        for (const s of sockets) s.destroy();
      });
    },
  };
}

async function allocateFreePort() {
  const srv = createNetServer();
  await new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen(0, '127.0.0.1', () => res());
  });
  const port = srv.address().port;
  await new Promise((res) => srv.close(() => res()));
  return port;
}

async function readDevToolsPort(profile, getStderr) {
  for (let i = 0; i < 120; i += 1) {
    try {
      const lines = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // wait
    }
    await sleep(100);
  }
  throw new Error('Timed out waiting for Chrome DevToolsActivePort: ' + getStderr().slice(-800));
}

const GLOBAL_TIMEOUT_MS = Number(process.env.FS_VERIFY_TIMEOUT_MS) || 600_000;
const activeCleanups = new Set();

async function launchCdpChrome(chromePath, allowedOrigin, width = 1280, height = 800) {
  const profile = mkdtempSync(join(tmpdir(), 'fs-r5-pwa-'));
  const useHwGpu = process.env.FS_USE_HW_GPU === '1' || process.env.FS_USE_HW_GPU === 'true';
  const gpuFlags = useHwGpu
    ? ['--enable-unsafe-webgpu']
    : [
        '--enable-unsafe-webgpu',
        '--use-angle=vulkan',
        '--enable-features=Vulkan',
        '--use-vulkan=swiftshader',
        '--enable-unsafe-swiftshader',
      ];
  const child = spawn(chromePath, [
    '--headless=new',
    '--hide-scrollbars',
    '--mute-audio',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    ...gpuFlags,
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderrTail = '';
  child.stderr.on('data', (chunk) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-12000);
  });

  let socket = null;
  let socketClosed = false;
  let closed = false;
  const pending = new Map();

  const rejectPending = (reason) => {
    if (!pending.size) return;
    const error = new Error(reason);
    const entries = Array.from(pending.values());
    pending.clear();
    for (const req of entries) req.reject(error);
  };

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    socketClosed = true;
    activeCleanups.delete(cleanup);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    rejectPending('CDP session closed');
    try {
      if (socket) {
        socket.onclose = null;
        socket.onerror = null;
        socket.close();
      }
    } catch { /* ignore */ }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await sleep(150);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  activeCleanups.add(cleanup);
  const onSigInt = () => { cleanup().finally(() => process.exit(130)); };
  const onSigTerm = () => { cleanup().finally(() => process.exit(143)); };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  child.once('exit', (code, signal) => {
    if (!closed) {
      socketClosed = true;
      rejectPending(`Chrome exited unexpectedly (${signal || code})`);
    }
  });

  try {
    const port = await readDevToolsPort(profile, () => stderrTail);
    let target = null;
    for (let i = 0; i < 100; i += 1) {
      try {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
        target = list.find((t) => t.type === 'page');
        if (target?.webSocketDebuggerUrl) break;
      } catch {
        // retry
      }
      await sleep(100);
    }
    if (!target?.webSocketDebuggerUrl) throw new Error('Chrome page target unavailable');

    socket = await new Promise((res, rej) => {
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      ws.onopen = () => res(ws);
      ws.onerror = () => rej(new Error('CDP websocket connection failed'));
    });

    socket.onclose = (event) => {
      socketClosed = true;
      const code = event && typeof event.code === 'number' ? event.code : 'unknown';
      rejectPending(`CDP websocket closed (code ${code})`);
    };
    socket.onerror = () => {
      socketClosed = true;
      rejectPending('CDP websocket error');
    };

    let nextId = 0;
    const pageErrors = [];
    const consoleErrors = [];
    const workerErrors = [];
    const logErrors = [];
    const httpErrors = [];
    const networkFailures = [];
    const requestUrls = [];
    const externalRequests = [];
    const requestUrlById = new Map();

    const send = (method, params = {}, sessionId = undefined) => new Promise((resolvePromise, rejectPromise) => {
      if (closed || socketClosed || !socket || socket.readyState !== WebSocket.OPEN) {
        rejectPromise(new Error('CDP socket closed'));
        return;
      }
      const id = ++nextId;
      pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        pending.delete(id);
        rejectPromise(new Error(`CDP websocket send failed: ${error?.message || error}`));
      }
    });

    socket.onmessage = (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id) {
        const req = pending.get(msg.id);
        if (req) {
          pending.delete(msg.id);
          if (msg.error) req.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else req.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'Target.attachedToTarget') {
        const sid = msg.params?.sessionId;
        if (sid) {
          void send('Runtime.enable', {}, sid).catch(() => {});
          void send('Log.enable', {}, sid).catch(() => {});
        }
        return;
      }
      const isWorker = Boolean(msg.sessionId);
      if (msg.method === 'Network.requestWillBeSent') {
        const url = msg.params?.request?.url;
        const reqId = msg.params?.requestId;
        if (reqId && url) requestUrlById.set(reqId, url);
        if (url) {
          requestUrls.push(url);
          if (/^https?:\/\//i.test(url)) {
            try {
              const origin = new URL(url).origin;
              if (origin !== allowedOrigin) {
                externalRequests.push(url);
              }
            } catch {
              externalRequests.push(url);
            }
          }
        }
      } else if (msg.method === 'Network.loadingFailed' && !msg.params?.canceled) {
        const reqId = msg.params?.requestId;
        const failedUrl = (reqId && requestUrlById.get(reqId)) || 'unknown';
        networkFailures.push({
          url: failedUrl,
          type: msg.params?.type || 'net',
          errorText: msg.params?.errorText || 'failed',
        });
      } else if (msg.method === 'Network.responseReceived' && (msg.params?.response?.status ?? 0) >= 400) {
        const r = msg.params.response;
        httpErrors.push(`${r.status} ${r.url}`);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        const txt = d?.exception?.description || d?.text || 'Runtime exception';
        if (isWorker) workerErrors.push(txt);
        else pageErrors.push(txt);
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        if (isWorker) workerErrors.push(txt);
        else consoleErrors.push(txt);
      } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
        const e = msg.params.entry;
        const txt = `[${e.source || 'log'}] ${e.text || ''}${e.url ? ' (' + e.url + ')' : ''}`;
        if (isWorker) workerErrors.push(txt);
        else logErrors.push(txt);
      }
    };

    const evaluate = async (expression, { awaitPromise = true } = {}) => {
      const res = await send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise,
      });
      if (res.exceptionDetails) {
        const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
        throw new Error(desc);
      }
      return res.result?.value;
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Log.enable');
    await send('Network.enable');
    await send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: SW_TIMING_PROBE });

    return {
      send,
      evaluate,
      pageErrors,
      consoleErrors,
      workerErrors,
      logErrors,
      httpErrors,
      networkFailures,
      requestUrls,
      externalRequests,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function waitForAppReady(cdp, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const boot = await cdp.evaluate('window.__FS01_BOOT__ || null').catch(() => null);
    if (boot && typeof boot.shellReadyMs === 'number' && typeof boot.appReadyMs === 'number') {
      return boot;
    }
    await sleep(40);
  }
  const diag = await cdp.evaluate(`({
    boot: window.__FS01_BOOT__ || null,
    bootError: window.__FS01_WORKBENCH__?.store?.bootError?.() || null,
    pwa: window.__FS01_PWA__ || null,
  })`).catch(() => null);
  throw new Error(`Timed out waiting for fs01-app-ready: ${JSON.stringify(diag)}`);
}

async function waitForActivatedServiceWorker(cdp, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp.evaluate(`(async () => {
      if (!navigator.serviceWorker) return { supported: false };
      const pwa = window.__FS01_PWA__ || null;
      const reg = await navigator.serviceWorker.getRegistration('/');
      const active = reg && reg.active ? { state: reg.active.state, scriptURL: reg.active.scriptURL } : null;
      const controller = navigator.serviceWorker.controller
        ? { state: navigator.serviceWorker.controller.state, scriptURL: navigator.serviceWorker.controller.scriptURL }
        : null;
      let swStatus = null;
      const targetSw = reg?.active || navigator.serviceWorker.controller;
      if (targetSw && targetSw.state === 'activated') {
        swStatus = await new Promise((resolve) => {
          const ch = new MessageChannel();
          const timer = setTimeout(() => resolve(null), 2000);
          ch.port1.onmessage = (ev) => {
            clearTimeout(timer);
            resolve(ev.data);
          };
          targetSw.postMessage({ type: 'FS01_SW_STATUS' }, [ch.port2]);
        });
      }
      return {
        supported: true,
        pwa,
        active,
        controller,
        swStatus,
      };
    })()`).catch(() => null);

    if (
      state?.active?.state === 'activated'
      && state?.controller?.state === 'activated'
      && state?.swStatus
      && state.swStatus.expectedCount > 0
      && state.swStatus.cachedCount >= state.swStatus.expectedCount
    ) {
      return state;
    }
    await sleep(100);
  }
  const finalDiag = await cdp.evaluate(`(async () => ({
    pwa: window.__FS01_PWA__ || null,
    probe: window.__FS01_R5_SW_PROBE__?.snapshot?.() || null,
    reg: Boolean(await navigator.serviceWorker?.getRegistration?.('/')),
    controller: Boolean(navigator.serviceWorker?.controller),
  }))()`).catch(() => null);
  throw new Error(`Timed out waiting for activated SW & full precache: ${JSON.stringify(finalDiag)}`);
}

async function verifyStaticDistPwaBundle() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm -r build first`);
  assert(existsSync(join(DIST_DIR, 'sw.js')), 'apps/web/dist/sw.js missing');
  assert(existsSync(join(DIST_DIR, 'manifest.webmanifest')), 'apps/web/dist/manifest.webmanifest missing');

  const swText = await readFile(join(DIST_DIR, 'sw.js'), 'utf8');
  const htmlText = await readFile(join(DIST_DIR, 'index.html'), 'utf8');
  const manifestText = await readFile(join(DIST_DIR, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(manifestText);

  const versionMatch = /const PRECACHE_VERSION = '([^']+)';/.exec(swText);
  const assetsMatch = /const PRECACHE_ASSETS = (\[[\s\S]*?\]);/.exec(swText);
  assert(versionMatch && assetsMatch, 'Could not parse PRECACHE_VERSION / PRECACHE_ASSETS from dist/sw.js');
  const version = versionMatch[1];
  const precacheAssets = JSON.parse(assetsMatch[1]);

  const diskFiles = (await walkFiles(DIST_DIR)).filter((f) => f !== '/sw.js' && !f.endsWith('.map'));
  const missingFromPrecache = diskFiles.filter((f) => !precacheAssets.includes(f));
  const extraInPrecache = precacheAssets.filter((f) => !diskFiles.includes(f));
  const remoteInPrecache = precacheAssets.filter((f) => /^(?:https?:|\/\/)/i.test(f));

  const ktx2Count = precacheAssets.filter((f) => f.endsWith('.ktx2')).length;
  const wasmCount = precacheAssets.filter((f) => f.endsWith('.wasm')).length;
  const hasGlb = precacheAssets.includes('/assets/fs01-2026-car.glb');
  const hasEnv = precacheAssets.includes('/assets/studio-env.bin');
  const hasR2Manifest = precacheAssets.includes('/assets/manifest.v1.json');
  const hasWebManifest = precacheAssets.includes('/manifest.webmanifest');
  const hasIndexHtml = precacheAssets.includes('/index.html');
  const hasNoPlaceholders = !swText.includes('__FS01_PRECACHE_VERSION__') && !swText.includes('__FS01_PRECACHE_MANIFEST__');
  const zeroExternalInHtmlAndManifest = !/https?:\/\//i.test(htmlText) && !/https?:\/\//i.test(manifestText);

  const ok =
    hasNoPlaceholders
    && missingFromPrecache.length === 0
    && extraInPrecache.length === 0
    && remoteInPrecache.length === 0
    && ktx2Count === 20
    && wasmCount >= 2
    && hasGlb
    && hasEnv
    && hasR2Manifest
    && hasWebManifest
    && hasIndexHtml
    && zeroExternalInHtmlAndManifest
    && Array.isArray(manifest.icons)
    && manifest.icons.length >= 3;

  const summary = {
    version,
    precacheAssetCount: precacheAssets.length,
    diskAssetCount: diskFiles.length,
    ktx2Count,
    wasmCount,
    missingFromPrecache,
    extraInPrecache,
    remoteInPrecache,
    hasNoPlaceholders,
    zeroExternalInHtmlAndManifest,
  };
  recordCheck('static/dist-sw-precache-complete-and-local-only', ok, summary);
  return summary;
}

async function runIsolatedOfflineSuite(chromePath) {
  const server = await startStaticServer(DIST_DIR, { crossOriginIsolation: true });
  const cdp = await launchCdpChrome(chromePath, server.origin, 1280, 800);

  try {
    // Phase 1: Initial online load + strict deferred SW registration timing check (R5-G07)
    await cdp.send('Page.navigate', { url: server.origin + '/' });
    const firstBoot = await waitForAppReady(cdp);
    const swState = await waitForActivatedServiceWorker(cdp);
    const swProbe = await cdp.evaluate('window.__FS01_R5_SW_PROBE__.snapshot()');

    const firstCall = swProbe.calls[0] ?? null;
    const deferredOk =
      swProbe.calls.length === 1
      && firstCall !== null
      && firstCall.hasShellReadyMarkAtCall === true
      && firstCall.hasAppReadyMarkAtCall === true
      && typeof firstCall.appReadyMsAtCall === 'number'
      && firstCall.calledAtMs > firstBoot.shellReadyMs
      && firstCall.calledAtMs > firstBoot.appReadyMs;

    recordCheck('pwa/deferred-sw-registration-after-app-ready', deferredOk, {
      shellReadyMs: Number(firstBoot.shellReadyMs.toFixed(2)),
      appReadyMs: Number(firstBoot.appReadyMs.toFixed(2)),
      registerCalledAtMs: firstCall ? Number(firstCall.calledAtMs.toFixed(2)) : null,
      delayAfterAppReadyMs: firstCall ? Number((firstCall.calledAtMs - firstBoot.appReadyMs).toFixed(2)) : null,
      callCount: swProbe.calls.length,
      swVersion: swState.swStatus.version,
      cachedCount: swState.swStatus.cachedCount,
      expectedCount: swState.swStatus.expectedCount,
    });

    // Phase 2: Mutate setup / condition / view settings and verify persistence before going offline
    const persistedBefore = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.updateSetup({
        wheelRateF: 188,
        rideHeightF: 26,
        aeroLevel: 77,
        tireCompound: 'C5',
      });
      await store.updateCondition({
        venue: 'provingGround',
        regime: 'cruise',
        speedKph: 210,
        surfaceGrip: 1.32,
      });
      store.updateView({
        units: 'kg',
        xray: true,
        showLabels: true,
      });
      await store.setPlaybackRate(0.5);
      await new Promise((r) => setTimeout(r, 80));
      return {
        setup: {
          wheelRateF: store.setup().wheelRateF,
          rideHeightF: store.setup().rideHeightF,
          aeroLevel: store.setup().aeroLevel,
          tireCompound: store.setup().tireCompound,
        },
        condition: {
          venue: store.condition().venue,
          regime: store.condition().regime,
          speedKph: store.condition().speedKph,
          surfaceGrip: store.condition().surfaceGrip,
        },
        view: {
          units: store.view().units,
          xray: store.view().xray,
          showLabels: store.view().showLabels,
          playbackRate: store.playbackRate(),
        },
        storageKeysPresent: Boolean(localStorage.getItem('fs01.rig.setup.v3'))
          && Boolean(localStorage.getItem('fs01.rig.condition.v3'))
          && Boolean(localStorage.getItem('fs01.rig.view.v3')),
      };
    })()`);

    recordCheck(
      'pwa/pre-offline-settings-persisted',
      persistedBefore.storageKeysPresent
        && persistedBefore.setup.wheelRateF === 188
        && persistedBefore.condition.speedKph === 210
        && persistedBefore.view.units === 'kg'
        && persistedBefore.view.playbackRate === 0.5,
      persistedBefore,
    );

    // Phase 3: Go 100% OFFLINE — enable CDP offline emulation AND shut down the upstream HTTP server!
    const requestsBeforeOffline = server.getRequestCount();
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await server.close();

    // Reload completely offline from SW CacheStorage (ignoreCache: false so SW intercepts).
    await cdp.send('Page.reload', { ignoreCache: false });
    const offlineBoot = await waitForAppReady(cdp);

    const offlineDiag = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      let sabOk = false;
      try {
        sabOk = typeof SharedArrayBuffer === 'function' && new SharedArrayBuffer(64).byteLength === 64;
      } catch {
        sabOk = false;
      }
      return {
        controlledBySw: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
        crossOriginIsolated: window.crossOriginIsolated === true,
        sabOk,
        transport: store.transportMode(),
        backend: store.activeBackend(),
        restoredSetup: {
          wheelRateF: store.setup().wheelRateF,
          rideHeightF: store.setup().rideHeightF,
          aeroLevel: store.setup().aeroLevel,
          tireCompound: store.setup().tireCompound,
        },
        restoredCondition: {
          venue: store.condition().venue,
          regime: store.condition().regime,
          speedKph: store.condition().speedKph,
          surfaceGrip: store.condition().surfaceGrip,
        },
        restoredView: {
          units: store.view().units,
          xray: store.view().xray,
          showLabels: store.view().showLabels,
          playbackRate: store.playbackRate(),
        },
      };
    })()`);

    recordCheck(
      'pwa/offline-reload-boot-and-coop-coep-isolation',
      typeof offlineBoot.shellReadyMs === 'number'
        && typeof offlineBoot.appReadyMs === 'number'
        && offlineDiag.controlledBySw
        && offlineDiag.crossOriginIsolated
        && offlineDiag.sabOk
        && offlineDiag.transport === 'shared'
        && server.getRequestCount() === requestsBeforeOffline,
      {
        offlineShellReadyMs: Number(offlineBoot.shellReadyMs.toFixed(2)),
        offlineAppReadyMs: Number(offlineBoot.appReadyMs.toFixed(2)),
        controlledBySw: offlineDiag.controlledBySw,
        crossOriginIsolated: offlineDiag.crossOriginIsolated,
        sabOk: offlineDiag.sabOk,
        transport: offlineDiag.transport,
        backend: offlineDiag.backend,
        upstreamRequestsDuringOffline: server.getRequestCount() - requestsBeforeOffline,
      },
    );

    const persistenceRestoredOk =
      offlineDiag.restoredSetup.wheelRateF === 188
      && offlineDiag.restoredSetup.rideHeightF === 26
      && offlineDiag.restoredSetup.aeroLevel === 77
      && offlineDiag.restoredSetup.tireCompound === 'C5'
      && offlineDiag.restoredCondition.venue === 'provingGround'
      && offlineDiag.restoredCondition.regime === 'cruise'
      && offlineDiag.restoredCondition.speedKph === 210
      && offlineDiag.restoredCondition.surfaceGrip === 1.32
      && offlineDiag.restoredView.units === 'kg'
      && offlineDiag.restoredView.xray === true
      && offlineDiag.restoredView.showLabels === true
      && offlineDiag.restoredView.playbackRate === 0.5;
    recordCheck('pwa/offline-cross-session-persistence-restored', persistenceRestoredOk, {
      restoredSetup: offlineDiag.restoredSetup,
      restoredCondition: offlineDiag.restoredCondition,
      restoredView: offlineDiag.restoredView,
    });

    // Phase 4: Verify core simulation stepping, replay seek, oscilloscope 100 Hz sampling & .fs01replay round-trip OFFLINE
    const offlineFunctional = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const osc = window.__FS01_OSC__;

      // 1. Live stepping
      store.setOscilloscopeOpen(true);
      await store.setPlaybackRate(1);
      if (!store.running()) await store.play();
      const seqStart = store.telemetry.frameSeq();
      const tStart = store.telemetry.simTime();
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && (store.telemetry.frameSeq() <= seqStart + 3 || osc.controller.sampleCount() < 15)) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const seqAfterRun = store.telemetry.frameSeq();
      const tAfterRun = store.telemetry.simTime();
      const liveSamples = osc.controller.sampleCount();
      const isFiniteOk = store.telemetry.isFinite();
      const solverState = store.telemetry.solverState();

      // 2. Pause (wait for in-flight Worker step to settle) + ±10 ms step + replay session enter/exit
      await store.pause();
      const settleDeadline = Date.now() + 3000;
      let stableReads = 0;
      let prevT = store.telemetry.simTime();
      while (Date.now() < settleDeadline && stableReads < 3) {
        await new Promise((r) => setTimeout(r, 40));
        store.pullLatestFrame(true);
        const curT = store.telemetry.simTime();
        if (!store.running() && Math.abs(curT - prevT) < 1e-9) stableReads += 1;
        else stableReads = 0;
        prevT = curT;
      }
      const tPaused = store.telemetry.simTime();
      await store.stepFrame('forward');
      await new Promise((r) => setTimeout(r, 60));
      store.pullLatestFrame(true);
      const tStepFwd = store.telemetry.simTime();
      await store.stepFrame('backward');
      await new Promise((r) => setTimeout(r, 60));
      store.pullLatestFrame(true);
      const replayEntered = store.replaySession() !== null;
      const tStepBack1 = store.telemetry.simTime();
      await store.stepFrame('backward');
      await new Promise((r) => setTimeout(r, 60));
      store.pullLatestFrame(true);
      const tStepBack2 = store.telemetry.simTime();

      // 3. Offline .fs01replay export + re-import round-trip
      const exported = await osc.exportReplayFile('fs01replay', 'gzip', false);
      const exportBytes = exported && exported.data ? exported.data.byteLength : 0;
      let importSamples = 0;
      let seriesSamples = 0;
      if (exported && exported.data) {
        const imported = await osc.importReplayFile(exported.data);
        importSamples = imported?.session?.sampleCount ?? 0;
        seriesSamples = imported?.series?.sampleCount ?? 0;
      }
      await store.closeReplay();
      const exitedReplay = store.replaySession() === null;

      return {
        seqDelta: seqAfterRun - seqStart,
        timeDeltaSec: Number((tAfterRun - tStart).toFixed(4)),
        liveSamples,
        isFiniteOk,
        solverState,
        dtFwdMs: Number(((tStepFwd - tPaused) * 1000).toFixed(3)),
        dtBackEnterMs: Number(((tStepBack1 - tStepFwd) * 1000).toFixed(3)),
        dtBackReplayMs: Number(((tStepBack2 - tStepBack1) * 1000).toFixed(3)),
        replayEntered,
        exportBytes,
        importSamples,
        seriesSamples,
        exitedReplay,
      };
    })()`);

    const functionalOk =
      offlineFunctional.seqDelta > 0
      && offlineFunctional.timeDeltaSec > 0
      && offlineFunctional.liveSamples >= 15
      && offlineFunctional.isFiniteOk
      && offlineFunctional.solverState === 'ok'
      && Math.abs(offlineFunctional.dtFwdMs - 10.0) <= 0.5
      && offlineFunctional.dtBackEnterMs <= -2.0
      && offlineFunctional.dtBackEnterMs >= -20.5
      && Math.abs(offlineFunctional.dtBackReplayMs + 10.0) <= 0.5
      && offlineFunctional.replayEntered
      && offlineFunctional.exportBytes > 128
      && offlineFunctional.importSamples > 0
      && offlineFunctional.seriesSamples === offlineFunctional.importSamples
      && offlineFunctional.exitedReplay;
    recordCheck('pwa/offline-sim-replay-oscilloscope-functional', functionalOk, offlineFunctional);

    // Filter out browser-spec background SW soft-update check for /sw.js while offline
    const unexpectedNetFailures = cdp.networkFailures.filter((f) => !f.url.endsWith('/sw.js'));
    const errorsOk =
      cdp.pageErrors.length === 0
      && cdp.consoleErrors.length === 0
      && cdp.workerErrors.length === 0
      && cdp.logErrors.length === 0
      && cdp.httpErrors.length === 0
      && unexpectedNetFailures.length === 0
      && server.serverErrors.length === 0
      && cdp.externalRequests.length === 0;
    recordCheck('pwa/offline-zero-errors-and-zero-external-requests', errorsOk, {
      pageErrors: cdp.pageErrors,
      consoleErrors: cdp.consoleErrors,
      workerErrors: cdp.workerErrors,
      logErrors: cdp.logErrors,
      httpErrors: cdp.httpErrors,
      unexpectedNetFailures,
      ignoredSwSoftUpdateChecks: cdp.networkFailures.length - unexpectedNetFailures.length,
      serverErrors: server.serverErrors,
      externalRequests: cdp.externalRequests,
      totalRequestsObserved: cdp.requestUrls.length,
    });

    return {
      firstBoot,
      offlineBoot,
      swState: swState.swStatus,
      offlineDiag,
      offlineFunctional,
    };
  } finally {
    await cdp.close();
    await server.close();
  }
}

async function runNonIsolatedTransferableFallbackSuite(chromePath) {
  const server = await startStaticServer(DIST_DIR, { crossOriginIsolation: false });
  const cdp = await launchCdpChrome(chromePath, server.origin, 1280, 800);

  try {
    await cdp.send('Page.navigate', { url: server.origin + '/' });
    const boot = await waitForAppReady(cdp);
    const diag = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const seq0 = store.telemetry.frameSeq();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && store.telemetry.frameSeq() <= seq0 + 2) {
        await new Promise((r) => setTimeout(r, 40));
      }
      return {
        crossOriginIsolated: window.crossOriginIsolated === true,
        transport: store.transportMode(),
        backend: store.activeBackend(),
        seqDelta: store.telemetry.frameSeq() - seq0,
        isFinite: store.telemetry.isFinite(),
        solverState: store.telemetry.solverState(),
      };
    })()`);

    const ok =
      typeof boot.shellReadyMs === 'number'
      && typeof boot.appReadyMs === 'number'
      && diag.crossOriginIsolated === false
      && diag.transport === 'transferable'
      && diag.seqDelta > 0
      && diag.isFinite
      && diag.solverState === 'ok'
      && cdp.pageErrors.length === 0
      && cdp.consoleErrors.length === 0
      && cdp.workerErrors.length === 0
      && cdp.httpErrors.length === 0
      && cdp.externalRequests.length === 0;

    recordCheck('pwa/non-isolated-host-transferable-fallback', ok, {
      ...diag,
      pageErrors: cdp.pageErrors,
      consoleErrors: cdp.consoleErrors,
      workerErrors: cdp.workerErrors,
      httpErrors: cdp.httpErrors,
      externalRequests: cdp.externalRequests,
    });
    return diag;
  } finally {
    await cdp.close();
    await server.close();
  }
}

async function runVitePreviewSmokeSuite(chromePath) {
  const port = await allocateFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const detached = process.platform !== 'win32';
  const preview = spawn(
    pnpmBin,
    ['--dir', 'apps/web', 'exec', 'vite', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: ROOT, detached, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let previewLog = '';
  preview.stdout.on('data', (d) => { previewLog = (previewLog + d.toString()).slice(-4000); });
  preview.stderr.on('data', (d) => { previewLog = (previewLog + d.toString()).slice(-4000); });

  const killPreviewTree = (signal) => {
    if (detached && preview.pid) {
      try { process.kill(-preview.pid, signal); return; } catch { /* fallback below */ }
    }
    try { preview.kill(signal); } catch { /* ignore */ }
  };

  const stopPreview = async () => {
    killPreviewTree('SIGTERM');
    await sleep(150);
    killPreviewTree('SIGKILL');
    try { preview.stdout.destroy(); } catch { /* ignore */ }
    try { preview.stderr.destroy(); } catch { /* ignore */ }
    try { preview.unref(); } catch { /* ignore */ }
    activeCleanups.delete(stopPreview);
  };
  activeCleanups.add(stopPreview);

  let cdp = null;
  try {
    // Wait for vite preview HTTP readiness
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      try {
        const res = await fetch(origin + '/');
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // retry
      }
      await sleep(100);
    }
    assert(ready, `vite preview failed to start on ${origin}: ${previewLog}`);

    // Verify key production preview endpoints & headers
    const endpoints = [
      '/',
      '/manifest.webmanifest',
      '/sw.js',
      '/icons/fs01-icon.svg',
      '/icons/fs01-icon-192.png',
      '/assets/manifest.v1.json',
    ];
    const headerChecks = [];
    for (const path of endpoints) {
      const res = await fetch(origin + path);
      await res.arrayBuffer();
      headerChecks.push({
        path,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        coop: res.headers.get('cross-origin-opener-policy') || '',
        coep: res.headers.get('cross-origin-embedder-policy') || '',
        corp: res.headers.get('cross-origin-resource-policy') || '',
        cacheControl: res.headers.get('cache-control') || '',
        swAllowed: res.headers.get('service-worker-allowed') || '',
      });
    }
    const swEntry = headerChecks.find((e) => e.path === '/sw.js');
    const manifestEntry = headerChecks.find((e) => e.path === '/manifest.webmanifest');
    const headersOk =
      headerChecks.every(
        (e) =>
          e.status === 200
          && e.coop === 'same-origin'
          && e.coep === 'require-corp'
          && e.corp === 'same-origin',
      )
      && Boolean(swEntry && swEntry.cacheControl.includes('no-cache') && swEntry.swAllowed === '/')
      && Boolean(manifestEntry && manifestEntry.contentType.includes('manifest+json'));

    recordCheck('preview/vite-preview-endpoints-and-headers', headersOk, headerChecks);

    // Browser smoke against vite preview
    cdp = await launchCdpChrome(chromePath, origin, 1280, 800);
    await cdp.send('Page.navigate', { url: origin + '/' });
    const boot = await waitForAppReady(cdp);
    const swState = await waitForActivatedServiceWorker(cdp);
    const swProbe = await cdp.evaluate('window.__FS01_R5_SW_PROBE__.snapshot()');
    const runtimeDiag = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKBENCH__.store.transportMode(),
      backend: window.__FS01_WORKBENCH__.store.activeBackend(),
      manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute('href') || null,
    })`);

    const previewOk =
      typeof boot.shellReadyMs === 'number'
      && typeof boot.appReadyMs === 'number'
      && runtimeDiag.crossOriginIsolated
      && runtimeDiag.transport === 'shared'
      && runtimeDiag.manifestHref === '/manifest.webmanifest'
      && swProbe.calls.length === 1
      && swProbe.calls[0].calledAtMs > boot.appReadyMs
      && swState.swStatus.cachedCount === swState.swStatus.expectedCount
      && cdp.pageErrors.length === 0
      && cdp.consoleErrors.length === 0
      && cdp.workerErrors.length === 0
      && cdp.httpErrors.length === 0
      && cdp.externalRequests.length === 0;

    recordCheck('preview/vite-preview-browser-smoke-zero-external', previewOk, {
      shellReadyMs: Number(boot.shellReadyMs.toFixed(2)),
      appReadyMs: Number(boot.appReadyMs.toFixed(2)),
      registerCalledAtMs: swProbe.calls[0] ? Number(swProbe.calls[0].calledAtMs.toFixed(2)) : null,
      ...runtimeDiag,
      cachedCount: swState.swStatus.cachedCount,
      externalRequests: cdp.externalRequests,
      errors: {
        page: cdp.pageErrors,
        console: cdp.consoleErrors,
        worker: cdp.workerErrors,
        http: cdp.httpErrors,
      },
    });
  } finally {
    if (cdp) await cdp.close();
    await stopPreview();
  }
}

async function main() {
  const chromePath = browserGate('verify-r5-pwa');
  const globalWatchdog = setTimeout(() => {
    Promise.allSettled(Array.from(activeCleanups, (fn) => fn())).finally(() => {
      console.error(`FATAL verify-r5-pwa timed out after ${GLOBAL_TIMEOUT_MS} ms`);
      process.exit(2);
    });
  }, GLOBAL_TIMEOUT_MS);
  const chromeVer = spawnSync(chromePath, ['--version'], { encoding: 'utf8' });

  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    nodeVersion: process.version,
    chromeBinary: chromePath,
    chromeVersion: chromeVer.status === 0 ? chromeVer.stdout.trim() : null,
    staticBundle: null,
    isolatedOffline: null,
    nonIsolatedFallback: null,
    checks: [],
  };

  try {
    report.staticBundle = await verifyStaticDistPwaBundle();
    report.isolatedOffline = await runIsolatedOfflineSuite(chromePath);
    report.nonIsolatedFallback = await runNonIsolatedTransferableFallbackSuite(chromePath);
    await runVitePreviewSmokeSuite(chromePath);
  } finally {
    clearTimeout(globalWatchdog);
  }

  report.checks = checks;
  report.ok = checks.every((c) => c.ok);
  report.finishedAt = new Date().toISOString();

  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(REPORT_PATH, JSON.stringify(report, null, 2));
  const passed = checks.filter((c) => c.ok).length;
  console.log(`\nR5-2 PWA Verification: ${passed}/${checks.length} checks PASS -> ${REPORT_PATH}`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
