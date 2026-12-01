#!/usr/bin/env node
/**
 * Automated Headless Chrome 156 CDP Verification Harness for R3 (`packages/renderer`).
 * Covers all R3-1 .. R3-4 exit gates, WebGPU + WebGL2 fallback, CDP instrumentation,
 * real WASM physics integration, 1280x720 screenshot capture, and §13 metadata.
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { copyFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, tmpdir, totalmem } from 'node:os';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const CHROME = process.env.CHROME_PATH || '/usr/bin/google-chrome';
const TMP_ROOT = resolve(ROOT, 'target/.tmp-review/r3-renderer');
const SITE_ROOT = resolve(TMP_ROOT, 'site');
const REPORT_PATH = resolve(ROOT, 'target/.tmp-review/r3-renderer-report.json');
const WASM_PATH = resolve(ROOT, 'crates/fs01-wasm/pkg/fs01_wasm_bg.wasm');
const ASSETS_DIR = resolve(ROOT, 'packages/asset-pipeline/assets');
const BASIS_DIR = resolve(
  ROOT,
  'node_modules/.pnpm/three@0.180.0/node_modules/three/examples/jsm/libs/basis',
);
const FIXTURE_DIR = resolve(ROOT, 'packages/renderer/test/browser');
const FIXTURE_HTML = resolve(FIXTURE_DIR, 'index.html');
const DEFAULT_SCREENSHOT_DIR = resolve(
  process.env.HOME || '/home/andyk',
  '.gemini/antigravity/brain/dfa499b2-d60e-473d-b4f8-9bcbfd4ba5db',
);

function parseArgs(argv) {
  let screenshotDir = DEFAULT_SCREENSHOT_DIR;
  let fallbackOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--screenshot-dir' && argv[i + 1]) {
      screenshotDir = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--fallback-only') {
      fallbackOnly = true;
    }
  }
  return { screenshotDir, fallbackOnly };
}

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
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

function errorInfo(error) {
  return {
    name: error?.name ? String(error.name) : 'Error',
    message: error?.message ? String(error.message) : String(error),
    stack: error?.stack ? String(error.stack).split('\n').slice(0, 8).join('\n') : null,
  };
}

function collectHostMetadata() {
  const cpuList = cpus();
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
    logicalCores: cpuList.length,
    memoryBytes: totalmem(),
    memoryGiB: Number((totalmem() / (1024 ** 3)).toFixed(2)),
    os: osPretty,
    nodeVersion: process.version,
    gitHash,
    viewportWidth: 1280,
    viewportHeight: 720,
    dpr: 1,
    throttling: 'none (CPU/network unthrottled; software SwiftShader rasterizer in headless WSL2)',
  };
}

const CDP_INIT_SCRIPT = `(() => {
  const state = {
    canvas2dContexts: 0,
    canvas2dDrawCalls: 0,
    canvas2dDrawMethods: {},
    canvas2dDrawStacks: [],
    canvas2dTextureUploads: 0,
    webgl2Contexts: 0,
    webgl2Attributes: [],
    webgpuCanvasConfigs: [],
    offscreen2dContexts: 0,
  };
  const canvas2dSet = new WeakSet();
  const DRAW_METHODS = [
    'fillRect', 'strokeRect', 'fillText', 'strokeText',
    'drawImage', 'putImageData', 'fill', 'stroke',
  ];
  function wrap2dContext(ctx) {
    if (!ctx || ctx.__r3Wrapped2d) return ctx;
    ctx.__r3Wrapped2d = true;
    for (const method of DRAW_METHODS) {
      const orig = ctx[method];
      if (typeof orig !== 'function') continue;
      ctx[method] = function (...args) {
        state.canvas2dDrawCalls += 1;
        state.canvas2dDrawMethods[method] = (state.canvas2dDrawMethods[method] || 0) + 1;
        if (state.canvas2dDrawStacks.length < 10) {
          state.canvas2dDrawStacks.push(new Error('Canvas2D.' + method).stack || method);
        }
        return orig.apply(this, args);
      };
    }
    return ctx;
  }
  const origGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (type, attrs) {
    const ctx = origGetContext.call(this, type, attrs);
    if (type === '2d' && ctx) {
      state.canvas2dContexts += 1;
      canvas2dSet.add(this);
      return wrap2dContext(ctx);
    }
    if (type === 'webgl2' && ctx) {
      if (!this.__r3ProbeCanvas) {
        state.webgl2Contexts += 1;
        try {
          state.webgl2Attributes.push(ctx.getContextAttributes());
        } catch {}
      }
    }
    return ctx;
  };
  if (typeof OffscreenCanvas !== 'undefined' && OffscreenCanvas.prototype.getContext) {
    const origOffGetContext = OffscreenCanvas.prototype.getContext;
    OffscreenCanvas.prototype.getContext = function (type, attrs) {
      const ctx = origOffGetContext.call(this, type, attrs);
      if (type === '2d' && ctx) {
        state.offscreen2dContexts += 1;
        canvas2dSet.add(this);
        return wrap2dContext(ctx);
      }
      return ctx;
    };
  }
  if (typeof WebGL2RenderingContext !== 'undefined') {
    for (const fn of ['texImage2D', 'texSubImage2D']) {
      const orig = WebGL2RenderingContext.prototype[fn];
      if (typeof orig !== 'function') continue;
      WebGL2RenderingContext.prototype[fn] = function (...args) {
        const src = args[args.length - 1];
        if (src && canvas2dSet.has(src)) {
          state.canvas2dTextureUploads += 1;
        }
        return orig.apply(this, args);
      };
    }
  }
  if (typeof GPUCanvasContext !== 'undefined' && GPUCanvasContext.prototype.configure) {
    const origConfigure = GPUCanvasContext.prototype.configure;
    GPUCanvasContext.prototype.configure = function (desc) {
      try {
        state.webgpuCanvasConfigs.push({
          format: desc?.format || null,
          alphaMode: desc?.alphaMode || 'opaque',
        });
      } catch {}
      return origConfigure.call(this, desc);
    };
  }
  if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype.copyExternalImageToTexture) {
    const origCopy = GPUQueue.prototype.copyExternalImageToTexture;
    GPUQueue.prototype.copyExternalImageToTexture = function (source, ...rest) {
      if (source?.source && canvas2dSet.has(source.source)) {
        state.canvas2dTextureUploads += 1;
      }
      return origCopy.call(this, source, ...rest);
    };
  }
  Object.defineProperty(window, '__r3CdpInstrumentation', {
    value: state,
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;

async function startStaticServer() {
  const serverRequests = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = resolve(SITE_ROOT, rel);
      if (target !== SITE_ROOT && !target.startsWith(SITE_ROOT + sep)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      const info = await stat(target);
      if (!info.isFile()) {
        res.writeHead(404).end('Not found');
        return;
      }
      const body = req.method === 'HEAD' ? null : await readFile(target);
      serverRequests.push({ method: req.method, path: url.pathname, status: 200, bytes: info.size });
      res.writeHead(200, {
        'Content-Type': MIME.get(extname(target)) || 'application/octet-stream',
        'Content-Length': info.size,
        'Cache-Control': 'no-store',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
    } catch (error) {
      const status = error?.code === 'ENOENT' ? 404 : 500;
      if (status === 404) console.log('[HTTP 404]', req.url);
      serverRequests.push({ method: req.url, path: req.url, status });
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
  const origin = `http://127.0.0.1:${addr.port}`;
  return {
    origin,
    serverRequests,
    async close() {
      await new Promise((res) => {
        server.close(() => res());
        for (const s of sockets) s.destroy();
      });
    },
  };
}

async function launchChromeSession({ flags, width = 1280, height = 720, timeoutMs = 240000 }) {
  const profile = mkdtempSync(join(tmpdir(), 'fs-r3-chrome-'));
  const child = spawn(CHROME, [
    '--headless=new',
    '--hide-scrollbars',
    '--mute-audio',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    ...flags,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  child.stderr.on('data', (chunk) => {
    const text = chunk.toString();
    stderr = (stderr + text).slice(-8000);
    for (const line of text.split('\n')) {
      if (line.trim() && /error|fatal|dawn|vulkan|gpu|device|lost|crash|assert/i.test(line)) {
        console.log('[CHROME STDERR]', line.trim());
      }
    }
  });

  let port = null;
  for (let i = 0; i < 100 && !port; i += 1) {
    try {
      const first = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').trim().split('\n')[0];
      const parsed = Number(first);
      if (Number.isInteger(parsed) && parsed > 0) port = parsed;
    } catch { /* wait */ }
    if (!port) await sleep(100);
  }
  if (!port) {
    child.kill('SIGKILL');
    rmSync(profile, { recursive: true, force: true });
    throw new Error('Chrome did not write DevToolsActivePort: ' + stderr);
  }

  let target = null;
  for (let i = 0; i < 80 && !target; i += 1) {
    try {
      const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
      target = list.find((t) => t.type === 'page') || null;
    } catch { /* wait */ }
    if (!target) await sleep(100);
  }
  if (!target) {
    child.kill('SIGKILL');
    rmSync(profile, { recursive: true, force: true });
    throw new Error('Chrome exposed no page target');
  }

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    socket.onopen = res;
    socket.onerror = () => rej(new Error('CDP websocket open failed'));
  });

  let nextId = 1;
  let closed = false;
  const pending = new Map();
  const pageErrors = [];
  const networkRequests = [];

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    for (const entry of pending.values()) entry.reject(new Error('CDP session closed'));
    pending.clear();
    try { socket.close(); } catch { /* noop */ }
    try { child.kill('SIGKILL'); } catch { /* noop */ }
    await sleep(150);
    try { rmSync(profile, { recursive: true, force: true }); } catch { /* noop */ }
  };

  socket.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.method === 'Log.entryAdded') {
      const e = msg.params?.entry;
      console.log('[CHROME LOG]', e?.level, e?.source, e?.text);
    }
    if (msg.method === 'Network.requestWillBeSent' && msg.params?.request) {
      networkRequests.push(msg.params.request.url);
    }
    if (msg.method === 'Runtime.exceptionThrown') {
      const txt = msg.params?.exceptionDetails?.text || 'exception';
      console.log('[CHROME EXC]', txt, msg.params?.exceptionDetails?.exception?.description || '');
      pageErrors.push(txt);
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      if (msg.params?.type === 'error') {
        console.log('[CHROME ERR]', text);
        pageErrors.push(text);
      } else if (text.startsWith('[R3]')) {
        console.log(text);
      } else if (msg.params?.type === 'warning') {
        console.log('[CHROME WARN]', text);
      }
    }
    if (msg.id && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    }
  };

  const send = (method, params = {}) => new Promise((res, rej) => {
    if (closed || socket.readyState !== WebSocket.OPEN) {
      rej(new Error('CDP socket closed'));
      return;
    }
    const id = nextId++;
    pending.set(id, { resolve: res, reject: rej });
    socket.send(JSON.stringify({ id, method, params }));
  });

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(JSON.stringify(res.exceptionDetails.exception || res.exceptionDetails));
    }
    return res.result?.value;
  };

  const evaluateJson = async (expression) => {
    const str = await evaluate(`Promise.resolve(${expression}).then((v) => JSON.stringify(v))`);
    return JSON.parse(str);
  };

  const watchdog = setTimeout(() => {
    cleanup().finally(() => {
      console.error(`FATAL R3 verifier timed out after ${timeoutMs}ms`);
      process.exit(2);
    });
  }, timeoutMs);

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  await send('Network.enable');
  await send('Performance.enable');
  await send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
  });

  return {
    send,
    evaluate,
    evaluateJson,
    pageErrors,
    networkRequests,
    async close() {
      clearTimeout(watchdog);
      await cleanup();
    },
  };
}

async function prepareSite() {
  assert(existsSync(CHROME), `Chrome missing at ${CHROME}`);
  assert(existsSync(WASM_PATH), `WASM missing at ${WASM_PATH}`);
  assert(existsSync(ASSETS_DIR), `R2 assets missing at ${ASSETS_DIR}`);
  assert(existsSync(FIXTURE_HTML), `Browser test fixture missing at ${FIXTURE_HTML}`);

  await rm(TMP_ROOT, { recursive: true, force: true });
  await mkdir(SITE_ROOT, { recursive: true });

  await build({
    root: FIXTURE_DIR,
    base: './',
    publicDir: false,
    resolve: {
      alias: {
        '@fs01/renderer': resolve(ROOT, 'packages/renderer/src/index.ts'),
        '@fs01/protocol': resolve(ROOT, 'packages/protocol/src/index.ts'),
        '@fs01/web-runtime': resolve(ROOT, 'apps/web/src/runtime.ts'),
      },
    },
    build: {
      outDir: SITE_ROOT,
      emptyOutDir: true,
      target: 'es2022',
      sourcemap: true,
      rollupOptions: { input: FIXTURE_HTML },
    },
    worker: { format: 'es' },
    logLevel: 'warn',
  });

  await mkdir(resolve(SITE_ROOT, 'wasm'), { recursive: true });
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'wasm/fs01_wasm_bg.wasm'));
  await copyFile(WASM_PATH, resolve(SITE_ROOT, 'fs01_wasm_bg.wasm'));
  await cp(ASSETS_DIR, resolve(SITE_ROOT, 'assets'), { recursive: true });
  if (existsSync(BASIS_DIR)) {
    await mkdir(resolve(SITE_ROOT, 'basis'), { recursive: true });
    await cp(BASIS_DIR, resolve(SITE_ROOT, 'basis'), { recursive: true });
  }
}

async function captureScreenshot(session, filePath) {
  await mkdir(dirname(filePath), { recursive: true });
  const res = await session.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
  await writeFile(filePath, Buffer.from(res.data, 'base64'));
  return filePath;
}

async function waitForR3Fixture(session) {
  for (let i = 0; i < 300; i += 1) {
    const ready = await session.evaluate('Boolean(window.__r3BrowserTest && window.__r3BrowserTest.ready)').catch(() => false);
    if (ready) return;
    await sleep(100);
  }
  throw new Error('window.__r3BrowserTest did not become ready');
}

async function main() {
  const { screenshotDir, fallbackOnly } = parseArgs(process.argv.slice(2));
  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    metadata: collectHostMetadata(),
    browser: null,
    checks: [],
    primaryRun: null,
    fallbackRun: null,
    screenshots: {},
    fatal: null,
  };

  function check(name, ok, detail = null) {
    report.checks.push({ name, ok: Boolean(ok), detail });
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? '  ' + JSON.stringify(detail) : ''}`);
    return Boolean(ok);
  }

  let http = null;
  let chrome = null;
  try {
    await prepareSite();
    http = await startStaticServer();

    const chromeVer = spawnSync(CHROME, ['--version'], { encoding: 'utf8' });
    report.browser = {
      binary: CHROME,
      cliVersion: chromeVer.status === 0 ? chromeVer.stdout.trim() : null,
    };

    if (!fallbackOnly) {
    // === RUN 1: Primary WebGPU + WebGL2 capable session ===
    chrome = await launchChromeSession({
      flags: [
        '--enable-unsafe-webgpu',
        '--use-angle=vulkan',
        '--enable-features=Vulkan',
        '--use-vulkan=swiftshader',
        '--enable-unsafe-swiftshader',
      ],
      width: 1280,
      height: 720,
    });
    Object.assign(report.browser, await chrome.send('Browser.getVersion'));
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: CDP_INIT_SCRIPT });
    await chrome.send('Page.navigate', { url: `${http.origin}/` });
    await waitForR3Fixture(chrome);

    const primary = await chrome.evaluateJson('window.__r3BrowserTest.runAll()');
    const cdpInst = await chrome.evaluateJson('window.__r3CdpInstrumentation');
    report.primaryRun = { result: primary, cdpInstrumentation: cdpInst };
    report.metadata.gpuInfo = primary.gpuInfo || null;

    // Capture the 4 mandatory 1280x720 screenshots in the same studio theme
    const shotSpecs = [
      { key: 'defaultOverview', file: 'r3-default-overview.png', fn: 'showDefaultOverview' },
      { key: 'xrayCutaway', file: 'r3-xray-cutaway.png', fn: 'showXrayCutaway' },
      { key: 'heavyBrakeFx', file: 'r3-heavy-brake-fx.png', fn: 'showHeavyBrakeFx' },
      { key: 'kerbSparksFx', file: 'r3-kerb-sparks-fx.png', fn: 'showKerbSparksFx' },
    ];
    for (const spec of shotSpecs) {
      const state = await chrome.evaluateJson(`window.__r3BrowserTest.${spec.fn}()`);
      await sleep(120);
      const outPath = join(screenshotDir, spec.file);
      await captureScreenshot(chrome, outPath);
      report.screenshots[spec.key] = { path: outPath, state };
      check(`screenshot/${spec.key}`, state?.nonBlank === true, { path: outPath, ...state });
    }

    // Record all granular checks from primaryRun
    for (const c of primary.checks || []) {
      check(c.name, c.ok, c.detail);
    }

    // Run backend switch check + 20x destroy/rebuild lifecycle check after live screenshots
    const backendSwitch = await chrome.evaluateJson('window.__r3BrowserTest.runBackendSwitchCheck()');
    report.primaryRun.backendSwitch = backendSwitch;
    check('r3-1/backend-switch-webgpu-webgl2-webgpu', backendSwitch?.ok === true, backendSwitch);

    const lifecycle20 = await chrome.evaluateJson('window.__r3BrowserTest.runLifecycle20x()');
    report.primaryRun.lifecycle20x = lifecycle20;
    check('r3-1/lifecycle-20x-destroy-rebuild-zero-leaks', lifecycle20?.ok === true && lifecycle20?.maxLeak === 0, lifecycle20);
    check('cdp/canvas2d-texture-draw-zero', cdpInst.canvas2dDrawCalls === 0 && cdpInst.canvas2dTextureUploads === 0, cdpInst);
    check('cdp/no-alpha-no-preserve-drawing-buffer',
      cdpInst.webgl2Attributes.every((a) => a && a.alpha === false && a.preserveDrawingBuffer === false)
      && cdpInst.webgpuCanvasConfigs.every((c) => c && c.alphaMode === 'opaque'),
      { webgl2: cdpInst.webgl2Attributes, webgpu: cdpInst.webgpuCanvasConfigs },
    );

    const externalUrls = chrome.networkRequests.filter(
      (u) => !u.startsWith(http.origin) && !u.startsWith('blob:' + http.origin) && !u.startsWith('data:') && !u.startsWith('about:'),
    );
    check('network/zero-external-requests', externalUrls.length === 0, externalUrls);
    check('browser/zero-page-errors-primary', chrome.pageErrors.length === 0 && (primary.windowErrors || []).length === 0, {
      cdp: chrome.pageErrors,
      window: primary.windowErrors,
    });

    await chrome.close();
    chrome = null;
    }

    // === RUN 2: WebGL2-only automatic fallback session (no --enable-unsafe-webgpu) ===
    chrome = await launchChromeSession({
      flags: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader'],
      width: 1280,
      height: 720,
    });
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: CDP_INIT_SCRIPT });
    await chrome.send('Page.navigate', { url: `${http.origin}/?fallback` });
    await waitForR3Fixture(chrome);

    const fallback = await chrome.evaluateJson('window.__r3BrowserTest.runFallbackSmoke()');
    const fallbackCdp = await chrome.evaluateJson('window.__r3CdpInstrumentation');
    report.fallbackRun = { result: fallback, cdpInstrumentation: fallbackCdp };
    for (const c of fallback.checks || []) {
      check(`fallback/${c.name}`, c.ok, c.detail);
    }
    check('fallback/cdp-canvas2d-zero', fallbackCdp.canvas2dDrawCalls === 0 && fallbackCdp.canvas2dTextureUploads === 0, fallbackCdp);
    check('fallback/zero-page-errors', chrome.pageErrors.length === 0 && (fallback.windowErrors || []).length === 0, {
      cdp: chrome.pageErrors,
      window: fallback.windowErrors,
    });

    await chrome.close();
    chrome = null;
  } catch (error) {
    report.fatal = errorInfo(error);
    console.error('FATAL', JSON.stringify(report.fatal));
  } finally {
    if (chrome) await chrome.close().catch(() => {});
    if (http) await http.close().catch(() => {});
    report.finishedAt = new Date().toISOString();
    report.ok = !report.fatal && report.checks.length > 0 && report.checks.every((c) => c.ok);
    await mkdir(dirname(REPORT_PATH), { recursive: true });
    await writeFile(REPORT_PATH, JSON.stringify(report, null, 2) + '\n');
    console.log(`REPORT ${REPORT_PATH}`);
    console.log(`RESULT ${report.ok ? 'PASS' : 'FAIL'}`);
    process.exitCode = report.ok ? 0 : 1;
  }
}

main();
