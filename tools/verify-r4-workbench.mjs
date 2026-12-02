#!/usr/bin/env node
import { execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, tmpdir, totalmem } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserGate, sleep } from './browser-runner.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r4-workbench-report.json');

const MIME = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.glb', 'model/gltf-binary'],
  ['.ktx2', 'image/ktx2'],
  ['.bin', 'application/octet-stream'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
]);

/** Nearest-rank percentile (R4-F25): never drops the worst sample when n = 5. */
function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[idx];
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const checks = [];
function recordCheck(name, ok, detail = null) {
  const passed = Boolean(ok);
  checks.push({ name, ok: passed, detail });
  console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}${detail ? '  ' + JSON.stringify(detail) : ''}`);
  return passed;
}

function detectPhysicalCores(logicalCores) {
  try {
    const out = execSync('lscpu -p=CORE,SOCKET', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const pairs = new Set();
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      pairs.add(trimmed);
    }
    if (pairs.size > 0) return pairs.size;
  } catch { /* fallback to /proc/cpuinfo */ }
  try {
    if (existsSync('/proc/cpuinfo')) {
      const text = readFileSync('/proc/cpuinfo', 'utf8');
      const pairs = new Set();
      let phys = null;
      let core = null;
      for (const line of text.split('\n')) {
        if (!line.trim()) {
          if (phys !== null && core !== null) pairs.add(`${phys}:${core}`);
          phys = null;
          core = null;
          continue;
        }
        const mPhys = /^physical id\s*:\s*(\d+)/.exec(line);
        if (mPhys) phys = mPhys[1];
        const mCore = /^core id\s*:\s*(\d+)/.exec(line);
        if (mCore) core = mCore[1];
      }
      if (phys !== null && core !== null) pairs.add(`${phys}:${core}`);
      if (pairs.size > 0) return pairs.size;
    }
  } catch { /* fallback */ }
  return logicalCores;
}

function detectEnvironmentThrottling(gpuInfo = null) {
  const parts = ['CPU/network unthrottled (CDP throttling disabled)'];
  try {
    const govPath = '/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor';
    if (existsSync(govPath)) {
      const gov = readFileSync(govPath, 'utf8').trim();
      if (gov) parts.push(`governor=${gov}`);
    }
  } catch { /* ignore */ }
  let runtimeEnv = process.env.GITHUB_ACTIONS ? 'github-actions' : process.platform;
  try {
    if (existsSync('/proc/version')) {
      const pv = readFileSync('/proc/version', 'utf8');
      if (/microsoft|wsl/i.test(pv)) runtimeEnv = 'WSL2';
    }
  } catch { /* ignore */ }
  if (gpuInfo?.deferredNoHwGpu) {
    const adapterDesc = typeof gpuInfo.gpuAdapterInfo === 'string'
      ? gpuInfo.gpuAdapterInfo
      : gpuInfo.gpuAdapterInfo?.description;
    const desc = adapterDesc || gpuInfo.webglRenderer || 'software fallback';
    parts.push(`software GPU (${desc}) in headless ${runtimeEnv}`);
  } else if (gpuInfo?.backend) {
    const adapterDesc = typeof gpuInfo.gpuAdapterInfo === 'string'
      ? gpuInfo.gpuAdapterInfo
      : gpuInfo.gpuAdapterInfo?.description;
    parts.push(`hardware GPU (${gpuInfo.backend}${adapterDesc ? ': ' + adapterDesc : ''}) in headless ${runtimeEnv}`);
  } else {
    parts.push(`headless ${runtimeEnv}`);
  }
  return parts.join('; ');
}

function collectHostMetadata(width, height) {
  const cpuList = cpus();
  const logicalCores = cpuList.length;
  const physicalCores = detectPhysicalCores(logicalCores);
  let gitHash = 'unknown';
  try {
    gitHash = execSync('git rev-parse HEAD', { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch { /* ignore */ }
  let osPretty = `${process.platform} ${process.arch}`;
  try {
    osPretty = execSync('uname -srmo', { encoding: 'utf8' }).trim();
  } catch { /* ignore */ }
  return {
    cpuModel: cpuList[0]?.model || 'unknown',
    physicalCores,
    logicalCores,
    memoryBytes: totalmem(),
    memoryGiB: Number((totalmem() / (1024 ** 3)).toFixed(2)),
    os: osPretty,
    nodeVersion: process.version,
    gitHash,
    viewportWidth: width,
    viewportHeight: height,
    dpr: 1,
    throttling: detectEnvironmentThrottling(null),
  };
}

/**
 * Full-lifecycle CDP Canvas2D-to-3D upload & startup 2D context probe (R4-F23).
 * Covers WebGL/WebGL2 texImage2D/texSubImage2D/texImage3D/texSubImage3D,
 * WebGPU copyExternalImageToTexture/writeTexture, createImageBitmap, getImageData,
 * and startup HTMLCanvasElement/OffscreenCanvas getContext('2d').
 */
const CANVAS2D_3D_UPLOAD_PROBE = `(() => {
  const probe = {
    canvas2dContexts: 0,
    nonExemptCanvas2dContexts: 0,
    offscreen2dContexts: 0,
    canvas2dImageBitmaps: 0,
    canvas2dTextureUploads: 0,
    sources: [],
    nonExempt2dStacks: [],
    snapshot() {
      return {
        canvas2dContexts: this.canvas2dContexts,
        nonExemptCanvas2dContexts: this.nonExemptCanvas2dContexts,
        offscreen2dContexts: this.offscreen2dContexts,
        canvas2dImageBitmaps: this.canvas2dImageBitmaps,
        canvas2dTextureUploads: this.canvas2dTextureUploads,
        sources: this.sources.slice(0, 10),
        nonExempt2dStacks: this.nonExempt2dStacks.slice(0, 5),
      };
    },
  };
  const canvas2dSet = new WeakSet();
  const tag2d = (obj) => {
    if (obj && (typeof obj === 'object' || typeof obj === 'function')) {
      try { canvas2dSet.add(obj); } catch {}
    }
  };
  const isCanvasElement = (v) =>
    (typeof HTMLCanvasElement !== 'undefined' && v instanceof HTMLCanvasElement) ||
    (typeof OffscreenCanvas !== 'undefined' && v instanceof OffscreenCanvas);
  const isCanvas2dSource = (v) => {
    if (!v || typeof v !== 'object') return false;
    if (canvas2dSet.has(v)) return true;
    if (isCanvasElement(v)) return true;
    if (typeof CanvasRenderingContext2D !== 'undefined' && v instanceof CanvasRenderingContext2D) return true;
    if (typeof OffscreenCanvasRenderingContext2D !== 'undefined' && v instanceof OffscreenCanvasRenderingContext2D) return true;
    if (v.buffer && canvas2dSet.has(v.buffer)) return true;
    return false;
  };
  const wrap2dCtx = (ctx) => {
    if (!ctx || ctx.__fs01Wrapped2d) return ctx;
    ctx.__fs01Wrapped2d = true;
    tag2d(ctx);
    if (typeof ctx.getImageData === 'function') {
      const origGetImageData = ctx.getImageData;
      ctx.getImageData = function (...args) {
        const res = origGetImageData.apply(this, args);
        tag2d(res);
        if (res && res.data) {
          tag2d(res.data);
          if (res.data.buffer) tag2d(res.data.buffer);
        }
        return res;
      };
    }
    return ctx;
  };
  if (typeof HTMLCanvasElement !== 'undefined' && typeof HTMLCanvasElement.prototype.getContext === 'function') {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, attrs) {
      const ctx = origGetContext.call(this, type, attrs);
      if (type === '2d' && ctx) {
        probe.canvas2dContexts += 1;
        tag2d(this);
        if (this.id !== 'kinematicsCanvas' && !this.__fs01TestReadback) {
          probe.nonExemptCanvas2dContexts += 1;
          if (probe.nonExempt2dStacks.length < 5) {
            probe.nonExempt2dStacks.push(new Error('getContext(2d) id=' + (this.id || '')).stack || '2d');
          }
        }
        return wrap2dCtx(ctx);
      }
      return ctx;
    };
  }
  if (typeof OffscreenCanvas !== 'undefined' && typeof OffscreenCanvas.prototype.getContext === 'function') {
    const origOff = OffscreenCanvas.prototype.getContext;
    OffscreenCanvas.prototype.getContext = function (type, attrs) {
      const ctx = origOff.call(this, type, attrs);
      if (type === '2d' && ctx) {
        probe.offscreen2dContexts += 1;
        probe.nonExemptCanvas2dContexts += 1;
        tag2d(this);
        if (probe.nonExempt2dStacks.length < 5) {
          probe.nonExempt2dStacks.push(new Error('OffscreenCanvas.getContext(2d)').stack || 'offscreen2d');
        }
        return wrap2dCtx(ctx);
      }
      return ctx;
    };
  }
  if (typeof window.createImageBitmap === 'function') {
    const origCreateBitmap = window.createImageBitmap.bind(window);
    window.createImageBitmap = function (source, ...rest) {
      const from2d = isCanvas2dSource(source);
      if (from2d) probe.canvas2dImageBitmaps += 1;
      const promise = origCreateBitmap(source, ...rest);
      if (from2d && promise && typeof promise.then === 'function') {
        return promise.then((bmp) => {
          tag2d(bmp);
          return bmp;
        });
      }
      return promise;
    };
  }
  const wrapWebGL = (Ctor, fns) => {
    if (!Ctor || !Ctor.prototype) return;
    for (const fn of fns) {
      const orig = Ctor.prototype[fn];
      if (typeof orig !== 'function') continue;
      Ctor.prototype[fn] = function (...args) {
        for (const arg of args) {
          if (isCanvas2dSource(arg)) {
            probe.canvas2dTextureUploads += 1;
            probe.sources.push('webgl:' + fn);
            break;
          }
        }
        return orig.apply(this, args);
      };
    }
  };
  if (typeof WebGLRenderingContext !== 'undefined') {
    wrapWebGL(WebGLRenderingContext, ['texImage2D', 'texSubImage2D']);
  }
  if (typeof WebGL2RenderingContext !== 'undefined') {
    wrapWebGL(WebGL2RenderingContext, ['texImage2D', 'texSubImage2D', 'texImage3D', 'texSubImage3D']);
  }
  if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype) {
    if (typeof GPUQueue.prototype.copyExternalImageToTexture === 'function') {
      const origCopy = GPUQueue.prototype.copyExternalImageToTexture;
      GPUQueue.prototype.copyExternalImageToTexture = function (source, ...rest) {
        if (source && isCanvas2dSource(source.source)) {
          probe.canvas2dTextureUploads += 1;
          probe.sources.push('webgpu:copyExternalImageToTexture');
        }
        return origCopy.call(this, source, ...rest);
      };
    }
    if (typeof GPUQueue.prototype.writeTexture === 'function') {
      const origWrite = GPUQueue.prototype.writeTexture;
      GPUQueue.prototype.writeTexture = function (destination, data, ...rest) {
        if (isCanvas2dSource(data)) {
          probe.canvas2dTextureUploads += 1;
          probe.sources.push('webgpu:writeTexture');
        }
        return origWrite.call(this, destination, data, ...rest);
      };
    }
  }
  Object.defineProperty(window, '__FS01_R4_PROBE__', {
    value: probe,
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;

async function startStaticServer(rootDir) {
  const sockets = new Set();
  const fileCache = new Map();
  const serverErrors = [];
  const state = { cacheEnabled: false };
  const server = createServer(async (req, res) => {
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
      let cached = fileCache.get(target);
      if (!cached) {
        const info = await stat(target);
        if (!info.isFile()) {
          serverErrors.push({ method, pathname, status: 404 });
          res.writeHead(404).end('Not found');
          return;
        }
        const body = await readFile(target);
        cached = {
          body,
          size: info.size,
          contentType: MIME.get(extname(target)) || 'application/octet-stream',
        };
        fileCache.set(target, cached);
      }
      const cacheControl = state.cacheEnabled
        ? (pathname.startsWith('/assets/') ? 'public, max-age=3600, immutable' : 'public, max-age=60')
        : 'no-store';
      res.writeHead(200, {
        'Content-Type': cached.contentType,
        'Content-Length': cached.size,
        'Cache-Control': cacheControl,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(method === 'HEAD' ? null : cached.body);
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 404 : 500;
      serverErrors.push({ method, pathname, status });
      res.writeHead(status, {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
      }).end(status === 404 ? 'Not found' : 'Server error');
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
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    state,
    serverErrors,
    async close() {
      await new Promise((res) => {
        server.close(() => res());
        for (const s of sockets) s.destroy();
      });
    },
  };
}

async function readDevToolsPort(profile, getStderr) {
  for (let i = 0; i < 120; i += 1) {
    try {
      const lines = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n');
      const port = Number(lines[0]);
      if (Number.isInteger(port) && port > 0) return port;
    } catch {
      // Wait for Chrome startup.
    }
    await sleep(100);
  }
  throw new Error('Timed out waiting for Chrome DevToolsActivePort: ' + getStderr().slice(-800));
}

const GLOBAL_TIMEOUT_MS = Number(process.env.FS_VERIFY_TIMEOUT_MS) || 600_000;
const activeCleanups = new Set();

async function launchCdpChrome(chromePath, width = 1440, height = 900) {
  const profile = mkdtempSync(join(tmpdir(), 'fs-r4-workbench-'));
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
    stderrTail = (stderrTail + chunk.toString()).slice(-16000);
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
    const networkErrors = [];
    const httpErrors = [];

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
      if (msg.method === 'Runtime.exceptionThrown') {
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
      } else if (msg.method === 'Network.loadingFailed' && !msg.params?.canceled) {
        networkErrors.push(`${msg.params?.type || 'net'}: ${msg.params?.errorText || 'failed'}`);
      } else if (msg.method === 'Network.responseReceived' && (msg.params?.response?.status ?? 0) >= 400) {
        const r = msg.params.response;
        httpErrors.push(`${r.status} ${r.url}`);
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
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    await send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: CANVAS2D_3D_UPLOAD_PROBE });

    return {
      send,
      evaluate,
      pageErrors,
      consoleErrors,
      workerErrors,
      logErrors,
      networkErrors,
      httpErrors,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

async function waitForBootMilestones(cdp, waitForAppReady = false, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const boot = await cdp.evaluate(`window.__FS01_BOOT__ || null`).catch(() => null);
    if (boot && typeof boot.shellReadyMs === 'number') {
      if (!waitForAppReady || typeof boot.appReadyMs === 'number') {
        return boot;
      }
    }
    await sleep(30);
  }
  const diag = await cdp.evaluate(`({
    boot: window.__FS01_BOOT__ || null,
    bootError: window.__FS01_WORKBENCH__?.store?.bootError?.() || null,
    shellReady: window.__FS01_WORKBENCH__?.store?.shellReady?.() || false,
    appReady: window.__FS01_WORKBENCH__?.store?.appReady?.() || false,
  })`).catch(() => null);
  throw new Error(`Timed out waiting for boot milestones (${waitForAppReady ? 'app-ready' : 'shell-ready'}): ${JSON.stringify(diag)}`);
}

async function navigateAndWait(cdp, url, waitForAppReady = false, { clearCache = true, timeoutMs = 60000 } = {}) {
  if (clearCache) {
    await cdp.send('Network.clearBrowserCache');
  }
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(150);
  await cdp.send('Page.navigate', { url });
  return waitForBootMilestones(cdp, waitForAppReady, timeoutMs);
}

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);
  assert(existsSync(join(DIST_DIR, 'assets/manifest.v1.json')), 'R2 manifest missing in apps/web/dist/assets');

  const chromePath = browserGate('verify-r4-workbench');
  const globalWatchdog = setTimeout(() => {
    Promise.allSettled(Array.from(activeCleanups, (fn) => fn())).finally(() => {
      console.error(`FATAL verify-r4-workbench timed out after ${GLOBAL_TIMEOUT_MS} ms`);
      process.exit(2);
    });
  }, GLOBAL_TIMEOUT_MS);
  const metadata = collectHostMetadata(1440, 900);
  const chromeCliVer = spawnSync(chromePath, ['--version'], { encoding: 'utf8' });

  let server = null;
  let cdp = null;
  let report = null;
  try {
    server = await startStaticServer(DIST_DIR);
    cdp = await launchCdpChrome(chromePath, 1440, 900);

    report = {
    ok: false,
    startedAt: new Date().toISOString(),
    metadata,
    browser: {
      binary: chromePath,
      cliVersion: chromeCliVer.status === 0 ? chromeCliVer.stdout.trim() : null,
    },
    gpu: null,
    coldBoot: null,
    warmReload: null,
    telemetryParity: null,
    telemetryPerf: null,
    checks: [],
    pageErrors: [],
    consoleErrors: [],
    workerErrors: [],
    logErrors: [],
    networkErrors: [],
    httpErrors: [],
    serverErrors: [],
  };

    Object.assign(report.browser, await cdp.send('Browser.getVersion'));

    // 1. Two-tier cold boot milestone verification (R4-G02 / R4-F25 / R4-F43):
    // 1 untimed primer navigation + 20 clean cold loads (true 95th percentile nearest-rank, <= 220 ms).
    await navigateAndWait(cdp, server.origin + '/', false, { clearCache: true });

    const COLD_ROUNDS = 20;
    const shellReadySamples = [];
    let appReadyMs = null;
    let deferredNoHwGpu = false;
    let activeBackend = null;
    let transportMode = null;
    let gpuAdapterInfo = null;

    for (let i = 0; i < COLD_ROUNDS; i += 1) {
      const waitApp = i === COLD_ROUNDS - 1;
      const boot = await navigateAndWait(cdp, server.origin + '/', waitApp, { clearCache: true });
      shellReadySamples.push(boot.shellReadyMs);
      if (waitApp) {
        appReadyMs = boot.appReadyMs;
        deferredNoHwGpu = Boolean(boot.deferredNoHwGpu);
        activeBackend = boot.backend;
        transportMode = boot.transport;
        gpuAdapterInfo = boot.gpuAdapterInfo ?? null;
      }
    }

    const gpuDiag = await cdp.evaluate(`(async () => {
      let webglVendor = null;
      let webglRenderer = null;
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2');
        const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
        if (dbg && gl) {
          webglVendor = String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || '');
          webglRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
        }
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {}
      let webgpuAdapter = null;
      try {
        if (navigator.gpu) {
          const adapter = await navigator.gpu.requestAdapter();
          if (adapter) {
            const info = adapter.info || (typeof adapter.requestAdapterInfo === 'function' ? await adapter.requestAdapterInfo() : null);
            webgpuAdapter = {
              isFallbackAdapter: Boolean(adapter.isFallbackAdapter ?? info?.isFallbackAdapter),
              vendor: info?.vendor || null,
              architecture: info?.architecture || null,
              device: info?.device || null,
              description: info?.description || null,
            };
          }
        }
      } catch {}
      return { webglVendor, webglRenderer, webgpuAdapter };
    })()`);

    report.gpu = {
      backend: activeBackend,
      deferredNoHwGpu,
      gpuAdapterInfo: gpuAdapterInfo || gpuDiag.webgpuAdapter,
      webglVendor: gpuDiag.webglVendor,
      webglRenderer: gpuDiag.webglRenderer,
    };
    report.metadata.throttling = detectEnvironmentThrottling(report.gpu);

    const shellP95 = percentile(shellReadySamples, 0.95);
    const shellMedian = percentile(shellReadySamples, 0.5);
    const shellMax = Math.max(...shellReadySamples);
    report.coldBoot = {
      rounds: COLD_ROUNDS,
      samplesMs: shellReadySamples.map((v) => Number(v.toFixed(2))),
      shellReadyMedianMs: Number(shellMedian.toFixed(2)),
      shellReadyP95Ms: Number(shellP95.toFixed(2)),
      shellReadyMaxMs: Number(shellMax.toFixed(2)),
      shellReadyLimitMs: 220,
      appReadyMs: appReadyMs !== null ? Number(appReadyMs.toFixed(2)) : null,
      appReadyLimitMs: 600,
      deferredNoHwGpu,
      backend: activeBackend,
      transport: transportMode,
      gpuAdapterInfo: report.gpu.gpuAdapterInfo,
    };
    recordCheck('boot/fs01-shell-ready-p95', shellP95 <= 220, report.coldBoot);
    recordCheck('boot/fs01-app-ready', appReadyMs !== null && (deferredNoHwGpu || appReadyMs <= 600), {
      appReadyMs: report.coldBoot.appReadyMs,
      limitMs: 600,
      deferredNoHwGpu,
      backend: activeBackend,
      status: deferredNoHwGpu ? 'DEFERRED_NO_HW_GPU' : 'HW_GPU_CHECKED',
    });

    // Startup isolation + zero Canvas2D 3D upload + startup getContext('2d') === 0 check (R4-F23).
    const startupIsolation = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKBENCH__.store.transportMode(),
      backend: window.__FS01_WORKBENCH__.store.activeBackend(),
      probe: window.__FS01_R4_PROBE__.snapshot(),
    })`);
    recordCheck(
      'runtime/crossOriginIsolated-shared',
      startupIsolation.crossOriginIsolated && startupIsolation.transport === 'shared',
      {
        crossOriginIsolated: startupIsolation.crossOriginIsolated,
        transport: startupIsolation.transport,
        backend: startupIsolation.backend,
      },
    );
    recordCheck(
      'renderer/startup-canvas2d-3d-uploads-zero',
      startupIsolation.probe.canvas2dTextureUploads === 0
        && startupIsolation.probe.nonExemptCanvas2dContexts === 0
        && startupIsolation.probe.offscreen2dContexts === 0
        && startupIsolation.probe.canvas2dImageBitmaps === 0,
      startupIsolation.probe,
    );

    // 1b. §13 Warm-cache reload check (<= 250 ms on HW GPU, R4-F25).
    // Navigate via about:blank (clearCache: false) so the previous SwiftShader WebGPU context
    // unloads cleanly without blocking the main thread while keeping the entire HTTP cache warm.
    server.state.cacheEnabled = true;
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false });
    const warmBoot = await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false });
    const warmDeferred = Boolean(warmBoot.deferredNoHwGpu);
    report.warmReload = {
      shellReadyMs: Number(warmBoot.shellReadyMs.toFixed(2)),
      appReadyMs: Number(warmBoot.appReadyMs.toFixed(2)),
      limitMs: 250,
      deferredNoHwGpu: warmDeferred,
      backend: warmBoot.backend,
      status: warmDeferred ? 'DEFERRED_NO_HW_GPU' : 'HW_GPU_CHECKED',
    };
    recordCheck(
      'boot/fs01-warm-reload',
      warmBoot.shellReadyMs <= 220 && (warmDeferred || warmBoot.appReadyMs <= 250),
      report.warmReload,
    );
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    server.state.cacheEnabled = false;

    // 2a. Real WASM telemetry DOM-vs-WASM ground-truth parity (R4-F05 / R4-F01 regression guard!).
    // Frozen Contract v5.3 offsets:
    //   body_pos=5 (+1 -> y), vel_road=12 (vx=12, vz=14), omega_body=15 (+1 -> yawRate rad/s),
    //   ride_height_mm=20 (F=20, R=21), normal_load=106 (FL..RR=106..109),
    //   aero_downforce_n=142, aero_drag_n=143;
    //   ext.euler_deg=6 (roll=6, pitch=7, yaw=8).
    const parityCheck = await cdp.evaluate(`(async () => {
      const wb = window.__FS01_WORKBENCH__;
      const store = wb.store;
      if (typeof wb.getLatestFrameBuffers !== 'function') {
        return { ok: false, reason: 'window.__FS01_WORKBENCH__.getLatestFrameBuffers missing' };
      }
      store.setRightPanelOpen(true);
      await store.updateView({ units: 'N' });
      await store.resetAllDefaults();
      await store.pause();
      await new Promise((r) => setTimeout(r, 80));
      store.pullLatestFrame(true);
      await new Promise((r) => setTimeout(r, 40));

      const parseNum = (id) => {
        const txt = (document.getElementById(id)?.textContent || '')
          .replace(/\\u2212/g, '-')
          .replace(/,/g, '')
          .trim();
        const m = /[+-]?\\d+(?:\\.\\d+)?/.exec(txt);
        return m ? Number(m[0]) : NaN;
      };

      const checkFrame = (label, requireYawPitchDivergence = false) => {
        const fb = wb.getLatestFrameBuffers();
        if (!fb || fb.core.length !== 144 || fb.extension.length !== 30) {
          return { ok: false, label, reason: 'invalid frame buffers' };
        }
        const c = fb.core;
        const e = fb.extension;
        const wasm = {
          heaveMm: c[6] * 1000,
          rollDeg: e[6],
          pitchDeg: e[7],
          yawDeg: e[8],
          yawRateDeg: c[16] * (180 / Math.PI),
          rhF: c[20],
          rhR: c[21],
          loads: [c[106], c[107], c[108], c[109]],
          speedKph: Math.hypot(c[12], c[14]) * 3.6,
          downforceN: c[142],
          dragN: c[143],
        };
        const dom = {
          heaveMm: parseNum('dynHeave'),
          rollDeg: parseNum('dynRoll'),
          pitchDeg: parseNum('dynPitch'),
          yawRateDeg: parseNum('dynYawRate'),
          rhF: parseNum('dynRhF'),
          rhR: parseNum('dynRhR'),
          loads: [parseNum('loadFL'), parseNum('loadFR'), parseNum('loadRL'), parseNum('loadRR')],
          speedKph: parseNum('dynSpeedKph'),
          downforceN: parseNum('dynAeroDown'),
          dragN: parseNum('dynAeroDrag'),
        };
        const diffs = {
          heaveMm: Math.abs(dom.heaveMm - wasm.heaveMm),
          rollDeg: Math.abs(dom.rollDeg - wasm.rollDeg),
          pitchDeg: Math.abs(dom.pitchDeg - wasm.pitchDeg),
          yawRateDeg: Math.abs(dom.yawRateDeg - wasm.yawRateDeg),
          rhF: Math.abs(dom.rhF - wasm.rhF),
          rhR: Math.abs(dom.rhR - wasm.rhR),
          loadsMax: Math.max(...dom.loads.map((v, i) => Math.abs(v - wasm.loads[i]))),
          speedKph: Math.abs(dom.speedKph - wasm.speedKph),
          downforceN: Math.abs(dom.downforceN - wasm.downforceN),
          dragN: Math.abs(dom.dragN - wasm.dragN),
        };
        const yawPitchGap = Math.abs(wasm.yawDeg - wasm.pitchDeg);
        const pitchNotYaw = !requireYawPitchDivergence
          || (yawPitchGap > 0.25 && Math.abs(dom.pitchDeg - wasm.yawDeg) > 0.15);
        const ok = Object.values(diffs).every((d) => Number.isFinite(d))
          && diffs.heaveMm <= 0.15
          && diffs.rollDeg <= 0.02
          && diffs.pitchDeg <= 0.02
          && diffs.yawRateDeg <= 0.15
          && diffs.rhF <= 0.15
          && diffs.rhR <= 0.15
          && diffs.loadsMax <= 1.5
          && diffs.speedKph <= 0.15
          && diffs.downforceN <= 1.5
          && diffs.dragN <= 1.5
          && pitchNotYaw;
        return { ok, label, wasm, dom, diffs, yawPitchGap: Number(yawPitchGap.toFixed(3)), pitchNotYaw };
      };

      const staticCheck = checkFrame('static-rest', false);
      const staticHeaveNotMinus300 = Math.abs(staticCheck.dom?.heaveMm ?? -999) < 25;

      // Dynamic maneuver 1: stepSteer (generates non-zero yaw != pitch, roll, yawRate, lateral load transfer)
      await store.triggerExcitationPreset('stepSteer');
      await store.pause();
      for (let i = 0; i < 65; i += 1) {
        await store.stepFrame('forward');
      }
      store.pullLatestFrame(true);
      await new Promise((r) => setTimeout(r, 40));
      const steerCheck = checkFrame('stepSteer-650ms', true);

      // Dynamic maneuver 2: heavyBrake (generates strong braking pitch, dive heave, front load transfer, aero)
      await store.triggerExcitationPreset('heavyBrake');
      await store.pause();
      for (let i = 0; i < 50; i += 1) {
        await store.stepFrame('forward');
      }
      store.pullLatestFrame(true);
      await new Promise((r) => setTimeout(r, 40));
      const brakeCheck = checkFrame('heavyBrake-500ms', false);

      await store.resetAllDefaults();
      return {
        ok: staticCheck.ok && staticHeaveNotMinus300 && steerCheck.ok && brakeCheck.ok,
        staticHeaveNotMinus300,
        staticCheck,
        steerCheck,
        brakeCheck,
      };
    })()`);
    report.telemetryParity = parityCheck;
    recordCheck('e2e/telemetry-dom-matches-wasm-ground-truth', parityCheck.ok, {
      staticHeaveNotMinus300: parityCheck.staticHeaveNotMinus300,
      staticOk: parityCheck.staticCheck?.ok,
      steerOk: parityCheck.steerCheck?.ok,
      steerPitchDom: parityCheck.steerCheck?.dom?.pitchDeg,
      steerPitchWasm: parityCheck.steerCheck?.wasm?.pitchDeg,
      steerYawWasm: parityCheck.steerCheck?.wasm?.yawDeg,
      steerYawPitchGap: parityCheck.steerCheck?.yawPitchGap,
      brakeOk: parityCheck.brakeCheck?.ok,
      brakeHeaveDom: parityCheck.brakeCheck?.dom?.heaveMm,
      brakePitchDom: parityCheck.brakeCheck?.dom?.pitchDeg,
    });

    // 2b. Real WASM-driven pure main-thread telemetry Signal sync timing (R4-F05 + R4-F12):
    // Harvest 330 genuine consecutive WASM (core, ext) frames across dynamic maneuvers
    // (heavyBrake + stepSteer + kerbStrike), verify multi-channel dynamism, then measure 30 warmup + 300 real frames.
    const telemetryPerf = await cdp.evaluate(`(async () => {
      const wb = window.__FS01_WORKBENCH__;
      const store = wb.store;
      store.setRightPanelOpen(true);

      const harvested = [];
      const presets = ['heavyBrake', 'stepSteer', 'kerbStrike'];
      for (const presetId of presets) {
        await store.triggerExcitationPreset(presetId);
        await store.pause();
        for (let i = 0; i < 110; i += 1) {
          await store.stepFrame('forward');
          const fb = wb.getLatestFrameBuffers();
          if (fb && fb.core.length === 144 && fb.extension.length === 30) {
            harvested.push({
              frameSeq: fb.frameSeq,
              simTime: fb.simTime,
              core: Float64Array.from(fb.core),
              extension: Float64Array.from(fb.extension),
            });
          }
        }
      }

      // Count how many distinct core + extension channels actually varied across harvested real WASM frames.
      let variedCore = 0;
      for (let idx = 0; idx < 144; idx += 1) {
        let minV = Infinity, maxV = -Infinity;
        for (const f of harvested) {
          const v = f.core[idx];
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
        if (Number.isFinite(minV) && Number.isFinite(maxV) && (maxV - minV) > 1e-9) variedCore += 1;
      }
      let variedExt = 0;
      for (let idx = 0; idx < 30; idx += 1) {
        let minV = Infinity, maxV = -Infinity;
        for (const f of harvested) {
          const v = f.extension[idx];
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
        if (Number.isFinite(minV) && Number.isFinite(maxV) && (maxV - minV) > 1e-9) variedExt += 1;
      }

      // Clear prior telemetry timing records via R4-F12 reset hook, then replay the 330 genuine WASM frames.
      if (typeof wb.resetTelemetryTiming === 'function') {
        wb.resetTelemetryTiming();
      } else {
        performance.clearMarks('fs01-ui-telemetry-start');
        performance.clearMarks('fs01-ui-telemetry-end');
        performance.clearMeasures('fs01-ui-telemetry');
      }

      for (let i = 0; i < harvested.length; i += 1) {
        const f = harvested[i];
        store.syncTelemetryFromBuffers(f.core, f.extension, f.frameSeq, f.simTime);
        if (i % 25 === 24) await new Promise((r) => setTimeout(r, 0));
      }

      const measures = performance.getEntriesByName('fs01-ui-telemetry');
      const startMarksLeft = performance.getEntriesByName('fs01-ui-telemetry-start').length;
      const endMarksLeft = performance.getEntriesByName('fs01-ui-telemetry-end').length;
      const countBeforeIdle = measures.length;

      // R4-F12: verify paused idle does NOT keep appending 60 Hz telemetry marks/measures.
      await new Promise((r) => setTimeout(r, 220));
      const countAfterIdle = performance.getEntriesByName('fs01-ui-telemetry').length;

      const durations = measures.slice(30, 330).map((e) => e.duration);
      const sorted = [...durations].sort((a, b) => a - b);
      const pct = (f) => {
        if (!sorted.length) return 0;
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * f) - 1));
        return sorted[idx];
      };

      await store.resetAllDefaults();
      return {
        harvestedCount: harvested.length,
        variedCore,
        variedExt,
        sampleCount: durations.length,
        medianMs: Number(pct(0.5).toFixed(4)),
        p95Ms: Number(pct(0.95).toFixed(4)),
        p99Ms: Number(pct(0.99).toFixed(4)),
        maxMs: Number((sorted[sorted.length - 1] || 0).toFixed(4)),
        startMarksLeft,
        endMarksLeft,
        pausedIdleMeasureDelta: countAfterIdle - countBeforeIdle,
      };
    })()`);
    report.telemetryPerf = telemetryPerf;
    recordCheck(
      'perf/fs01-ui-telemetry-signal-sync',
      telemetryPerf.harvestedCount >= 330
        && telemetryPerf.variedCore >= 40
        && telemetryPerf.variedExt >= 10
        && telemetryPerf.sampleCount >= 300
        && telemetryPerf.medianMs <= 0.15
        && telemetryPerf.p95Ms <= 0.35
        && telemetryPerf.startMarksLeft === 0
        && telemetryPerf.endMarksLeft === 0
        && telemetryPerf.pausedIdleMeasureDelta === 0,
      telemetryPerf,
    );

    // 3. CSS & composite storm hygiene: full '*' scan for zero backdrop-filter (R4-F26).
    const hygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      store.updateView({ showLabels: true });
      await new Promise((r) => setTimeout(r, 120));
      const banned = document.querySelectorAll('.scene-wash, .grain, feTurbulence').length;
      const allEls = [...document.querySelectorAll('*')];
      const badBlur = [];
      for (const el of allEls) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') {
            badBlur.push({ tag: el.tagName, id: el.id, cls: String(el.className || ''), pseudo, backdropFilter: bf });
          }
        }
      }
      store.updateView({ showLabels: false });
      return { banned, checkedCount: allEls.length, badBlur };
    })()`);
    recordCheck('ui/zero-composite-blur-and-overlays', hygiene.banned === 0 && hygiene.badBlur.length === 0, hygiene);

    // 4. Interactive E2E: 6 playback rates.
    const rateCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const observed = [];
      for (const rate of [0.05, 0.1, 0.25, 0.5, 1, 2]) {
        const btn = document.querySelector('[data-playback-rate="' + rate + '"]');
        if (!btn) return { ok: false, missing: rate };
        btn.click();
        await new Promise((r) => setTimeout(r, 40));
        observed.push({ rate, actual: store.playbackRate(), active: btn.getAttribute('aria-pressed') });
      }
      document.querySelector('[data-playback-rate="1"]')?.click();
      await new Promise((r) => setTimeout(r, 30));
      return { ok: observed.every((o) => o.actual === o.rate && o.active === 'true'), observed };
    })()`);
    recordCheck('e2e/playback-rates-6', rateCheck.ok, rateCheck);

    // 5. Interactive E2E: pause & exact ±10 ms single step + replay restore (R4-F26 tightened tolerance).
    const stepCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      if (store.running()) {
        document.getElementById('btnTopSimToggle')?.click();
      }
      // Wait for pause & in-flight Worker step to settle completely before reading t0.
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
      const pausedOk = !store.running();
      const t0 = store.telemetry.simTime();
      const seq0 = store.telemetry.frameSeq();

      document.getElementById('btnTopStepForward')?.click();
      const fwdDeadline = Date.now() + 3000;
      while (Date.now() < fwdDeadline && store.telemetry.frameSeq() === seq0) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 50));
      const tFwd = store.telemetry.simTime();
      const seqFwd = store.telemetry.frameSeq();

      document.getElementById('btnTopStepBack')?.click();
      const backDeadline = Date.now() + 3000;
      while (Date.now() < backDeadline && (!store.replaySession() || store.telemetry.frameSeq() === seqFwd)) {
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 50));
      const replayActive = Boolean(store.replaySession()) && Boolean(document.getElementById('topReplayBadge'));
      const tBack = store.telemetry.simTime();

      document.getElementById('btnTopReplayLive')?.click();
      const liveDeadline = Date.now() + 3000;
      while (Date.now() < liveDeadline && store.replaySession() !== null) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const exitedReplay = !store.replaySession();
      const dtFwdMs = Number(((tFwd - t0) * 1000).toFixed(3));
      const dtBackMs = Number(((tBack - tFwd) * 1000).toFixed(3));
      return {
        ok: pausedOk
          && Math.abs(dtFwdMs - 10.0) <= 0.5
          && replayActive
          && Math.abs(dtBackMs + 10.0) <= 0.5
          && exitedReplay,
        pausedOk, t0, tFwd, tBack, dtFwdMs, dtBackMs, replayActive, exitedReplay,
      };
    })()`);
    recordCheck('e2e/step-10ms-and-replay-badge', stepCheck.ok, stepCheck);

    // 6. Interactive E2E: slider + click numeric fine-edit + dblclick reset.
    const sliderCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      document.querySelector('[data-panel-tab="setup"]')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const outEl = document.getElementById('wheelRateFOut');
      const sliderEl = document.getElementById('wheelRateF');
      if (!outEl || !sliderEl) return { ok: false, reason: 'wheelRateF controls missing' };

      outEl.click();
      await new Promise((r) => setTimeout(r, 40));
      const numInput = document.querySelector('.inline-num-edit');
      if (!numInput) return { ok: false, reason: 'inline numeric editor did not open' };
      numInput.value = '222';
      numInput.dispatchEvent(new Event('input', { bubbles: true }));
      numInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      const afterFineEdit = store.setup().wheelRateF;

      sliderEl.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      const afterDblClick = store.setup().wheelRateF;

      return {
        ok: afterFineEdit === 222 && afterDblClick === 140,
        afterFineEdit,
        afterDblClick,
      };
    })()`);
    recordCheck('e2e/slider-fine-edit-and-dblclick-reset', sliderCheck.ok, sliderCheck);

    // 7. Interactive E2E: temporary preset override banner & non-destructive restore (+ R4-F11 isolation check).
    const tempPresetCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.updateSetup({ rideHeightF: 34 });
      document.querySelector('[data-panel-tab="condition"]')?.click();
      await new Promise((r) => setTimeout(r, 40));
      await store.triggerExcitationPreset('aeroHighSpeedKerb');
      await new Promise((r) => setTimeout(r, 80));
      const bannerVisible = Boolean(document.getElementById('presetOverrideBanner'));
      const duringRh = store.setup().rideHeightF;
      // Edit another setup field during tempPreset (R4-F11): must NOT leak temporary rideHeightF=24 into localStorage!
      await store.updateSetup({ aeroLevel: 68 });
      await new Promise((r) => setTimeout(r, 50));
      const persistedDuring = JSON.parse(localStorage.getItem('fs01.rig.setup.v3') || '{}')?.setup?.rideHeightF;
      document.getElementById('btnRestoreUserSetup')?.click();
      await new Promise((r) => setTimeout(r, 100));
      const afterRestoreRh = store.setup().rideHeightF;
      const bannerGone = !document.getElementById('presetOverrideBanner');
      return {
        ok: bannerVisible && duringRh === 24 && persistedDuring === 34 && afterRestoreRh === 34 && bannerGone,
        bannerVisible, duringRh, persistedDuring, afterRestoreRh, bannerGone,
      };
    })()`);
    recordCheck('e2e/temp-preset-non-destructive-restore', tempPresetCheck.ok, tempPresetCheck);

    // 8. Interactive E2E: JSON setup export & import round-trip.
    const jsonRoundTrip = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.updateSetup({ wheelRateF: 192, aeroLevel: 73 });
      const exported = store.exportSetupJson(false);
      await store.updateSetup({ wheelRateF: 111, aeroLevel: 40 });
      await store.importSetupJson(exported);
      return {
        ok: store.setup().wheelRateF === 192 && store.setup().aeroLevel === 73,
        wheelRateF: store.setup().wheelRateF,
        aeroLevel: store.setup().aeroLevel,
      };
    })()`);
    recordCheck('e2e/json-setup-export-import', jsonRoundTrip.ok, jsonRoundTrip);

    // 9. Interactive E2E: 30/30 self-test modal + Escape close.
    const selfTestCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.resetAllDefaults();
      document.getElementById('btnSelfTest')?.click();
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const rep = store.selfTestReport();
        if (rep && !store.selfTestLoading()) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const rep = store.selfTestReport();
      const modalOpen = Boolean(document.getElementById('selfTestModal'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const modalClosed = !document.getElementById('selfTestModal');
      return {
        ok: modalOpen && modalClosed && rep?.passed === 30 && rep?.total === 30 && rep?.allPass === true,
        modalOpen, modalClosed, passed: rep?.passed, total: rep?.total, allPass: rep?.allPass,
      };
    })()`);
    recordCheck('e2e/self-test-modal-30-of-30', selfTestCheck.ok, selfTestCheck);

    // 10. #kinematicsCanvas non-blank pixels check.
    const kinCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      store.setRightPanelOpen(true);
      await new Promise((r) => setTimeout(r, 120));
      const canvas = document.getElementById('kinematicsCanvas');
      if (!canvas) return { ok: false, reason: 'kinematicsCanvas missing' };
      const ctx = canvas.getContext('2d');
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let nonZeroAlpha = 0;
      let colorSum = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] > 0) nonZeroAlpha += 1;
        colorSum += data[i] + data[i + 1] + data[i + 2];
      }
      return {
        ok: canvas.width > 100 && canvas.height > 80 && nonZeroAlpha > 1000 && colorSum > 100000,
        width: canvas.width, height: canvas.height, nonZeroAlpha, colorSum,
      };
    })()`);
    recordCheck('e2e/kinematics-canvas-drawn', kinCheck.ok, kinCheck);

    // 11. On-demand exportScreenshot PNG (non-blank + PNG magic + zero 3D texture uploads).
    const posterCheck = await cdp.evaluate(`(async () => {
      const uploadsBefore = window.__FS01_R4_PROBE__.canvas2dTextureUploads;
      const res = await window.__FS01_WORKBENCH__.exportScreenshot(false);
      const buf = new Uint8Array(await res.blob.arrayBuffer());
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const bmp = await createImageBitmap(res.blob);
      const c = document.createElement('canvas');
      c.__fs01TestReadback = true;
      c.width = Math.min(256, bmp.width);
      c.height = Math.min(256, bmp.height);
      const ctx = c.getContext('2d');
      ctx.drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
      const px = ctx.getImageData(0, 0, c.width, c.height).data;
      let minL = 255, maxL = 0;
      for (let i = 0; i < px.length; i += 4) {
        const l = (px[i] + px[i + 1] + px[i + 2]) / 3;
        if (l < minL) minL = l;
        if (l > maxL) maxL = l;
      }
      c.width = 0;
      c.height = 0;
      const uploadsAfter = window.__FS01_R4_PROBE__.canvas2dTextureUploads;
      return {
        ok: isPng && res.blob.type === 'image/png' && buf.byteLength > 4096 && (maxL - minL) > 25 && uploadsAfter === uploadsBefore,
        byteLength: buf.byteLength,
        width: res.width,
        height: res.height,
        lumaRange: Number((maxL - minL).toFixed(1)),
        uploadsBefore,
        uploadsAfter,
      };
    })()`);
    recordCheck('e2e/export-screenshot-non-blank-png', posterCheck.ok, posterCheck);

    // 12. Keyboard shortcuts + editable focus guard.
    const shortcutCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      const runBefore = store.running();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      await new Promise((r) => setTimeout(r, 80));
      const runAfterSpace = store.running();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const presetAfter2 = store.cameraPreset();

      const xrayBefore = store.view().xray;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const xrayAfter = store.view().xray;

      const tmpInput = document.createElement('input');
      document.body.appendChild(tmpInput);
      tmpInput.focus();
      const runBeforeFocused = store.running();
      tmpInput.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const runAfterFocused = store.running();
      tmpInput.remove();

      return {
        ok: runAfterSpace !== runBefore && presetAfter2 === 'side' && xrayAfter !== xrayBefore && runAfterFocused === runBeforeFocused,
        runBefore, runAfterSpace, presetAfter2, xrayBefore, xrayAfter, runBeforeFocused, runAfterFocused,
      };
    })()`);
    recordCheck('e2e/keyboard-shortcuts-and-input-guard', shortcutCheck.ok, shortcutCheck);

    // 13. Responsive layouts via REAL window.resize (NO manual store.updateViewportWidth, R4-F26!).
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 720, deviceScaleFactor: 1, mobile: false,
    });
    const resp1280 = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      // Wait for Chromium's real window.resize event after setDeviceMetricsOverride (SwiftShader rAF can take ~1.5 s).
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && store.viewportWidth() !== 1280) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      const innerWidth = window.innerWidth;
      const storeWidth = store.viewportWidth();
      store.setLeftPanelOpen(true);
      await new Promise((r) => setTimeout(r, 40));
      const stateA = { left: store.leftPanelOpen(), right: store.rightPanelOpen() };
      document.getElementById('btnToggleTelemetry')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const stateB = { left: store.leftPanelOpen(), right: store.rightPanelOpen() };
      document.getElementById('btnToggleControls')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const stateC = { left: store.leftPanelOpen(), right: store.rightPanelOpen() };
      return {
        ok: innerWidth === 1280 && storeWidth === 1280
          && stateA.left && !stateA.right
          && !stateB.left && stateB.right
          && stateC.left && !stateC.right,
        innerWidth, storeWidth, stateA, stateB, stateC,
      };
    })()`);
    recordCheck('e2e/responsive-1280px-exclusive-panels', resp1280.ok, resp1280);

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 800, height: 720, deviceScaleFactor: 1, mobile: true,
    });
    const respMobile = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const deadline = Date.now() + 6000;
      while (Date.now() < deadline && store.viewportWidth() !== 800) {
        await new Promise((r) => requestAnimationFrame(r));
      }
      const innerWidth = window.innerWidth;
      const storeWidth = store.viewportWidth();
      document.getElementById('btnToggleControls')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const leftDrawer = store.isMobileLayout() && store.mobileDrawerOpen() && store.mobileDrawerSide() === 'left';
      document.getElementById('btnToggleTelemetry')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const rightDrawer = store.mobileDrawerOpen() && store.mobileDrawerSide() === 'right';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const closed = !store.mobileDrawerOpen();
      return {
        ok: innerWidth === 800 && storeWidth === 800 && leftDrawer && rightDrawer && closed,
        innerWidth, storeWidth, leftDrawer, rightDrawer, closed,
      };
    })()`);
    recordCheck('e2e/responsive-980px-mobile-drawer', respMobile.ok, respMobile);

    await cdp.send('Emulation.clearDeviceMetricsOverride');

    // Full-lifecycle Canvas2D upload re-check after ALL interactive phases (R4-F23).
    const postInteractiveProbe = await cdp.evaluate(`window.__FS01_R4_PROBE__.snapshot()`);
    recordCheck(
      'renderer/post-interactive-canvas2d-3d-uploads-zero',
      postInteractiveProbe.canvas2dTextureUploads === 0,
      postInteractiveProbe,
    );

    // 14. localStorage v2 -> v3 migration across real reload.
    await cdp.evaluate(`(() => {
      localStorage.clear();
      localStorage.setItem('fs01.rig.setup.v2', JSON.stringify({
        schemaVersion: 2, appVersion: '0.8.0',
        spec: { chassisPreset: 'modern' },
        setup: { wheelRateF: 205, tireCompound: 'C5' },
      }));
      localStorage.setItem('fs01.rig.condition.v2', JSON.stringify({
        venue: 'provingGround', regime: 'cruise', friction: 1.25, speedKph: 190,
      }));
      localStorage.setItem('fs01.rig.view.v2', JSON.stringify({
        units: 'kg', playbackRate: 0.5, xray: true,
      }));
    })()`);
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: true });
    const migrationCheck = await cdp.evaluate(`(() => {
      const store = window.__FS01_WORKBENCH__.store;
      return {
        wheelRateF: store.setup().wheelRateF,
        tireCompound: store.setup().tireCompound,
        surfaceGrip: store.condition().surfaceGrip,
        speedKph: store.condition().speedKph,
        units: store.view().units,
        playbackRate: store.playbackRate(),
        v3SetupExists: Boolean(localStorage.getItem('fs01.rig.setup.v3')),
        v3CondExists: Boolean(localStorage.getItem('fs01.rig.condition.v3')),
        v3ViewExists: Boolean(localStorage.getItem('fs01.rig.view.v3')),
        v2Preserved: Boolean(localStorage.getItem('fs01.rig.setup.v2'))
          && Boolean(localStorage.getItem('fs01.rig.condition.v2'))
          && Boolean(localStorage.getItem('fs01.rig.view.v2')),
        issues: store.migrationIssues(),
        probe: window.__FS01_R4_PROBE__.snapshot(),
      };
    })()`);
    recordCheck(
      'e2e/localStorage-v2-to-v3-migration',
      migrationCheck.wheelRateF === 205
        && migrationCheck.tireCompound === 'C5'
        && migrationCheck.surfaceGrip === 1.25
        && migrationCheck.speedKph === 190
        && migrationCheck.units === 'kg'
        && migrationCheck.playbackRate === 0.5
        && migrationCheck.v3SetupExists
        && migrationCheck.v3CondExists
        && migrationCheck.v3ViewExists
        && migrationCheck.v2Preserved
        && migrationCheck.issues.length === 0,
      migrationCheck,
    );

    // Final end-of-run Canvas2D check after migration reload (R4-F23).
    recordCheck(
      'renderer/end-of-run-canvas2d-3d-uploads-zero',
      migrationCheck.probe.canvas2dTextureUploads === 0
        && migrationCheck.probe.nonExemptCanvas2dContexts === 0
        && migrationCheck.probe.offscreen2dContexts === 0,
      migrationCheck.probe,
    );

    recordCheck(
      'runtime/zero-page-worker-log-network-errors',
      cdp.pageErrors.length === 0
        && cdp.consoleErrors.length === 0
        && cdp.workerErrors.length === 0
        && cdp.logErrors.length === 0
        && cdp.networkErrors.length === 0
        && cdp.httpErrors.length === 0
        && server.serverErrors.length === 0,
      {
        pageErrors: cdp.pageErrors,
        consoleErrors: cdp.consoleErrors,
        workerErrors: cdp.workerErrors,
        logErrors: cdp.logErrors,
        networkErrors: cdp.networkErrors,
        httpErrors: cdp.httpErrors,
        serverErrors: server.serverErrors,
      },
    );

    report.checks = checks;
    report.pageErrors = cdp.pageErrors;
    report.consoleErrors = cdp.consoleErrors;
    report.workerErrors = cdp.workerErrors;
    report.logErrors = cdp.logErrors;
    report.networkErrors = cdp.networkErrors;
    report.httpErrors = cdp.httpErrors;
    report.serverErrors = server.serverErrors;
    report.ok = checks.every((c) => c.ok);
  } finally {
    clearTimeout(globalWatchdog);
    if (cdp) await cdp.close();
    if (server) await server.close();
  }

  await mkdir(REPORT_DIR, { recursive: true });
  await writeFile(REPORT_PATH, JSON.stringify(report, null, 2));
  const passed = checks.filter((c) => c.ok).length;
  console.log(`\nR4-1 Workbench Verification: ${passed}/${checks.length} checks PASS -> ${REPORT_PATH}`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
