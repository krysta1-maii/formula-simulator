#!/usr/bin/env node
/**
 * v0.9.0 Peer Carpet Sweep Workspace Verification Gate (`verify-r4-sweep`).
 *
 * Verifies:
 * - Switching to peer `#carpetSweepWorkspace` via `#wsHeatmapBtn`, 17 setup axes,
 *   distinct-axis auto-swap guard, 11 metrics, `benchmark6s`, and colormap gradient.
 * - Mid-flight cancel (`0 < completedCells < totalCells`, clean status).
 * - Full 32x32 6.0 s / 3,000-step concurrent sweep (functional hard-blocking; timing `[telemetry]`).
 * - Exact cell selection & atomic bit-exact `sweepApply` + `staticFeatures` refresh.
 * - `E_STALE_REVISION` rejection with zero setup corruption.
 * - `C` / `Escape` workspace switching + zero backdrop-filter + zero Canvas2D 3D uploads + zero errors.
 */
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

    // 1. Runtime isolation & zero 3D Canvas2D upload.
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

    // 2. Open peer CarpetSweepWorkspace via #wsHeatmapBtn and verify controls & distinct-axis guard.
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
      const metricCount = metSel.options.length;
      const hasBenchmark6s = maneuverValues.includes('benchmark6s');
      const colorbarEl = document.querySelector('.hm-colorbar');
      const colorbarBg = colorbarEl ? (colorbarEl.style.background || getComputedStyle(colorbarEl).backgroundImage || '') : '';

      const sweep = window.__FS01_SWEEP__.controller;
      const origY = sweep.yAxisPath();
      axX.value = origY;
      axX.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      const distinctAfterSwap = sweep.xAxisPath() !== sweep.yAxisPath();

      sweep.setXAxis('setup.wheelRateF');
      sweep.setYAxis('setup.wheelRateR');
      await new Promise((r) => setTimeout(r, 40));

      return {
        ok: xCount === 17
          && yCount === 17
          && distinctAfterSwap
          && metricCount === 11
          && hasBenchmark6s
          && /linear-gradient/i.test(colorbarBg),
        xCount, yCount, distinctAfterSwap, metricCount, hasBenchmark6s,
        colorbarBg: colorbarBg.slice(0, 80),
      };
    })()`);
    recordCheck('sweep/workspace-17-axes-distinct-guard-and-benchmark6s', workspaceCheck.ok, workspaceCheck);

    // 3. Mid-flight cancel check (also warms up SweepWorkerPool).
    const cancelCheck = await cdp.evaluate(`(async () => {
      const sweep = window.__FS01_SWEEP__.controller;
      sweep.setGridSize('32x32');
      sweep.setManeuver('benchmark6s');
      await new Promise((r) => setTimeout(r, 40));

      const prevCancelRunId = sweep.runId();
      document.getElementById('btnSweepStart')?.click();

      const startDeadline = Date.now() + 10000;
      while (Date.now() < startDeadline) {
        const curId = sweep.runId();
        if (curId && curId !== prevCancelRunId) {
          if (sweep.status() === 'running' && sweep.completedCells() > 0) break;
          if (sweep.status() === 'completed' || sweep.status() === 'error') break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      document.getElementById('btnSweepCancel')?.click();

      const endDeadline = Date.now() + 15000;
      while (Date.now() < endDeadline) {
        const curId = sweep.runId();
        if (curId && curId !== prevCancelRunId && sweep.status() !== 'running') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      await new Promise((r) => setTimeout(r, 120));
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

    // 4. Full 32x32 6.0s / 3,000-step concurrent sweep (functional hard-blocking; timing report-only).
    const sweep32 = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const sweep = window.__FS01_SWEEP__.controller;
      if (!store.running()) await store.play();
      await new Promise((r) => setTimeout(r, 80));

      sweep.setXAxis('setup.wheelRateF');
      sweep.setYAxis('setup.wheelRateR');
      sweep.setXRange(100, 180);
      sweep.setYRange(120, 200);
      sweep.setGridSize('32x32');
      sweep.setManeuver('benchmark6s');
      sweep.setMetric('cplvN');
      await new Promise((r) => setTimeout(r, 40));

      sweep.getRenderer()?.resetPerfStats?.();
      const prevRunId = sweep.runId();
      const startedAt = performance.now();
      document.getElementById('btnSweepStart')?.click();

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
      const completedReq = window.__FS01_SWEEP__.getCompletedRequest();
      const completedRes = window.__FS01_SWEEP__.getCompletedResult();
      const perf = window.__FS01_SWEEP__.getPerfStats();

      // Verify WebGL2 carpet canvas is non-blank.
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

      const expectedSamples = completedRes?.sampleStride
        ? Math.floor(completedRes.totalSteps / completedRes.sampleStride)
        : 0;
      const contractWorkloadOk = completedReq?.durationS === 6.0
        && completedReq?.stepHz === 500
        && completedRes?.totalSteps === 3000
        && completedRes?.sampleStride === 5
        && expectedSamples === 600;

      return {
        ok: sweep.status() === 'completed'
          && sweep.completedCells() === 1024
          && sweep.totalCells() === 1024
          && contractWorkloadOk
          && perf?.backend === 'webgl2'
          && (perf?.renderCount ?? 0) > 0
          && nonBgPixels > 500,
        status: sweep.status(),
        completedCells: sweep.completedCells(),
        totalCells: sweep.totalCells(),
        totalSweepMs: Number(totalSweepMs.toFixed(1)),
        reportedElapsedMs: Number(sweep.elapsedMs().toFixed(1)),
        carpetCpuP95Ms: perf ? Number(perf.cpuMs.p95.toFixed(4)) : null,
        renderCount: perf?.renderCount ?? 0,
        nonBgPixels,
      };
    })()`);
    report.sweep32x32 = sweep32;
    console.log(
      `[telemetry] sweep 32x32 6s (non-blocking timing in v0.9.0): wall=${sweep32.totalSweepMs}ms, carpet cpu p95=${sweep32.carpetCpuP95Ms}ms`,
    );
    recordCheck('sweep/concurrent-32x32-6s-3000steps-functional', sweep32.ok, sweep32);

    // 5. Atomic bit-exact sweepApply + staticFeatures refresh.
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

      return {
        ok: Boolean(applied)
          && applied.ix === targetIx
          && applied.iy === targetIy
          && applied.bitExact === true
          && applied.maxAbsDiff === 0
          && setupMatches
          && staticFeaturesRefreshed,
        targetIx,
        targetIy,
        bitExact: applied?.bitExact,
        maxAbsDiff: applied?.maxAbsDiff,
        setupMatches,
        staticFeaturesRefreshed,
      };
    })()`);
    report.applyVerification = applyCheck;
    recordCheck('sweep/atomic-apply-bit-exact-and-static-refresh', applyCheck.ok, applyCheck);

    // 6. E_STALE_REVISION rejection check (mutate setup after sweep -> applyCell rejected, setup untouched).
    const staleCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const sweep = window.__FS01_SWEEP__.controller;

      sweep.setGridSize('16x16');
      sweep.setManeuver('steady');
      await sweep.startSweep();
      if (sweep.status() !== 'completed' || sweep.stale()) {
        return { ok: false, reason: 'pre-stale 16x16 sweep failed' };
      }

      await store.setupTabs.updateSetupField('aeroLevel', 77);
      await new Promise((r) => setTimeout(r, 80));
      const isStaleFlag = sweep.stale();
      const beforeF = store.setupTabs.setup().wheelRateF;
      const beforeR = store.setupTabs.setup().wheelRateR;

      await sweep.applyCell(3, 3);
      const staleErr = sweep.staleError();
      const setupUntouched = store.setupTabs.setup().aeroLevel === 77
        && store.setupTabs.setup().wheelRateF === beforeF
        && store.setupTabs.setup().wheelRateR === beforeR;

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

    // 7. Workspace shortcut switching (`Esc` & `c`) + zero backdrop-filter + zero Canvas2D 3D uploads.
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
          && probe?.offscreen2dContexts === 0,
        modeBeforeEsc, modeAfterEsc, modeAfterC1, modeAfterC2, badBlur, probe,
      };
    })()`);
    recordCheck('ui/workspace-shortcuts-zero-backdrop-blur-and-zero-canvas2d', uiHygiene.ok, uiHygiene);

    // 8. Zero runtime errors.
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
    label: 'R4-3 v0.9.0 Sweep Verification',
    checks,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
