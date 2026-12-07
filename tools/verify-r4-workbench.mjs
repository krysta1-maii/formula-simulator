#!/usr/bin/env node
/**
 * v0.9.0 Desktop Workstation E2E Verification Gate (`verify-r4-workbench`).
 *
 * Strictly enforces §1.3 discipline:
 * - Hard-blocking: correctness, 3-zone desktop layout (>= 1280x800), dual popovers,
 *   17-OBB picking & dual-layer force visibility, `+` dynamic tabs & `#FAF8F2` sketch plate,
 *   excitation ConditionV3 bar & fan-curve editor, graphics settings modal, transport ±10 ms,
 *   30/30 physics self-tests, poster PNG, localStorage migration, zero Canvas2D 3D uploads,
 *   zero backdrop-filter composite storms, and zero page/console/worker/network errors.
 * - Non-blocking `[telemetry]`: cold/warm boot TTI and renderer frame timings.
 */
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
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r4-workbench-report.json');

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

async function navigateAndWait(cdp, url, waitForAppReady = false, { clearCache = true, timeoutMs = 60000 } = {}) {
  if (clearCache) {
    await cdp.send('Network.clearBrowserCache');
  }
  await cdp.send('Page.navigate', { url: 'about:blank' });
  await sleep(120);
  await cdp.send('Page.navigate', { url });
  return waitForBootMilestones(cdp, { waitForAppReady, timeoutMs, pollMs: 30 });
}

async function main() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm --dir apps/web build first`);
  assert(existsSync(join(DIST_DIR, 'assets/manifest.v1.json')), 'R2 manifest missing in apps/web/dist/assets');

  const chromePath = browserGate('verify-r4-workbench');
  const watchdog = createWatchdog({ label: 'verify-r4-workbench' });
  const metadata = collectHostMetadata({ root: ROOT, width: 1440, height: 900, dpr: 1 });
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
      initScript: buildCanvas2dUploadProbeScript({
        globalName: '__FS01_R4_PROBE__',
        trackLongTasks: false,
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
      coldBoot: null,
      warmReload: null,
      rendererTelemetry: null,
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

    // 1. Cold boot milestones (1 untimed primer + 5 clean cold loads, non-blocking timing telemetry).
    await navigateAndWait(cdp, server.origin + '/', false, { clearCache: true });

    const COLD_ROUNDS = 5;
    const shellReadySamples = [];
    let appReadyMs = null;
    let deferredNoHwGpu = false;
    let activeBackend = null;
    let transportMode = null;
    let gpuAdapterInfo = null;

    for (let i = 0; i < COLD_ROUNDS; i += 1) {
      const waitApp = i === COLD_ROUNDS - 1;
      const boot = await navigateAndWait(cdp, server.origin + '/', waitApp, { clearCache: true });
      shellReadySamples.push(boot.shellReadyMs);
      if (waitApp) {
        appReadyMs = boot.appReadyMs;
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
    report.coldBoot = {
      rounds: COLD_ROUNDS,
      samplesMs: shellReadySamples.map((v) => Number(v.toFixed(2))),
      shellReadyMedianMs: Number(shellMedian.toFixed(2)),
      shellReadyP95Ms: Number(shellP95.toFixed(2)),
      appReadyMs: appReadyMs !== null ? Number(appReadyMs.toFixed(2)) : null,
      telemetryReportOnly: true,
      deferredNoHwGpu,
      backend: activeBackend,
      transport: transportMode,
    };
    console.log(
      `[telemetry] boot cold-load (non-blocking in v0.9.0): shell median=${report.coldBoot.shellReadyMedianMs}ms, p95=${report.coldBoot.shellReadyP95Ms}ms, app=${report.coldBoot.appReadyMs}ms (backend=${activeBackend}, transport=${transportMode}, deferredNoHwGpu=${deferredNoHwGpu})`,
    );
    recordCheck(
      'boot/fs01-shell-and-app-ready-observed',
      shellReadySamples.length === COLD_ROUNDS && Number.isFinite(shellP95) && appReadyMs !== null && Number.isFinite(appReadyMs),
      report.coldBoot,
    );

    // 1b. Warm reload telemetry
    server.state.cacheEnabled = true;
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: false });
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false });
    const warmBoot = await navigateAndWait(cdp, server.origin + '/', true, { clearCache: false });
    report.warmReload = {
      shellReadyMs: Number(warmBoot.shellReadyMs.toFixed(2)),
      appReadyMs: Number(warmBoot.appReadyMs.toFixed(2)),
      telemetryReportOnly: true,
      deferredNoHwGpu: Boolean(warmBoot.deferredNoHwGpu),
      backend: warmBoot.backend,
    };
    console.log(
      `[telemetry] boot warm-reload (non-blocking in v0.9.0): shell=${report.warmReload.shellReadyMs}ms, app=${report.warmReload.appReadyMs}ms`,
    );
    recordCheck(
      'boot/fs01-warm-reload-observed',
      Number.isFinite(warmBoot.shellReadyMs) && Number.isFinite(warmBoot.appReadyMs),
      report.warmReload,
    );
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
    server.state.cacheEnabled = false;

    // 2. Runtime isolation & zero 3D Canvas2D texture uploads.
    const runtimeInit = await cdp.evaluate(`(() => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
      return {
        crossOriginIsolated: window.crossOriginIsolated === true,
        transport: store.transportMode(),
        backend: store.graphicsSettings.activeBackend(),
        probe: window.__FS01_R4_PROBE__.snapshot(),
        rendererStats: ws.getRendererStats(),
        pickingStats: ws.getPickingStats(),
      };
    })()`);
    report.rendererTelemetry = {
      backend: runtimeInit.backend,
      drawCalls: runtimeInit.rendererStats?.drawCalls ?? null,
      triangles: runtimeInit.rendererStats?.triangles ?? null,
      cpuMs: runtimeInit.rendererStats?.cpuMs ?? null,
      pickingObbCount: runtimeInit.pickingStats?.obbCount ?? null,
    };
    console.log(
      `[telemetry] rig renderer (non-blocking in v0.9.0): backend=${runtimeInit.backend}, drawCalls=${report.rendererTelemetry.drawCalls}, triangles=${report.rendererTelemetry.triangles}, pickingOBBs=${report.rendererTelemetry.pickingObbCount}`,
    );
    recordCheck(
      'runtime/crossOriginIsolated-shared-and-zero-3d-canvas2d',
      runtimeInit.crossOriginIsolated
        && runtimeInit.transport === 'shared'
        && runtimeInit.probe.canvas2dTextureUploads === 0
        && runtimeInit.probe.nonExemptCanvas2dContexts === 0
        && runtimeInit.probe.offscreen2dContexts === 0
        && runtimeInit.probe.canvas2dImageBitmaps === 0,
      runtimeInit,
    );

    // 3. v0.10.0 3-zone desktop workstation geometry + docked TimelineTransportBar + zero backdrop-filter.
    const layoutAndHygiene = await cdp.evaluate(`(() => {
      const topBarEl = document.getElementById('topInstrumentBar');
      const topBar = topBarEl?.getBoundingClientRect();
      const topBarOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
      const hasLegacyInject = Boolean(document.getElementById('btnInjectPlay'));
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
        hasLegacyInject,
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
      'ui/v0100-3zone-desktop-layout-transport-bar-and-zero-backdrop-blur',
      layoutAndHygiene.bodyBg === 'rgb(17, 18, 20)'
        && layoutAndHygiene.topBarH >= 40
        && !layoutAndHygiene.topBarOverflow
        && !layoutAndHygiene.hasLegacyInject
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

    // 4. RigStagePane dual popovers ([ⓘ 车辆摘要] & [👁 图层与标注]) + dual-layer force visibility + 17-OBB picking.
    const rigCheck = await cdp.evaluate(`(async () => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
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
      document.getElementById('btnLayersPop')?.click();

      const frontBtn = document.querySelector('.rig-cam-bar [data-cam="front"]');
      frontBtn?.click();
      await new Promise((r) => setTimeout(r, 40));
      const cameraAfterFront = store.rigViewport.cameraPreset();
      const stampRect = document.querySelector('.rig-bl-stamp')?.getBoundingClientRect();
      const camBarRect = document.querySelector('.rig-cam-bar')?.getBoundingClientRect();
      const camBarNoOverlap = Boolean(
        stampRect && camBarRect && (stampRect.right + 4 <= camBarRect.left || camBarRect.bottom <= stampRect.top),
      );
      document.querySelector('.rig-cam-bar [data-cam="threeQuarter"]')?.click();
      await new Promise((r) => setTimeout(r, 40));

      // Verify 17-OBB analytical picking stats (zero THREE.Raycaster).
      const vp = document.getElementById('viewport');
      const canvas = vp?.querySelector('canvas');
      const canvasRect = canvas?.getBoundingClientRect();
      const rect = vp?.getBoundingClientRect();
      if (rect) {
        store.rigViewport.hoverAt(rect.left + rect.width * 0.5, rect.top + rect.height * 0.5);
      }
      const pickStats = ws.getPickingStats();
      const fb = ws.getLatestFrameBuffers();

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
          && Boolean(frontBtn)
          && cameraAfterFront === 'front'
          && camBarNoOverlap
          && Boolean(canvas && canvasRect && canvasRect.width > 300 && canvasRect.height > 200)
          && pickStats.obbCount === 17
          && Boolean(fb && fb.core.length === 144 && fb.extension.length === 30),
        summaryOpen,
        massText,
        freqText,
        layersOpen,
        summaryAutoClosed,
        opaqueInitial,
        beforePressed,
        afterPressed,
        opaqueAfterLinkage,
        opaqueAfterToggle,
        linkageAfterOpaque,
        cameraAfterFront,
        camBarNoOverlap,
        pickStats,
      };
    })()`);
    recordCheck('e2e/rig-dual-popovers-force-layers-and-17obb-picking', rigCheck.ok, rigCheck);

    // 5. BottomLeftBench: [车辆调校] `+` dynamic tabs, `#FAF8F2` sketch plate, value update, and [激励编排] ConditionV3 + fan curve.
    const benchCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      // Open a subsystem tab via '+' menu
      document.getElementById('btnAddTab')?.click();
      await new Promise((r) => setTimeout(r, 40));
      const menuCount = document.querySelectorAll('#addTabMenu .add-menu-item').length;
      const frontTorsionItem = document.querySelector('#addTabMenu [data-add-subsystem="frontTorsion"]');
      frontTorsionItem?.click();
      await new Promise((r) => setTimeout(r, 50));

      const hasSketchSvg = Boolean(document.querySelector('[data-sketch-placeholder="frontTorsion"]'));
      const plateCard = document.getElementById('sketchPlateCard');
      const plateBg = plateCard ? getComputedStyle(plateCard).backgroundColor : '';

      const origWheelRateF = store.setupTabs.setup().wheelRateF;
      await store.setupTabs.updateSetupField('wheelRateF', 184);
      const updatedWheelRateF = store.setupTabs.setup().wheelRateF;

      // Closing tab resets that subsystem back to baseline!
      await store.setupTabs.closeTab('frontTorsion');
      const resetWheelRateF = store.setupTabs.setup().wheelRateF;

      // Switch to [激励编排] mode and verify ConditionV3 baseline bar + FanCurveEditor
      document.getElementById('modeExcitationBtn')?.click();
      await new Promise((r) => setTimeout(r, 50));
      const condBar = Boolean(document.getElementById('condSpeedInput'));
      store.excitationTabs.openDimension('road');
      await new Promise((r) => setTimeout(r, 50));
      const curveSvg = Boolean(document.getElementById('fanCurveSvg'));
      await store.excitationTabs.updateCondition({ speedKph: 180, regime: 'cruise' });
      const preview = store.excitationTabs.preview();
      document.getElementById('modeTuningBtn')?.click();
      await new Promise((r) => setTimeout(r, 40));

      return {
        ok: menuCount === 11
          && hasSketchSvg
          && plateBg === 'rgb(250, 248, 242)'
          && updatedWheelRateF === 184
          && resetWheelRateF === origWheelRateF
          && condBar
          && curveSvg
          && preview.totalDurationS > 0,
        menuCount,
        hasSketchSvg,
        plateBg,
        origWheelRateF,
        updatedWheelRateF,
        resetWheelRateF,
        condBar,
        curveSvg,
        totalDurationS: preview.totalDurationS,
      };
    })()`);
    recordCheck('e2e/bottom-bench-tuning-sketch-and-excitation-curve', benchCheck.ok, benchCheck);

    // 6. v0.10.0 TimelineTransportBar: SteadyTrim -> manual dirty amber -> solve -> ±10ms step + zero E_BUSY edit + cursor preservation + loop/rate/reset.
    const transportCheck = await cdp.evaluate(`(async () => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
      const waitSolved = async () => {
        const deadline = Date.now() + 15000;
        while (Date.now() < deadline) {
          const st = store.physicsEpisode.status();
          if (st !== 'solving') break;
          await new Promise((r) => setTimeout(r, 25));
        }
      };

      // First verify SteadyTrim after clearing excitation
      await store.excitationTabs.clearProgram();
      await waitSolved();
      const steadyMode = store.physicsEpisode.mode();
      const steadyPlayDisabled = Boolean(document.getElementById('btnPlayPause')?.disabled);
      const steadySolveAmber = document.getElementById('btnSolveEpisode')?.getAttribute('data-amber');

      // Manual mode: autoSolve = false -> apply excitation -> amber dirty -> click [↻ 重算]
      document.getElementById('btnAutoSolve')?.click();
      await new Promise((r) => setTimeout(r, 20));
      const excPreset = store.excitationTabs.presets()[0];
      await store.excitationTabs.applyPreset(excPreset.id, { autoInject: false });
      await new Promise((r) => setTimeout(r, 40));
      const dirtyAmber = document.getElementById('btnSolveEpisode')?.getAttribute('data-amber');
      document.getElementById('btnSolveEpisode')?.click();
      await waitSolved();
      const postSolveAmber = document.getElementById('btnSolveEpisode')?.getAttribute('data-amber');
      const dynMode = store.physicsEpisode.mode();
      const dynDuration = store.transport.durationS();

      // Re-enable autoSolve
      document.getElementById('btnAutoSolve')?.click();
      await new Promise((r) => setTimeout(r, 20));

      // Step +10ms, +10ms, -10ms -> cursor at 0.010s (#1), replaySession stays strictly null!
      document.getElementById('btnResetStart')?.click();
      const t0 = store.transport.cursorTimeS();
      document.getElementById('btnStepFwd')?.click();
      const tFwd1 = store.transport.cursorTimeS();
      document.getElementById('btnStepFwd')?.click();
      const tFwd2 = store.transport.cursorTimeS();
      document.getElementById('btnStepBack')?.click();
      const tBack = store.transport.cursorTimeS();
      const zeroReplayLock = store.replaySession() === null;

      // Mutate setup parameter immediately after -10ms: zero E_BUSY & cursor preserved at tBack!
      const prevRateF = store.setupTabs.setup().wheelRateF;
      await store.setupTabs.updateSetupField('wheelRateF', prevRateF + 8);
      await new Promise((r) => setTimeout(r, 240));
      await waitSolved();
      const cursorPreservedAfterEdit = Math.abs(store.transport.cursorTimeS() - tBack) < 1e-6;
      const noErrorAfterEdit = store.physicsEpisode.status() === 'ready' && store.physicsEpisode.failureReason() === null;
      await store.setupTabs.updateSetupField('wheelRateF', prevRateF);
      await new Promise((r) => setTimeout(r, 240));
      await waitSolved();

      // Loop toggle, playback rate cycle, and reset to t = 0
      document.getElementById('btnToggleLoop')?.click();
      const loopOn = store.transport.loop();
      document.getElementById('btnToggleLoop')?.click();

      const rateBefore = store.transport.playbackRate();
      document.getElementById('btnPlaybackRate')?.click();
      const rateAfter = store.transport.playbackRate();
      store.transport.setPlaybackRate(1);

      document.getElementById('btnResetStart')?.click();
      const tAfterReset = store.transport.cursorTimeS();

      const dtFwdMs = Number(((tFwd1 - t0) * 1000).toFixed(2));
      const dtBackMs = Number(((tBack - tFwd2) * 1000).toFixed(2));
      return {
        ok: steadyMode === 'steady_trim'
          && steadyPlayDisabled
          && steadySolveAmber === 'false'
          && dirtyAmber === 'true'
          && postSolveAmber === 'false'
          && dynMode === 'dynamic'
          && dynDuration > 0.5
          && Math.abs(dtFwdMs - 10) <= 0.5
          && Math.abs(dtBackMs + 10) <= 0.5
          && zeroReplayLock
          && cursorPreservedAfterEdit
          && noErrorAfterEdit
          && loopOn === true
          && rateAfter !== rateBefore
          && tAfterReset === 0,
        steadyMode,
        steadyPlayDisabled,
        steadySolveAmber,
        dirtyAmber,
        postSolveAmber,
        dynMode,
        dynDuration,
        dtFwdMs,
        dtBackMs,
        zeroReplayLock,
        cursorPreservedAfterEdit,
        noErrorAfterEdit,
        loopOn,
        rateBefore,
        rateAfter,
        tAfterReset,
      };
    })()`);
    recordCheck('e2e/v0100-transport-bar-steady-dirty-step-zero-ebusy-and-rate', transportCheck.ok, transportCheck);

    // 7. GraphicsSettingsModal: open, switch preset to high & back to balanced, verify telemetry & Escape close.
    const gfxCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      document.getElementById('btnGfxModal')?.click();
      await new Promise((r) => setTimeout(r, 60));
      const modalOpen = Boolean(document.getElementById('graphicsSettingsModal'));
      const highBtn = document.querySelector('#gfxPresetsBar [data-gfx-preset="high"]');
      highBtn?.click();
      await new Promise((r) => setTimeout(r, 60));
      const highShadow = store.graphicsSettings.settings().shadowResolution;
      const balBtn = document.querySelector('#gfxPresetsBar [data-gfx-preset="balanced"]');
      balBtn?.click();
      await new Promise((r) => setTimeout(r, 60));
      const telemetryText = document.getElementById('gfxTelemetryStrip')?.textContent?.trim() ?? '';
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise((r) => setTimeout(r, 50));
      const modalClosed = !document.getElementById('graphicsSettingsModal');
      return {
        ok: modalOpen && highShadow >= 4096 && telemetryText.length > 0 && modalClosed,
        modalOpen, highShadow, telemetryText: telemetryText.slice(0, 80), modalClosed,
      };
    })()`);
    recordCheck('e2e/graphics-settings-modal-presets-and-telemetry', gfxCheck.ok, gfxCheck);

    // 8. 30/30 physics self-test modal + Escape close.
    const selfTestCheck = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      await store.setupTabs.resetAllToBaseline();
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

    // 9. On-demand engineering poster PNG export (non-blank + PNG magic + zero 3D texture uploads).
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

    // 10. localStorage v2 -> v3 migration across real reload (provingGround canonicalized to rig).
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
    await navigateAndWait(cdp, server.origin + '/', true, { clearCache: true });
    const migrationCheck = await cdp.evaluate(`(() => {
      const store = window.__FS01_WORKSTATION__.store;
      return {
        wheelRateF: store.setupTabs.setup().wheelRateF,
        tireCompound: store.setupTabs.setup().tireCompound,
        venue: store.excitationTabs.condition().venue,
        migratedFromProvingGround: store.excitationTabs.migratedFromProvingGround(),
        surfaceGrip: store.excitationTabs.condition().surfaceGrip,
        speedKph: store.excitationTabs.condition().speedKph,
        playbackRate: store.playbackRate(),
        opaqueBody: store.rigViewport.overlayVisibility().opaqueBody,
        probe: window.__FS01_R4_PROBE__.snapshot(),
      };
    })()`);
    recordCheck(
      'e2e/localStorage-v2-to-v3-migration-and-rig-canonicalization',
      migrationCheck.wheelRateF === 205
        && migrationCheck.tireCompound === 'C5'
        && migrationCheck.venue === 'rig'
        && migrationCheck.migratedFromProvingGround === true
        && migrationCheck.surfaceGrip === 1.25
        && migrationCheck.speedKph === 190
        && migrationCheck.playbackRate === 0.5
        && migrationCheck.opaqueBody === false
        && migrationCheck.probe.canvas2dTextureUploads === 0,
      migrationCheck,
    );

    // 11. Zero errors across page/console/worker/log/network/http/server.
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
    label: 'R4-1 v0.9.0 Workstation Verification',
    checks,
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
