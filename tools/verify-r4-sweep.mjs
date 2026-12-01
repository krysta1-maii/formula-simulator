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

const R43_INIT_PROBE = `(() => {
  const probe = {
    canvas2dTextureUploads: 0,
    longTasks: [],
    clearLongTasks() { this.longTasks.length = 0; },
  };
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
      }
      return origCopy.call(this, source, ...rest);
    };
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
  const server = createServer(async (req, res) => {
    const method = req.method || 'GET';
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = decodeURIComponent(url.pathname);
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
  const profile = mkdtempSync(join(tmpdir(), 'fs-r4-sweep-'));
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
      pageErrors.push(
        msg.params?.exceptionDetails?.exception?.description
        || msg.params?.exceptionDetails?.text
        || 'Unknown page exception',
      );
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
      consoleErrors.push(text);
    }
  };

  function send(method, params = {}) {
    const id = ++nextId;
    return new Promise((res, rej) => {
      pending.set(id, { resolve: res, reject: rej });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }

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
  await send('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false,
  });

  return {
    send,
    evaluate,
    pageErrors,
    consoleErrors,
    async close() {
      try { socket.close(); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      await sleep(150);
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      try { rmSync(profile, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

async function waitForAppReady(cdp, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp.evaluate(`(() => {
      const b = window.__FS01_BOOT__ || null;
      return b ? { shellReadyMs: b.shellReadyMs, appReadyMs: b.appReadyMs, transport: b.transport, backend: b.backend } : null;
    })()`);
    if (state && state.shellReadyMs !== null && state.appReadyMs !== null) {
      return state;
    }
    await sleep(150);
  }
  throw new Error('Timed out waiting for fs01-app-ready');
}

async function main() {
  assert(existsSync(resolve(DIST_DIR, 'index.html')), `Missing built bundle at ${DIST_DIR}`);
  const chromePath = findChrome();
  assert(chromePath, 'Chrome/Chromium binary not found');

  const server = await startStaticServer(DIST_DIR);
  const cdp = await launchCdpChrome(chromePath, 1440, 900);
  const report = {
    startedAt: new Date().toISOString(),
    origin: server.origin,
    checks: [],
    sweep32x32: null,
    applyVerification: null,
    staleRejection: null,
    pageErrors: [],
    consoleErrors: [],
    ok: false,
  };

  try {
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: R43_INIT_PROBE });
    await cdp.send('Page.navigate', { url: `${server.origin}/` });
    await waitForAppReady(cdp, 45000);
    await sleep(300);

    // 1. Runtime isolation & zero 3D Canvas2D texture upload check.
    const runtimeInfo = await cdp.evaluate(`(() => ({
      crossOriginIsolated: Boolean(window.crossOriginIsolated),
      transport: window.__FS01_BOOT__?.transport ?? null,
      canvas2dTextureUploads: window.__FS01_R43_PROBE__?.canvas2dTextureUploads ?? -1,
      hasSweepGlobal: Boolean(window.__FS01_SWEEP__?.controller),
    }))()`);
    recordCheck(
      'runtime/crossOriginIsolated-and-zero-3d-canvas2d',
      runtimeInfo.crossOriginIsolated
        && runtimeInfo.transport === 'shared'
        && runtimeInfo.canvas2dTextureUploads === 0
        && runtimeInfo.hasSweepGlobal,
      runtimeInfo,
    );

    // 2. Open SweepModal via #btnCarpetToggle, verify 17 axes, distinct-axis guard, grid/maneuver/metric controls.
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
      const metricCount = metSel.options.length;
      const maneuverCount = manSel.options.length;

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
          && maneuverCount >= 5,
        xCount, yCount, distinctAfterSwap, gridValues, metricCount, maneuverCount,
      };
    })()`);
    recordCheck('sweep/modal-17-axes-distinct-guard-and-controls', modalCheck.ok, modalCheck);

    // 3. Mid-sweep Cancel check.
    const cancelCheck = await cdp.evaluate(`(async () => {
      const sweep = window.__FS01_SWEEP__.controller;
      const gridSel = document.getElementById('sweepGridSize');
      const manSel = document.getElementById('sweepManeuver');
      const runBtn = document.getElementById('btnSweepRun');
      const cancelBtn = document.getElementById('btnSweepCancel');

      gridSel.value = '32x32';
      gridSel.dispatchEvent(new Event('change', { bubbles: true }));
      manSel.value = 'heavyBrake';
      manSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));

      runBtn.click();
      // Wait briefly until sweep is running, then click cancel mid-flight.
      const startDeadline = Date.now() + 5000;
      while (Date.now() < startDeadline && sweep.status() !== 'running') {
        await new Promise((r) => setTimeout(r, 15));
      }
      await new Promise((r) => setTimeout(r, 120));
      cancelBtn.click();

      const endDeadline = Date.now() + 15000;
      while (Date.now() < endDeadline && sweep.status() === 'running') {
        await new Promise((r) => setTimeout(r, 30));
      }
      return {
        ok: sweep.status() === 'cancelled' && sweep.lastError() === null,
        status: sweep.status(),
        lastError: sweep.lastError(),
        completedCells: sweep.completedCells(),
        totalCells: sweep.totalCells(),
        lastError: sweep.lastError(),
      };
    })()`);
    recordCheck('sweep/mid-flight-cancel-clean', cancelCheck.ok, cancelCheck);

    // 4. Concurrent live 32x32 (1,024 cells) sweep while 3D viewport + live PhysicsWorker keep running.
    const sweep32 = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const sweep = window.__FS01_SWEEP__.controller;
      const probe = window.__FS01_R43_PROBE__;

      // Ensure live simulation is running during the sweep.
      if (!store.running()) {
        await store.play();
      }
      await new Promise((r) => setTimeout(r, 120));
      const snapBefore = await store.captureSnapshot();
      const stepBefore = snapBefore?.replay?.stepCount ?? 0;

      // Configure 32x32 sweep on wheelRateF x wheelRateR under kerbStrike (decoupled from live input).
      sweep.setXAxis('setup.wheelRateF');
      sweep.setYAxis('setup.wheelRateR');
      sweep.setXRange(100, 180);
      sweep.setYRange(120, 200);
      sweep.setGridSize('32x32');
      sweep.setManeuver('kerbStrike');
      sweep.setMetric('cplvN');

      // Warm up 2 rAFs before clearing long-task tracker.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      probe.clearLongTasks();
      const loopStartMs = performance.now();

      // Track foreground rAF cadence throughout the concurrent sweep.
      let rafActive = true;
      const rafDeltas = [];
      let prevRaf = performance.now();
      const rafLoop = (now) => {
        rafDeltas.push(now - prevRaf);
        prevRaf = now;
        if (rafActive) requestAnimationFrame(rafLoop);
      };
      requestAnimationFrame(rafLoop);

      const startedAt = performance.now();
      document.getElementById('btnSweepRun').click();

      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const st = sweep.status();
        if (st === 'completed' || st === 'error' || st === 'cancelled') break;
        await new Promise((r) => setTimeout(r, 40));
      }
      const totalSweepMs = performance.now() - startedAt;
      rafActive = false;
      await new Promise((r) => requestAnimationFrame(r));

      // Snapshot long tasks BEFORE test-only gl.readPixels() GPU sync!
      const sweepLongTasks = probe.longTasks.filter((t) => t.startTime >= loopStartMs);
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
      const metSel = document.getElementById('sweepMetric');
      metSel.value = 'minGapMm';
      metSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const metricSwitched = sweep.metricId() === 'minGapMm';
      metSel.value = 'cplvN';
      metSel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));

      // Verify WebGL2 canvas is non-blank (after long-task snapshot).
      const perf = window.__FS01_SWEEP__.getPerfStats();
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
      const rafP50 = sortedRaf[Math.floor((sortedRaf.length - 1) * 0.5)] || 0;
      const rafP95 = sortedRaf[Math.floor((sortedRaf.length - 1) * 0.95)] || 0;
      const deferredNoHwGpu = Boolean(window.__FS01_BOOT__?.deferredNoHwGpu);

      return {
        ok: sweep.status() === 'completed'
          && sweep.completedCells() === 1024
          && sweep.totalCells() === 1024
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
        totalSweepMs: Number(totalSweepMs.toFixed(1)),
        stepBefore,
        stepAfter,
        liveSteppedDuringSweep,
        backend: perf?.backend ?? null,
        carpetCpuP50Ms: perf ? Number(perf.cpuMs.median.toFixed(4)) : null,
        carpetCpuP95Ms: perf ? Number(perf.cpuMs.p95.toFixed(4)) : null,
        nonBgPixels,
        hoverSample: hoverInfo ? { ix: hoverInfo.ix, iy: hoverInfo.iy, status: hoverInfo.status, val: hoverInfo.metricValue } : null,
        hoverText: hoverText.slice(0, 120),
        metricSwitched,
        longTasks: sweepLongTasks,
        rafInterval: {
          samples: rafDeltas.length,
          medianMs: Number(rafP50.toFixed(2)),
          p95Ms: Number(rafP95.toFixed(2)),
          status: deferredNoHwGpu ? 'DEFERRED_NO_HW_GPU' : 'HW_GPU',
        },
      };
    })()`);
    report.sweep32x32 = sweep32;
    recordCheck('sweep/concurrent-32x32-1024-cells-webgl2-zero-longtask', sweep32.ok, sweep32);

    // 5. One-click cell click -> atomic bit-exact sweepApply parity!
    const applyCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const sweep = window.__FS01_SWEEP__.controller;
      const result = window.__FS01_SWEEP__.getCompletedResult();
      const request = window.__FS01_SWEEP__.getCompletedRequest();
      if (!result || !request) return { ok: false, reason: 'missing completed sweep' };

      const nx = request.axes[0].count;
      const ny = request.axes[1].count;
      // Pick a valid cell away from current setup so setup definitely mutates.
      let targetIx = 22;
      let targetIy = 8;
      if (result.cellStatus[targetIx * ny + targetIy] !== 0) {
        const okIdx = Array.from(result.cellStatus).findIndex((s) => s === 0);
        if (okIdx < 0) return { ok: false, reason: 'no ok cells' };
        targetIx = Math.floor(okIdx / ny);
        targetIy = okIdx % ny;
      }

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
      const applyText = document.getElementById('sweepApplyStatus')?.textContent?.trim() ?? '';
      const xKey = applied?.xPath?.slice('setup.'.length);
      const yKey = applied?.yPath?.slice('setup.'.length);
      const setupMatches = Boolean(applied)
        && Math.abs(curSetup[xKey] - applied.xValue) < 1e-9
        && Math.abs(curSetup[yKey] - applied.yValue) < 1e-9;

      return {
        ok: Boolean(applied)
          && applied.bitExact === true
          && applied.maxAbsDiff === 0
          && setupMatches
          && applyText.length > 0,
        targetIx, targetIy,
        applied: applied ? {
          ix: applied.ix,
          iy: applied.iy,
          xValue: applied.xValue,
          yValue: applied.yValue,
          bitExact: applied.bitExact,
          maxAbsDiff: applied.maxAbsDiff,
          totalSteps: applied.totalSteps,
          sampleCount: applied.sampleCount,
        } : null,
        setupMatches,
        applyText: applyText.slice(0, 120),
      };
    })()`);
    report.applyVerification = applyCheck;
    recordCheck('sweep/one-click-apply-bit-exact-parity', applyCheck.ok, applyCheck);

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

    // 7. C shortcut toggle, Esc close, 0 backdrop-filter, 0 Canvas2D uploads.
    const uiHygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const panels = [...document.querySelectorAll('#sweepModal, .sweep-modal, .sweep-modal-backdrop, .panel, .topbar, .health-bar')];
      const badBlur = [];
      for (const el of panels) {
        const cs = getComputedStyle(el);
        const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
        if (bf !== 'none') badBlur.push({ id: el.id, cls: el.className, bf });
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

      const uploads = window.__FS01_R43_PROBE__?.canvas2dTextureUploads ?? -1;
      return {
        ok: openBeforeEsc === true
          && openAfterEsc === false
          && openAfterC1 === true
          && openAfterC2 === false
          && badBlur.length === 0
          && uploads === 0,
        openBeforeEsc, openAfterEsc, openAfterC1, openAfterC2, badBlur, uploads,
      };
    })()`);
    recordCheck('ui/carpet-shortcuts-and-zero-backdrop-blur', uiHygiene.ok, uiHygiene);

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
  console.log(`\nR4-3 Setup Carpet Plot Verification: ${passed}/${checks.length} checks PASS -> ${REPORT_PATH}`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
