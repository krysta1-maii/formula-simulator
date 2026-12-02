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
const REPORT_PATH = resolve(REPORT_DIR, 'r4-sweep-report.json');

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
  } catch { /* fallback */ }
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

const R43_INIT_PROBE = `(() => {
  const probe = {
    canvas2dContexts: 0,
    nonExemptCanvas2dContexts: 0,
    offscreen2dContexts: 0,
    canvas2dImageBitmaps: 0,
    canvas2dTextureUploads: 0,
    sources: [],
    nonExempt2dStacks: [],
    longTasks: [],
    clearLongTasks() { this.longTasks.length = 0; },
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
  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration > 50) {
          probe.longTasks.push({
            startTime: Number(entry.startTime.toFixed(2)),
            duration: Number(entry.duration.toFixed(2)),
          });
        }
      }
    });
    obs.observe({ entryTypes: ['longtask'] });
  } catch {
    // PerformanceObserver('longtask') unavailable
  }
  Object.defineProperty(window, '__FS01_R43_PROBE__', {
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
      res.writeHead(200, {
        'Content-Type': cached.contentType,
        'Content-Length': cached.size,
        'Cache-Control': 'no-store',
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
  const profile = mkdtempSync(join(tmpdir(), 'fs-r4-sweep-'));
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

    const send = (method, params = {}, sessionId = undefined) => new Promise((res, rej) => {
      if (closed || socketClosed || !socket || socket.readyState !== WebSocket.OPEN) {
        rej(new Error('CDP socket closed'));
        return;
      }
      const id = ++nextId;
      pending.set(id, { resolve: res, reject: rej });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        pending.delete(id);
        rej(new Error(`CDP websocket send failed: ${error?.message || error}`));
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
        const txt = d?.exception?.description || d?.text || 'Unknown page exception';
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

    async function evaluate(expression) {
      const result = await send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description
          || result.exceptionDetails.text
          || 'Evaluation failed',
        );
      }
      return result.result?.value;
    }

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
    await send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    await send('Page.addScriptToEvaluateOnNewDocument', { source: R43_INIT_PROBE });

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

async function waitForAppReady(cdp, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp.evaluate(`(() => {
      const b = window.__FS01_BOOT__ || null;
      return b ? {
        shellReadyMs: b.shellReadyMs,
        appReadyMs: b.appReadyMs,
        transport: b.transport,
        backend: b.backend,
        deferredNoHwGpu: Boolean(b.deferredNoHwGpu),
        gpuAdapterInfo: b.gpuAdapterInfo ?? null,
      } : null;
    })()`).catch(() => null);
    if (state && state.shellReadyMs !== null && state.appReadyMs !== null) {
      return state;
    }
    await sleep(100);
  }
  throw new Error('Timed out waiting for fs01-app-ready');
}

async function main() {
  assert(existsSync(resolve(DIST_DIR, 'index.html')), `Missing built bundle at ${DIST_DIR}`);

  const chromePath = browserGate('verify-r4-sweep');
  const globalWatchdog = setTimeout(() => {
    Promise.allSettled(Array.from(activeCleanups, (fn) => fn())).finally(() => {
      console.error(`FATAL verify-r4-sweep timed out after ${GLOBAL_TIMEOUT_MS} ms`);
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
      startedAt: new Date().toISOString(),
      metadata,
      browser: {
        binary: chromePath,
        cliVersion: chromeCliVer.status === 0 ? chromeCliVer.stdout.trim() : null,
      },
      gpu: null,
      boot: null,
      origin: server.origin,
      checks: [],
      sweep32x32: null,
      applyVerification: null,
      staleRejection: null,
      pageErrors: [],
      consoleErrors: [],
      workerErrors: [],
      logErrors: [],
      networkErrors: [],
      httpErrors: [],
      serverErrors: [],
      ok: false,
    };

    Object.assign(report.browser, await cdp.send('Browser.getVersion'));

    await cdp.send('Page.navigate', { url: `${server.origin}/` });
    const boot = await waitForAppReady(cdp, 60000);
    report.boot = boot;
    await sleep(250);

    const gpuDiag = await cdp.evaluate(`(() => {
      let webglRenderer = null;
      try {
        const c = document.createElement('canvas');
        const gl = c.getContext('webgl2');
        const dbg = gl?.getExtension('WEBGL_debug_renderer_info');
        if (dbg && gl) webglRenderer = String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || '');
        gl?.getExtension('WEBGL_lose_context')?.loseContext();
      } catch {}
      return { webglRenderer };
    })()`);
    report.gpu = {
      backend: boot.backend ?? null,
      deferredNoHwGpu: Boolean(boot.deferredNoHwGpu),
      gpuAdapterInfo: boot.gpuAdapterInfo ?? null,
      webglRenderer: gpuDiag.webglRenderer,
    };
    report.metadata.throttling = detectEnvironmentThrottling(report.gpu);

    // 1. Runtime isolation & zero 3D Canvas2D texture upload + startup 2D context check (R4-F23).
    const runtimeInfo = await cdp.evaluate(`(() => ({
      crossOriginIsolated: Boolean(window.crossOriginIsolated),
      transport: window.__FS01_BOOT__?.transport ?? null,
      backend: window.__FS01_BOOT__?.backend ?? null,
      probe: window.__FS01_R43_PROBE__?.snapshot?.() ?? null,
      hasSweepGlobal: Boolean(window.__FS01_SWEEP__?.controller),
    }))()`);
    recordCheck(
      'runtime/crossOriginIsolated-and-zero-3d-canvas2d',
      runtimeInfo.crossOriginIsolated
        && runtimeInfo.transport === 'shared'
        && runtimeInfo.probe?.canvas2dTextureUploads === 0
        && runtimeInfo.probe?.nonExemptCanvas2dContexts === 0
        && runtimeInfo.probe?.offscreen2dContexts === 0
        && runtimeInfo.probe?.canvas2dImageBitmaps === 0
        && runtimeInfo.hasSweepGlobal,
      runtimeInfo,
    );

    // 2. Open SweepModal via #btnCarpetToggle, verify 17 axes, distinct-axis guard, benchmark6s preset & vertical colorbar (R4-F19).
    const modalCheck = await cdp.evaluate(`(async () => {
      const btn = document.getElementById('btnCarpetToggle');
      if (!btn) return { ok: false, reason: 'missing #btnCarpetToggle' };
      btn.click();
      await new Promise((r) => setTimeout(r, 120));
      const modal = document.getElementById('sweepModal');
      const axX = document.getElementById('sweepAxisX');
      const axY = document.getElementById('sweepAxisY');
      const gridSel = document.getElementById('sweepGridSize');
      const manSel = document.getElementById('sweepManeuver');
      const metSel = document.getElementById('sweepMetric');
      const canvas = document.getElementById('carpetPlotCanvas');
      if (!modal || !axX || !axY || !gridSel || !manSel || !metSel || !canvas) {
        return {
          ok: false,
          reason: 'missing modal controls',
          present: {
            modal: Boolean(modal), axX: Boolean(axX), axY: Boolean(axY),
            gridSel: Boolean(gridSel), manSel: Boolean(manSel), metSel: Boolean(metSel),
            canvas: Boolean(canvas),
          },
        };
      }
      const xCount = axX.options.length;
      const yCount = axY.options.length;
      const gridValues = [...gridSel.options].map((o) => o.value);
      const maneuverValues = [...manSel.options].map((o) => o.value);
      const metricCount = metSel.options.length;
      const hasBenchmark6s = maneuverValues.includes('benchmark6s');

      // Check vertical colorbar gradient direction (R4-F19 regression guard: must be 'to top', never 'to right').
      const colorbarEl = document.querySelector('.carpet-colorbar-gradient');
      const colorbarBg = colorbarEl ? (colorbarEl.style.background || getComputedStyle(colorbarEl).backgroundImage || '') : '';
      const verticalColorbarOk = Boolean(colorbarEl)
        && !/to\s+right/i.test(colorbarBg)
        && (/to\s+top/i.test(colorbarBg) || /0deg/i.test(colorbarBg) || /linear-gradient/i.test(colorbarBg));

      // Test distinct-axis auto-swap guard
      const sweep = window.__FS01_SWEEP__.controller;
      const origY = sweep.yAxisPath();
      axX.value = origY;
      axX.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const distinctAfterSwap = sweep.xAxisPath() !== sweep.yAxisPath();

      // Restore default wheelRateF / wheelRateR
      sweep.setXAxis('setup.wheelRateF');
      sweep.setYAxis('setup.wheelRateR');
      await new Promise((r) => setTimeout(r, 40));

      return {
        ok: xCount === 17
          && yCount === 17
          && distinctAfterSwap
          && gridValues.includes('16x16')
          && gridValues.includes('32x32')
          && metricCount === 11
          && hasBenchmark6s
          && verticalColorbarOk,
        xCount, yCount, distinctAfterSwap, gridValues, maneuverValues, metricCount, hasBenchmark6s,
        colorbarBg: colorbarBg.slice(0, 100), verticalColorbarOk,
      };
    })()`);
    recordCheck('sweep/modal-17-axes-distinct-guard-benchmark6s-and-colorbar', modalCheck.ok, modalCheck);

    // 3. Mid-sweep Cancel check (R4-F26: hard-assert 0 < completedCells < totalCells & fix duplicate lastError key).
    // Also warms up the SweepWorkerPool WASM instances before the timed 32x32 6.0 s contract benchmark.
    const cancelCheck = await cdp.evaluate(`(async () => {
      const sweep = window.__FS01_SWEEP__.controller;
      const gridSel = document.getElementById('sweepGridSize');
      const manSel = document.getElementById('sweepManeuver');
      const runBtn = document.getElementById('btnSweepRun');
      const cancelBtn = document.getElementById('btnSweepCancel');

      gridSel.value = '32x32';
      gridSel.dispatchEvent(new Event('change', { bubbles: true }));
      manSel.value = 'benchmark6s';
      manSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));

      const prevCancelRunId = sweep.runId();
      runBtn.click();
      // Wait until the new sweep run is active AND at least 1 cell batch has completed, then cancel mid-flight!
      const startDeadline = Date.now() + 10000;
      while (Date.now() < startDeadline) {
        const curId = sweep.runId();
        if (curId && curId !== prevCancelRunId) {
          if (sweep.status() === 'running' && sweep.completedCells() > 0) break;
          if (sweep.status() === 'completed' || sweep.status() === 'error') break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      cancelBtn.click();

      const endDeadline = Date.now() + 15000;
      while (Date.now() < endDeadline) {
        const curId = sweep.runId();
        if (curId && curId !== prevCancelRunId && sweep.status() !== 'running') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 150));
      const completed = sweep.completedCells();
      const total = sweep.totalCells();
      return {
        ok: sweep.status() === 'cancelled'
          && sweep.lastError() === null
          && total === 1024
          && completed > 0
          && completed < total,
        status: sweep.status(),
        lastError: sweep.lastError(),
        completedCells: completed,
        totalCells: total,
      };
    })()`);
    recordCheck('sweep/mid-flight-cancel-clean', cancelCheck.ok, cancelCheck);

    // 4. Full Contract v5.3 §10.2 #5 / §13 32x32 6.0s / 3,000-step concurrent sweep benchmark (R4-F04 / R4-F25 / R4-F43).
    // HARD assertions on:
    //   - durationS === 6.0, totalSteps === 3000, sampleCount === 600, completedCells === 1024
    //   - totalSweepMs <= 2800 (strictly enforced, never relaxed!)
    //   - carpetCpuP95Ms <= 2.0, renderCount > 0, longTasks === 0
    //   - Hardware GPU: rafInterval.p95Ms <= 20.0 && over33_4Count <= 2
    const sweep32 = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const sweep = window.__FS01_SWEEP__.controller;
      const probe = window.__FS01_R43_PROBE__;

      if (!store.running()) {
        await store.play();
      }
      await new Promise((r) => setTimeout(r, 120));
      const snapBefore = await store.captureSnapshot();
      const stepBefore = snapBefore?.replay?.stepCount ?? 0;

      // Configure full 32x32 6.0 s / 3,000-step contract benchmark via UI controls.
      sweep.setXAxis('setup.wheelRateF');
      sweep.setYAxis('setup.wheelRateR');
      sweep.setXRange(100, 180);
      sweep.setYRange(120, 200);
      const gridSel = document.getElementById('sweepGridSize');
      const manSel = document.getElementById('sweepManeuver');
      const metSel = document.getElementById('sweepMetric');
      gridSel.value = '32x32';
      gridSel.dispatchEvent(new Event('change', { bubbles: true }));
      manSel.value = 'benchmark6s';
      manSel.dispatchEvent(new Event('change', { bubbles: true }));
      metSel.value = 'cplvN';
      metSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));

      // Warm up 2 rAFs and reset Carpet perf stats & long-task tracker before timed run.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      sweep.getRenderer()?.resetPerfStats?.();
      probe.clearLongTasks();
      const loopStartMs = performance.now();

      // Track foreground rAF cadence throughout the full concurrent 32x32 6.0 s sweep.
      let rafActive = true;
      const rafDeltas = [];
      let prevRaf = performance.now();
      const rafLoop = (now) => {
        rafDeltas.push(now - prevRaf);
        prevRaf = now;
        if (rafActive) requestAnimationFrame(rafLoop);
      };
      requestAnimationFrame(rafLoop);

      const prevRunId = sweep.runId();
      const startedAt = performance.now();
      document.getElementById('btnSweepRun').click();

      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const curRunId = sweep.runId();
        const st = sweep.status();
        if (curRunId && curRunId !== prevRunId && (st === 'completed' || st === 'error' || st === 'cancelled')) {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const totalSweepMs = performance.now() - startedAt;
      const reportedElapsedMs = sweep.elapsedMs();
      rafActive = false;
      await new Promise((r) => requestAnimationFrame(r));

      // Snapshot long tasks & perf stats BEFORE test-only gl.readPixels() GPU sync!
      const sweepLongTasks = probe.longTasks.filter((t) => t.startTime >= loopStartMs);
      const completedReq = window.__FS01_SWEEP__.getCompletedRequest();
      const completedRes = window.__FS01_SWEEP__.getCompletedResult();
      const perf = window.__FS01_SWEEP__.getPerfStats();

      const snapAfter = await store.captureSnapshot();
      const stepAfter = snapAfter?.replay?.stepCount ?? 0;
      const liveSteppedDuringSweep = stepAfter > stepBefore;

      // Verify hover readout by dispatching a real pointermove over the carpet canvas.
      const canvas = document.getElementById('carpetPlotCanvas');
      const rect = canvas.getBoundingClientRect();
      const vp = sweep.viewport();
      const pr = vp?.plotRect ?? { x: 40, y: 12, width: rect.width - 80, height: rect.height - 40 };
      const hoverClientX = rect.left + pr.x + pr.width * 0.5;
      const hoverClientY = rect.top + pr.y + pr.height * 0.5;
      canvas.dispatchEvent(new PointerEvent('pointermove', {
        clientX: hoverClientX, clientY: hoverClientY, bubbles: true,
      }));
      await new Promise((r) => setTimeout(r, 60));
      const hoverInfo = sweep.hoveredCell();
      const hoverText = document.getElementById('sweepHoverReadout')?.textContent?.trim() ?? '';

      // Switch metric on completed carpet plot -> verify instant update without re-running sweep.
      metSel.value = 'minGapMm';
      metSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const metricSwitched = sweep.metricId() === 'minGapMm';
      metSel.value = 'cplvN';
      metSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));

      // Verify WebGL2 canvas is non-blank (after long-task snapshot).
      const gl = canvas.getContext('webgl2');
      let nonBgPixels = 0;
      if (gl) {
        sweep.getRenderer()?.render();
        const pixels = new Uint8Array(canvas.width * canvas.height * 4);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] > 28 || pixels[i + 1] > 32 || pixels[i + 2] > 40) nonBgPixels += 1;
        }
      }

      const sortedRaf = [...rafDeltas].sort((a, b) => a - b);
      const nearestRank = (arr, f) => {
        if (!arr.length) return 0;
        return arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * f) - 1))];
      };
      const rafP50 = nearestRank(sortedRaf, 0.5);
      const rafP95 = nearestRank(sortedRaf, 0.95);
      const rafMax = sortedRaf[sortedRaf.length - 1] || 0;
      const rafOver33_4Count = rafDeltas.filter((d) => d > 33.4).length;
      const deferredNoHwGpu = Boolean(window.__FS01_BOOT__?.deferredNoHwGpu);

      const expectedSamples = completedRes?.sampleStride
        ? Math.floor(completedRes.totalSteps / completedRes.sampleStride)
        : 0;
      const contractWorkloadOk = completedReq?.durationS === 6.0
        && completedReq?.stepHz === 500
        && completedRes?.totalSteps === 3000
        && completedRes?.sampleStride === 5
        && expectedSamples === 600;
      const renderCount = perf?.renderCount ?? 0;
      const carpetCpuP95Ms = perf ? Number(perf.cpuMs.p95.toFixed(4)) : Number.POSITIVE_INFINITY;
      const hwRafOk = deferredNoHwGpu || (rafDeltas.length >= 10 && rafP95 <= 20.0 && rafOver33_4Count <= 2);

      return {
        ok: sweep.status() === 'completed'
          && sweep.completedCells() === 1024
          && sweep.totalCells() === 1024
          && contractWorkloadOk
          && totalSweepMs > 50
          && totalSweepMs <= 2800
          && reportedElapsedMs > 50
          && reportedElapsedMs <= 2800
          && renderCount > 0
          && carpetCpuP95Ms <= 2.0
          && hwRafOk
          && liveSteppedDuringSweep
          && perf?.backend === 'webgl2'
          && nonBgPixels > 500
          && Boolean(hoverInfo)
          && hoverText.length > 0
          && metricSwitched
          && sweepLongTasks.length === 0,
        status: sweep.status(),
        lastError: sweep.lastError(),
        completedCells: sweep.completedCells(),
        totalCells: sweep.totalCells(),
        durationS: completedReq?.durationS ?? null,
        stepHz: completedReq?.stepHz ?? null,
        totalSteps: completedRes?.totalSteps ?? null,
        sampleStride: completedRes?.sampleStride ?? null,
        sampleCount: expectedSamples,
        contractWorkloadOk,
        totalSweepMs: Number(totalSweepMs.toFixed(1)),
        reportedElapsedMs: Number(reportedElapsedMs.toFixed(1)),
        totalSweepLimitMs: 2800,
        stepBefore,
        stepAfter,
        liveSteppedDuringSweep,
        backend: perf?.backend ?? null,
        renderCount,
        carpetCpuP50Ms: perf ? Number(perf.cpuMs.median.toFixed(4)) : null,
        carpetCpuP95Ms,
        carpetCpuMaxMs: perf ? Number(perf.cpuMs.max.toFixed(4)) : null,
        carpetCpuLimitMs: 2.0,
        nonBgPixels,
        hoverSample: hoverInfo ? { ix: hoverInfo.ix, iy: hoverInfo.iy, status: hoverInfo.status, val: hoverInfo.metricValue } : null,
        hoverText: hoverText.slice(0, 120),
        metricSwitched,
        longTasks: sweepLongTasks,
        rafInterval: {
          samples: rafDeltas.length,
          medianMs: Number(rafP50.toFixed(2)),
          p95Ms: Number(rafP95.toFixed(2)),
          maxMs: Number(rafMax.toFixed(2)),
          over33_4Count: rafOver33_4Count,
          hwRafOk,
          status: deferredNoHwGpu ? 'DEFERRED_NO_HW_GPU' : 'HW_GPU',
        },
      };
    })()`);
    report.sweep32x32 = sweep32;
    recordCheck('sweep/concurrent-32x32-6s-3000steps-perf-and-zero-longtask', sweep32.ok, sweep32);

    // Mid-run Canvas2D upload re-check after 32x32 sweep (R4-F23).
    const postSweepProbe = await cdp.evaluate(`window.__FS01_R43_PROBE__.snapshot()`);
    recordCheck(
      'renderer/post-sweep-canvas2d-3d-uploads-zero',
      postSweepProbe.canvas2dTextureUploads === 0 && postSweepProbe.nonExemptCanvas2dContexts === 0,
      postSweepProbe,
    );

    // 5. One-click cell click -> exact target cell (targetIx, targetIy), real ack.metrics bitExact, & staticFeatures refresh (R4-F26 / R4-F22).
    const applyCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const sweep = window.__FS01_SWEEP__.controller;
      const result = window.__FS01_SWEEP__.getCompletedResult();
      const request = window.__FS01_SWEEP__.getCompletedRequest();
      if (!result || !request) return { ok: false, reason: 'missing completed sweep' };

      const nx = request.axes[0].count;
      const ny = request.axes[1].count;
      // Pick a valid cell strictly different from current wheelRateF/wheelRateR so setup AND staticFeatures mutate.
      let targetIx = 22;
      let targetIy = 8;
      if (result.cellStatus[targetIx * ny + targetIy] !== 0) {
        const okIdx = Array.from(result.cellStatus).findIndex((s) => s === 0);
        if (okIdx < 0) return { ok: false, reason: 'no ok cells' };
        targetIx = Math.floor(okIdx / ny);
        targetIy = okIdx % ny;
      }

      const heaveFreqBefore = store.staticFeatures()?.frequencies?.heave ?? null;

      const canvas = document.getElementById('carpetPlotCanvas');
      const rect = canvas.getBoundingClientRect();
      const pr = sweep.viewport().plotRect;
      const clickClientX = rect.left + pr.x + ((targetIx + 0.5) / nx) * pr.width;
      const clickClientY = rect.top + pr.y + (1 - (targetIy + 0.5) / ny) * pr.height;
      canvas.dispatchEvent(new PointerEvent('pointerdown', {
        button: 0, clientX: clickClientX, clientY: clickClientY, bubbles: true,
      }));
      canvas.dispatchEvent(new PointerEvent('pointerup', {
        button: 0, clientX: clickClientX, clientY: clickClientY, bubbles: true,
      }));
      canvas.dispatchEvent(new MouseEvent('click', {
        button: 0, clientX: clickClientX, clientY: clickClientY, bubbles: true,
      }));

      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (!sweep.applying() && sweep.lastApplyResult() !== null) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const applied = sweep.lastApplyResult();
      const curSetup = store.setup();
      const heaveFreqAfter = store.staticFeatures()?.frequencies?.heave ?? null;
      const staticFeaturesRefreshed = heaveFreqBefore !== null
        && heaveFreqAfter !== null
        && Math.abs(heaveFreqAfter - heaveFreqBefore) > 1e-4;
      const applyText = document.getElementById('sweepApplyStatus')?.textContent?.trim() ?? '';
      const xKey = applied?.xPath?.slice('setup.'.length);
      const yKey = applied?.yPath?.slice('setup.'.length);
      const exactCellHit = Boolean(applied) && applied.ix === targetIx && applied.iy === targetIy;
      const setupMatches = Boolean(applied)
        && Math.abs(curSetup[xKey] - applied.xValue) < 1e-9
        && Math.abs(curSetup[yKey] - applied.yValue) < 1e-9;
      const expectedSamples = result.sampleStride ? Math.floor(result.totalSteps / result.sampleStride) : 0;
      const hasRealAckMetrics = Array.isArray(applied?.appliedMetrics)
        && applied.appliedMetrics.length === request.metrics.length
        && applied.totalSteps === result.totalSteps
        && applied.sampleCount === expectedSamples;

      return {
        ok: Boolean(applied)
          && exactCellHit
          && hasRealAckMetrics
          && applied.bitExact === true
          && applied.maxAbsDiff === 0
          && setupMatches
          && staticFeaturesRefreshed
          && applyText.length > 0,
        targetIx, targetIy,
        exactCellHit,
        hasRealAckMetrics,
        heaveFreqBefore,
        heaveFreqAfter,
        staticFeaturesRefreshed,
        applied: applied ? {
          ix: applied.ix,
          iy: applied.iy,
          xValue: applied.xValue,
          yValue: applied.yValue,
          bitExact: applied.bitExact,
          maxAbsDiff: applied.maxAbsDiff,
          totalSteps: applied.totalSteps,
          sampleCount: applied.sampleCount,
          appliedMetricCount: applied.appliedMetrics?.length ?? 0,
        } : null,
        setupMatches,
        applyText: applyText.slice(0, 120),
      };
    })()`);
    report.applyVerification = applyCheck;
    recordCheck('sweep/one-click-apply-exact-cell-bit-exact-and-static-refresh', applyCheck.ok, applyCheck);

    // 6. E_STALE_REVISION rejection check (mutate setup after sweep -> click cell -> banner shown, setup untouched).
    const staleCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const sweep = window.__FS01_SWEEP__.controller;

      // Run a fast 16x16 steady sweep from current live setup so we start non-stale.
      sweep.setGridSize('16x16');
      sweep.setManeuver('steady');
      await sweep.startSweep();
      if (sweep.status() !== 'completed' || sweep.stale()) {
        return { ok: false, reason: 'pre-stale 16x16 sweep failed', status: sweep.status(), stale: sweep.stale() };
      }

      // Mutate setup slider value after sweep completes.
      await store.updateSetup({ aeroLevel: 77 });
      await new Promise((r) => setTimeout(r, 80));
      const isStaleFlag = sweep.stale();
      const beforeF = store.setup().wheelRateF;
      const beforeR = store.setup().wheelRateR;

      // Click a cell on the now-stale carpet plot.
      const canvas = document.getElementById('carpetPlotCanvas');
      const rect = canvas.getBoundingClientRect();
      const pr = sweep.viewport().plotRect;
      const cx = rect.left + pr.x + pr.width * 0.2;
      const cy = rect.top + pr.y + pr.height * 0.2;
      canvas.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: cx, clientY: cy, bubbles: true }));
      canvas.dispatchEvent(new PointerEvent('pointerup', { button: 0, clientX: cx, clientY: cy, bubbles: true }));
      canvas.dispatchEvent(new MouseEvent('click', { button: 0, clientX: cx, clientY: cy, bubbles: true }));

      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        if (!sweep.applying() && sweep.staleError() !== null) break;
        await new Promise((r) => setTimeout(r, 30));
      }

      const staleErr = sweep.staleError();
      const bannerText = document.getElementById('sweepStaleBanner')?.textContent?.trim() ?? '';
      const setupUntouched = store.setup().aeroLevel === 77
        && store.setup().wheelRateF === beforeF
        && store.setup().wheelRateR === beforeR;

      return {
        ok: isStaleFlag
          && typeof staleErr === 'string'
          && staleErr.includes('E_STALE_REVISION')
          && bannerText.includes('E_STALE_REVISION')
          && setupUntouched,
        isStaleFlag,
        staleErr,
        bannerText: bannerText.slice(0, 140),
        setupUntouched,
      };
    })()`);
    report.staleRejection = staleCheck;
    recordCheck('sweep/stale-revision-rejection-zero-corruption', staleCheck.ok, staleCheck);

    // 7. Full '*' scan for zero backdrop-filter, C shortcut toggle, Esc close, end-of-run Canvas2D check (R4-F23 / R4-F26).
    const uiHygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const allEls = [...document.querySelectorAll('*')];
      const badBlur = [];
      for (const el of allEls) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') {
            badBlur.push({ tag: el.tagName, id: el.id, cls: String(el.className || ''), pseudo, bf });
          }
        }
      }
      const openBeforeEsc = store.carpetPlotOpen();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const openAfterEsc = store.carpetPlotOpen();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const openAfterC1 = store.carpetPlotOpen();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const openAfterC2 = store.carpetPlotOpen();

      const probe = window.__FS01_R43_PROBE__?.snapshot?.() ?? null;
      return {
        ok: openBeforeEsc === true
          && openAfterEsc === false
          && openAfterC1 === true
          && openAfterC2 === false
          && badBlur.length === 0
          && probe?.canvas2dTextureUploads === 0
          && probe?.nonExemptCanvas2dContexts === 0
          && probe?.offscreen2dContexts === 0,
        openBeforeEsc, openAfterEsc, openAfterC1, openAfterC2,
        checkedCount: allEls.length, badBlur, probe,
      };
    })()`);
    recordCheck('ui/sweep-shortcuts-zero-backdrop-blur-and-zero-canvas2d', uiHygiene.ok, uiHygiene);

    // 8. Zero page/console/worker/log/network/http errors (R4-F23).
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
  console.log(`\nR4-3 Sweep Verification: ${passed}/${checks.length} checks PASS -> ${REPORT_PATH}`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
