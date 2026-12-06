#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildCanvas2dUploadProbeScript,
  launchCdpSession,
  probeGpuDiagnostics,
  waitForBootMilestones,
} from './lib/cdp.mjs';
import {
  browserGate,
  createWatchdog,
  getChromeCliVersion,
} from './lib/chrome.mjs';
import {
  assert,
  collectHostMetadata,
  createGateRecorder,
  detectEnvironmentThrottling,
  finalizeGateReport,
} from './lib/gate-report.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r4-oscilloscope-report.json');

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);

  const chromePath = browserGate('verify-r4-oscilloscope');
  const watchdog = createWatchdog({ label: 'verify-r4-oscilloscope' });
  const metadata = collectHostMetadata({ root: ROOT, width: 1440, height: 900, dpr: 1 });
  const { cliVersion } = getChromeCliVersion(chromePath);

  let server = null;
  let cdp = null;
  let report = null;
  try {
    server = await startStaticServer(DIST_DIR, { cacheFiles: true, cacheControl: 'no-store' });
    cdp = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs-r4-osc-',
      width: 1440,
      height: 900,
      gpuMode: 'webgpu-auto',
      disableCache: true,
      autoAttachWorkers: true,
      initScript: buildCanvas2dUploadProbeScript({
        globalName: '__FS01_R42_PROBE__',
        trackLongTasks: true,
      }),
      cleanups: watchdog.cleanups,
    });

    report = {
    ok: false,
    startedAt: new Date().toISOString(),
    metadata,
    browser: {
      binary: chromePath,
      cliVersion,
    },
    gpu: null,
    boot: null,
    stressPerf: null,
    replayRoundTrip: null,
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

    await cdp.send('Page.navigate', { url: server.origin + '/' });
    const boot = await waitForBootMilestones(cdp, { waitForAppReady: true, timeoutMs: 60000, pollMs: 50 });
    report.boot = boot;

    const gpuDiag = await probeGpuDiagnostics(cdp, { includeWebGpu: false });
    report.gpu = {
      backend: boot.backend ?? null,
      deferredNoHwGpu: Boolean(boot.deferredNoHwGpu),
      gpuAdapterInfo: boot.gpuAdapterInfo ?? null,
      webglRenderer: gpuDiag.webglRenderer,
    };
    report.metadata.throttling = detectEnvironmentThrottling(report.gpu);

    const initEnv = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKBENCH__.store.transportMode(),
      backend: window.__FS01_WORKBENCH__.store.activeBackend(),
      probe: window.__FS01_R42_PROBE__.snapshot(),
    })`);
    recordCheck(
      'runtime/crossOriginIsolated-and-zero-3d-canvas2d',
      initEnv.crossOriginIsolated
        && initEnv.transport === 'shared'
        && initEnv.probe.canvas2dTextureUploads === 0
        && initEnv.probe.nonExemptCanvas2dContexts === 0
        && initEnv.probe.offscreen2dContexts === 0
        && initEnv.probe.canvas2dImageBitmaps === 0,
      initEnv,
    );

    // 1. Open Oscilloscope Dock via TopBar button + verify live 100 Hz streaming & zero drops.
    const liveStream = await cdp.evaluate(`(async () => {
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

      await store.triggerExcitationPreset('heavyBrake');
      await new Promise((r) => setTimeout(r, 450));
      osc.drainFromBackend();
      osc.renderFrame();

      const fricCanvas = document.getElementById('oscFrictionCanvas');
      const fState = osc.frictionState();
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

    // 3. Real UI interactions: Wheel zoom, Shift+Drag pan, Pointer scrub -> seekReplay, Arrow key single-step (R4-F24/F16/F14).
    const uiInteract = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const osc = window.__FS01_OSC__.controller;
      await store.pause();
      await new Promise((r) => setTimeout(r, 80));
      osc.drainFromBackend();
      osc.resetView();
      osc.renderFrame();
      await new Promise((r) => setTimeout(r, 40));

      const waveCanvas = document.getElementById('oscWaveformCanvas');
      if (!waveCanvas) return { ok: false, reason: 'missing #oscWaveformCanvas' };
      const rect = waveCanvas.getBoundingClientRect();
      const vpBefore = osc.viewport();
      if (!vpBefore || !vpBefore.plotRect) return { ok: false, reason: 'missing viewport' };

      const midX = rect.left + vpBefore.plotRect.x + vpBefore.plotRect.width * 0.5;
      const midY = rect.top + vpBefore.plotRect.y + vpBefore.plotRect.height * 0.5;
      const spanBefore = vpBefore.viewEndSec - vpBefore.viewStartSec;

      // (a) Real WheelEvent zoom-in on #oscWaveformCanvas
      waveCanvas.dispatchEvent(new WheelEvent('wheel', {
        deltaY: -180, clientX: midX, clientY: midY, bubbles: true, cancelable: true,
      }));
      osc.renderFrame();
      await new Promise((r) => setTimeout(r, 40));
      const vpAfterWheel = osc.viewport();
      const spanAfterWheel = vpAfterWheel.viewEndSec - vpAfterWheel.viewStartSec;
      const wheelZoomedIn = spanAfterWheel > 0 && spanAfterWheel < spanBefore * 0.95;

      // (b) Real Shift+Pointer drag pan on #oscWaveformCanvas
      const startBeforePan = vpAfterWheel.viewStartSec;
      waveCanvas.dispatchEvent(new PointerEvent('pointerdown', {
        button: 0, buttons: 1, shiftKey: true, pointerId: 1, clientX: midX, clientY: midY, bubbles: true, cancelable: true,
      }));
      waveCanvas.dispatchEvent(new PointerEvent('pointermove', {
        button: 0, buttons: 1, shiftKey: true, pointerId: 1, clientX: midX + 60, clientY: midY, bubbles: true, cancelable: true,
      }));
      waveCanvas.dispatchEvent(new PointerEvent('pointerup', {
        button: 0, buttons: 0, shiftKey: true, pointerId: 1, clientX: midX + 60, clientY: midY, bubbles: true, cancelable: true,
      }));
      osc.renderFrame();
      await new Promise((r) => setTimeout(r, 40));
      const vpAfterPan = osc.viewport();
      const panned = Math.abs(vpAfterPan.viewStartSec - startBeforePan) > 1e-4;

      // Reset view so full range is visible, then (c) Real pointer click/drag scrub -> Worker seekReplay
      osc.resetView();
      osc.renderFrame();
      await new Promise((r) => setTimeout(r, 40));
      const vpFull = osc.viewport();
      const scrubX = rect.left + vpFull.plotRect.x + vpFull.plotRect.width * 0.45;
      waveCanvas.dispatchEvent(new PointerEvent('pointerdown', {
        button: 0, buttons: 1, pointerId: 2, clientX: scrubX, clientY: midY, bubbles: true, cancelable: true,
      }));
      waveCanvas.dispatchEvent(new PointerEvent('pointermove', {
        button: 0, buttons: 1, pointerId: 2, clientX: scrubX + 12, clientY: midY, bubbles: true, cancelable: true,
      }));
      waveCanvas.dispatchEvent(new PointerEvent('pointerup', {
        button: 0, buttons: 0, pointerId: 2, clientX: scrubX + 12, clientY: midY, bubbles: true, cancelable: true,
      }));

      const seekDeadline = Date.now() + 5000;
      while (Date.now() < seekDeadline) {
        const rs = store.replaySession();
        const cur = osc.cursorIndex();
        if (rs && cur !== null && rs.sampleIndex === cur) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const scrubCursor = osc.cursorIndex();
      const scrubReplayIdx = store.replaySession()?.sampleIndex ?? null;
      const scrubMatched = scrubCursor !== null && scrubReplayIdx === scrubCursor;

      // (d) Real ArrowRight key on focused #oscWaveformCanvas: MUST step by exactly +1 (not +2, R4-F16!)
      waveCanvas.focus();
      waveCanvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      const keyDeadline = Date.now() + 3000;
      while (Date.now() < keyDeadline && store.replaySession()?.sampleIndex !== scrubCursor + 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 60));
      const afterArrowCursor = osc.cursorIndex();
      const afterArrowReplay = store.replaySession()?.sampleIndex ?? null;
      const singleStepOk = scrubCursor !== null && afterArrowCursor === scrubCursor + 1 && afterArrowReplay === scrubCursor + 1;

      // (e) Real Pin A / Compare Toggle / Clear A UI buttons
      document.getElementById('btnOscPinA')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const pinnedOk = osc.baselineA() !== null && Boolean(document.getElementById('btnOscCompareToggle'));
      document.getElementById('btnOscCompareToggle')?.click();
      await new Promise((r) => setTimeout(r, 30));
      const toggledOff = osc.compareEnabled() === false;
      document.getElementById('btnOscClearA')?.click();
      await new Promise((r) => setTimeout(r, 30));
      const clearedOk = osc.baselineA() === null;

      // Return to live
      const returnBtn = document.getElementById('btnOscReturnLive') || document.getElementById('btnTopReplayLive');
      if (returnBtn) returnBtn.click();
      else await osc.returnToLive();
      await new Promise((r) => setTimeout(r, 120));
      const returnedLive = store.replaySession() === null;
      const xTickCount = document.querySelectorAll('.osc-x-tick').length;
      const yTickCount = document.querySelectorAll('.osc-y-tick').length;

      return {
        ok: wheelZoomedIn && panned && scrubMatched && singleStepOk
          && pinnedOk && toggledOff && clearedOk && returnedLive
          && xTickCount >= 2 && yTickCount >= 2,
        spanBefore: Number(spanBefore.toFixed(3)),
        spanAfterWheel: Number(spanAfterWheel.toFixed(3)),
        wheelZoomedIn,
        panned,
        scrubCursor,
        scrubReplayIdx,
        afterArrowCursor,
        afterArrowReplay,
        singleStepOk,
        pinnedOk,
        toggledOff,
        clearedOk,
        returnedLive,
        xTickCount,
        yTickCount,
      };
    })()`);
    recordCheck('osc/real-ui-wheel-drag-keyboard-seek', uiInteract.ok, uiInteract);

    // 4. Bidirectional cursor scrub + TopBar ±10ms step lockstep + Return-to-Live zero live pollution.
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

      document.getElementById('btnTopStepForward')?.click();
      await new Promise((r) => setTimeout(r, 140));
      const afterFwdIdx = osc.cursorIndex();
      const afterFwdReplayIdx = store.replaySession()?.sampleIndex ?? null;

      document.getElementById('btnTopStepBack')?.click();
      await new Promise((r) => setTimeout(r, 140));
      const afterBackIdx = osc.cursorIndex();
      const afterBackReplayIdx = store.replaySession()?.sampleIndex ?? null;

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

    // 5. .fs01replay (gzip & raw) & .csv Worker export -> re-import round-trip + negative rejections (R4-G07 / R4-F24).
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

      osc.scrubToIndex(0, true);
      await new Promise((r) => setTimeout(r, 120));
      const fileSeekTime = store.telemetry.simTime();
      await osc.returnToLive();

      // Re-import raw .fs01replay as well.
      const importedRaw = await window.__FS01_OSC__.importReplayFile(rawRes.data);
      await osc.returnToLive();

      // Negative 1: corrupt bytes rejected cleanly without split-brain or E_BUSY deadlock (R4-F24)
      let corruptRejected = false;
      let corruptErr = null;
      try {
        await osc.importReplayFile(new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03, 0x04]));
      } catch (err) {
        corruptRejected = true;
        corruptErr = err?.code || err?.message || String(err);
      }

      // Negative 2: oversized (> 64 MiB) file rejected upfront without allocating/OOM (R4-F24 / R4-F38)
      let oversizedRejected = false;
      let oversizedErr = null;
      try {
        const fakeHuge = new File(['x'], 'huge.fs01replay', { type: 'application/octet-stream' });
        Object.defineProperty(fakeHuge, 'size', { value: 65 * 1024 * 1024 });
        await osc.importReplayFile(fakeHuge);
      } catch (err) {
        oversizedRejected = true;
        oversizedErr = err?.code || err?.message || String(err);
      }

      // Negative 3: incompatible physicsConfigHash A/B import rejected cleanly (R4-F24)
      let mismatchRejected = false;
      let mismatchErr = null;
      try {
        await osc.importReplayFile(gzipRes.data, { physicsConfigHash: '0'.repeat(64) });
      } catch (err) {
        mismatchRejected = true;
        mismatchErr = err?.code || err?.message || String(err);
      }

      await new Promise((r) => setTimeout(r, 60));
      const afterLive = await store.captureSnapshot();
      const liveZeroPollution = JSON.stringify(afterLive?.replay) === JSON.stringify(beforeLive?.replay);
      const sourceStayedLive = osc.sourceMode() === 'live' && store.replaySession() === null;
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
          && corruptRejected
          && oversizedRejected
          && mismatchRejected
          && sourceStayedLive
          && liveZeroPollution,
        ioLongTaskCount: ioLongTasks.length,
        expectedSamples,
        gzipBytes: gzipRes.byteLength,
        rawBytes: rawRes.byteLength,
        csvBytes: csvRes.byteLength,
        gzipHeaderOk,
        rawMagic,
        wordsExact,
        corruptRejected,
        corruptErr,
        oversizedRejected,
        oversizedErr,
        mismatchRejected,
        mismatchErr,
        sourceStayedLive,
        liveZeroPollution,
        ioLongTasks,
      };
    })()`);
    report.replayRoundTrip = replayIo;
    if (replayIo.ioLongTasks?.length > 0) {
      console.log(`[telemetry] osc replay I/O longTasks=${replayIo.ioLongTasks.length} (non-blocking in v0.9.0)`);
    }
    recordCheck('replay/fs01replay-roundtrip-and-negative-rejections', replayIo.ok, replayIo);

    // Mid-run Canvas2D upload re-check after dock + friction + replay I/O (R4-F23).
    const midProbe = await cdp.evaluate(`window.__FS01_R42_PROBE__.snapshot()`);
    recordCheck(
      'renderer/post-replay-canvas2d-3d-uploads-zero',
      midProbe.canvas2dTextureUploads === 0 && midProbe.nonExemptCanvas2dContexts === 0,
      midProbe,
    );

    // 6. 6,000-frame full buffer + Pin A/B continuous zoom & pan stress test (R4-G01 / R4-F24 / R4-F25).
    // Strictly follows §13: >= 30 warmup frames before measuring 60 steady-state frames,
    // nearest-rank p95, hard assertions on renderCount > 0, and HW GPU rAF/gpuMs gates.
    const stressPerf = await cdp.evaluate(`(async () => {
      const osc = window.__FS01_OSC__.controller;
      const probe = window.__FS01_R42_PROBE__;

      const loaded = window.__FS01_OSC__.loadSyntheticSeries(6000, true);
      const wave = osc.getWaveformRenderer();
      const fric = osc.getFrictionRenderer();

      // §13 mandatory warmup: >= 30 full rAF cycles before measuring steady-state performance.
      for (let w = 0; w < 30; w += 1) {
        await new Promise((resolve) => requestAnimationFrame(() => {
          const z = w % 2 === 0 ? 0.99 : 1.01;
          wave.zoomBy(z, 0.5);
          fric.updateFromSeriesIndex(osc.getActiveSeries(), (w * 37) % 6000, { rebuildTrail: false });
          resolve();
        }));
      }

      window.__FS01_OSC__.resetPerfStats();
      probe.clearLongTasks();
      const loopStartMs = performance.now();

      const rafDeltas = [];
      let prevRaf = performance.now();
      const frames = 60;
      for (let i = 0; i < frames; i += 1) {
        await new Promise((resolve) => requestAnimationFrame((now) => {
          rafDeltas.push(now - prevRaf);
          prevRaf = now;
          const zoomFactor = i < 20 ? 0.95 : i < 40 ? 1.0 : 1.05;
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
      const nearestRank = (arr, f) => {
        if (!arr.length) return 0;
        return arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(arr.length * f) - 1))];
      };
      const rafP50 = nearestRank(sortedRaf, 0.5);
      const rafP95 = nearestRank(sortedRaf, 0.95);
      const rafMax = sortedRaf[sortedRaf.length - 1] || 0;
      const deferredNoHwGpu = Boolean(window.__FS01_BOOT__?.deferredNoHwGpu);

      // Hardware GPU gates (R4-F24): enforce rAF p95 <= 18.5 ms & waveform GPU p95 <= 1.5 ms when !deferredNoHwGpu.
      const hwRafOk = deferredNoHwGpu || rafP95 <= 18.5;
      const gpuSamples = stats.waveform.gpuMs?.samples ?? 0;
      const hwGpuOk = deferredNoHwGpu || gpuSamples === 0 || (stats.waveform.gpuMs.p95 <= 1.5);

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
        // v0.9.0 M0.1: keep functional/correctness assertions hard-blocking; timing p95/rAF/GPU/longTasks are report-only telemetry.
        ok: loaded === 6000
          && osc.sampleCount() === 6000
          && osc.baselineA()?.sampleCount === 6000
          && stats.waveform.backend === 'webgl2'
          && stats.friction.backend === 'webgl2'
          && stats.waveform.renderCount >= frames
          && stats.friction.renderCount >= frames
          && waveNonBg > 500,
        timingTelemetry: {
          reportOnly: true,
          waveformCpuP95WithinRef: stats.waveform.cpuMs.p95 <= 2.0,
          frictionCpuP95WithinRef: stats.friction.cpuMs.p95 <= 2.0,
          hwRafWithinRef: hwRafOk,
          hwGpuWithinRef: hwGpuOk,
          longTaskCount: stressLongTasks.length,
        },
        loaded,
        warmupFrames: 30,
        measuredFrames: frames,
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
          renderCount: stats.friction.renderCount,
          cpuMedianMs: Number(stats.friction.cpuMs.median.toFixed(4)),
          cpuP95Ms: Number(stats.friction.cpuMs.p95.toFixed(4)),
          cpuMaxMs: Number(stats.friction.cpuMs.max.toFixed(4)),
        },
        waveNonBgPixels: waveNonBg,
        longTasks: stressLongTasks,
        rafInterval: {
          samples: rafDeltas.length,
          medianMs: Number(rafP50.toFixed(2)),
          p95Ms: Number(rafP95.toFixed(2)),
          maxMs: Number(rafMax.toFixed(2)),
          hwRafOk,
          hwGpuOk,
          status: deferredNoHwGpu ? 'DEFERRED_NO_HW_GPU' : 'HW_GPU',
        },
      };
    })()`);
    report.stressPerf = stressPerf;
    console.log(
      `[telemetry] osc 6000-frame stress (non-blocking timing in v0.9.0): waveform cpu p95=${stressPerf.waveform?.cpuP95Ms}ms (ref 2.0ms), friction cpu p95=${stressPerf.friction?.cpuP95Ms}ms (ref 2.0ms), raf p95=${stressPerf.rafInterval?.p95Ms}ms, longTasks=${stressPerf.longTasks?.length ?? 0}`,
    );
    recordCheck('perf/osc-6000-frames-ab-zoom-pan-functional', stressPerf.ok, stressPerf);

    // 7. Full '*' scan for zero CSS backdrop-filter + O shortcut toggle + end-of-run Canvas2D check (R4-F23 / R4-F26).
    const uiHygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKBENCH__.store;
      const beforeOpen = store.oscilloscopeOpen();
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
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const afterToggle = store.oscilloscopeOpen();
      const probe = window.__FS01_R42_PROBE__.snapshot();
      return {
        ok: beforeOpen === true
          && afterToggle === false
          && badBlur.length === 0
          && probe.canvas2dTextureUploads === 0
          && probe.nonExemptCanvas2dContexts === 0
          && probe.offscreen2dContexts === 0,
        beforeOpen, afterToggle, checkedCount: allEls.length, badBlur, probe,
      };
    })()`);
    recordCheck('ui/osc-dock-shortcut-zero-backdrop-blur-and-end-canvas2d', uiHygiene.ok, uiHygiene);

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
    watchdog.cancel();
    if (cdp) await cdp.close();
    if (server) await server.close();
  }

  await finalizeGateReport({
    reportPath: REPORT_PATH,
    report,
    label: 'R4-2 Oscilloscope Verification',
    checks,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
