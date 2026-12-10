#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCdpSession, quiesceGpuQueue, waitForBootMilestones } from './lib/cdp.mjs';
import { browserGate, createWatchdog, getChromeCliVersion, sleep } from './lib/chrome.mjs';
import { assert, createGateRecorder, errorInfo, finalizeGateReport } from './lib/gate-report.mjs';
import { allocateFreePort, startStaticServer as startLocalStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DIST_DIR = resolve(ROOT, 'apps/web/dist');
const REPORT_DIR = resolve(ROOT, 'target/.tmp-review');
const REPORT_PATH = resolve(REPORT_DIR, 'r5-pwa-report.json');

const gate = createGateRecorder({ logDetailOnPass: true });
const checks = gate.checks;
const recordCheck = gate.record;

const SW_TIMING_PROBE = `(() => {
  const probe = {
    calls: [],
    snapshot() {
      return {
        calls: this.calls.map((c) => ({ ...c })),
      };
    },
  };
  if (typeof navigator !== 'undefined' && navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
    const origRegister = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = function (scriptURL, options) {
      const boot = window.__FS01_BOOT__ || null;
      const shellMarks = performance.getEntriesByName('fs01-shell-ready');
      const appMarks = performance.getEntriesByName('fs01-app-ready');
      probe.calls.push({
        calledAtMs: performance.now(),
        scriptURL: String(scriptURL),
        scope: options && options.scope ? String(options.scope) : null,
        shellReadyMsAtCall: boot && typeof boot.shellReadyMs === 'number' ? boot.shellReadyMs : null,
        appReadyMsAtCall: boot && typeof boot.appReadyMs === 'number' ? boot.appReadyMs : null,
        hasShellReadyMarkAtCall: shellMarks.length > 0,
        hasAppReadyMarkAtCall: appMarks.length > 0,
      });
      return origRegister(scriptURL, options);
    };
  }
  Object.defineProperty(window, '__FS01_R5_SW_PROBE__', {
    value: probe,
    configurable: false,
    enumerable: true,
    writable: false,
  });
})();`;

async function walkFiles(dir, root = dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(abs, root)));
    } else if (entry.isFile()) {
      out.push('/' + relative(root, abs).split(sep).join('/'));
    }
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const activeCleanups = new Set();

async function startStaticServer(rootDir, { crossOriginIsolation = true } = {}) {
  return startLocalStaticServer(rootDir, {
    crossOriginIsolation,
    cacheControl: (pathname) => (pathname === '/sw.js' ? 'no-cache' : 'public, max-age=60'),
    extraHeaders: (pathname) => (pathname === '/sw.js' ? { 'Service-Worker-Allowed': '/' } : null),
    errorIsolationHeaders: false,
  });
}

async function launchCdpChrome(chromePath, allowedOrigin, width = 1280, height = 800) {
  return launchCdpSession({
    chromePath,
    profilePrefix: 'fs-r5-pwa-',
    width,
    height,
    gpuMode: 'webgpu-auto',
    stderrLimit: 12000,
    disableCache: false,
    autoAttachWorkers: true,
    initScript: SW_TIMING_PROBE,
    allowedOrigin,
    cleanups: activeCleanups,
  });
}

async function waitForAppReady(cdp, timeoutMs = 60000) {
  return waitForBootMilestones(cdp, {
    waitForAppReady: true,
    timeoutMs,
    pollMs: 40,
    includePwaDiag: true,
  });
}

async function waitForActivatedServiceWorker(cdp, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = await cdp.evaluate(`(async () => {
      if (!navigator.serviceWorker) return { supported: false };
      const pwa = window.__FS01_PWA__ || null;
      const reg = await navigator.serviceWorker.getRegistration('/');
      const active = reg && reg.active ? { state: reg.active.state, scriptURL: reg.active.scriptURL } : null;
      const controller = navigator.serviceWorker.controller
        ? { state: navigator.serviceWorker.controller.state, scriptURL: navigator.serviceWorker.controller.scriptURL }
        : null;
      let swStatus = null;
      const targetSw = reg?.active || navigator.serviceWorker.controller;
      if (targetSw && targetSw.state === 'activated') {
        swStatus = await new Promise((resolve) => {
          const ch = new MessageChannel();
          const timer = setTimeout(() => resolve(null), 2000);
          ch.port1.onmessage = (ev) => {
            clearTimeout(timer);
            resolve(ev.data);
          };
          targetSw.postMessage({ type: 'FS01_SW_STATUS' }, [ch.port2]);
        });
      }
      return {
        supported: true,
        pwa,
        active,
        controller,
        swStatus,
      };
    })()`).catch(() => null);

    if (
      state?.active?.state === 'activated'
      && state?.controller?.state === 'activated'
      && state?.swStatus
      && state.swStatus.expectedCount > 0
      && state.swStatus.cachedCount >= state.swStatus.expectedCount
    ) {
      return state;
    }
    await sleep(100);
  }
  const finalDiag = await cdp.evaluate(`(async () => ({
    pwa: window.__FS01_PWA__ || null,
    probe: window.__FS01_R5_SW_PROBE__?.snapshot?.() || null,
    reg: Boolean(await navigator.serviceWorker?.getRegistration?.('/')),
    controller: Boolean(navigator.serviceWorker?.controller),
  }))()`).catch(() => null);
  throw new Error(`Timed out waiting for activated SW & full precache: ${JSON.stringify(finalDiag)}`);
}

async function verifyStaticDistPwaBundle() {
  assert(existsSync(join(DIST_DIR, 'index.html')), `apps/web/dist missing at ${DIST_DIR}; run pnpm -r build first`);
  assert(existsSync(join(DIST_DIR, 'sw.js')), 'apps/web/dist/sw.js missing');
  assert(existsSync(join(DIST_DIR, 'manifest.webmanifest')), 'apps/web/dist/manifest.webmanifest missing');

  const swText = await readFile(join(DIST_DIR, 'sw.js'), 'utf8');
  const htmlText = await readFile(join(DIST_DIR, 'index.html'), 'utf8');
  const manifestText = await readFile(join(DIST_DIR, 'manifest.webmanifest'), 'utf8');
  const manifest = JSON.parse(manifestText);

  const versionMatch = /const PRECACHE_VERSION = '([^']+)';/.exec(swText);
  const assetsMatch = /const PRECACHE_ASSETS = (\[[\s\S]*?\]);/.exec(swText);
  assert(versionMatch && assetsMatch, 'Could not parse PRECACHE_VERSION / PRECACHE_ASSETS from dist/sw.js');
  const version = versionMatch[1];
  const precacheAssets = JSON.parse(assetsMatch[1]);

  const diskFiles = (await walkFiles(DIST_DIR)).filter((f) => f !== '/sw.js' && !f.endsWith('.map'));
  const missingFromPrecache = diskFiles.filter((f) => !precacheAssets.includes(f));
  const extraInPrecache = precacheAssets.filter((f) => !diskFiles.includes(f));
  const remoteInPrecache = precacheAssets.filter((f) => /^(?:https?:|\/\/)/i.test(f));

  const ktx2Count = precacheAssets.filter((f) => f.endsWith('.ktx2')).length;
  const wasmCount = precacheAssets.filter((f) => f.endsWith('.wasm')).length;
  const jsChunkAssets = precacheAssets.filter((f) => f.startsWith('/assets/') && !f.startsWith('/assets/basis/') && f.endsWith('.js'));
  const requiredLazyChunkPrefixes = [
    '/assets/CarpetSweepWorkspace-',
    '/assets/GraphicsSettingsModal-',
    '/assets/SelfTestModal-',
    '/assets/SketchPlateViewer-',
  ];
  const missingLazyChunks = requiredLazyChunkPrefixes.filter(
    (prefix) => !jsChunkAssets.some((assetPath) => assetPath.startsWith(prefix)),
  );
  const hasGlb = precacheAssets.includes('/assets/fs01-2026-car.glb');
  const hasEnv = precacheAssets.includes('/assets/studio-env.bin');
  const hasR2Manifest = precacheAssets.includes('/assets/manifest.v1.json');
  const hasWebManifest = precacheAssets.includes('/manifest.webmanifest');
  const hasIndexHtml = precacheAssets.includes('/index.html');
  const hasNoPlaceholders = !swText.includes('__FS01_PRECACHE_VERSION__') && !swText.includes('__FS01_PRECACHE_MANIFEST__');
  const hasTwoGenCacheBuffer = /const MAX_RETAINED_PREVIOUS_CACHES = 1;/.test(swText);
  const zeroExternalInHtmlAndManifest = !/https?:\/\//i.test(htmlText) && !/https?:\/\//i.test(manifestText);

  const ok =
    hasNoPlaceholders
    && hasTwoGenCacheBuffer
    && missingFromPrecache.length === 0
    && extraInPrecache.length === 0
    && remoteInPrecache.length === 0
    && missingLazyChunks.length === 0
    && ktx2Count >= 14
    && wasmCount >= 2
    && hasGlb
    && hasEnv
    && hasR2Manifest
    && hasWebManifest
    && hasIndexHtml
    && zeroExternalInHtmlAndManifest
    && Array.isArray(manifest.icons)
    && manifest.icons.length >= 3;

  const summary = {
    version,
    precacheAssetCount: precacheAssets.length,
    diskAssetCount: diskFiles.length,
    jsChunkCount: jsChunkAssets.length,
    missingLazyChunks,
    ktx2Count,
    wasmCount,
    missingFromPrecache,
    extraInPrecache,
    remoteInPrecache,
    hasNoPlaceholders,
    hasTwoGenCacheBuffer,
    zeroExternalInHtmlAndManifest,
  };
  recordCheck('static/dist-sw-precache-complete-and-local-only', ok, summary);
  return summary;
}

async function runIsolatedOfflineSuite(chromePath) {
  const server = await startStaticServer(DIST_DIR, { crossOriginIsolation: true });
  const cdp = await launchCdpChrome(chromePath, server.origin, 1280, 800);

  try {
    await cdp.send('Page.navigate', { url: server.origin + '/' });
    const firstBoot = await waitForAppReady(cdp);
    const swState = await waitForActivatedServiceWorker(cdp);
    const swProbe = await cdp.evaluate('window.__FS01_R5_SW_PROBE__.snapshot()');

    const firstCall = swProbe.calls[0] ?? null;
    const retainedPrevCaches = Array.isArray(swState.swStatus.retainedPreviousCaches)
      ? swState.swStatus.retainedPreviousCaches
      : [];
    const twoGenBudgetOk =
      swState.swStatus.maxRetainedPreviousCaches === 1
      && retainedPrevCaches.length <= 1;
    const deferredOk =
      swProbe.calls.length === 1
      && firstCall !== null
      && firstCall.hasShellReadyMarkAtCall === true
      && firstCall.hasAppReadyMarkAtCall === true
      && typeof firstCall.appReadyMsAtCall === 'number'
      && firstCall.calledAtMs > firstBoot.shellReadyMs
      && firstCall.calledAtMs > firstBoot.appReadyMs
      && twoGenBudgetOk;

    recordCheck('pwa/deferred-sw-registration-after-app-ready', deferredOk, {
      shellReadyMs: Number(firstBoot.shellReadyMs.toFixed(2)),
      appReadyMs: Number(firstBoot.appReadyMs.toFixed(2)),
      registerCalledAtMs: firstCall ? Number(firstCall.calledAtMs.toFixed(2)) : null,
      delayAfterAppReadyMs: firstCall ? Number((firstCall.calledAtMs - firstBoot.appReadyMs).toFixed(2)) : null,
      callCount: swProbe.calls.length,
      swVersion: swState.swStatus.version,
      cachedCount: swState.swStatus.cachedCount,
      expectedCount: swState.swStatus.expectedCount,
      maxRetainedPreviousCaches: swState.swStatus.maxRetainedPreviousCaches ?? null,
      retainedPreviousCaches: retainedPrevCaches,
    });

    const persistedBefore = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      store.setupTabs.updateSetupField('torsionRateF', 1650);
      store.setupTabs.updateSetupField('rodLengthDeltaMmF', 2.0);
      store.setupTabs.updateSetupField('aeroLevel', 77);
      store.setupTabs.updateSetupField('tireCompound', 'C5');
      store.excitationTabs.updateBoundary({
        speedKph: 210,
        surfaceGrip: 1.32,
        speedHold: true,
      });
      store.oscilloscopeStack.setUnits('kg');
      store.overlays.setOverlay('opaqueBody', false);
      const dl = Date.now() + 15000;
      while (Date.now() < dl && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 80));
      return {
        setup: {
          torsionRateF: store.setupTabs.setup().torsionRateF,
          rodLengthDeltaMmF: store.setupTabs.setup().rodLengthDeltaMmF,
          aeroLevel: store.setupTabs.setup().aeroLevel,
          tireCompound: store.setupTabs.setup().tireCompound,
        },
        boundary: {
          speedKph: store.excitationTabs.boundary().speedKph,
          surfaceGrip: store.excitationTabs.boundary().surfaceGrip,
          speedHold: store.excitationTabs.boundary().speedHold,
        },
        view: {
          units: store.oscilloscopeStack.units(),
          opaqueBody: store.overlays.overlays().opaqueBody,
        },
        storageKeysPresent: Boolean(localStorage.getItem('fs01.v011.physics-input'))
          && Boolean(localStorage.getItem('fs01.v011.scene-overlays'))
          && Boolean(localStorage.getItem('fs01.v011.display-preferences')),
      };
    })()`);

    recordCheck(
      'pwa/pre-offline-settings-persisted',
      persistedBefore.storageKeysPresent
        && persistedBefore.setup.torsionRateF === 1650
        && persistedBefore.boundary.speedKph === 210
        && persistedBefore.view.units === 'kg'
        && persistedBefore.view.opaqueBody === false,
      persistedBefore,
    );

    const requestsBeforeOffline = server.getRequestCount();
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await server.close();

    const preOfflineGpuDrain = await quiesceGpuQueue(cdp, { settleFrames: 2 });
    await cdp.send('Page.reload', { ignoreCache: false });
    const offlineBoot = await waitForAppReady(cdp);

    const offlineDiag = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      let sabOk = false;
      try {
        sabOk = typeof SharedArrayBuffer === 'function' && new SharedArrayBuffer(64).byteLength === 64;
      } catch {
        sabOk = false;
      }
      return {
        controlledBySw: Boolean(navigator.serviceWorker && navigator.serviceWorker.controller),
        crossOriginIsolated: window.crossOriginIsolated === true,
        sabOk,
        transport: store.transportMode(),
        backend: store.viewport.activeBackend(),
        restoredSetup: {
          torsionRateF: store.setupTabs.setup().torsionRateF,
          rodLengthDeltaMmF: store.setupTabs.setup().rodLengthDeltaMmF,
          aeroLevel: store.setupTabs.setup().aeroLevel,
          tireCompound: store.setupTabs.setup().tireCompound,
        },
        restoredBoundary: {
          speedKph: store.excitationTabs.boundary().speedKph,
          surfaceGrip: store.excitationTabs.boundary().surfaceGrip,
          speedHold: store.excitationTabs.boundary().speedHold,
        },
        restoredView: {
          units: store.oscilloscopeStack.units(),
          opaqueBody: store.overlays.overlays().opaqueBody,
        },
      };
    })()`);

    recordCheck(
      'pwa/offline-reload-boot-and-coop-coep-isolation',
      typeof offlineBoot.shellReadyMs === 'number'
        && typeof offlineBoot.appReadyMs === 'number'
        && offlineDiag.controlledBySw
        && offlineDiag.crossOriginIsolated
        && offlineDiag.sabOk
        && offlineDiag.transport === 'shared'
        && server.getRequestCount() === requestsBeforeOffline,
      {
        offlineShellReadyMs: Number(offlineBoot.shellReadyMs.toFixed(2)),
        offlineAppReadyMs: Number(offlineBoot.appReadyMs.toFixed(2)),
        preOfflineGpuDrainMs: preOfflineGpuDrain.drainedMs,
        controlledBySw: offlineDiag.controlledBySw,
        crossOriginIsolated: offlineDiag.crossOriginIsolated,
        sabOk: offlineDiag.sabOk,
        transport: offlineDiag.transport,
        backend: offlineDiag.backend,
        upstreamRequestsDuringOffline: server.getRequestCount() - requestsBeforeOffline,
      },
    );

    const persistenceRestoredOk =
      offlineDiag.restoredSetup.torsionRateF === 1650
      && offlineDiag.restoredSetup.rodLengthDeltaMmF === 2.0
      && offlineDiag.restoredSetup.aeroLevel === 77
      && offlineDiag.restoredSetup.tireCompound === 'C5'
      && offlineDiag.restoredBoundary.speedKph === 210
      && offlineDiag.restoredBoundary.surfaceGrip === 1.32
      && offlineDiag.restoredBoundary.speedHold === true
      && offlineDiag.restoredView.units === 'kg'
      && offlineDiag.restoredView.opaqueBody === false;
    recordCheck('pwa/offline-cross-session-persistence-restored', persistenceRestoredOk, {
      restoredSetup: offlineDiag.restoredSetup,
      restoredBoundary: offlineDiag.restoredBoundary,
      restoredView: offlineDiag.restoredView,
    });

    const offlineFunctional = await cdp.evaluate(`(async () => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
      const osc = window.__FS01_OSC__;
      const waitSolved = async () => {
        const dl = Date.now() + 20000;
        while (Date.now() < dl && store.physics.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
      };

      store.playback.setRate(1);
      const excPreset = store.excitationTabs.presets()[0];
      if (excPreset) {
        store.excitationTabs.applyPreset(excPreset.id);
      }
      await waitSolved();
      const liveSamples = osc.controller.sampleCount();
      const tStart = store.playback.cursorTimeS();
      store.playback.play();
      const playDeadline = Date.now() + 6000;
      while (Date.now() < playDeadline && store.playback.cursorTimeS() <= tStart + 0.03) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const tAfterRun = store.playback.cursorTimeS();
      store.playback.pause();
      const fbAfter = ws.getLatestFrameBuffers();
      const isFiniteOk = Boolean(fbAfter && fbAfter.core.every((v) => Number.isFinite(v)));

      const snappedSampleIdx = Math.max(2, store.playback.cursorSampleIndex());
      store.playback.seekSample(snappedSampleIdx);
      const tPaused = store.playback.cursorTimeS();
      store.playback.step(1);
      const tStepFwd = store.playback.cursorTimeS();
      store.playback.step(-1);
      const tStepBack1 = store.playback.cursorTimeS();
      store.playback.step(-1);
      const tStepBack2 = store.playback.cursorTimeS();

      const exported = await osc.exportReplayFile('fs01replay', 'gzip', false);
      const exportBytes = exported && exported.data ? exported.data.byteLength : 0;
      let importedSamples = 0;
      let importedSourceKind = null;
      if (exported && exported.data) {
        const imported = await osc.importReplayFile(exported.data, 'offline-test.fs01replay');
        importedSamples = imported?.bundle?.tracks?.[0]?.sampleCount ?? 0;
        importedSourceKind = store.physics.sourceKind();
      }
      store.physics.exitImportedFile();
      await waitSolved();
      const exitedImported = store.physics.sourceKind() === 'live-experiment';

      return {
        episodeMode: store.physics.mode(),
        timeDeltaSec: Number((tAfterRun - tStart).toFixed(4)),
        liveSamples,
        isFiniteOk,
        dtFwdMs: Number(((tStepFwd - tPaused) * 1000).toFixed(3)),
        dtBack1Ms: Number(((tStepBack1 - tStepFwd) * 1000).toFixed(3)),
        dtBack2Ms: Number(((tStepBack2 - tStepBack1) * 1000).toFixed(3)),
        exportBytes,
        importedSamples,
        importedSourceKind,
        exitedImported,
      };
    })()`);

    const functionalOk =
      offlineFunctional.episodeMode === 'dynamic'
      && offlineFunctional.timeDeltaSec > 0
      && offlineFunctional.liveSamples >= 20
      && offlineFunctional.isFiniteOk
      && Math.abs(offlineFunctional.dtFwdMs - 10.0) <= 0.5
      && Math.abs(offlineFunctional.dtBack1Ms + 10.0) <= 0.5
      && Math.abs(offlineFunctional.dtBack2Ms + 10.0) <= 0.5
      && offlineFunctional.exportBytes > 128
      && offlineFunctional.importedSamples === offlineFunctional.liveSamples
      && offlineFunctional.importedSourceKind === 'imported-file'
      && offlineFunctional.exitedImported;
    recordCheck('pwa/offline-sim-replay-oscilloscope-functional', functionalOk, offlineFunctional);

    const offlineLazyViews = await cdp.evaluate(`(async () => {
      const waitForEl = async (selector, timeoutMs = 5000) => {
        const dl = Date.now() + timeoutMs;
        while (Date.now() < dl) {
          const el = document.querySelector(selector);
          if (el) return el;
          await new Promise((r) => setTimeout(r, 20));
        }
        return null;
      };
      const store = window.__FS01_WORKSTATION__.store;

      document.getElementById('btnGfxModal')?.click();
      const gfxMounted = Boolean(await waitForEl('#graphicsSettingsModal'));
      document.getElementById('btnApplyGfx')?.click();
      await new Promise((r) => setTimeout(r, 20));
      const gfxClosed = !document.getElementById('graphicsSettingsModal');

      document.getElementById('btnSelfTest')?.click();
      const selfTestMounted = Boolean(await waitForEl('#selfTestModal'));
      const dlSelfTest = Date.now() + 15000;
      while (Date.now() < dlSelfTest && store.selfTestLoading()) {
        await new Promise((r) => setTimeout(r, 25));
      }
      document.getElementById('btnCloseSelfTestModal')?.click();
      await new Promise((r) => setTimeout(r, 20));
      const selfTestClosed = !document.getElementById('selfTestModal');

      document.getElementById('wsHeatmapBtn')?.click();
      const sweepMounted = Boolean(await waitForEl('#carpetSweepWorkspace'));
      document.getElementById('btnBackToRig')?.click();
      await new Promise((r) => setTimeout(r, 20));
      const backToRig = store.workspaceMode() === 'rig' && !document.getElementById('carpetSweepWorkspace');

      store.setLeftBenchMode('setup');
      store.setupTabs.openTab('frontTorsion');
      const sketchMounted = Boolean(await waitForEl('#sketchPlateCard'));
      const hasSketchPlaceholder = Boolean(await waitForEl('[data-sketch-placeholder="frontTorsion"]'));
      store.setupTabs.closeTab('frontTorsion');

      return {
        gfxMounted,
        gfxClosed,
        selfTestMounted,
        selfTestClosed,
        sweepMounted,
        backToRig,
        sketchMounted,
        hasSketchPlaceholder,
      };
    })()`);

    const lazyViewsOfflineOk =
      offlineLazyViews.gfxMounted
      && offlineLazyViews.gfxClosed
      && offlineLazyViews.selfTestMounted
      && offlineLazyViews.selfTestClosed
      && offlineLazyViews.sweepMounted
      && offlineLazyViews.backToRig
      && offlineLazyViews.sketchMounted
      && offlineLazyViews.hasSketchPlaceholder
      && server.getRequestCount() === requestsBeforeOffline;
    recordCheck('pwa/offline-lazy-secondary-views-zero-network', lazyViewsOfflineOk, {
      ...offlineLazyViews,
      upstreamRequestsDuringOffline: server.getRequestCount() - requestsBeforeOffline,
    });

    const unexpectedNetFailures = cdp.networkFailures.filter((f) => !f.url.endsWith('/sw.js'));
    const errorsOk =
      cdp.pageErrors.length === 0
      && cdp.consoleErrors.length === 0
      && cdp.workerErrors.length === 0
      && cdp.logErrors.length === 0
      && cdp.httpErrors.length === 0
      && unexpectedNetFailures.length === 0
      && server.serverErrors.length === 0
      && cdp.externalRequests.length === 0;
    recordCheck('pwa/offline-zero-errors-and-zero-external-requests', errorsOk, {
      pageErrors: cdp.pageErrors,
      consoleErrors: cdp.consoleErrors,
      workerErrors: cdp.workerErrors,
      logErrors: cdp.logErrors,
      httpErrors: cdp.httpErrors,
      unexpectedNetFailures,
      ignoredSwSoftUpdateChecks: cdp.networkFailures.length - unexpectedNetFailures.length,
      serverErrors: server.serverErrors,
      externalRequests: cdp.externalRequests,
      totalRequestsObserved: cdp.requestUrls.length,
    });

    return {
      firstBoot,
      offlineBoot,
      swState: swState.swStatus,
      offlineDiag,
      offlineFunctional,
    };
  } finally {
    await cdp.close();
    await server.close();
  }
}

async function runNonIsolatedTransferableFallbackSuite(chromePath) {
  const server = await startStaticServer(DIST_DIR, { crossOriginIsolation: false });
  const cdp = await launchCdpChrome(chromePath, server.origin, 1280, 800);

  try {
    await cdp.send('Page.navigate', { url: server.origin + '/' });
    const boot = await waitForAppReady(cdp);
    const diag = await cdp.evaluate(`(async () => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
      const excPreset = store.excitationTabs.presets()[0];
      if (excPreset) {
        store.excitationTabs.applyPreset(excPreset.id);
      }
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline && store.physics.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      store.playback.step(5);
      const fb = ws.getLatestFrameBuffers();
      return {
        crossOriginIsolated: window.crossOriginIsolated === true,
        transport: store.transportMode(),
        backend: store.viewport.activeBackend(),
        episodeMode: store.physics.mode(),
        sampleCount: store.oscilloscopeStack.sampleCount(),
        cursorSampleIndex: store.playback.cursorSampleIndex(),
        isFinite: Boolean(fb && fb.core.every((v) => Number.isFinite(v))),
      };
    })()`);

    const ok =
      typeof boot.shellReadyMs === 'number'
      && typeof boot.appReadyMs === 'number'
      && diag.crossOriginIsolated === false
      && diag.transport === 'transferable'
      && diag.episodeMode === 'dynamic'
      && diag.sampleCount >= 20
      && diag.cursorSampleIndex === 5
      && diag.isFinite
      && cdp.pageErrors.length === 0
      && cdp.consoleErrors.length === 0
      && cdp.workerErrors.length === 0
      && cdp.httpErrors.length === 0
      && cdp.externalRequests.length === 0;

    recordCheck('pwa/non-isolated-host-transferable-fallback', ok, {
      ...diag,
      pageErrors: cdp.pageErrors,
      consoleErrors: cdp.consoleErrors,
      workerErrors: cdp.workerErrors,
      httpErrors: cdp.httpErrors,
      externalRequests: cdp.externalRequests,
    });
    return diag;
  } finally {
    await cdp.close();
    await server.close();
  }
}

function resolveViteCliEntry() {
  const req = createRequire(import.meta.url);
  const vitePkgPath = req.resolve('vite/package.json', {
    paths: [resolve(ROOT, 'apps/web'), ROOT],
  });
  const vitePkg = JSON.parse(readFileSync(vitePkgPath, 'utf8'));
  const binRel = typeof vitePkg.bin === 'string'
    ? vitePkg.bin
    : (vitePkg.bin && typeof vitePkg.bin.vite === 'string' ? vitePkg.bin.vite : 'bin/vite.js');
  return resolve(dirname(vitePkgPath), binRel);
}

async function runVitePreviewSmokeSuite(chromePath) {
  const port = await allocateFreePort();
  const origin = `http://127.0.0.1:${port}`;
  const viteCliPath = resolveViteCliEntry();
  const detached = process.platform !== 'win32';
  const preview = spawn(
    process.execPath,
    [viteCliPath, 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { cwd: resolve(ROOT, 'apps/web'), detached, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let previewLog = '';
  let previewSpawnError = null;
  let previewExit = null;
  preview.on('error', (err) => {
    previewSpawnError = err;
  });
  preview.on('exit', (code, signal) => {
    previewExit = { code, signal };
  });
  preview.stdout.on('data', (d) => { previewLog = (previewLog + d.toString()).slice(-4000); });
  preview.stderr.on('data', (d) => { previewLog = (previewLog + d.toString()).slice(-4000); });

  const killPreviewTree = (signal) => {
    if (detached && preview.pid) {
      try { process.kill(-preview.pid, signal); return; } catch {}
    }
    try { preview.kill(signal); } catch {}
  };

  const stopPreview = async () => {
    killPreviewTree('SIGTERM');
    await sleep(150);
    killPreviewTree('SIGKILL');
    try { preview.stdout.destroy(); } catch {}
    try { preview.stderr.destroy(); } catch {}
    try { preview.unref(); } catch {}
    activeCleanups.delete(stopPreview);
  };
  activeCleanups.add(stopPreview);

  let cdp = null;
  try {
    let ready = false;
    for (let i = 0; i < 80; i += 1) {
      if (previewSpawnError) {
        throw new Error(`Failed to spawn Vite preview CLI (${viteCliPath}): ${previewSpawnError.message}`);
      }
      if (previewExit) {
        throw new Error(
          `Vite preview exited prematurely (code=${previewExit.code}, signal=${previewExit.signal}): ${previewLog}`,
        );
      }
      try {
        const res = await fetch(origin + '/');
        if (res.status === 200) {
          ready = true;
          break;
        }
      } catch {
      }
      await sleep(100);
    }
    assert(ready, `vite preview failed to start on ${origin}: ${previewLog}`);

    const endpoints = [
      '/',
      '/manifest.webmanifest',
      '/sw.js',
      '/icons/fs01-icon.svg',
      '/icons/fs01-icon-192.png',
      '/assets/manifest.v1.json',
    ];
    const headerChecks = [];
    for (const path of endpoints) {
      const res = await fetch(origin + path);
      await res.arrayBuffer();
      headerChecks.push({
        path,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        coop: res.headers.get('cross-origin-opener-policy') || '',
        coep: res.headers.get('cross-origin-embedder-policy') || '',
        corp: res.headers.get('cross-origin-resource-policy') || '',
        cacheControl: res.headers.get('cache-control') || '',
        swAllowed: res.headers.get('service-worker-allowed') || '',
      });
    }
    const swEntry = headerChecks.find((e) => e.path === '/sw.js');
    const manifestEntry = headerChecks.find((e) => e.path === '/manifest.webmanifest');
    const headersOk =
      headerChecks.every(
        (e) =>
          e.status === 200
          && e.coop === 'same-origin'
          && e.coep === 'require-corp'
          && e.corp === 'same-origin',
      )
      && Boolean(swEntry && swEntry.cacheControl.includes('no-cache') && swEntry.swAllowed === '/')
      && Boolean(manifestEntry && manifestEntry.contentType.includes('manifest+json'));

    recordCheck('preview/vite-preview-endpoints-and-headers', headersOk, headerChecks);

    cdp = await launchCdpChrome(chromePath, origin, 1280, 800);
    await cdp.send('Page.navigate', { url: origin + '/' });
    const boot = await waitForAppReady(cdp);
    const swState = await waitForActivatedServiceWorker(cdp);
    const swProbe = await cdp.evaluate('window.__FS01_R5_SW_PROBE__.snapshot()');
    const runtimeDiag = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKSTATION__.store.transportMode(),
      backend: window.__FS01_WORKSTATION__.store.viewport.activeBackend(),
      manifestHref: document.querySelector('link[rel="manifest"]')?.getAttribute('href') || null,
    })`);

    const previewOk =
      typeof boot.shellReadyMs === 'number'
      && typeof boot.appReadyMs === 'number'
      && runtimeDiag.crossOriginIsolated
      && runtimeDiag.transport === 'shared'
      && runtimeDiag.manifestHref === '/manifest.webmanifest'
      && swProbe.calls.length === 1
      && swProbe.calls[0].calledAtMs > boot.appReadyMs
      && swState.swStatus.cachedCount === swState.swStatus.expectedCount
      && cdp.pageErrors.length === 0
      && cdp.consoleErrors.length === 0
      && cdp.workerErrors.length === 0
      && cdp.httpErrors.length === 0
      && cdp.externalRequests.length === 0;

    recordCheck('preview/vite-preview-browser-smoke-zero-external', previewOk, {
      shellReadyMs: Number(boot.shellReadyMs.toFixed(2)),
      appReadyMs: Number(boot.appReadyMs.toFixed(2)),
      registerCalledAtMs: swProbe.calls[0] ? Number(swProbe.calls[0].calledAtMs.toFixed(2)) : null,
      ...runtimeDiag,
      cachedCount: swState.swStatus.cachedCount,
      externalRequests: cdp.externalRequests,
      errors: {
        page: cdp.pageErrors,
        console: cdp.consoleErrors,
        worker: cdp.workerErrors,
        http: cdp.httpErrors,
      },
    });
  } finally {
    if (cdp) await cdp.close();
    await stopPreview();
  }
}

async function main() {
  const chromePath = browserGate('verify-r5-pwa');
  const watchdog = createWatchdog({ label: 'verify-r5-pwa', cleanups: activeCleanups });
  const { cliVersion } = getChromeCliVersion(chromePath);

  const report = {
    ok: false,
    startedAt: new Date().toISOString(),
    nodeVersion: process.version,
    chromeBinary: chromePath,
    chromeVersion: cliVersion,
    staticBundle: null,
    isolatedOffline: null,
    nonIsolatedFallback: null,
    fatalError: null,
    checks: [],
  };

  let fatalError = null;
  try {
    report.staticBundle = await verifyStaticDistPwaBundle();
    report.isolatedOffline = await runIsolatedOfflineSuite(chromePath);
    report.nonIsolatedFallback = await runNonIsolatedTransferableFallbackSuite(chromePath);
    await runVitePreviewSmokeSuite(chromePath);
  } catch (error) {
    fatalError = error;
    const detail = errorInfo(error);
    report.fatalError = detail;
    recordCheck('runtime/unhandled-gate-error', false, detail);
  } finally {
    watchdog.cancel();
    report.checks = checks;
    report.ok = !fatalError && checks.length > 0 && checks.every((c) => c.ok);
    report.finishedAt = new Date().toISOString();

    await finalizeGateReport({
      reportPath: REPORT_PATH,
      report,
      label: 'R5-2 v0.11.0 PWA Verification',
      checks,
    });
  }

  if (fatalError) {
    throw fatalError;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
