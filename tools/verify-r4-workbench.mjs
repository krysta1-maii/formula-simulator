#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findChrome, sleep } from './browser-runner.mjs';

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

function percentile(values, fraction) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))];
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

const CANVAS2D_3D_UPLOAD_PROBE = `(() => {
  const probe = { canvas2dTextureUploads: 0, sources: [] };
  const isCanvas = (v) =>
    (typeof HTMLCanvasElement !== 'undefined' && v instanceof HTMLCanvasElement) ||
    (typeof OffscreenCanvas !== 'undefined' && v instanceof OffscreenCanvas);
  const wrapWebGL = (Ctor) => {
    if (!Ctor || !Ctor.prototype) return;
    for (const fn of ['texImage2D', 'texSubImage2D']) {
      const orig = Ctor.prototype[fn];
      if (typeof orig !== 'function') continue;
      Ctor.prototype[fn] = function (...args) {
        for (const arg of args) {
          if (isCanvas(arg)) {
            probe.canvas2dTextureUploads += 1;
            probe.sources.push('webgl:' + fn);
            break;
          }
        }
        return orig.apply(this, args);
      };
    }
  };
  if (typeof WebGLRenderingContext !== 'undefined') wrapWebGL(WebGLRenderingContext);
  if (typeof WebGL2RenderingContext !== 'undefined') wrapWebGL(WebGL2RenderingContext);
  if (typeof GPUQueue !== 'undefined' && GPUQueue.prototype && typeof GPUQueue.prototype.copyExternalImageToTexture === 'function') {
    const origCopy = GPUQueue.prototype.copyExternalImageToTexture;
    GPUQueue.prototype.copyExternalImageToTexture = function (source, ...rest) {
      if (source && isCanvas(source.source)) {
        probe.canvas2dTextureUploads += 1;
        probe.sources.push('webgpu:copyExternalImageToTexture');
      }
      return origCopy.call(this, source, ...rest);
    };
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
  const server = createServer(async (req, res) => {
    const method = req.method || 'GET';
    let pathname = '/';
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      pathname = decodeURIComponent(url.pathname);
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = resolve(rootDir, rel);
      if (target !== rootDir && !target.startsWith(rootDir + sep)) {
        res.writeHead(403).end('Forbidden');
        return;
      }
      let cached = fileCache.get(target);
      if (!cached) {
        const info = await stat(target);
        if (!info.isFile()) {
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
    async close() {
      await new Promise((res) => {
        server.close(() => res());
        for (const s of sockets) s.destroy();
      });
    },
  };
}

async function readDevToolsPort(profile) {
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
  throw new Error('Timed out waiting for Chrome DevToolsActivePort');
}

async function launchCdpChrome(chromePath, width = 1440, height = 900) {
  const profile = mkdtempSync(join(tmpdir(), 'fs-r4-workbench-'));
  const child = spawn(chromePath, [
    '--headless=new',
    '--hide-scrollbars',
    '--mute-audio',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  const port = await readDevToolsPort(profile);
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

  const socket = await new Promise((res, rej) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    ws.onopen = () => res(ws);
    ws.onerror = () => rej(new Error('CDP websocket connection failed'));
  });

  let nextId = 0;
  const pending = new Map();
  const pageErrors = [];
  const consoleErrors = [];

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
    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails;
      pageErrors.push(d?.exception?.description || d?.text || 'Runtime exception');
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      consoleErrors.push(txt);
    }
  };

  const send = (method, params = {}) => new Promise((resolvePromise, rejectPromise) => {
    const id = ++nextId;
    pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
    socket.send(JSON.stringify({ id, method, params }));
  });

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
  await send('Network.enable');
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: CANVAS2D_3D_UPLOAD_PROBE });

  return {
    send,
    evaluate,
    pageErrors,
    consoleErrors,
    async close() {
      try { socket.close(); } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await sleep(150);
      try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

async function navigateAndWait(cdp, url, waitForAppReady = false, timeoutMs = 45000) {
  await cdp.send('Network.clearBrowserCache');
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(250);
  await cdp.send('Page.navigate', { url });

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

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);
  assert(existsSync(join(DIST_DIR, 'assets/manifest.v1.json')), 'R2 manifest missing in apps/web/dist/assets');

  const chromePath = findChrome();
  assert(chromePath, 'Chrome/Chromium binary not found');

  const server = await startStaticServer(DIST_DIR);
  const cdp = await launchCdpChrome(chromePath, 1440, 900);

  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    chromePath,
    coldBoot: null,
    telemetryPerf: null,
    checks: [],
    pageErrors: [],
    consoleErrors: [],
  };

  try {
    // 1. Five cold loads for two-tier boot milestone verification (R4-G02).
    const shellReadySamples = [];
    let appReadyMs = null;
    let deferredNoHwGpu = false;
    let activeBackend = null;
    let transportMode = null;

    for (let i = 0; i < 5; i += 1) {
      // Measure 5 clean cold loads for fs01-shell-ready; wait for full 3D fs01-app-ready on load #5.
      const waitApp = i === 4;
      const boot = await navigateAndWait(cdp, server.origin + '/', waitApp);
      shellReadySamples.push(boot.shellReadyMs);
      if (waitApp) {
        appReadyMs = boot.appReadyMs;
        deferredNoHwGpu = Boolean(boot.deferredNoHwGpu);
        activeBackend = boot.backend;
        transportMode = boot.transport;
      }
    }
    const shellP95 = percentile(shellReadySamples, 0.95);
    const shellMedian = percentile(shellReadySamples, 0.5);
    report.coldBoot = {
      samplesMs: shellReadySamples.map((v) => Number(v.toFixed(2))),
      shellReadyMedianMs: Number(shellMedian.toFixed(2)),
      shellReadyP95Ms: Number(shellP95.toFixed(2)),
      shellReadyLimitMs: 220,
      appReadyMs: appReadyMs !== null ? Number(appReadyMs.toFixed(2)) : null,
      deferredNoHwGpu,
      backend: activeBackend,
      transport: transportMode,
    };
    recordCheck('boot/fs01-shell-ready-p95', shellP95 <= 220, report.coldBoot);
    recordCheck('boot/fs01-app-ready', appReadyMs !== null && (deferredNoHwGpu || appReadyMs <= 600), {
      appReadyMs: report.coldBoot.appReadyMs,
      deferredNoHwGpu,
      status: deferredNoHwGpu ? 'DEFERRED_NO_HW_GPU' : 'HW_GPU_CHECKED',
    });

    const isolation = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKBENCH__.store.transportMode(),
      backend: window.__FS01_WORKBENCH__.store.activeBackend(),
      canvas2dTextureUploads: window.__FS01_R4_PROBE__.canvas2dTextureUploads,
    })`);
    recordCheck('runtime/crossOriginIsolated-shared', isolation.crossOriginIsolated && isolation.transport === 'shared', isolation);
    recordCheck('renderer/startup-canvas2d-3d-uploads-zero', isolation.canvas2dTextureUploads === 0, isolation);

    // 2. Pure main-thread telemetry signal sync timing (R4-G06): 30 warmup + 300 frames.
    const telemetryPerf = await cdp.evaluate(`(async () => {
      const wb = window.__FS01_WORKBENCH__;
      const store = wb.store;
      // Let live rAF run briefly first, then ensure >= 330 pure telemetry signal syncs on live DOM.
      await new Promise((r) => setTimeout(r, 400));
      const existing = performance.getEntriesByName('fs01-ui-telemetry').length;
      if (existing < 330) {
        const core = new Float64Array(144);
        const ext = new Float64Array(30);
        core[4] = 64;
        for (let i = existing; i < 335; i += 1) {
          core[0] = i + 1;
          core[1] = i * 0.0166;
          core[12] = 40 + (i % 20);
          core[21] = 28 + Math.sin(i * 0.1) * 3;
          core[22] = 43 + Math.cos(i * 0.1) * 3;
          core[95] = 2200 + (i % 40) * 10;
          core[96] = 2180 + (i % 40) * 10;
          core[97] = 2500 + (i % 40) * 10;
          core[98] = 2480 + (i % 40) * 10;
          core[142] = 4500 + (i % 50) * 15;
          core[143] = 1200 + (i % 20) * 5;
          store.syncTelemetryFromBuffers(core, ext, i + 1, core[1]);
          if (i % 25 === 0) await new Promise((r) => setTimeout(r, 0));
        }
      }
      const entries = performance.getEntriesByName('fs01-ui-telemetry').slice(30, 330).map((e) => e.duration);
      const sorted = [...entries].sort((a, b) => a - b);
      const pct = (f) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * f))] || 0;
      return {
        sampleCount: entries.length,
        medianMs: Number(pct(0.5).toFixed(4)),
        p95Ms: Number(pct(0.95).toFixed(4)),
        p99Ms: Number(pct(0.99).toFixed(4)),
        maxMs: Number((sorted[sorted.length - 1] || 0).toFixed(4)),
      };
    })()`);
    report.telemetryPerf = telemetryPerf;
    recordCheck(
      'perf/fs01-ui-telemetry-signal-sync',
      telemetryPerf.sampleCount >= 300 && telemetryPerf.medianMs <= 0.15 && telemetryPerf.p95Ms <= 0.35,
      telemetryPerf,
    );

    // 3. CSS & composite storm hygiene (zero .scene-wash, .grain, feTurbulence, backdrop-filter).
    const hygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      store.updateView({ showLabels: true });
      await new Promise((r) => setTimeout(r, 120));
      const banned = document.querySelectorAll('.scene-wash, .grain, feTurbulence').length;
      const checkedEls = [
        ...document.querySelectorAll('.panel, .topbar, .health-bar, .scene-label'),
      ];
      const badBlur = [];
      for (const el of checkedEls) {
        const cs = getComputedStyle(el);
        const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
        if (bf !== 'none') badBlur.push({ cls: el.className, backdropFilter: bf });
      }
      store.updateView({ showLabels: false });
      return { banned, checkedCount: checkedEls.length, badBlur };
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

    // 5. Interactive E2E: pause & ±10 ms single step + replay restore.
    const stepCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      if (store.running()) {
        document.getElementById('btnTopSimToggle')?.click();
        await new Promise((r) => setTimeout(r, 80));
      }
      const pausedOk = !store.running();
      const t0 = store.telemetry.simTime();
      document.getElementById('btnTopStepForward')?.click();
      await new Promise((r) => setTimeout(r, 120));
      const tFwd = store.telemetry.simTime();
      document.getElementById('btnTopStepBack')?.click();
      await new Promise((r) => setTimeout(r, 120));
      const replayActive = Boolean(store.replaySession()) && Boolean(document.getElementById('topReplayBadge'));
      const tBack = store.telemetry.simTime();
      document.getElementById('btnTopReplayLive')?.click();
      await new Promise((r) => setTimeout(r, 100));
      const exitedReplay = !store.replaySession();
      return {
        ok: pausedOk && tFwd > t0 + 0.005 && replayActive && tBack < tFwd && exitedReplay,
        pausedOk, t0, tFwd, tBack, replayActive, exitedReplay,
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

      // Click numeric readout -> type 222 -> Enter
      outEl.click();
      await new Promise((r) => setTimeout(r, 40));
      const numInput = document.querySelector('.inline-num-edit');
      if (!numInput) return { ok: false, reason: 'inline numeric editor did not open' };
      numInput.value = '222';
      numInput.dispatchEvent(new Event('input', { bubbles: true }));
      numInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      const afterFineEdit = store.setup().wheelRateF;

      // Double-click slider -> reset to default (140)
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

    // 7. Interactive E2E: temporary preset override banner & non-destructive restore.
    const tempPresetCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      await store.updateSetup({ rideHeightF: 34 });
      document.querySelector('[data-panel-tab="condition"]')?.click();
      await new Promise((r) => setTimeout(r, 40));
      await store.triggerExcitationPreset('aeroHighSpeedKerb');
      await new Promise((r) => setTimeout(r, 80));
      const bannerVisible = Boolean(document.getElementById('presetOverrideBanner'));
      const duringRh = store.setup().rideHeightF;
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

      // Focus an input and verify Space is ignored.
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

    // 13. Responsive layouts: 1280px mutually exclusive panels & <=980px mobile drawer.
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 720, deviceScaleFactor: 1, mobile: false,
    });
    await sleep(80);
    const resp1280 = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      store.updateViewportWidth(1280);
      await new Promise((r) => setTimeout(r, 40));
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
        ok: stateA.left && !stateA.right && !stateB.left && stateB.right && stateC.left && !stateC.right,
        stateA, stateB, stateC,
      };
    })()`);
    recordCheck('e2e/responsive-1280px-exclusive-panels', resp1280.ok, resp1280);

    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 800, height: 720, deviceScaleFactor: 1, mobile: true,
    });
    await sleep(80);
    const respMobile = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      store.updateViewportWidth(800);
      await new Promise((r) => setTimeout(r, 40));
      document.getElementById('btnToggleControls')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const leftDrawer = store.isMobileLayout() && store.mobileDrawerOpen() && store.mobileDrawerSide() === 'left';
      document.getElementById('btnToggleTelemetry')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const rightDrawer = store.mobileDrawerOpen() && store.mobileDrawerSide() === 'right';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const closed = !store.mobileDrawerOpen();
      return { ok: leftDrawer && rightDrawer && closed, leftDrawer, rightDrawer, closed };
    })()`);
    recordCheck('e2e/responsive-980px-mobile-drawer', respMobile.ok, respMobile);

    await cdp.send('Emulation.clearDeviceMetricsOverride');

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
    await navigateAndWait(cdp, server.origin + '/', false);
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

    recordCheck(
      'runtime/zero-page-errors',
      cdp.pageErrors.length === 0 && cdp.consoleErrors.length === 0,
      { pageErrors: cdp.pageErrors, consoleErrors: cdp.consoleErrors },
    );

    report.checks = checks;
    report.pageErrors = cdp.pageErrors;
    report.consoleErrors = cdp.consoleErrors;
    report.ok = checks.every((c) => c.ok);
  } finally {
    await cdp.close();
    await server.close();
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
