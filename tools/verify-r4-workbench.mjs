#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  buildBusinessWorkerProbeScript,
  buildCanvas2dUploadProbeScript,
  launchCdpSession,
  probeGpuDiagnostics,
  quiesceGpuQueue,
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
  percentile,
} from './lib/gate-report.mjs';
import { resolveR4DistDir } from './lib/r4-dist-dir.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolveR4DistDir(ROOT, process.env);
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r4-workbench-report.json');

export const WARM_RELOAD_HW_GPU_APP_BUDGET_MS = 2000;

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

export function validateWorkbenchBootMilestones({
  shellReadyMs,
  firstFrameFenceMs,
  appReadyMs,
  appReadyState,
  shellBudgetMs = null,
  appBudgetMs = null,
  maxFenceToAppReadyGapMs = null,
} = {}) {
  const errors = [];
  const hasShell = typeof shellReadyMs === 'number' && Number.isFinite(shellReadyMs) && shellReadyMs > 0;
  const hasFence = typeof firstFrameFenceMs === 'number' && Number.isFinite(firstFrameFenceMs) && firstFrameFenceMs > 0;
  const hasApp = typeof appReadyMs === 'number' && Number.isFinite(appReadyMs) && appReadyMs > 0;

  if (!hasShell) errors.push(`invalid shellReadyMs=${String(shellReadyMs)}`);
  if (!hasFence) errors.push(`invalid firstFrameFenceMs=${String(firstFrameFenceMs)}`);
  if (!hasApp) errors.push(`invalid appReadyMs=${String(appReadyMs)}`);

  if (hasShell && shellBudgetMs !== null && !(shellReadyMs < shellBudgetMs)) {
    errors.push(`shellReadyMs (${shellReadyMs}) >= shellBudgetMs (${shellBudgetMs})`);
  }
  if (hasApp && appBudgetMs !== null && !(appReadyMs < appBudgetMs)) {
    errors.push(`appReadyMs (${appReadyMs}) >= appBudgetMs (${appBudgetMs})`);
  }

  let causalOrderOk = false;
  let fenceToAppReadyMs = null;
  if (hasShell && hasFence && hasApp) {
    const fenceAfterShell = firstFrameFenceMs >= shellReadyMs;
    const appAfterFence = appReadyMs >= firstFrameFenceMs;
    fenceToAppReadyMs = Number((appReadyMs - firstFrameFenceMs).toFixed(2));
    if (!fenceAfterShell) {
      errors.push(`firstFrameFenceMs (${firstFrameFenceMs}) < shellReadyMs (${shellReadyMs})`);
    }
    if (!appAfterFence) {
      errors.push(`appReadyMs (${appReadyMs}) < firstFrameFenceMs (${firstFrameFenceMs})`);
    }
    if (appAfterFence && maxFenceToAppReadyGapMs !== null && fenceToAppReadyMs > maxFenceToAppReadyGapMs) {
      errors.push(`fenceToAppReadyMs (${fenceToAppReadyMs}) > maxFenceToAppReadyGapMs (${maxFenceToAppReadyGapMs})`);
    }
    causalOrderOk = fenceAfterShell && appAfterFence
      && (maxFenceToAppReadyGapMs === null || fenceToAppReadyMs <= maxFenceToAppReadyGapMs);
  }

  const presentedOk = Boolean(
    appReadyState?.appReady === true
    && appReadyState?.presenting === true
    && typeof appReadyState?.drawCalls === 'number'
    && Number.isFinite(appReadyState.drawCalls)
    && appReadyState.drawCalls > 0,
  );
  if (!presentedOk) {
    errors.push(`invalid appReadyState=${JSON.stringify(appReadyState ?? null)}`);
  }

  return {
    ok: errors.length === 0,
    causalOrderOk,
    presentedOk,
    fenceToAppReadyMs,
    errors,
  };
}

export function evaluateColdBootGate({
  shellReadySamples,
  expectedRounds,
  shellReadyMs,
  firstFrameFenceMs,
  appReadyMs,
  appReadyState,
  maxFenceToAppReadyGapMs = null,
} = {}) {
  const sampleErrors = [];
  const validSamples = Array.isArray(shellReadySamples)
    && shellReadySamples.length === expectedRounds
    && shellReadySamples.every((v) => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (!validSamples) {
    sampleErrors.push(`invalid shellReadySamples (expected ${String(expectedRounds)} positive samples)`);
  }
  const effectiveShellMs = shellReadyMs !== undefined
    ? shellReadyMs
    : (Array.isArray(shellReadySamples) && shellReadySamples.length > 0
      ? shellReadySamples[shellReadySamples.length - 1]
      : null);
  const milestoneResult = validateWorkbenchBootMilestones({
    shellReadyMs: effectiveShellMs,
    firstFrameFenceMs,
    appReadyMs,
    appReadyState,
    maxFenceToAppReadyGapMs,
  });
  const errors = [...sampleErrors, ...milestoneResult.errors];
  return {
    ...milestoneResult,
    ok: errors.length === 0,
    errors,
  };
}

export function evaluateWarmReloadGate({
  shellReadyMs,
  firstFrameFenceMs,
  appReadyMs,
  appReadyState,
  shellBudgetMs,
  appBudgetMs,
  maxFenceToAppReadyGapMs = null,
} = {}) {
  return validateWorkbenchBootMilestones({
    shellReadyMs,
    firstFrameFenceMs,
    appReadyMs,
    appReadyState,
    shellBudgetMs,
    appBudgetMs,
    maxFenceToAppReadyGapMs,
  });
}

async function sampleLongTaskTimeline(cdp, settleMs = 60) {
  if (settleMs > 0) {
    await sleep(settleMs);
  }
  return cdp.evaluate(`(() => {
    const snap = window.__FS01_R4_PROBE__.snapshot();
    const tasks = Array.isArray(snap.longTasks) ? snap.longTasks : [];
    return {
      supported: snap.longTaskObserverSupported === true,
      error: snap.longTaskObserverError ?? null,
      count: tasks.length,
      tasks,
    };
  })()`);
}

function scaleLongTaskBudget(budget, scale = 1) {
  if (scale === 1) return budget;
  return {
    maxCount: budget.maxCount,
    maxSingleMs: budget.maxSingleMs > 0 ? Math.round(budget.maxSingleMs * scale) : 0,
    maxTotalMs: budget.maxTotalMs > 0 ? Math.round(budget.maxTotalMs * scale) : 0,
  };
}

function summarizeLongTaskSegment(allTasks, startIdx, endIdx, budget, durationScale = 1) {
  const effectiveBudget = scaleLongTaskBudget(budget, durationScale);
  const tasks = allTasks.slice(startIdx, endIdx);
  const maxDurationMs = Number(
    tasks.reduce((max, item) => Math.max(max, Number(item?.duration) || 0), 0).toFixed(2),
  );
  const totalDurationMs = Number(
    tasks.reduce((sum, item) => sum + (Number(item?.duration) || 0), 0).toFixed(2),
  );
  const monotonic = endIdx >= startIdx;
  const ok = monotonic
    && tasks.length <= effectiveBudget.maxCount
    && maxDurationMs <= effectiveBudget.maxSingleMs
    && totalDurationMs <= effectiveBudget.maxTotalMs;
  return {
    ok,
    startIdx,
    endIdx,
    count: tasks.length,
    maxDurationMs,
    totalDurationMs,
    budget: effectiveBudget,
    tasks,
  };
}

async function navigateAndWait(cdp, url, waitForAppReady = false, { clearCache = true, quiesceGpu = false, timeoutMs = 60000 } = {}) {
  const preBlankDrain = quiesceGpu ? await quiesceGpuQueue(cdp, { settleFrames: 1 }) : null;
  if (clearCache) {
    await cdp.send('Network.clearBrowserCache');
  }
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(120);
  const postBlankDrain = quiesceGpu ? await quiesceGpuQueue(cdp, { settleFrames: 1 }) : null;
  const gpuDrain = quiesceGpu
    ? {
        drainedMs: Number(((preBlankDrain?.drainedMs ?? 0) + (postBlankDrain?.drainedMs ?? 0)).toFixed(2)),
        preBlankMs: preBlankDrain?.drainedMs ?? 0,
        postBlankMs: postBlankDrain?.drainedMs ?? 0,
        captured: Boolean(preBlankDrain?.captured && postBlankDrain?.captured),
      }
    : null;
  await cdp.send('Page.navigate', { url });
  const boot = await waitForBootMilestones(cdp, { waitForAppReady, timeoutMs, pollMs: 30 });
  const appReadyState = waitForAppReady
    ? await cdp.evaluate(`(() => {
        const bootSnap = window.__FS01_BOOT__ || null;
        const ws = window.__FS01_WORKSTATION__ || null;
        const store = ws?.store || null;
        const hostBoot = typeof ws?.getBootMilestones === 'function' ? ws.getBootMilestones() : null;
        const fenceMarks = typeof performance !== 'undefined' && typeof performance.getEntriesByName === 'function'
          ? performance.getEntriesByName('fs01-first-frame-fence')
          : [];
        const markFenceMs = fenceMarks.length > 0 && typeof fenceMarks[0]?.startTime === 'number'
          ? fenceMarks[0].startTime
          : null;
        const rawFenceMs = typeof bootSnap?.firstFrameFenceMs === 'number'
          ? bootSnap.firstFrameFenceMs
          : (typeof hostBoot?.firstFrameFenceMs === 'number' ? hostBoot.firstFrameFenceMs : markFenceMs);
        const stats = typeof ws?.getRendererStats === 'function' ? ws.getRendererStats() : null;
        return {
          firstFrameFenceMs: typeof rawFenceMs === 'number' && Number.isFinite(rawFenceMs) ? rawFenceMs : null,
          appReady: Boolean(store?.appReady?.()),
          presenting: Boolean(store?.viewport?.presenting?.()),
          presentationState: store?.viewport?.presentationState?.() ?? null,
          drawCalls: typeof stats?.drawCalls === 'number' && Number.isFinite(stats.drawCalls) ? stats.drawCalls : null,
        };
      })()`).catch(() => null)
    : null;
  return {
    ...boot,
    ...(gpuDrain ? { gpuDrain } : {}),
    ...(appReadyState ? { firstFrameFenceMs: appReadyState.firstFrameFenceMs, appReadyState } : {}),
  };
}

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);
  assert(existsSync(join(DIST_DIR, 'assets/manifest.v1.json')), 'R2 manifest missing in apps/web/dist/assets');

  const chromePath = browserGate('verify-r4-workbench');
  const watchdog = createWatchdog({ label: 'verify-r4-workbench' });
  const isCi = process.env.CI === 'true' || process.env.CI === '1';
  const ciCpuScale = isCi ? 1.8 : 1;
  const metadata = collectHostMetadata({ root: ROOT, width: 1440, height: 900, dpr: 1 });
  metadata.ciCpuScale = ciCpuScale;
  const { cliVersion } = getChromeCliVersion(chromePath);

  let server = null;
  let cdp = null;
  let report = null;
  const serverState = { cacheEnabled: false };
  try {
    server = await startStaticServer(DIST_DIR, {
      cacheFiles: true,
      cacheControl: (pathname) => (
        serverState.cacheEnabled
          ? (pathname.startsWith('/assets/') ? 'public, max-age=3600, immutable' : 'public, max-age=60')
          : 'no-store'
      ),
    });
    server.state = serverState;
    cdp = await launchCdpSession({
      chromePath,
      profilePrefix: 'fs-r4-workbench-',
      width: 1440,
      height: 900,
      gpuMode: 'webgpu-auto',
      disableCache: true,
      autoAttachWorkers: true,
      initScript: [
        buildCanvas2dUploadProbeScript({
          globalName: '__FS01_R4_PROBE__',
          trackLongTasks: true,
        }),
        buildBusinessWorkerProbeScript(),
      ],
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
      coldBoot: null,
      warmReload: null,
      rendererTelemetry: null,
      interactiveLongTasks: null,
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

    await navigateAndWait(cdp, server.origin + '/', false, { clearCache: true });

    const COLD_ROUNDS = 5;
    const shellReadySamples = [];
    let coldShellReadyMs = null;
    let appReadyMs = null;
    let coldFirstFrameFenceMs = null;
    let coldAppReadyState = null;
    let deferredNoHwGpu = false;
    let activeBackend = null;
    let transportMode = null;
    let gpuAdapterInfo = null;

    for (let i = 0; i < COLD_ROUNDS; i += 1) {
      const waitApp = i === COLD_ROUNDS - 1;
      const boot = await navigateAndWait(cdp, server.origin + '/', waitApp, { clearCache: true });
      shellReadySamples.push(boot.shellReadyMs);
      if (waitApp) {
        coldShellReadyMs = boot.shellReadyMs;
        appReadyMs = boot.appReadyMs;
        coldFirstFrameFenceMs = boot.firstFrameFenceMs ?? null;
        coldAppReadyState = boot.appReadyState ?? null;
        deferredNoHwGpu = Boolean(boot.deferredNoHwGpu);
        activeBackend = boot.backend;
        transportMode = boot.transport;
        gpuAdapterInfo = boot.gpuAdapterInfo ?? null;
      }
    }

    const gpuDiag = await probeGpuDiagnostics(cdp, { includeWebGpu: true });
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
    const coldBootGate = evaluateColdBootGate({
      shellReadySamples,
      expectedRounds: COLD_ROUNDS,
      shellReadyMs: coldShellReadyMs,
      firstFrameFenceMs: coldFirstFrameFenceMs,
      appReadyMs,
      appReadyState: coldAppReadyState,
    });
    report.coldBoot = {
      rounds: COLD_ROUNDS,
      samplesMs: shellReadySamples.map((v) => Number(v.toFixed(2))),
      shellReadyMedianMs: Number(shellMedian.toFixed(2)),
      shellReadyP95Ms: Number(shellP95.toFixed(2)),
      firstFrameFenceMs: coldFirstFrameFenceMs !== null ? Number(coldFirstFrameFenceMs.toFixed(2)) : null,
      appReadyMs: appReadyMs !== null ? Number(appReadyMs.toFixed(2)) : null,
      fenceToAppReadyMs: coldBootGate.fenceToAppReadyMs,
      causalOrderOk: coldBootGate.causalOrderOk,
      presentingAtAppReady: coldAppReadyState?.presenting === true,
      presentationStateAtAppReady: coldAppReadyState?.presentationState ?? null,
      drawCallsAtAppReady: coldAppReadyState?.drawCalls ?? null,
      telemetryReportOnly: true,
      deferredNoHwGpu,
      backend: activeBackend,
      transport: transportMode,
    };
    console.log(
      `[telemetry] boot cold-load: shell median=${report.coldBoot.shellReadyMedianMs}ms, p95=${report.coldBoot.shellReadyP95Ms}ms, fence=${report.coldBoot.firstFrameFenceMs}ms, app=${report.coldBoot.appReadyMs}ms, causal=${report.coldBoot.causalOrderOk}, presenting=${report.coldBoot.presentingAtAppReady}, drawCalls=${report.coldBoot.drawCallsAtAppReady} (backend=${activeBackend}, transport=${transportMode}, deferredNoHwGpu=${deferredNoHwGpu})`,
    );
    recordCheck(
      'boot/fs01-shell-and-app-ready-observed',
      coldBootGate.ok && Number.isFinite(shellP95),
      report.coldBoot,
    );

    server.state.cacheEnabled = true;
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false });
    const warmBoot = await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false, quiesceGpu: true });
    const warmShellBudgetMs = 1500;
    const warmAppBudgetMs = warmBoot.deferredNoHwGpu
      ? Math.round(7500 * ciCpuScale)
      : WARM_RELOAD_HW_GPU_APP_BUDGET_MS;
    const warmFenceMs = warmBoot.firstFrameFenceMs ?? null;
    const warmReloadGate = evaluateWarmReloadGate({
      shellReadyMs: warmBoot.shellReadyMs,
      firstFrameFenceMs: warmFenceMs,
      appReadyMs: warmBoot.appReadyMs,
      appReadyState: warmBoot.appReadyState,
      shellBudgetMs: warmShellBudgetMs,
      appBudgetMs: warmAppBudgetMs,
    });
    report.warmReload = {
      shellReadyMs: Number(warmBoot.shellReadyMs.toFixed(2)),
      firstFrameFenceMs: warmFenceMs !== null ? Number(warmFenceMs.toFixed(2)) : null,
      appReadyMs: Number(warmBoot.appReadyMs.toFixed(2)),
      fenceToAppReadyMs: warmReloadGate.fenceToAppReadyMs,
      causalOrderOk: warmReloadGate.causalOrderOk,
      presentingAtAppReady: warmBoot.appReadyState?.presenting === true,
      drawCallsAtAppReady: warmBoot.appReadyState?.drawCalls ?? null,
      warmupGpuDrainMs: warmBoot.gpuDrain?.drainedMs ?? 0,
      warmupGpuPreBlankMs: warmBoot.gpuDrain?.preBlankMs ?? 0,
      warmupGpuPostBlankMs: warmBoot.gpuDrain?.postBlankMs ?? 0,
      shellBudgetMs: warmShellBudgetMs,
      appBudgetMs: warmAppBudgetMs,
      telemetryReportOnly: false,
      deferredNoHwGpu: Boolean(warmBoot.deferredNoHwGpu),
      backend: warmBoot.backend,
    };
    recordCheck(
      'boot/fs01-warm-reload-observed',
      Number.isFinite(warmBoot.shellReadyMs)
        && warmBoot.shellReadyMs > 0
        && warmBoot.shellReadyMs < warmShellBudgetMs
        && Number.isFinite(warmBoot.appReadyMs)
        && warmBoot.appReadyMs > 0
        && warmBoot.appReadyMs < warmAppBudgetMs
        && warmReloadGate.ok,
      report.warmReload,
    );
    console.log(
      `[telemetry] boot warm-reload: shell=${report.warmReload.shellReadyMs}ms (<${warmShellBudgetMs}ms), fence=${report.warmReload.firstFrameFenceMs}ms, app=${report.warmReload.appReadyMs}ms (<${warmAppBudgetMs}ms), presenting=${report.warmReload.presentingAtAppReady}, drawCalls=${report.warmReload.drawCallsAtAppReady}, warmupGpuDrain=${report.warmReload.warmupGpuDrainMs}ms (pre=${report.warmReload.warmupGpuPreBlankMs}ms, post=${report.warmReload.warmupGpuPostBlankMs}ms)`,
    );
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    server.state.cacheEnabled = false;

    const runtimeInit = await cdp.evaluate(`(() => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
      return {
        crossOriginIsolated: window.crossOriginIsolated === true,
        transport: store.transportMode(),
        backend: store.viewport.activeBackend(),
        probe: window.__FS01_R4_PROBE__.snapshot(),
        workers: window.__FS01_WORKER_PROBE__?.snapshot?.() ?? null,
        rendererStats: ws.getRendererStats(),
        pickingStats: ws.getPickingStats(),
      };
    })()`);
    const mainSceneDrawCalls = runtimeInit.rendererStats?.mainSceneDrawCalls ?? null;
    const shadowDrawCalls = runtimeInit.rendererStats?.shadowDrawCalls ?? null;
    const postProcessingPasses = runtimeInit.rendererStats?.postProcessingPasses ?? null;
    const totalDrawCalls = runtimeInit.rendererStats?.drawCalls ?? null;
    const triangles = runtimeInit.rendererStats?.triangles ?? null;
    const cpuFrameMs = runtimeInit.rendererStats?.cpuFrameMs ?? null;
    const pickingObbCount = runtimeInit.pickingStats?.obbCount ?? null;
    report.rendererTelemetry = {
      backend: runtimeInit.backend,
      mainSceneDrawCalls,
      shadowDrawCalls,
      postProcessingPasses,
      drawCalls: totalDrawCalls,
      drawCallBreakdown: runtimeInit.rendererStats?.drawCallBreakdown ?? null,
      triangles,
      cpuFrameMs,
      gpuFrameMs: runtimeInit.rendererStats?.gpuFrameMs ?? null,
      pickingObbCount,
    };
    console.log(
      `[telemetry] rig renderer: backend=${runtimeInit.backend}, mainSceneDrawCalls=${mainSceneDrawCalls} (<=28), totalDrawCalls=${totalDrawCalls} (shadow=${shadowDrawCalls}, postPasses=${postProcessingPasses}), triangles=${triangles}, cpuFrameMs=${typeof cpuFrameMs === 'number' ? cpuFrameMs.toFixed(2) : null}, pickingOBBs=${pickingObbCount}`,
    );
    recordCheck(
      'renderer/main-scene-draw-calls-budget-and-stats',
      typeof mainSceneDrawCalls === 'number'
        && mainSceneDrawCalls > 0
        && mainSceneDrawCalls <= 28
        && typeof totalDrawCalls === 'number'
        && totalDrawCalls >= mainSceneDrawCalls
        && typeof triangles === 'number'
        && triangles > 0
        && typeof cpuFrameMs === 'number'
        && Number.isFinite(cpuFrameMs)
        && cpuFrameMs >= 0
        && pickingObbCount === 17,
      report.rendererTelemetry,
    );
    recordCheck(
      'runtime/direct-wasm-no-coop-zero-business-workers-and-zero-3d-canvas2d',
      runtimeInit.crossOriginIsolated === false
        && runtimeInit.transport === 'direct-wasm'
        && runtimeInit.workers?.businessCreated === 0
        && runtimeInit.workers?.unattributedBlobCreated === 0
        && runtimeInit.workers?.poolWithinLimit === true
        && runtimeInit.probe.canvas2dTextureUploads === 0
        && runtimeInit.probe.nonExemptCanvas2dContexts === 0
        && runtimeInit.probe.offscreen2dContexts === 0
        && runtimeInit.probe.canvas2dImageBitmaps === 0,
      runtimeInit,
    );

    const longTaskAfterBoot = await sampleLongTaskTimeline(cdp, 60);
    const layoutAndHygiene = await cdp.evaluate(`(() => {
      const topBarEl = document.getElementById('topInstrumentBar');
      const topBar = topBarEl?.getBoundingClientRect();
      const topBarOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
      const removedLegacyPresent = [
        'btnInjectPlay',
        'btnSolveEpisode',
        'btnAutoSolve',
        'btnPlayPause',
        'btnPlaybackRate',
        'btnCamProjection',
      ].filter((id) => Boolean(document.getElementById(id)));
      const rig = document.getElementById('rigStagePane')?.getBoundingClientRect();
      const ttb = document.getElementById('timelineTransportBar')?.getBoundingClientRect();
      const readoutEl = document.getElementById('transportTimeReadout');
      const readoutCs = readoutEl ? getComputedStyle(readoutEl) : null;
      const readoutRect = readoutEl?.getBoundingClientRect();
      const bench = document.getElementById('bottomLeftBench')?.getBoundingClientRect();
      const osc = document.getElementById('rightOscilloscopeColumn')?.getBoundingClientRect();
      const bodyBg = getComputedStyle(document.body).backgroundColor;
      const banned = document.querySelectorAll('.scene-wash, .grain, feTurbulence, #mobileScrim').length;
      const badBlur = [];
      for (const el of document.querySelectorAll('*')) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') {
            badBlur.push({ tag: el.tagName, id: el.id, pseudo, bf });
          }
        }
      }
      return {
        bodyBg,
        topBarH: topBar?.height ?? 0,
        topBarOverflow,
        removedLegacyPresent,
        hasPlayPauseCapsule: Boolean(document.getElementById('playPauseCapsule')),
        hasCamProjCapsule: Boolean(document.getElementById('camProjectionCapsule')),
        hasMacroBtn: Boolean(document.getElementById('btnMacroCamMenu')),
        rigRect: rig ? { w: rig.width, h: rig.height, bottom: rig.bottom, right: rig.right } : null,
        ttbRect: ttb ? { w: ttb.width, h: ttb.height, top: ttb.top, bottom: ttb.bottom } : null,
        readoutVisible: Boolean(
          readoutEl && readoutCs && readoutCs.display !== 'none' && readoutRect && readoutRect.width > 80,
        ),
        benchRect: bench ? { w: bench.width, h: bench.height, top: bench.top } : null,
        oscRect: osc ? { w: osc.width, h: osc.height, left: osc.left } : null,
        banned,
        badBlur,
      };
    })()`);
    recordCheck(
      'ui/v0110-3zone-desktop-layout-fixed-capsules-and-zero-backdrop-blur',
      layoutAndHygiene.bodyBg === 'rgb(17, 18, 20)'
        && layoutAndHygiene.topBarH >= 40
        && !layoutAndHygiene.topBarOverflow
        && layoutAndHygiene.removedLegacyPresent.length === 0
        && layoutAndHygiene.hasPlayPauseCapsule
        && layoutAndHygiene.hasCamProjCapsule
        && layoutAndHygiene.hasMacroBtn
        && layoutAndHygiene.rigRect.w > 400
        && layoutAndHygiene.ttbRect.h >= 40
        && layoutAndHygiene.readoutVisible
        && layoutAndHygiene.benchRect.w > 400
        && layoutAndHygiene.oscRect.w > 400
        && layoutAndHygiene.oscRect.h > 600
        && layoutAndHygiene.banned === 0
        && layoutAndHygiene.badBlur.length === 0,
      layoutAndHygiene,
    );

    const rigCheck = await cdp.evaluate(`(async () => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;

      store.camera.driveToAnchor('threeQuarter', { immediate: true });
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const vp = document.getElementById('viewport');
      const canvas = vp?.querySelector('canvas');
      const canvasRect = canvas?.getBoundingClientRect();
      const rect = vp?.getBoundingClientRect();
      const fb = ws.getLatestFrameBuffers();

      let pickOffsetVerified = false;
      let pickCameraUnmoved = false;
      let showLabelsHudVerified = false;
      let pickDiag = null;
      if (vp && canvasRect && canvasRect.width > 300 && canvasRect.height > 200 && fb && fb.core.length === 144) {
        const vehicle = store.setupTabs.vehicle();
        const wb = 3.4;
        const tf = 1.6;
        const wheelR = Number.isFinite(vehicle.wheelRadius) ? vehicle.wheelRadius : 0.355;

        const CORE_BODY_POS_OFFSET = 5;
        const CORE_BODY_QUAT_OFFSET = 8;
        const bodyY = Number.isFinite(fb.core[CORE_BODY_POS_OFFSET + 1]) ? fb.core[CORE_BODY_POS_OFFSET + 1] : 0;
        let qw = Number.isFinite(fb.core[CORE_BODY_QUAT_OFFSET]) ? fb.core[CORE_BODY_QUAT_OFFSET] : 1;
        let qx = Number.isFinite(fb.core[CORE_BODY_QUAT_OFFSET + 1]) ? fb.core[CORE_BODY_QUAT_OFFSET + 1] : 0;
        let qy = Number.isFinite(fb.core[CORE_BODY_QUAT_OFFSET + 2]) ? fb.core[CORE_BODY_QUAT_OFFSET + 2] : 0;
        let qz = Number.isFinite(fb.core[CORE_BODY_QUAT_OFFSET + 3]) ? fb.core[CORE_BODY_QUAT_OFFSET + 3] : 0;
        const qNorm = Math.hypot(qw, qx, qy, qz);
        if (qNorm > 1e-9) {
          qw /= qNorm; qx /= qNorm; qy /= qNorm; qz /= qNorm;
        } else {
          qw = 1; qx = 0; qy = 0; qz = 0;
        }
        const yaw = Math.atan2(2 * (qw * qy - qz * qx), 1 - 2 * (qy * qy + qz * qz));
        const cyh = Math.cos(-yaw * 0.5);
        const syh = Math.sin(-yaw * 0.5);
        const cw = cyh * qw - syh * qy;
        const cxq = cyh * qx + syh * qz;
        const cyq = cyh * qy + syh * qw;
        const czq = cyh * qz - syh * qx;

        const lx = wb * 0.5;
        const ly = wheelR;
        const lz = -tf * 0.5;
        const tx = 2 * (cyq * lz - czq * ly);
        const ty = 2 * (czq * lx - cxq * lz);
        const tz = 2 * (cxq * ly - cyq * lx);
        const wx = lx + cw * tx + (cyq * tz - czq * ty);
        const wy = bodyY + ly + cw * ty + (czq * tx - cxq * tz);
        const wz = lz + cw * tz + (cxq * ty - cyq * tx);

        const w = canvasRect.width;
        const h = canvasRect.height;
        const aspect = Math.max(0.2, w / Math.max(1, h));
        const fovRad = (36 * Math.PI) / 180;
        const effZoom = Math.max(5.79, 6.2 / aspect);
        const dist = effZoom / (2 * Math.tan(fovRad / 2));
        const sinPhi = Math.sin(1.22);
        const camX = dist * sinPhi * Math.cos(0.62);
        const camY = 0.55 + dist * Math.cos(1.22);
        const camZ = dist * sinPhi * Math.sin(0.62);

        let fx = -camX;
        let fy = 0.55 - camY;
        let fz = -camZ;
        const fl = Math.hypot(fx, fy, fz) || 1;
        fx /= fl; fy /= fl; fz /= fl;
        let rx = -fz;
        let rz = fx;
        const rl = Math.hypot(rx, rz) || 1;
        rx /= rl; rz /= rl;
        const ux = -rz * fy;
        const uy = rz * fx - rx * fz;
        const uz = rx * fy;

        const dx = wx - camX;
        const dy = wy - camY;
        const dz = wz - camZ;
        const vx = dx * rx + dz * rz;
        const vy = dx * ux + dy * uy + dz * uz;
        const vz = dx * fx + dy * fy + dz * fz;
        const focal = 1 / Math.tan(fovRad / 2);
        const ndcX = (vx * (focal / aspect)) / vz;
        const ndcY = (vy * focal) / vz;
        const localX = (ndcX * 0.5 + 0.5) * w;
        const localY = (-ndcY * 0.5 + 0.5) * h;
        const winX = canvasRect.left + localX;
        const winY = canvasRect.top + localY;

        const initialShowLabels = store.overlays.overlays().showLabels;
        store.overlays.setOverlay('showLabels', false);
        await new Promise((r) => setTimeout(r, 20));

        vp.dispatchEvent(new PointerEvent('pointermove', {
          clientX: winX,
          clientY: winY,
          buttons: 0,
          bubbles: true,
          cancelable: true,
        }));
        await new Promise((r) => setTimeout(r, 20));
        const hoveredLocal = store.viewport.hoveredSubsystem();
        const hudEl = document.getElementById('rigPickHud');
        const hudHiddenWhenLabelsOff = Boolean(
          hudEl && !hudEl.classList.contains('active') && !(hudEl.textContent ?? '').includes('制动'),
        );

        store.overlays.setOverlay('showLabels', true);
        await new Promise((r) => setTimeout(r, 20));
        const hudShownWhenLabelsOn = Boolean(
          hudEl && hudEl.classList.contains('active') && (hudEl.textContent ?? '').includes('制动'),
        );
        store.overlays.setOverlay('showLabels', false);
        await new Promise((r) => setTimeout(r, 20));
        const hudHiddenAgain = Boolean(
          hudEl && !hudEl.classList.contains('active') && !(hudEl.textContent ?? '').includes('制动'),
        );
        showLabelsHudVerified = hudHiddenWhenLabelsOff && hudShownWhenLabelsOn && hudHiddenAgain;

        const poseBeforePick = JSON.stringify(store.camera.poseSnapshot().goal);
        vp.dispatchEvent(new PointerEvent('pointerdown', {
          clientX: winX,
          clientY: winY,
          button: 0,
          buttons: 1,
          bubbles: true,
          cancelable: true,
        }));
        vp.dispatchEvent(new PointerEvent('pointerup', {
          clientX: winX,
          clientY: winY,
          button: 0,
          buttons: 0,
          bubbles: true,
          cancelable: true,
        }));
        await new Promise((r) => setTimeout(r, 40));
        const clickedTab = store.setupTabs.activeTab();
        const clickedTabOpen = store.setupTabs.openTabs().includes('brakesAndTires');
        const poseAfterPick = JSON.stringify(store.camera.poseSnapshot().goal);
        pickCameraUnmoved = poseBeforePick === poseAfterPick;

        pickOffsetVerified = canvasRect.top >= 40
          && hoveredLocal === 'brakesAndTires'
          && clickedTab === 'brakesAndTires'
          && clickedTabOpen;

        pickDiag = {
          canvasTop: canvasRect.top,
          localX: Number(localX.toFixed(1)),
          localY: Number(localY.toFixed(1)),
          hoveredLocal,
          clickedTab,
          clickedTabOpen,
          pickCameraUnmoved,
          hudHiddenWhenLabelsOff,
          hudShownWhenLabelsOn,
          hudHiddenAgain,
        };

        store.viewport.clearHover();
        store.overlays.setOverlay('showLabels', initialShowLabels);
        if (clickedTabOpen) {
          store.setupTabs.closeTab('brakesAndTires');
        }
        await new Promise((r) => setTimeout(r, 20));
      }

      document.getElementById('btnSummaryPop')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const summaryOpen = Boolean(document.getElementById('summaryPopover'));
      const massText = document.getElementById('summaryTotalMass')?.textContent ?? '';
      const freqText = document.getElementById('summaryModalFreq')?.textContent ?? '';

      document.getElementById('btnLayersPop')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const layersOpen = Boolean(document.getElementById('layersPopover'));
      const summaryAutoClosed = !document.getElementById('summaryPopover');
      const opaqueBtn = document.querySelector('#layerCheckList [data-layer="opaqueBody"]');
      const linkageBtn = document.querySelector('#layerCheckList [data-layer="linkageLayer"]');
      const opaqueInitial = opaqueBtn?.getAttribute('aria-pressed');
      const beforePressed = linkageBtn?.getAttribute('aria-pressed');
      const poseBeforeOverlay = JSON.stringify(store.camera.poseSnapshot().goal);
      linkageBtn?.click();
      await new Promise((r) => setTimeout(r, 40));
      const afterPressed = linkageBtn?.getAttribute('aria-pressed');
      const opaqueAfterLinkage = opaqueBtn?.getAttribute('aria-pressed');
      opaqueBtn?.click();
      await new Promise((r) => setTimeout(r, 40));
      const opaqueAfterToggle = opaqueBtn?.getAttribute('aria-pressed');
      const linkageAfterOpaque = linkageBtn?.getAttribute('aria-pressed');
      opaqueBtn?.click();
      await new Promise((r) => setTimeout(r, 40));
      const overlayCameraIsolated = JSON.stringify(store.camera.poseSnapshot().goal) === poseBeforeOverlay;
      document.getElementById('btnLayersPop')?.click();

      const standardBtns = document.querySelectorAll('.rig-cam-bar .rig-cam-group [data-cam]').length;
      const bottomBtn = document.querySelector('.rig-cam-bar [data-cam="bottom"]');
      bottomBtn?.click();
      await new Promise((r) => setTimeout(r, 40));
      const bottomStateImmediate = store.camera.getAnchorState('bottom');
      const bottomProjOrtho = store.camera.projection() === 'orthographic';

      store.camera.driveToAnchor('bottom', { immediate: true });
      await new Promise((r) => requestAnimationFrame(r));
      const bottomAlignedImmediate = store.camera.getAnchorState('bottom') === 'aligned';
      const orthoBtnActive = document.getElementById('btnCamOrthographic')?.getAttribute('data-active') === 'true';

      document.getElementById('btnMacroCamMenu')?.click();
      await new Promise((r) => setTimeout(r, 30));
      const macroItemCount = document.querySelectorAll('#macroCamPopover [data-cam]').length;
      document.querySelector('#macroCamPopover [data-cam="macroUnderfloorDiffuser"]')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const macroStateAfterClick = store.camera.getAnchorState('macroUnderfloorDiffuser');

      store.camera.driveToAnchor('threeQuarter', { immediate: true });
      await new Promise((r) => requestAnimationFrame(r));
      const perspBtnActive = document.getElementById('btnCamPerspective')?.getAttribute('data-active') === 'true';

      const stampRect = document.querySelector('.rig-bl-stamp')?.getBoundingClientRect();
      const camBarRect = document.querySelector('.rig-cam-bar')?.getBoundingClientRect();
      const camBarNoOverlap = Boolean(
        stampRect && camBarRect && (stampRect.right + 4 <= camBarRect.left || camBarRect.bottom <= stampRect.top),
      );

      if (rect) {
        store.viewport.hoverAt(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
      }
      const pickStats = ws.getPickingStats();
      store.viewport.clearHover();

      return {
        ok: summaryOpen
          && massText.includes('kg')
          && freqText.includes('Hz')
          && layersOpen
          && summaryAutoClosed
          && opaqueInitial === 'true'
          && beforePressed !== afterPressed
          && opaqueAfterLinkage === 'true'
          && opaqueAfterToggle === 'false'
          && linkageAfterOpaque === afterPressed
          && overlayCameraIsolated
          && standardBtns === 6
          && Boolean(bottomBtn)
          && (bottomStateImmediate === 'transitioning' || bottomStateImmediate === 'aligned')
          && bottomProjOrtho
          && bottomAlignedImmediate
          && orthoBtnActive
          && macroItemCount === 8
          && (macroStateAfterClick === 'transitioning' || macroStateAfterClick === 'aligned')
          && perspBtnActive
          && camBarNoOverlap
          && Boolean(canvas && canvasRect && canvasRect.width > 300 && canvasRect.height > 200)
          && pickOffsetVerified
          && pickCameraUnmoved
          && showLabelsHudVerified
          && pickStats.obbCount === 17
          && Boolean(fb && fb.core.length === 144 && fb.extension.length === 30),
        summaryOpen,
        massText,
        freqText,
        layersOpen,
        summaryAutoClosed,
        overlayCameraIsolated,
        standardBtns,
        bottomStateImmediate,
        bottomProjOrtho,
        bottomAlignedImmediate,
        orthoBtnActive,
        macroItemCount,
        macroStateAfterClick,
        perspBtnActive,
        camBarNoOverlap,
        pickOffsetVerified,
        pickCameraUnmoved,
        showLabelsHudVerified,
        pickDiag,
        pickStats,
      };
    })()`);
    recordCheck('e2e/rig-popovers-overlays-6plus8-camera-anchors-and-17obb-picking', rigCheck.ok, rigCheck);
    const longTaskAfterRig = await sampleLongTaskTimeline(cdp, 50);

    const benchAndFeasCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const waitSolved = async (label = 'bench') => {
        const dl = Date.now() + 20000;
        while (Date.now() < dl && store.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (store.physics.status() === 'solving') {
          throw new Error('waitSolved timed out after 20000ms (' + label + ')');
        }
      };

      document.getElementById('btnAddTab')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const menuCount = document.querySelectorAll('#addTabMenu .add-menu-item').length;
      document.querySelector('#addTabMenu [data-add-subsystem="frontTorsion"]')?.click();
      await new Promise((r) => setTimeout(r, 60));

      const hasSketchSvg = Boolean(document.querySelector('[data-sketch-placeholder="frontTorsion"]'));
      const plateCard = document.getElementById('sketchPlateCard');
      const plateBg = plateCard ? getComputedStyle(plateCard).backgroundColor : '';
      const hasFeasBand = Boolean(document.querySelector('#scrubber-torsionRateF [data-feasibility-band]'));

      const origTorsionF = store.setupTabs.setup().torsionRateF;
      const numInput = document.getElementById('scrubber-torsionRateF-input');
      if (numInput) {
        numInput.focus();
        numInput.value = '1850';
        numInput.dispatchEvent(new Event('input', { bubbles: true }));
        numInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      }
      await waitSolved();
      const afterDirectInput = store.setupTabs.setup().torsionRateF;
      await new Promise((r) => setTimeout(r, 25));

      const track = document.querySelector('#scrubber-torsionRateF [data-scrubber-track]');
      let valueDuringDrag = null;
      let valueAfterPointerUp = null;
      if (track) {
        const r = track.getBoundingClientRect();
        const midX = r.left + r.width * 0.68;
        const y = r.top + r.height * 0.5;
        track.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 21, button: 0, buttons: 1, clientX: r.left + r.width * 0.35, clientY: y }));
        track.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 21, button: 0, buttons: 1, clientX: midX, clientY: y }));
        valueDuringDrag = store.setupTabs.setup().torsionRateF;
        track.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 21, button: 0, buttons: 0, clientX: midX, clientY: y }));
        await waitSolved();
        valueAfterPointerUp = store.setupTabs.setup().torsionRateF;
      }
      await new Promise((r) => setTimeout(r, 25));

      store.setupTabs.closeTab('frontTorsion');
      await waitSolved();
      const resetTorsionF = store.setupTabs.setup().torsionRateF;
      await new Promise((r) => setTimeout(r, 60));
      const longTaskAfterScrubber0Kph = window.__FS01_R4_PROBE__.snapshot().longTasks.length;

      store.excitationTabs.updateBoundary({ speedKph: 260, targetLatG: 6.8, speedHold: true });
      await new Promise((r) => setTimeout(r, 80));
      const infeasibleSuspended = store.physics.suspended() === true
        && Boolean(document.getElementById('rigSuspendedOverlay'))
        && Boolean(document.getElementById('oscSuspendedOverlay'))
        && Boolean(document.getElementById('benchInfeasibleBanner'))
        && store.playback.mode() === 'paused';

      store.excitationTabs.updateBoundary({ speedKph: 0, targetLatG: 0, speedHold: false });
      await waitSolved();
      const infeasibleRecovered = store.physics.suspended() === false
        && !document.getElementById('rigSuspendedOverlay')
        && !document.getElementById('oscSuspendedOverlay');

      document.getElementById('modeExcitationBtn')?.click();
      await new Promise((r) => setTimeout(r, 50));
      const condBar = Boolean(document.getElementById('condSpeedInput'));
      store.excitationTabs.openDimension('road');
      await new Promise((r) => setTimeout(r, 50));
      const curveSvg = Boolean(document.getElementById('fanCurveSvg'));
      store.excitationTabs.updateBoundary({ speedKph: 180, speedHold: true });
      await waitSolved();
      const preview = store.excitationTabs.preview();
      document.getElementById('modeTuningBtn')?.click();
      await new Promise((r) => setTimeout(r, 40));

      return {
        ok: menuCount === 11
          && hasSketchSvg
          && plateBg === 'rgb(250, 248, 242)'
          && hasFeasBand
          && afterDirectInput === 1850
          && valueDuringDrag === 1850
          && valueAfterPointerUp !== null
          && valueAfterPointerUp !== 1850
          && resetTorsionF === origTorsionF
          && infeasibleSuspended
          && infeasibleRecovered
          && condBar
          && curveSvg
          && Boolean(preview && preview.activeDurationS > 0),
        menuCount,
        hasSketchSvg,
        plateBg,
        hasFeasBand,
        origTorsionF,
        afterDirectInput,
        valueDuringDrag,
        valueAfterPointerUp,
        resetTorsionF,
        infeasibleSuspended,
        infeasibleRecovered,
        condBar,
        curveSvg,
        activeDurationS: preview?.activeDurationS ?? null,
        longTaskAfterScrubber0Kph,
      };
    })()`);
    recordCheck('e2e/dual-channel-scrubber-feasibility-infeasible-recovery-and-excitation', benchAndFeasCheck.ok, benchAndFeasCheck);
    const longTaskAfterTuning = await sampleLongTaskTimeline(cdp, 50);

    const transportCheck = await cdp.evaluate(`(async () => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
      const waitSolved = async (label = 'transport') => {
        const deadline = Date.now() + 20000;
        while (Date.now() < deadline && store.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (store.physics.status() === 'solving') {
          throw new Error('waitSolved timed out after 20000ms (' + label + ')');
        }
      };

      store.excitationTabs.clearExcitation();
      await waitSolved();
      const steadyMode = store.physics.mode();
      const steadyPlayDisabled = Boolean(document.getElementById('btnPlay')?.disabled);
      const steadyPauseDisabled = Boolean(document.getElementById('btnPause')?.disabled);
      const steadyBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';

      const excPreset = store.excitationTabs.presets()[0];
      store.excitationTabs.applyPreset(excPreset.id);
      await waitSolved();
      await new Promise((r) => setTimeout(r, 60));
      const excOnlySolveStartIdx = window.__FS01_R4_PROBE__.snapshot().longTasks.length;
      const baseExc = JSON.parse(JSON.stringify(store.physics.excitation()));
      baseExc.span = Number(((Number(baseExc.span) || 1) + 0.1).toFixed(2));
      const excOnlyCommit = store.physics.patchExcitation(baseExc);
      await waitSolved('excitation-only-dynamic');
      await new Promise((r) => setTimeout(r, 60));
      const excOnlySolveEndIdx = window.__FS01_R4_PROBE__.snapshot().longTasks.length;
      store.excitationTabs.applyPreset(excPreset.id);
      await waitSolved();
      const dynMode = store.physics.mode();
      const dynDuration = store.playback.durationS();
      const track = store.physics.tracks()[0];
      const terminationKind = track?.terminationKind ?? null;
      const settlingTimeS = track?.settlingTimeS ?? null;

      document.getElementById('btnPlay')?.click();
      await new Promise((r) => setTimeout(r, 60));
      const playingAfterCapsule = store.playback.mode() === 'playing'
        && document.getElementById('btnPlay')?.getAttribute('data-active') === 'true';
      document.getElementById('btnPause')?.click();
      await new Promise((r) => setTimeout(r, 20));
      const pausedAfterCapsule = store.playback.mode() === 'paused'
        && document.getElementById('btnPause')?.getAttribute('data-active') === 'true';

      document.getElementById('btnResetStart')?.click();
      const startAligned = document.getElementById('btnResetStart')?.getAttribute('data-aligned') === 'true';
      const t0 = store.playback.cursorTimeS();
      document.getElementById('btnStepFwd')?.click();
      const tFwd1 = store.playback.cursorTimeS();
      document.getElementById('btnStepFwd')?.click();
      const tFwd2 = store.playback.cursorTimeS();
      document.getElementById('btnStepBack')?.click();
      const tBack = store.playback.cursorTimeS();

      const prevTorsionF = store.setupTabs.setup().torsionRateF;
      store.setupTabs.updateSetupField('torsionRateF', prevTorsionF + 120);
      await waitSolved();
      const cursorPreservedAfterEdit = Math.abs(store.playback.cursorTimeS() - tBack) < 1e-6;
      const noErrorAfterEdit = store.physics.status() === 'ready' && store.physics.failureReason() === null;
      store.setupTabs.updateSetupField('torsionRateF', prevTorsionF);
      await waitSolved();

      document.getElementById('btnToggleLoop')?.click();
      const loopOn = store.playback.loop();
      document.getElementById('btnToggleLoop')?.click();

      document.querySelector('#playbackRateGroup [data-rate="0.5"]')?.click();
      const rateAfter = store.playback.rate();
      const rate05Active = document.querySelector('#playbackRateGroup [data-rate="0.5"]')?.getAttribute('data-active') === 'true';
      document.querySelector('#playbackRateGroup [data-rate="1"]')?.click();

      document.getElementById('btnResetStart')?.click();
      const tAfterReset = store.playback.cursorTimeS();

      const dtFwdMs = Number(((tFwd1 - t0) * 1000).toFixed(2));
      const dtBackMs = Number(((tBack - tFwd2) * 1000).toFixed(2));
      return {
        ok: steadyMode === 'steady_trim'
          && steadyPlayDisabled
          && steadyPauseDisabled
          && steadyBadge === '稳态配平'
          && dynMode === 'dynamic'
          && dynDuration > 0.5
          && terminationKind !== null
          && terminationKind !== 'steady_point'
          && playingAfterCapsule
          && pausedAfterCapsule
          && startAligned
          && Math.abs(dtFwdMs - 10) <= 0.5
          && Math.abs(dtBackMs + 10) <= 0.5
          && cursorPreservedAfterEdit
          && noErrorAfterEdit
          && loopOn === true
          && rateAfter === 0.5
          && rate05Active
          && tAfterReset === 0,
        steadyMode,
        steadyPlayDisabled,
        steadyPauseDisabled,
        steadyBadge,
        dynMode,
        dynDuration,
        terminationKind,
        settlingTimeS,
        playingAfterCapsule,
        pausedAfterCapsule,
        startAligned,
        dtFwdMs,
        dtBackMs,
        cursorPreservedAfterEdit,
        noErrorAfterEdit,
        loopOn,
        rateAfter,
        rate05Active,
        tAfterReset,
        excOnlyStage2Hit: excOnlyCommit.stage2Hit === true && excOnlyCommit.fromCache === false,
        excOnlySolveStartIdx,
        excOnlySolveEndIdx,
      };
    })()`);
    recordCheck('e2e/v0110-transport-capsules-endogenous-settling-step-and-rate', transportCheck.ok, transportCheck);
    const longTaskAfterTransport = await sampleLongTaskTimeline(cdp, 50);

    const gfxSettleTimeoutMs = warmBoot.deferredNoHwGpu ? Math.round(12000 * ciCpuScale) : 5000;
    const gfxCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      const gfxSettleTimeoutMs = ${gfxSettleTimeoutMs};
      const waitForCondition = async (pred, timeoutMs = 5000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (pred()) return true;
          await new Promise((r) => setTimeout(r, 15));
        }
        return Boolean(pred());
      };
      const uploadsBefore = window.__FS01_R4_PROBE__.snapshot().canvas2dTextureUploads;
      document.getElementById('btnGfxModal')?.click();
      const modalOpen = await waitForCondition(
        () => Boolean(document.getElementById('graphicsSettingsModal'))
          && Boolean(document.querySelector('#gfxPresetsBar [data-gfx-preset="high"]'))
          && Boolean(document.querySelector('#gfxPresetsBar [data-gfx-preset="balanced"]')),
      );
      const highBtn = document.querySelector('#gfxPresetsBar [data-gfx-preset="high"]');
      const balBtn = document.querySelector('#gfxPresetsBar [data-gfx-preset="balanced"]');
      highBtn?.click();
      const highSyncActive = Boolean(highBtn?.classList.contains('active'))
        && highBtn?.getAttribute('aria-pressed') === 'true'
        && !balBtn?.classList.contains('active');
      const highSyncPreset = store.viewport.graphics().preset;
      const highSyncShadow = store.viewport.graphics().shadowResolution;
      const highSyncShadowBtnActive = Boolean(
        document.querySelector('[data-gfx-shadow="4096"]')?.classList.contains('active'),
      );
      const highSyncBusy = Boolean(store.viewport.graphicsBusy?.());
      const highSyncBusyIndicator = Boolean(
        document.querySelector('#gfxTelemetryStrip [data-gfx-busy-indicator="true"]'),
      );
      const highBusySettled = await waitForCondition(
        () => !store.viewport.graphicsBusy?.()
          && !document.querySelector('#gfxTelemetryStrip [data-gfx-busy-indicator="true"]'),
        gfxSettleTimeoutMs,
      );
      await new Promise((r) => requestAnimationFrame(r));
      const highShadow = store.viewport.graphics().shadowResolution;
      const highTelemetry = store.viewport.graphicsTelemetry();
      const expectedHighTelemetryShadow = Math.min(
        4096,
        highTelemetry.maxTextureDimension2D > 0 ? highTelemetry.maxTextureDimension2D : 4096,
      );
      balBtn?.click();
      const balSyncActive = Boolean(balBtn?.classList.contains('active'))
        && balBtn?.getAttribute('aria-pressed') === 'true'
        && !highBtn?.classList.contains('active');
      const balSyncPreset = store.viewport.graphics().preset;
      const balSyncShadow = store.viewport.graphics().shadowResolution;
      const balSyncBusy = Boolean(store.viewport.graphicsBusy?.());
      const balSyncBusyIndicator = Boolean(
        document.querySelector('#gfxTelemetryStrip [data-gfx-busy-indicator="true"]'),
      );
      const modalEl = document.getElementById('graphicsSettingsModal');
      const modalBadBlur = [];
      if (modalEl) {
        const nodes = [modalEl, ...modalEl.querySelectorAll('*')];
        for (const el of nodes) {
          for (const pseudo of [null, '::before', '::after']) {
            const cs = getComputedStyle(el, pseudo);
            const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
            if (bf && bf !== 'none') {
              modalBadBlur.push({ tag: el.tagName, id: el.id, pseudo, bf });
            }
          }
        }
      }
      const balBusySettled = await waitForCondition(
        () => !store.viewport.graphicsBusy?.()
          && !document.querySelector('#gfxTelemetryStrip [data-gfx-busy-indicator="true"]'),
        gfxSettleTimeoutMs,
      );
      await new Promise((r) => requestAnimationFrame(r));
      const balTelemetry = store.viewport.graphicsTelemetry();
      const telemetryText = document.getElementById('gfxTelemetryStrip')?.textContent?.trim() ?? '';
      const uploadsAfter = window.__FS01_R4_PROBE__.snapshot().canvas2dTextureUploads;
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      const modalClosed = await waitForCondition(() => !document.getElementById('graphicsSettingsModal'));
      return {
        ok: modalOpen
          && highSyncActive
          && highSyncPreset === 'high'
          && highSyncShadow >= 4096
          && highSyncShadowBtnActive
          && highSyncBusy
          && highSyncBusyIndicator
          && highBusySettled
          && highShadow >= 4096
          && highTelemetry.shadowResolution === expectedHighTelemetryShadow
          && highTelemetry.geometryTier === 'highPoly'
          && balSyncActive
          && balSyncPreset === 'balanced'
          && balSyncShadow === 2048
          && balSyncBusy
          && balSyncBusyIndicator
          && balBusySettled
          && balTelemetry.shadowResolution === 2048
          && balTelemetry.geometryTier === 'standard'
          && modalBadBlur.length === 0
          && uploadsBefore === 0
          && uploadsAfter === 0
          && telemetryText.length > 0
          && modalClosed,
        modalOpen,
        highSyncActive,
        highSyncPreset,
        highSyncShadow,
        highSyncShadowBtnActive,
        highSyncBusy,
        highSyncBusyIndicator,
        highBusySettled,
        highShadow,
        highTelemetryShadow: highTelemetry.shadowResolution,
        highTelemetryGeometry: highTelemetry.geometryTier,
        balSyncActive,
        balSyncPreset,
        balSyncShadow,
        balSyncBusy,
        balSyncBusyIndicator,
        balBusySettled,
        balTelemetryShadow: balTelemetry.shadowResolution,
        balTelemetryGeometry: balTelemetry.geometryTier,
        modalBadBlur,
        uploadsBefore,
        uploadsAfter,
        telemetryText: telemetryText.slice(0, 80),
        modalClosed,
      };
    })()`);
    recordCheck('e2e/graphics-settings-modal-presets-and-telemetry', gfxCheck.ok, gfxCheck);
    const longTaskAfterGfx = await sampleLongTaskTimeline(cdp, 50);

    const selfTestCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      store.setupTabs.resetAllToBaseline();
      const dl0 = Date.now() + 15000;
      while (Date.now() < dl0 && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('selfTestCheck reset waitSolved timed out after 15000ms');
      }
      document.getElementById('btnSelfTest')?.click();
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const rep = store.selfTestReport();
        if (rep && !store.selfTestLoading() && document.getElementById('selfTestModal')) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      if (!store.selfTestReport() || store.selfTestLoading()) {
        throw new Error('selfTestCheck report timed out after 15000ms');
      }
      const rep = store.selfTestReport();
      const modalOpen = Boolean(document.getElementById('selfTestModal'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const modalClosed = !document.getElementById('selfTestModal');
      return {
        ok: modalOpen && modalClosed && rep?.passed === 31 && rep?.total === 31 && rep?.allPass === true,
        modalOpen, modalClosed, passed: rep?.passed, total: rep?.total, allPass: rep?.allPass,
      };
    })()`);
    recordCheck('e2e/self-test-modal-31-of-31', selfTestCheck.ok, selfTestCheck);
    const longTaskAfterSelfTest = await sampleLongTaskTimeline(cdp, 50);
    const swGpu = Boolean(warmBoot.deferredNoHwGpu);
    const ciSwGpuScale = isCi && swGpu ? 5.5 : 1;
    metadata.ciSwGpuScale = ciSwGpuScale;
    if (swGpu) {
      await quiesceGpuQueue(cdp, { settleFrames: 1 });
    }
    const longTaskBeforePoster = swGpu ? await sampleLongTaskTimeline(cdp, 50) : longTaskAfterSelfTest;

    const posterCheck = await cdp.evaluate(`(async () => {
      const uploadsBefore = window.__FS01_R4_PROBE__.canvas2dTextureUploads;
      const res = await window.__FS01_WORKSTATION__.exportPoster(false);
      if (!res || !res.blob) return { ok: false, reason: 'poster export returned null' };
      const buf = new Uint8Array(await res.blob.arrayBuffer());
      const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
      const uploadsAfter = window.__FS01_R4_PROBE__.canvas2dTextureUploads;
      return {
        ok: isPng && res.blob.type === 'image/png' && buf.byteLength > 4096 && uploadsAfter === uploadsBefore,
        byteLength: buf.byteLength,
        width: res.width,
        height: res.height,
        uploadsBefore,
        uploadsAfter,
      };
    })()`);
    recordCheck('e2e/export-poster-png-valid', posterCheck.ok, posterCheck);
    const longTaskAfterPoster = await sampleLongTaskTimeline(cdp, 60);
    const scrubber0KphEndIdx = typeof benchAndFeasCheck.longTaskAfterScrubber0Kph === 'number'
      ? benchAndFeasCheck.longTaskAfterScrubber0Kph
      : longTaskAfterTuning.count;
    const excOnlyStartIdx = typeof transportCheck.excOnlySolveStartIdx === 'number'
      ? transportCheck.excOnlySolveStartIdx
      : longTaskAfterTuning.count;
    const excOnlyEndIdx = typeof transportCheck.excOnlySolveEndIdx === 'number'
      ? transportCheck.excOnlySolveEndIdx
      : excOnlyStartIdx;
    const interactiveSegments = {
      rigAndPicking: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        longTaskAfterBoot.count,
        longTaskAfterRig.count,
        swGpu
          ? { maxCount: 3, maxSingleMs: 280, maxTotalMs: 550 }
          : { maxCount: 2, maxSingleMs: 120, maxTotalMs: 180 },
        ciCpuScale,
      ),
      scrubberTuning0Kph: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        longTaskAfterRig.count,
        scrubber0KphEndIdx,
        { maxCount: 4, maxSingleMs: 450, maxTotalMs: 1200 },
        ciCpuScale,
      ),
      infeasibleEnvelopeAndExcitation180Kph: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        scrubber0KphEndIdx,
        longTaskAfterTuning.count,
        { maxCount: 4, maxSingleMs: 5200, maxTotalMs: 7500 },
        ciCpuScale,
      ),
      excitationOnlyDynamicSolve: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        excOnlyStartIdx,
        excOnlyEndIdx,
        swGpu
          ? { maxCount: 1, maxSingleMs: 120, maxTotalMs: 120 }
          : { maxCount: 0, maxSingleMs: 0, maxTotalMs: 0 },
        ciCpuScale,
      ),
      transportAndParameterSolve180Kph: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        longTaskAfterTuning.count,
        longTaskAfterTransport.count,
        { maxCount: 5, maxSingleMs: 2500, maxTotalMs: 6800 },
        ciCpuScale,
      ),
      graphicsPresetSwitch: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        longTaskAfterTransport.count,
        longTaskAfterGfx.count,
        swGpu
          ? { maxCount: 4, maxSingleMs: 1200, maxTotalMs: 1600 }
          : { maxCount: 2, maxSingleMs: 220, maxTotalMs: 320 },
        swGpu ? ciSwGpuScale : ciCpuScale,
      ),
      selfTestModal: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        longTaskAfterGfx.count,
        longTaskAfterSelfTest.count,
        { maxCount: 2, maxSingleMs: 450, maxTotalMs: 520 },
        ciCpuScale,
      ),
      posterExport: summarizeLongTaskSegment(
        longTaskAfterPoster.tasks,
        longTaskBeforePoster.count,
        longTaskAfterPoster.count,
        swGpu
          ? { maxCount: 4, maxSingleMs: 900, maxTotalMs: 1500 }
          : { maxCount: 2, maxSingleMs: 350, maxTotalMs: 550 },
        swGpu ? ciSwGpuScale : ciCpuScale,
      ),
    };
    report.interactiveLongTasks = {
      observerSupported: longTaskAfterPoster.supported,
      observerError: longTaskAfterPoster.error,
      deferredNoHwGpu: swGpu,
      ciCpuScale,
      ciSwGpuScale,
      excOnlyStage2Hit: transportCheck.excOnlyStage2Hit === true,
      warmBootLongTaskCount: longTaskAfterBoot.count,
      totalRecordedLongTasks: longTaskAfterPoster.count,
      segments: interactiveSegments,
    };
    console.log(
      `[telemetry] workbench interactive long-tasks (swGpu=${swGpu}, ciCpuScale=${ciCpuScale}, ciSwGpuScale=${ciSwGpuScale}): boot=${longTaskAfterBoot.count}, rig=${interactiveSegments.rigAndPicking.count} (max=${interactiveSegments.rigAndPicking.maxDurationMs}ms), scrubber0Kph=${interactiveSegments.scrubberTuning0Kph.count} (max=${interactiveSegments.scrubberTuning0Kph.maxDurationMs}ms), excOnlySolve=${interactiveSegments.excitationOnlyDynamicSolve.count} (max=${interactiveSegments.excitationOnlyDynamicSolve.maxDurationMs}ms), transport180Kph=${interactiveSegments.transportAndParameterSolve180Kph.count} (max=${interactiveSegments.transportAndParameterSolve180Kph.maxDurationMs}ms), gfx=${interactiveSegments.graphicsPresetSwitch.count} (max=${interactiveSegments.graphicsPresetSwitch.maxDurationMs}ms), selfTest=${interactiveSegments.selfTestModal.count} (max=${interactiveSegments.selfTestModal.maxDurationMs}ms), poster=${interactiveSegments.posterExport.count} (max=${interactiveSegments.posterExport.maxDurationMs}ms)`,
    );
    recordCheck(
      'perf/interactive-long-task-budgets',
      longTaskAfterPoster.supported === true
        && transportCheck.excOnlyStage2Hit === true
        && Object.values(interactiveSegments).every((seg) => seg.ok),
      report.interactiveLongTasks,
    );

    await cdp.evaluate(`(() => {
      localStorage.clear();
      localStorage.setItem('fs01.rig.setup.v2', JSON.stringify({
        schemaVersion: 2, appVersion: '0.8.0',
        setup: { wheelRateF: 999, tireCompound: 'C1' },
      }));
    })()`);
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: true });
    const legacyIsolation = await cdp.evaluate(`(() => {
      const store = window.__FS01_WORKSTATION__.store;
      return {
        torsionRateF: store.setupTabs.setup().torsionRateF,
        tireCompound: store.setupTabs.setup().tireCompound,
        localStorageKeys: Object.keys(localStorage),
      };
    })()`);

    await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      store.setupTabs.updateSetupField('torsionRateF', 1720);
      store.setupTabs.updateSetupField('tireCompound', 'C5');
      store.excitationTabs.updateBoundary({ speedKph: 190, surfaceGrip: 1.25, speedHold: true });
      store.overlays.setOverlay('opaqueBody', false);
      store.oscilloscopeStack.setUnits('kg');
      const dl = Date.now() + 15000;
      while (Date.now() < dl && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (store.physics.status() === 'solving') {
        throw new Error('persistenceCheck waitSolved timed out after 15000ms');
      }
      await new Promise((r) => setTimeout(r, 60));
    })()`);
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: true });
    const persistenceCheck = await cdp.evaluate(`(() => {
      const store = window.__FS01_WORKSTATION__.store;
      return {
        torsionRateF: store.setupTabs.setup().torsionRateF,
        tireCompound: store.setupTabs.setup().tireCompound,
        surfaceGrip: store.excitationTabs.boundary().surfaceGrip,
        speedKph: store.excitationTabs.boundary().speedKph,
        units: store.oscilloscopeStack.units(),
        opaqueBody: store.overlays.overlays().opaqueBody,
        probe: window.__FS01_R4_PROBE__.snapshot(),
      };
    })()`);
    const legacyIgnoredOk = legacyIsolation.tireCompound === 'C3'
      && Math.abs(legacyIsolation.torsionRateF - 999) > 1;
    recordCheck(
      'e2e/v0110-clean-cut-persistence-roundtrip-and-legacy-ignored',
      legacyIgnoredOk
        && persistenceCheck.torsionRateF === 1720
        && persistenceCheck.tireCompound === 'C5'
        && persistenceCheck.surfaceGrip === 1.25
        && persistenceCheck.speedKph === 190
        && persistenceCheck.units === 'kg'
        && persistenceCheck.opaqueBody === false
        && persistenceCheck.probe.canvas2dTextureUploads === 0,
      { legacyIsolation, legacyIgnoredOk, ...persistenceCheck },
    );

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
    if (server) await server.close();
  }

  await finalizeGateReport({
    reportPath: REPORT_PATH,
    report,
    label: 'R4-1 v0.11.0 Workstation Verification',
    checks,
  });
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
