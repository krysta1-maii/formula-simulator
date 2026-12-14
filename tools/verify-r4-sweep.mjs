#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildBusinessWorkerProbeScript,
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
import { createDevSweepBridge } from './lib/dev-sweep-bridge.mjs';
import { resolveR4DistDir } from './lib/r4-dist-dir.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolveR4DistDir(ROOT, process.env);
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

  let bridge = null;
  let server = null;
  let cdp = null;
  let report = null;
  try {
    bridge = createDevSweepBridge({ root: ROOT, requireBin: true });
    watchdog.cleanups.add(() => bridge.close());
    server = await startStaticServer(DIST_DIR, {
      cacheFiles: true,
      cacheControl: 'no-store',
      handleRequest: bridge.handleRequest,
    });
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
      initScript: [
        buildCanvas2dUploadProbeScript({
          globalName: '__FS01_R43_PROBE__',
          trackLongTasks: true,
        }),
        buildBusinessWorkerProbeScript(),
        bridge.buildInitScript(),
      ],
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
      modalHammerDeparted: null,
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
    report.boot = boot;
    await sleep(200);

    const gpuDiag = await probeGpuDiagnostics(cdp, { includeWebGpu: false });
    report.gpu = {
      backend: boot.backend ?? null,
      deferredNoHwGpu: Boolean(boot.deferredNoHwGpu),
      gpuAdapterInfo: boot.gpuAdapterInfo ?? null,
      webglRenderer: gpuDiag.webglRenderer,
    };
    report.metadata.throttling = detectEnvironmentThrottling(report.gpu);

    const runtimeInfo = await cdp.evaluate(`(() => ({
      crossOriginIsolated: Boolean(window.crossOriginIsolated),
      transport: window.__FS01_BOOT__?.transport ?? null,
      backend: window.__FS01_BOOT__?.backend ?? null,
      probe: window.__FS01_R43_PROBE__?.snapshot?.() ?? null,
      workers: window.__FS01_WORKER_PROBE__?.snapshot?.() ?? null,
      hasSweepGlobal: Boolean(window.__FS01_SWEEP__?.controller),
      hasNativeSweep: Boolean(window.__FS01_SWEEP__?.controller?.hasNativeSweep),
      devSweepEndpoint: window.__FS01_DEV_SWEEP_ENDPOINT__ ?? null,
    }))()`);
    recordCheck(
      'runtime/direct-wasm-no-coop-zero-business-workers-and-zero-3d-canvas2d',
      runtimeInfo.crossOriginIsolated === false
        && runtimeInfo.transport === 'direct-wasm'
        && runtimeInfo.workers?.businessCreated === 0
        && runtimeInfo.workers?.unattributedBlobCreated === 0
        && runtimeInfo.workers?.poolWithinLimit === true
        && runtimeInfo.probe?.canvas2dTextureUploads === 0
        && runtimeInfo.probe?.nonExemptCanvas2dContexts === 0
        && runtimeInfo.probe?.oscilloscope2dFallbackContexts === 0
        && runtimeInfo.probe?.offscreen2dContexts === 0
        && runtimeInfo.probe?.canvas2dImageBitmaps === 0
        && runtimeInfo.hasSweepGlobal
        && runtimeInfo.hasNativeSweep,
      runtimeInfo,
    );

    const workspaceCheck = await cdp.evaluate(`(async () => {
      const btn = document.getElementById('wsHeatmapBtn');
      if (!btn) return { ok: false, reason: 'missing #wsHeatmapBtn' };
      btn.click();
      await new Promise((r) => setTimeout(r, 120));
      const ws = document.getElementById('carpetSweepWorkspace');
      const axX = document.getElementById('sweepAxisX');
      const axY = document.getElementById('sweepAxisY');
      const manSel = document.getElementById('sweepManeuver');
      const metSel = document.getElementById('sweepMetric');
      const canvas = document.getElementById('carpetHeatmapCanvas');
      if (!ws || !axX || !axY || !manSel || !metSel || !canvas) {
        return {
          ok: false,
          reason: 'missing carpet workspace controls',
          present: { ws: Boolean(ws), axX: Boolean(axX), axY: Boolean(axY), manSel: Boolean(manSel), metSel: Boolean(metSel), canvas: Boolean(canvas) },
        };
      }
      const xCount = axX.options.length;
      const yCount = axY.options.length;
      const maneuverValues = [...manSel.options].map((o) => o.value);
      const metricValues = [...metSel.options].map((o) => o.value);
      const metricCount = metSel.options.length;
      const hasBenchmark6s = maneuverValues.includes('benchmark6s');
      const hasSettlingTimeMetric = metricValues.includes('settlingTimeS');
      const hasTrimLatGAbs = metricValues.includes('trimLatGAbs') && !metricValues.includes('maxLatG');
      const hasPeakSteerCorrection = metricValues.includes('peakSteerCorrectionDeg');
      const hasPeakLateralDrift = metricValues.includes('peakLateralDriftM');
      const legendEl = document.getElementById('sweepOutcomeLegend');
      const legendOutcomes = legendEl
        ? [...legendEl.querySelectorAll('[data-legend-outcome]')].map((el) => el.getAttribute('data-legend-outcome'))
        : [];
      const hasOutcomeLegend = ['settled', 'departed_cutoff', 'unsettled_tail_cap', 'trim_unreachable', 'plant_infeasible', 'numerics_diverged']
        .every((k) => legendOutcomes.includes(k));
      const colorbarEl = document.querySelector('.hm-colorbar');
      const colorbarBg = colorbarEl ? (colorbarEl.style.background || getComputedStyle(colorbarEl).backgroundImage || '') : '';

      const sweep = window.__FS01_SWEEP__.controller;
      const origY = sweep.yAxisPath();
      axX.value = origY;
      axX.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const distinctAfterSwap = sweep.xAxisPath() !== sweep.yAxisPath();

      sweep.setXAxis('setup.torsionRateF');
      sweep.setYAxis('setup.torsionRateR');
      await new Promise((r) => setTimeout(r, 40));

      return {
        ok: xCount === 21
          && yCount === 21
          && distinctAfterSwap
          && metricCount === 14
          && hasBenchmark6s
          && hasSettlingTimeMetric
          && hasTrimLatGAbs
          && hasPeakSteerCorrection
          && hasPeakLateralDrift
          && hasOutcomeLegend
          && /linear-gradient/i.test(colorbarBg),
        xCount, yCount, distinctAfterSwap, metricCount, hasBenchmark6s, hasSettlingTimeMetric,
        hasTrimLatGAbs, hasPeakSteerCorrection, hasPeakLateralDrift, hasOutcomeLegend, legendOutcomes,
        colorbarBg: colorbarBg.slice(0, 80),
      };
    })()`);
    recordCheck('sweep/workspace-21-axes-14-metrics-distinct-guard-and-benchmark6s', workspaceCheck.ok, workspaceCheck);

    const cancelCheck = await cdp.evaluate(`(async () => {
      const sweep = window.__FS01_SWEEP__.controller;
      sweep.setXAxis('setup.torsionRateF');
      sweep.setYAxis('setup.torsionRateR');
      sweep.setXRange(1100, 1900);
      sweep.setYRange(1300, 2100);
      sweep.setGridSize('32x32');
      sweep.setManeuver('benchmark6s');
      await new Promise((r) => setTimeout(r, 40));

      const startBtn = document.getElementById('btnSweepStart');
      if (!startBtn || startBtn.disabled) {
        return { ok: false, reason: 'missing-or-disabled-start-button', status: sweep.status() };
      }
      startBtn.click();

      let cancelBtn = null;
      const startDeadline = Date.now() + 15000;
      while (Date.now() < startDeadline) {
        const st = sweep.status();
        const btn = document.getElementById('btnSweepCancel');
        if (st === 'running' && sweep.completedCells() > 0 && btn && !btn.disabled) {
          cancelBtn = btn;
          break;
        }
        if (st === 'completed' || st === 'error') break;
        await new Promise((r) => setTimeout(r, 4));
      }
      if (!cancelBtn || sweep.status() !== 'running') {
        return {
          ok: false,
          reason: 'failed-to-observe-running-before-cancel',
          status: sweep.status(),
          completedCells: sweep.completedCells(),
          totalCells: sweep.totalCells(),
        };
      }
      const completedAtCancel = sweep.completedCells();
      cancelBtn.click();

      const endDeadline = Date.now() + 15000;
      while (Date.now() < endDeadline) {
        if (sweep.status() !== 'running') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      if (sweep.status() === 'running') {
        return {
          ok: false,
          reason: 'cancel-timeout',
          status: sweep.status(),
          completedAtCancel,
          completedCells: sweep.completedCells(),
          totalCells: sweep.totalCells(),
        };
      }
      await new Promise((r) => setTimeout(r, 120));
      const completed = sweep.completedCells();
      const total = sweep.totalCells();
      const startRestored = Boolean(document.getElementById('btnSweepStart'));
      return {
        ok: sweep.status() === 'cancelled'
          && sweep.errorMessage() === null
          && startRestored
          && total === 1024
          && completed > 0
          && completed < total,
        status: sweep.status(),
        errorMessage: sweep.errorMessage(),
        startRestored,
        completedAtCancel,
        completedCells: completed,
        totalCells: total,
      };
    })()`);
    recordCheck('sweep/mid-flight-cancel-clean', cancelCheck.ok, cancelCheck);

    const sweep32 = await cdp.evaluate(`(async () => {
      const sweep = window.__FS01_SWEEP__.controller;
      sweep.setXAxis('setup.torsionRateF');
      sweep.setYAxis('setup.torsionRateR');
      sweep.setXRange(1100, 1900);
      sweep.setYRange(1300, 2100);
      sweep.setGridSize('32x32');
      sweep.setManeuver('benchmark6s');
      sweep.setMetric('settlingTimeS');
      await new Promise((r) => setTimeout(r, 40));

      sweep.getRenderer()?.resetPerfStats?.();
      const sweepLongTaskStartIdx = window.__FS01_R43_PROBE__?.snapshot?.()?.longTasks?.length ?? 0;
      const startedAt = performance.now();
      document.getElementById('btnSweepStart')?.click();

      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        const st = sweep.status();
        if (st === 'completed' || st === 'error' || st === 'cancelled') {
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const totalSweepMs = performance.now() - startedAt;
      const sweepProbe = window.__FS01_R43_PROBE__?.snapshot?.() ?? null;
      const longTasks = Array.isArray(sweepProbe?.longTasks)
        ? sweepProbe.longTasks.slice(sweepLongTaskStartIdx)
        : null;
      const completedReq = window.__FS01_SWEEP__.getCompletedRequest();
      const completedRes = window.__FS01_SWEEP__.getCompletedResult();
      const perf = window.__FS01_SWEEP__.getPerfStats();

      const canvas = document.getElementById('carpetHeatmapCanvas');
      const gl = canvas?.getContext('webgl2');
      let nonBgPixels = 0;
      if (gl && canvas) {
        sweep.getRenderer()?.render();
        const pixels = new Uint8Array(canvas.width * canvas.height * 4);
        gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        for (let i = 0; i < pixels.length; i += 4) {
          if (pixels[i] > 28 || pixels[i + 1] > 32 || pixels[i + 2] > 40) nonBgPixels += 1;
        }
      }

      const contractWorkloadOk = completedReq?.stepHz === 500
        && completedReq?.metrics?.length === 14
        && completedRes?.metrics?.length === 14
        && completedRes?.completedCount === 1024;
      const outcomeArray = completedRes?.cellOutcome;
      const settlingSeries = completedRes?.metrics?.find((m) => m.metric === 'settlingTimeS') ?? null;
      const hasNewMetricSeries = ['trimLatGAbs', 'peakSteerCorrectionDeg', 'peakLateralDriftM']
        .every((id) => completedRes?.metrics?.some((m) => m.metric === id));
      let settlingOutcomeInvariantOk = Boolean(
        outcomeArray instanceof Uint8Array
        && outcomeArray.length === 1024
        && settlingSeries,
      );
      if (settlingOutcomeInvariantOk) {
        for (let i = 0; i < 1024; i += 1) {
          const code = outcomeArray[i];
          const statusCode = completedRes.cellStatus[i];
          const val = settlingSeries.values[i];
          if (code > 7) {
            settlingOutcomeInvariantOk = false;
            break;
          }
          const isSettledOk = statusCode === 0 && (code === 0 || code === 1);
          if (isSettledOk ? !Number.isFinite(val) : !Number.isNaN(val)) {
            settlingOutcomeInvariantOk = false;
            break;
          }
        }
      }
      const outcomeSummary = sweep.outcomeSummary?.() ?? null;
      const summaryBadgesPresent = Boolean(
        document.getElementById('sweepDepartedRateBadge')
        && document.getElementById('sweepUnsettledRateBadge')
        && document.getElementById('sweepMetricStatsBadge'),
      );
      const cell0Info = sweep.getCellInfo(0, 0);
      const outcomeSummaryOk = Boolean(
        outcomeSummary
        && outcomeSummary.totalCount === 1024
        && Number.isFinite(outcomeSummary.departedRate)
        && Number.isFinite(outcomeSummary.unsettledRate)
        && summaryBadgesPresent
        && typeof cell0Info?.outcome === 'string',
      );
      const activeMetricId = sweep.metricId();
      const viewportMetricId = sweep.viewport()?.metricId ?? null;
      const rendererMetricId = sweep.getRenderer()?.getViewportSnapshot?.()?.metricId ?? null;
      const metricPreservedOnNewGrid = activeMetricId === 'settlingTimeS'
        && viewportMetricId === 'settlingTimeS'
        && rendererMetricId === 'settlingTimeS';

      return {
        ok: sweep.status() === 'completed'
          && sweep.completedCells() === 1024
          && sweep.totalCells() === 1024
          && contractWorkloadOk
          && hasNewMetricSeries
          && settlingOutcomeInvariantOk
          && outcomeSummaryOk
          && metricPreservedOnNewGrid
          && perf?.backend === 'webgl2'
          && (perf?.renderCount ?? 0) > 0
          && nonBgPixels > 500
          && sweepProbe?.oscilloscope2dFallbackContexts === 0
          && sweepProbe?.longTaskObserverSupported === true
          && longTasks !== null
          && longTasks.length === 0,
        status: sweep.status(),
        completedCells: sweep.completedCells(),
        totalCells: sweep.totalCells(),
        hasNewMetricSeries,
        settlingOutcomeInvariantOk,
        outcomeSummaryOk,
        outcomeSummary: outcomeSummary
          ? {
              convergedCount: outcomeSummary.convergedCount,
              unsettledCount: outcomeSummary.unsettledCount,
              departedCount: outcomeSummary.departedCount,
              departedRate: outcomeSummary.departedRate,
              unsettledRate: outcomeSummary.unsettledRate,
            }
          : null,
        activeMetricId,
        viewportMetricId,
        rendererMetricId,
        metricPreservedOnNewGrid,
        totalSweepMs: Number(totalSweepMs.toFixed(1)),
        reportedElapsedMs: Number(sweep.elapsedMs().toFixed(1)),
        carpetCpuP95Ms: perf ? Number(perf.cpuMs.p95.toFixed(4)) : null,
        renderCount: perf?.renderCount ?? 0,
        nonBgPixels,
        oscilloscope2dFallbackContexts: sweepProbe?.oscilloscope2dFallbackContexts ?? null,
        longTaskObserverSupported: sweepProbe?.longTaskObserverSupported ?? null,
        longTaskCount: longTasks ? longTasks.length : null,
        longTasks,
      };
    })()`);
    report.sweep32x32 = sweep32;
    console.log(
      `[telemetry] sweep 32x32 benchmark6s: wall=${sweep32.totalSweepMs}ms, carpet cpu p95=${sweep32.carpetCpuP95Ms}ms, longTasks=${sweep32.longTaskCount}`,
    );
    recordCheck('sweep/concurrent-32x32-endogenous-functional', sweep32.ok, sweep32);

    const applyCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const sweep = window.__FS01_SWEEP__.controller;
      const result = window.__FS01_SWEEP__.getCompletedResult();
      const request = window.__FS01_SWEEP__.getCompletedRequest();
      if (!result || !request) return { ok: false, reason: 'missing completed sweep' };

      const ny = request.axes[1].count;
      let targetIx = 22;
      let targetIy = 8;
      if (result.cellStatus[targetIx * ny + targetIy] !== 0) {
        const okIdx = Array.from(result.cellStatus).findIndex((s) => s === 0);
        if (okIdx < 0) return { ok: false, reason: 'no ok cells' };
        targetIx = Math.floor(okIdx / ny);
        targetIy = okIdx % ny;
      }

      const heaveFreqBefore = store.staticFeatures()?.frequencies?.heave ?? null;
      const applied = await sweep.applyCell(targetIx, targetIy);
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('applyCheck waitSolved timed out after 15000ms');
      }
      await new Promise((r) => setTimeout(r, 80));
      const staleAfterFirstApply = sweep.stale();
      const curSetup = store.setupTabs.setup();
      const heaveFreqAfter = store.staticFeatures()?.frequencies?.heave ?? null;
      const staticFeaturesRefreshed = heaveFreqBefore !== null
        && heaveFreqAfter !== null
        && Math.abs(heaveFreqAfter - heaveFreqBefore) > 1e-4;
      const xKey = applied?.xPath?.slice('setup.'.length);
      const yKey = applied?.yPath?.slice('setup.'.length);
      const setupMatches = Boolean(applied)
        && Math.abs(curSetup[xKey] - applied.xValue) < 1e-9
        && Math.abs(curSetup[yKey] - applied.yValue) < 1e-9;

      let secondIx = 8;
      let secondIy = 22;
      if (
        (secondIx === targetIx && secondIy === targetIy)
        || result.cellStatus[secondIx * ny + secondIy] !== 0
      ) {
        const secondIdx = Array.from(result.cellStatus).findIndex(
          (s, idx) => s === 0 && idx !== targetIx * ny + targetIy,
        );
        if (secondIdx < 0) return { ok: false, reason: 'no second ok cell' };
        secondIx = Math.floor(secondIdx / ny);
        secondIy = secondIdx % ny;
      }
      const appliedSecond = await sweep.applyCell(secondIx, secondIy);
      const deadline2 = Date.now() + 15000;
      while (Date.now() < deadline2 && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('applyCheck second waitSolved timed out after 15000ms');
      }
      await new Promise((r) => setTimeout(r, 80));
      const staleAfterSecondApply = sweep.stale();
      const curSetupSecond = store.setupTabs.setup();
      const setupMatchesSecond = Boolean(appliedSecond)
        && appliedSecond.ix === secondIx
        && appliedSecond.iy === secondIy
        && appliedSecond.cellIndex === secondIx * ny + secondIy
        && Math.abs(curSetupSecond[xKey] - appliedSecond.xValue) < 1e-9
        && Math.abs(curSetupSecond[yKey] - appliedSecond.yValue) < 1e-9;

      return {
        ok: Boolean(applied)
          && applied.ix === targetIx
          && applied.iy === targetIy
          && applied.cellIndex === targetIx * ny + targetIy
          && setupMatches
          && staticFeaturesRefreshed
          && staleAfterFirstApply === false
          && setupMatchesSecond
          && staleAfterSecondApply === false,
        targetIx,
        targetIy,
        cellIndex: applied?.cellIndex ?? null,
        setupMatches,
        staticFeaturesRefreshed,
        staleAfterFirstApply,
        secondIx,
        secondIy,
        secondCellIndex: appliedSecond?.cellIndex ?? null,
        setupMatchesSecond,
        staleAfterSecondApply,
        heaveFreqBefore,
        heaveFreqAfter,
      };
    })()`);
    report.applyVerification = applyCheck;
    recordCheck('sweep/atomic-apply-and-static-refresh', applyCheck.ok, applyCheck);

    const modalHammerCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const sweep = window.__FS01_SWEEP__.controller;

      store.setupTabs.resetAllToBaseline();
      const baseDeadline = Date.now() + 15000;
      while (Date.now() < baseDeadline && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('modalHammerCheck resetAllToBaseline timed out after 15000ms');
      }

      sweep.setXAxis('setup.damperRateF');
      sweep.setYAxis('setup.damperRateR');
      sweep.setXRange(300, 2000);
      sweep.setYRange(2000, 8000);
      sweep.setGridSize('16x16');
      sweep.setManeuver('modalHammer');
      sweep.setMetric('settlingTimeS');
      await new Promise((r) => setTimeout(r, 40));

      const startedAt = performance.now();
      document.getElementById('btnSweepStart')?.click();
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const st = sweep.status();
        if (st === 'completed' || st === 'error' || st === 'cancelled') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const totalSweepMs = performance.now() - startedAt;
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

      const completedReq = window.__FS01_SWEEP__.getCompletedRequest();
      const completedRes = window.__FS01_SWEEP__.getCompletedResult();
      const outcomeArray = completedRes?.cellOutcome;
      const settlingSeries = completedRes?.metrics?.find((m) => m.metric === 'settlingTimeS') ?? null;

      const departedIndices = [];
      let departedSettlingAllNaN = true;
      let departedStatusAllOk = true;
      let fullSettlingInvariantOk = Boolean(
        completedRes
        && completedRes.completedCount === 256
        && outcomeArray instanceof Uint8Array
        && outcomeArray.length === 256
        && settlingSeries,
      );
      if (fullSettlingInvariantOk) {
        for (let i = 0; i < 256; i += 1) {
          const code = outcomeArray[i];
          const statusCode = completedRes.cellStatus[i];
          const val = settlingSeries.values[i];
          if (code === 4) {
            departedIndices.push(i);
            if (!Number.isNaN(val)) departedSettlingAllNaN = false;
            if (statusCode !== 0) departedStatusAllOk = false;
          }
          const isSettledOk = statusCode === 0 && (code === 0 || code === 1);
          if (isSettledOk ? !Number.isFinite(val) : !Number.isNaN(val)) {
            fullSettlingInvariantOk = false;
          }
        }
      }

      const outcomeSummary = sweep.outcomeSummary?.() ?? null;
      const departedBadge = document.getElementById('sweepDepartedRateBadge');
      const badgeHasDangerTone = Boolean(departedBadge?.classList.contains('tone-danger'));
      const badgeCountAttr = departedBadge ? Number(departedBadge.getAttribute('data-departed-count')) : -1;
      const badgeText = departedBadge?.textContent?.trim() ?? '';

      let clickTarget = null;
      let selectedMatches = false;
      let cellInfoOk = false;
      let readoutOutcomeAttr = '';
      let readoutText = '';
      let readoutHasDangerBadge = false;
      if (departedIndices.length > 0) {
        const ny = completedReq?.axes?.[1]?.count ?? 16;
        const nx = completedReq?.axes?.[0]?.count ?? 16;
        const firstIdx = departedIndices[0];
        const ix = Math.floor(firstIdx / ny);
        const iy = firstIdx % ny;
        const canvas = document.getElementById('carpetHeatmapCanvas');
        const vp = sweep.viewport();
        if (canvas && vp && vp.width > 0 && vp.height > 0) {
          const rect = canvas.getBoundingClientRect();
          const plotX = 52;
          const plotY = 24;
          const plotW = Math.max(40, vp.width - 68);
          const plotH = Math.max(40, vp.height - 58);
          const lx = plotX + ((ix + 0.5) / nx) * plotW;
          const ly = plotY + (1 - (iy + 0.5) / ny) * plotH;
          const clientX = rect.left + (lx / vp.width) * rect.width;
          const clientY = rect.top + (ly / vp.height) * rect.height;
          canvas.dispatchEvent(
            new MouseEvent('click', {
              bubbles: true,
              cancelable: true,
              clientX,
              clientY,
            }),
          );
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          const sel = sweep.selectedCell();
          selectedMatches = Boolean(sel && sel.ix === ix && sel.iy === iy);
          const info = sweep.getCellInfo(ix, iy);
          cellInfoOk = Boolean(
            info
            && info.outcome === 'departed_cutoff'
            && info.outcomeCode === 4
            && info.metrics?.settlingTimeS === null
            && Number.isNaN(info.value),
          );
          const readout = document.getElementById('sweepActiveCellReadout');
          readoutOutcomeAttr = readout?.getAttribute('data-cell-outcome') ?? '';
          readoutText = readout?.textContent?.trim() ?? '';
          readoutHasDangerBadge = Boolean(readout?.querySelector('.hm-cell-outcome-badge.tone-danger'));
          clickTarget = { ix, iy, cellIndex: firstIdx };
        }
      }

      sweep.setXAxis('setup.torsionRateF');
      sweep.setYAxis('setup.torsionRateR');
      await new Promise((r) => setTimeout(r, 40));

      return {
        ok: sweep.status() === 'completed'
          && sweep.completedCells() === 256
          && fullSettlingInvariantOk
          && departedIndices.length > 0
          && departedSettlingAllNaN
          && departedStatusAllOk
          && Boolean(outcomeSummary)
          && outcomeSummary.departedCount === departedIndices.length
          && outcomeSummary.departedRate > 0
          && badgeHasDangerTone
          && badgeCountAttr === departedIndices.length
          && badgeText.includes('失控率')
          && selectedMatches
          && cellInfoOk
          && readoutOutcomeAttr === 'departed_cutoff'
          && readoutText.includes('失控终止')
          && readoutText.includes('—')
          && !readoutText.includes('5.00')
          && readoutHasDangerBadge,
        status: sweep.status(),
        completedCells: sweep.completedCells(),
        totalSweepMs: Number(totalSweepMs.toFixed(1)),
        departedCount: departedIndices.length,
        outcomeSummary: outcomeSummary
          ? {
              convergedCount: outcomeSummary.convergedCount,
              unsettledCount: outcomeSummary.unsettledCount,
              departedCount: outcomeSummary.departedCount,
              departedRate: outcomeSummary.departedRate,
              unsettledRate: outcomeSummary.unsettledRate,
            }
          : null,
        fullSettlingInvariantOk,
        departedSettlingAllNaN,
        departedStatusAllOk,
        badgeHasDangerTone,
        badgeCountAttr,
        badgeText,
        clickTarget,
        selectedMatches,
        cellInfoOk,
        readoutOutcomeAttr,
        readoutText,
        readoutHasDangerBadge,
      };
    })()`);
    report.modalHammerDeparted = modalHammerCheck;
    console.log(
      `[telemetry] sweep 16x16 modalHammer departed probe: wall=${modalHammerCheck.totalSweepMs}ms, departed=${modalHammerCheck.departedCount}, badge="${modalHammerCheck.badgeText}", readout="${modalHammerCheck.readoutText}"`,
    );
    recordCheck('sweep/modal-hammer-departed-cutoff-dom-and-click-readout', modalHammerCheck.ok, modalHammerCheck);

    const staleCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const sweep = window.__FS01_SWEEP__.controller;

      sweep.setGridSize('16x16');
      sweep.setManeuver('steady');
      await sweep.startSweep();
      if (sweep.status() !== 'completed' || sweep.stale()) {
        return { ok: false, reason: 'pre-stale 16x16 sweep failed' };
      }

      store.setupTabs.updateSetupField('aeroLevel', 77);
      await new Promise((r) => setTimeout(r, 80));
      const isStaleFlag = sweep.stale();
      const beforeF = store.setupTabs.setup().torsionRateF;
      const beforeR = store.setupTabs.setup().torsionRateR;

      const applied = await sweep.applyCell(3, 3);
      const staleErr = sweep.staleError();
      const setupUntouched = applied === null
        && store.setupTabs.setup().aeroLevel === 77
        && store.setupTabs.setup().torsionRateF === beforeF
        && store.setupTabs.setup().torsionRateR === beforeR;

      return {
        ok: isStaleFlag
          && typeof staleErr === 'string'
          && staleErr.includes('E_STALE_REVISION')
          && setupUntouched,
        isStaleFlag,
        staleErr,
        setupUntouched,
      };
    })()`);
    report.staleRejection = staleCheck;
    recordCheck('sweep/stale-revision-rejection-zero-corruption', staleCheck.ok, staleCheck);

    const uiHygiene = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const badBlur = [];
      for (const el of document.querySelectorAll('*')) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') badBlur.push({ tag: el.tagName, id: el.id, pseudo, bf });
        }
      }
      const modeBeforeEsc = store.workspaceMode();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const modeAfterEsc = store.workspaceMode();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const modeAfterC1 = store.workspaceMode();

      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));
      const modeAfterC2 = store.workspaceMode();

      const probe = window.__FS01_R43_PROBE__?.snapshot?.() ?? null;
      return {
        ok: modeBeforeEsc === 'sweep'
          && modeAfterEsc === 'rig'
          && modeAfterC1 === 'sweep'
          && modeAfterC2 === 'rig'
          && badBlur.length === 0
          && probe?.canvas2dTextureUploads === 0
          && probe?.nonExemptCanvas2dContexts === 0
          && probe?.oscilloscope2dFallbackContexts === 0
          && probe?.offscreen2dContexts === 0,
        modeBeforeEsc, modeAfterEsc, modeAfterC1, modeAfterC2, badBlur, probe,
      };
    })()`);
    recordCheck('ui/workspace-shortcuts-zero-backdrop-blur-and-zero-canvas2d', uiHygiene.ok, uiHygiene);

    const finalWorkerProbe = await cdp.evaluate('window.__FS01_WORKER_PROBE__?.snapshot?.() ?? null');
    const allServerErrors = [...cdp.serverErrors, ...server.serverErrors];
    recordCheck(
      'runtime/zero-page-worker-log-network-errors',
      cdp.pageErrors.length === 0
        && cdp.consoleErrors.length === 0
        && cdp.workerErrors.length === 0
        && cdp.logErrors.length === 0
        && cdp.networkErrors.length === 0
        && cdp.httpErrors.length === 0
        && allServerErrors.length === 0
        && finalWorkerProbe?.businessCreated === 0
        && finalWorkerProbe?.unattributedBlobCreated === 0
        && finalWorkerProbe?.poolWithinLimit === true,
      {
        pageErrors: cdp.pageErrors,
        consoleErrors: cdp.consoleErrors,
        workerErrors: cdp.workerErrors,
        logErrors: cdp.logErrors,
        networkErrors: cdp.networkErrors,
        httpErrors: cdp.httpErrors,
        serverErrors: allServerErrors,
        workers: finalWorkerProbe,
      },
    );

    report.checks = checks;
    report.pageErrors = cdp.pageErrors;
    report.consoleErrors = cdp.consoleErrors;
    report.workerErrors = cdp.workerErrors;
    report.logErrors = cdp.logErrors;
    report.networkErrors = cdp.networkErrors;
    report.httpErrors = cdp.httpErrors;
    report.serverErrors = allServerErrors;
    report.ok = checks.every((c) => c.ok);
  } finally {
    watchdog.cancel();
    if (cdp) await cdp.close();
    if (bridge) await bridge.close();
    if (server) await server.close();
  }

  await finalizeGateReport({
    reportPath: REPORT_PATH,
    report,
    label: 'R4-3 v0.11.0 Carpet Sweep Verification',
    checks,
  });
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
