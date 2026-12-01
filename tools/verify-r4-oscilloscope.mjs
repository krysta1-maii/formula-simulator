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
const REPORT_PATH = resolve(REPORT_DIR, 'r4-oscilloscope-report.json');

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

const R42_INIT_PROBE = `(() => {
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
  Object.defineProperty(window, '__FS01_R42_PROBE__', {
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
  const profile = mkdtempSync(join(tmpdir(), 'fs-r4-osc-'));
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
  await send('Page.addScriptToEvaluateOnNewDocument', { source: R42_INIT_PROBE });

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

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);

  const chromePath = findChrome();
  assert(chromePath, 'Chrome/Chromium binary not found');

  const server = await startStaticServer(DIST_DIR);
  const cdp = await launchCdpChrome(chromePath, 1440, 900);

  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    chromePath,
    boot: null,
    stressPerf: null,
    replayRoundTrip: null,
    checks: [],
    pageErrors: [],
    consoleErrors: [],
  };

  try {
    await cdp.send('Page.navigate', { url: server.origin + '/' });
    const deadline = Date.now() + 45000;
    let boot = null;
    while (Date.now() < deadline) {
      boot = await cdp.evaluate(`window.__FS01_BOOT__ || null`).catch(() => null);
      if (boot && typeof boot.appReadyMs === 'number') break;
      await sleep(50);
    }
    assert(boot && typeof boot.appReadyMs === 'number', 'Timed out waiting for fs01-app-ready');
    report.boot = boot;

    const initEnv = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKBENCH__.store.transportMode(),
      canvas2dTextureUploads: window.__FS01_R42_PROBE__.canvas2dTextureUploads,
    })`);
    recordCheck('runtime/crossOriginIsolated-and-zero-3d-canvas2d',
      initEnv.crossOriginIsolated && initEnv.transport === 'shared' && initEnv.canvas2dTextureUploads === 0,
      initEnv,
    );

    // 1. Open Oscilloscope Dock via TopBar button + verify live 100 Hz streaming & zero drops.
    const liveStream = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const osc = window.__FS01_OSC__.controller;
      const toggleBtn = document.getElementById('btnOscToggle');
      if (!toggleBtn) return { ok: false, reason: 'missing #btnOscToggle' };
      toggleBtn.click();
      await new Promise((r) => setTimeout(r, 450));
      osc.drainFromBackend();
      osc.renderFrame();
      const dock = document.getElementById('oscDock');
      const waveCanvas = document.getElementById('oscWaveformCanvas');
      const fricCanvas = document.getElementById('oscFrictionCanvas');
      const perf = window.__FS01_OSC__.getPerfStats();
      return {
        ok: Boolean(dock && waveCanvas && fricCanvas)
          && osc.sampleCount() >= 20
          && osc.totalDropped() === 0
          && perf.waveform?.backend === 'webgl2'
          && perf.friction?.backend === 'webgl2',
        sampleCount: osc.sampleCount(),
        totalDropped: osc.totalDropped(),
        waveformBackend: perf.waveform?.backend,
        frictionBackend: perf.friction?.backend,
        waveSize: waveCanvas ? [waveCanvas.width, waveCanvas.height] : null,
        fricSize: fricCanvas ? [fricCanvas.width, fricCanvas.height] : null,
      };
    })()`);
    recordCheck('osc/live-100hz-streaming-webgl2-mounted', liveStream.ok, liveStream);

    // 2. Verify all 6 channel tabs + dynamic maneuver updating 2x2 breathing friction circles non-blank.
    const channelsAndFriction = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const osc = window.__FS01_OSC__.controller;
      const groups = ['loads', 'ride', 'forces', 'speed', 'aero', 'tires'];
      const switched = [];
      for (const g of groups) {
        const btn = document.querySelector('[data-osc-channel="' + g + '"]');
        if (!btn) return { ok: false, missingGroup: g };
        btn.click();
        await new Promise((r) => setTimeout(r, 25));
        switched.push({ g, actual: osc.channelGroup() });
      }
      document.querySelector('[data-osc-channel="loads"]')?.click();

      // Trigger maneuver so 2x2 breathing friction circles display active dynamic tire vectors.
      await store.triggerExcitationPreset('heavyBrake');
      await new Promise((r) => setTimeout(r, 450));
      osc.drainFromBackend();
      osc.renderFrame();

      const fricCanvas = document.getElementById('oscFrictionCanvas');
      const fState = osc.frictionState();
      // Read WebGL2 pixels synchronously immediately after renderFrame()!
      const gl = fricCanvas.getContext('webgl2');
      let minLuma = 255, maxLuma = 0, nonBgPixels = 0;
      if (gl) {
        osc.getFrictionRenderer().render();
        const w = fricCanvas.width;
        const h = fricCanvas.height;
        const pixels = new Uint8Array(w * h * 4);
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        for (let i = 0; i < pixels.length; i += 4) {
          const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2];
          const l = (r + g + b) / 3;
          if (l < minLuma) minLuma = l;
          if (l > maxLuma) maxLuma = l;
          if (r > 24 || g > 28 || b > 34) nonBgPixels += 1;
        }
      }
      return {
        ok: switched.every((s) => s.actual === s.g)
          && Boolean(fState && fState.corners.length === 4)
          && (maxLuma - minLuma) > 40
          && nonBgPixels > 120,
        switchedCount: switched.length,
        lumaRange: Number((maxLuma - minLuma).toFixed(1)),
        nonBgPixels,
        fRefN: fState?.fRefN,
        cornerStates: fState?.corners.map((c) => ({ k: c.key, state: c.state, usage: Number(c.usage.toFixed(2)) })),
      };
    })()`);
    recordCheck('osc/channels-and-2x2-breathing-friction-circles', channelsAndFriction.ok, channelsAndFriction);

    // 3. Bidirectional cursor scrub + TopBar ±10ms step lockstep + Return-to-Live zero live pollution.
    const scrubCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const osc = window.__FS01_OSC__.controller;
      await store.pause();
      await new Promise((r) => setTimeout(r, 80));
      osc.drainFromBackend();
      const count = osc.sampleCount();
      if (count < 10) return { ok: false, reason: 'too few samples', count };
      const beforeLive = await store.captureSnapshot();

      const targetIdx = Math.max(2, Math.floor(count / 2));
      osc.scrubToIndex(targetIdx, true);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (store.replaySession()?.sampleIndex === targetIdx) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const afterScrub = {
        replayIdx: store.replaySession()?.sampleIndex ?? null,
        cursorIdx: osc.cursorIndex(),
        simTime: store.telemetry.simTime(),
        expectedTime: osc.getActiveSeries().getTimeAt(targetIdx),
      };

      // TopBar ±10ms step moves cursor symmetrically!
      document.getElementById('btnTopStepForward')?.click();
      await new Promise((r) => setTimeout(r, 140));
      const afterFwdIdx = osc.cursorIndex();
      const afterFwdReplayIdx = store.replaySession()?.sampleIndex ?? null;

      document.getElementById('btnTopStepBack')?.click();
      await new Promise((r) => setTimeout(r, 140));
      const afterBackIdx = osc.cursorIndex();
      const afterBackReplayIdx = store.replaySession()?.sampleIndex ?? null;

      // Return to live via button or controller.
      const returnBtn = document.getElementById('btnOscReturnLive') || document.getElementById('btnTopReplayLive');
      if (returnBtn) returnBtn.click();
      else await osc.returnToLive();
      await new Promise((r) => setTimeout(r, 140));

      const afterLive = await store.captureSnapshot();
      const liveIntact = JSON.stringify(afterLive?.replay) === JSON.stringify(beforeLive?.replay);

      return {
        ok: afterScrub.replayIdx === targetIdx
          && afterScrub.cursorIdx === targetIdx
          && Math.abs(afterScrub.simTime - afterScrub.expectedTime) < 1e-6
          && afterFwdIdx === targetIdx + 1
          && afterFwdReplayIdx === targetIdx + 1
          && afterBackIdx === targetIdx
          && afterBackReplayIdx === targetIdx
          && store.replaySession() === null
          && liveIntact,
        targetIdx,
        afterScrub,
        afterFwdIdx,
        afterBackIdx,
        liveIntact,
      };
    })()`);
    recordCheck('osc/bidirectional-scrub-and-10ms-lockstep', scrubCheck.ok, scrubCheck);

    // 4. .fs01replay (gzip & raw) & .csv Worker export -> re-import round-trip (R4-G07).
    const replayIo = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const osc = window.__FS01_OSC__.controller;
      const probe = window.__FS01_R42_PROBE__;
      await store.pause();
      osc.drainFromBackend();
      const beforeLive = await store.captureSnapshot();
      const liveWords = Array.from(osc.getLiveSeries().toLinearWords());
      const expectedSamples = osc.sampleCount();

      probe.clearLongTasks();
      const gzipRes = await window.__FS01_OSC__.exportReplayFile('fs01replay', 'gzip', false);
      const rawRes = await window.__FS01_OSC__.exportReplayFile('fs01replay', 'none', false);
      const csvRes = await window.__FS01_OSC__.exportReplayFile('csv', 'none', false);

      const gzipBytes = new Uint8Array(gzipRes.data);
      const rawBytes = new Uint8Array(rawRes.data);
      const gzipHeaderOk = gzipBytes[0] === 0x1f && gzipBytes[1] === 0x8b && gzipBytes[2] === 0x08
        && gzipBytes[3] === 0 && gzipBytes[4] === 0 && gzipBytes[5] === 0
        && gzipBytes[6] === 0 && gzipBytes[7] === 0 && gzipBytes[9] === 3;
      const rawMagic = String.fromCharCode(...rawBytes.slice(0, 8));
      const csvLines = new TextDecoder().decode(csvRes.data).trim().split('\\n');

      // Re-import gzip .fs01replay
      const importedGzip = await window.__FS01_OSC__.importReplayFile(gzipRes.data);
      const importedWords = Array.from(osc.getActiveSeries().toLinearWords());
      const wordsExact = importedWords.length === liveWords.length
        && importedWords.every((v, idx) => Math.abs(v - liveWords[idx]) <= 1e-9);

      // Scrub imported file, then return to live.
      osc.scrubToIndex(0, true);
      await new Promise((r) => setTimeout(r, 120));
      const fileSeekTime = store.telemetry.simTime();
      await osc.returnToLive();

      // Re-import raw .fs01replay as well.
      const importedRaw = await window.__FS01_OSC__.importReplayFile(rawRes.data);
      await osc.returnToLive();

      await new Promise((r) => setTimeout(r, 60));
      const afterLive = await store.captureSnapshot();
      const liveZeroPollution = JSON.stringify(afterLive?.replay) === JSON.stringify(beforeLive?.replay);
      const ioLongTasks = [...probe.longTasks];

      return {
        ok: gzipHeaderOk
          && rawMagic === 'FS01RPL5'
          && gzipRes.byteLength < rawRes.byteLength
          && csvLines.length === expectedSamples + 1
          && importedGzip.series.sampleCount === expectedSamples
          && importedRaw.series.sampleCount === expectedSamples
          && wordsExact
          && Math.abs(fileSeekTime - osc.getLiveSeries().getTimeAt(0)) < 1e-6
          && liveZeroPollution
          && ioLongTasks.length === 0,
        expectedSamples,
        gzipBytes: gzipRes.byteLength,
        rawBytes: rawRes.byteLength,
        csvBytes: csvRes.byteLength,
        gzipHeaderOk,
        rawMagic,
        wordsExact,
        liveZeroPollution,
        ioLongTasks,
      };
    })()`);
    report.replayRoundTrip = replayIo;
    recordCheck('replay/fs01replay-gzip-raw-csv-roundtrip-and-zero-pollution', replayIo.ok, replayIo);

    // 5. 6,000-frame full buffer + Pin A/B continuous zoom & pan stress test (R4-G01).
    const stressPerf = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const osc = window.__FS01_OSC__.controller;
      const probe = window.__FS01_R42_PROBE__;

      // Load deterministic 6,000-frame full buffer + pinned Baseline A.
      const loaded = window.__FS01_OSC__.loadSyntheticSeries(6000, true);
      // Warm up 2 full rAF cycles so initial 6,000-frame VBO upload & SwiftShader
      // software-GPU pipeline drain settle before measuring steady-state zoom/pan.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const wave = osc.getWaveformRenderer();
      const fric = osc.getFrictionRenderer();
      window.__FS01_OSC__.resetPerfStats();
      probe.clearLongTasks();
      const loopStartMs = performance.now();

      const rafDeltas = [];
      let prevRaf = performance.now();
      const frames = 40;
      for (let i = 0; i < frames; i += 1) {
        await new Promise((resolve) => requestAnimationFrame((now) => {
          rafDeltas.push(now - prevRaf);
          prevRaf = now;
          // Continuous zoom in/out + pan + cursor movement across all 6,000 frames with A/B overlay!
          // The workbench's own production rAF loop invokes osc.renderFrame() once per frame.
          const zoomFactor = i < 14 ? 0.94 : i < 26 ? 1.0 : 1.06;
          const anchor = 0.25 + 0.5 * ((i % 20) / 20);
          wave.zoomBy(zoomFactor, anchor);
          wave.panByPixels((i % 2 === 0 ? 1 : -1) * 9);
          fric.updateFromSeriesIndex(osc.getActiveSeries(), (i * 49) % 6000, { rebuildTrail: false });
          resolve();
        }));
      }

      // Snapshot stress-loop stats & long tasks BEFORE test-only gl.readPixels() GPU sync!
      const stats = window.__FS01_OSC__.getPerfStats();
      const stressLongTasks = probe.longTasks.filter((t) => t.startTime >= loopStartMs);
      const sortedRaf = [...rafDeltas].sort((a, b) => a - b);
      const rafP50 = sortedRaf[Math.floor((sortedRaf.length - 1) * 0.5)] || 0;
      const rafP95 = sortedRaf[Math.floor((sortedRaf.length - 1) * 0.95)] || 0;
      const deferredNoHwGpu = Boolean(window.__FS01_BOOT__?.deferredNoHwGpu);

      // Check waveform canvas is non-blank after 6,000-frame A/B render.
      const waveCanvas = document.getElementById('oscWaveformCanvas');
      const gl = waveCanvas.getContext('webgl2');
      let waveNonBg = 0;
      if (gl) {
        wave.render();
        const pixels = new Uint8Array(waveCanvas.width * waveCanvas.height * 4);
        gl.readPixels(0, 0, waveCanvas.width, waveCanvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] > 28 || pixels[i + 1] > 32 || pixels[i + 2] > 40) waveNonBg += 1;
        }
      }

      return {
        ok: loaded === 6000
          && osc.sampleCount() === 6000
          && osc.baselineA()?.sampleCount === 6000
          && stats.waveform.backend === 'webgl2'
          && stats.waveform.cpuMs.p95 <= 2.0
          && stats.friction.cpuMs.p95 <= 2.0
          && waveNonBg > 500
          && stressLongTasks.length === 0,
        loaded,
        waveform: {
          backend: stats.waveform.backend,
          renderCount: stats.waveform.renderCount,
          uploadCount: stats.waveform.uploadCount,
          cpuMedianMs: Number(stats.waveform.cpuMs.median.toFixed(4)),
          cpuP95Ms: Number(stats.waveform.cpuMs.p95.toFixed(4)),
          cpuMaxMs: Number(stats.waveform.cpuMs.max.toFixed(4)),
          gpuMs: stats.waveform.gpuMs,
        },
        friction: {
          backend: stats.friction.backend,
          cpuMedianMs: Number(stats.friction.cpuMs.median.toFixed(4)),
          cpuP95Ms: Number(stats.friction.cpuMs.p95.toFixed(4)),
          cpuMaxMs: Number(stats.friction.cpuMs.max.toFixed(4)),
        },
        waveNonBgPixels: waveNonBg,
        longTasks: stressLongTasks,
        rafInterval: {
          medianMs: Number(rafP50.toFixed(2)),
          p95Ms: Number(rafP95.toFixed(2)),
          status: deferredNoHwGpu ? 'DEFERRED_NO_HW_GPU' : 'HW_GPU',
        },
      };
    })()`);
    report.stressPerf = stressPerf;
    recordCheck('perf/osc-6000-frames-ab-zoom-pan-cpu-p95-and-zero-longtask', stressPerf.ok, stressPerf);

    // 6. Verify O keyboard shortcut toggles dock cleanly and 0 CSS backdrop-filter regressions.
    const uiHygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const beforeOpen = store.oscilloscopeOpen();
      const panels = [...document.querySelectorAll('#oscDock, .osc-dock, .panel, .topbar, .health-bar')];
      const badBlur = [];
      for (const el of panels) {
        const cs = getComputedStyle(el);
        const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
        if (bf !== 'none') badBlur.push({ id: el.id, cls: el.className, bf });
      }
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const afterToggle = store.oscilloscopeOpen();
      return {
        ok: beforeOpen === true && afterToggle === false && badBlur.length === 0,
        beforeOpen, afterToggle, badBlur,
      };
    })()`);
    recordCheck('ui/osc-dock-shortcut-and-zero-backdrop-blur', uiHygiene.ok, uiHygiene);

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
  console.log(`\nR4-2 Oscilloscope Verification: ${passed}/${checks.length} checks PASS -> ${REPORT_PATH}`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
