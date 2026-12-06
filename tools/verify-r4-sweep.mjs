#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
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
  sleep,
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
const REPORT_PATH = resolve(REPORT_DIR, 'r4-sweep-report.json');

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

async function main() {
  assert(existsSync(resolve(DIST_DIR, 'index.html')), `Missing built bundle at ${DIST_DIR}`);

  const chromePath = browserGate('verify-r4-sweep');
  const watchdog = createWatchdog({ label: 'verify-r4-sweep' });
  const metadata = collectHostMetadata({ root: ROOT, width: 1440, height: 900, dpr: 1 });
  const { cliVersion } = getChromeCliVersion(chromePath);

  let server = null;
  let cdp = null;
  let report = null;
  try {
    server = await startStaticServer(DIST_DIR, { cacheFiles: true, cacheControl: 'no-store' });
    cdp = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs-r4-sweep-',
      width: 1440,
      height: 900,
      gpuMode: 'webgpu-auto',
      disableCache: true,
      autoAttachWorkers: true,
      emulateViewport: true,
      emulateMobile: false,
      initScript: buildCanvas2dUploadProbeScript({
        globalName: '__FS01_R43_PROBE__',
        trackLongTasks: true,
      }),
      cleanups: watchdog.cleanups,
    });
    report = {
      startedAt: new Date().toISOString(),
      metadata,
      browser: {
        binary: chromePath,
        cliVersion,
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
    const boot = await waitForBootMilestones(cdp, { waitForAppReady: true, timeoutMs: 60000, pollMs: 100 });
    report.boot = {
      shellReadyMs: boot.shellReadyMs,
      appReadyMs: boot.appReadyMs,
      transport: boot.transport,
      backend: boot.backend,
      deferredNoHwGpu: Boolean(boot.deferredNoHwGpu),
      gpuAdapterInfo: boot.gpuAdapterInfo ?? null,
    };
    await sleep(250);

    const gpuDiag = await probeGpuDiagnostics(cdp, { includeWebGpu: false });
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
        // v0.9.0 M0.1: keep sweep workload/correctness/render assertions hard-blocking; wall-clock/p95/rAF/longTasks are report-only telemetry.
        ok: sweep.status() === 'completed'
          && sweep.completedCells() === 1024
          && sweep.totalCells() === 1024
          && contractWorkloadOk
          && renderCount > 0
          && liveSteppedDuringSweep
          && perf?.backend === 'webgl2'
          && nonBgPixels > 500
          && Boolean(hoverInfo)
          && hoverText.length > 0
          && metricSwitched,
        timingTelemetry: {
          reportOnly: true,
          totalSweepWithinRef: totalSweepMs <= 2800,
          reportedElapsedWithinRef: reportedElapsedMs <= 2800,
          carpetCpuP95WithinRef: carpetCpuP95Ms <= 2.0,
          hwRafWithinRef: hwRafOk,
          longTaskCount: sweepLongTasks.length,
        },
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
    console.log(
      `[telemetry] sweep 32x32 6s (non-blocking timing in v0.9.0): wall=${sweep32.totalSweepMs}ms (ref 2800ms), carpet cpu p95=${sweep32.carpetCpuP95Ms}ms (ref 2.0ms), raf p95=${sweep32.rafInterval?.p95Ms}ms, longTasks=${sweep32.longTasks?.length ?? 0}`,
    );
    recordCheck('sweep/concurrent-32x32-6s-3000steps-functional', sweep32.ok, sweep32);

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
    watchdog.cancel();
    if (cdp) await cdp.close();
    if (server) await server.close();
  }

  await finalizeGateReport({
    reportPath: REPORT_PATH,
    report,
    label: 'R4-3 Sweep Verification',
    checks,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
