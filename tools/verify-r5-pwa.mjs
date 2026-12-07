#!/usr/bin/env node
/**
 * R5-2 Incremental PWA Offline & Persistence Gate (v5.4 / R5-G06 / R5-G07)
 *
 * Verifies without duplicating full R3/R4 suites or adding external dependencies:
 * 1. Static dist/sw.js precache manifest completeness, determinism, and zero remote URLs.
 * 2. Strict deferred SW registration (R5-G07): navigator.serviceWorker.register() is NEVER
 *    called before fs01-shell-ready / fs01-app-ready, and occurs strictly after fs01-app-ready.
 * 3. True offline reload (CDP Network.emulateNetworkConditions({ offline: true }) + upstream
 *    HTTP server shut down) preserves COOP/COEP/CORP -> crossOriginIsolated === true &
 *    SharedArrayBuffer usable & transportMode === 'shared', restores persisted setup/condition/view
 *    100%, and runs live physics stepping, replay seek, oscilloscope 100 Hz sampling, and
 *    .fs01replay round-trip offline with 0 page/console/worker errors and 0 external requests.
 * 4. Non-isolated static host (no COOP/COEP headers) automatically falls back to §6.3
 *    transportMode === 'transferable' with full simulation functionality.
 * 5. Local production preview entry (`vite preview`) smoke test + zero external network requests.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCdpSession, waitForBootMilestones } from './lib/cdp.mjs';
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

/**
 * Injected via Page.addScriptToEvaluateOnNewDocument before any page script executes.
 * Captures exact timing & boot-milestone state whenever navigator.serviceWorker.register() runs.
 */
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
    && ktx2Count >= 19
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
    // Phase 1: Initial online load + strict deferred SW registration timing check (R5-G07)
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

    // Phase 2: Mutate setup / condition / graphics settings and verify persistence before going offline
    const persistedBefore = await cdp.evaluate(`(async () => {
      const store = window.__FS01_WORKSTATION__.store;
      await store.setupTabs.updateSetupField('wheelRateF', 188);
      await store.setupTabs.updateSetupField('rideHeightF', 26);
      await store.setupTabs.updateSetupField('aeroLevel', 77);
      await store.setupTabs.updateSetupField('tireCompound', 'C5');
      await store.excitationTabs.updateCondition({
        regime: 'cruise',
        speedKph: 210,
        surfaceGrip: 1.32,
      });
      store.oscilloscopeStack.setUnits('kg');
      await store.setPlaybackRate(0.5);
      await new Promise((r) => setTimeout(r, 80));
      return {
        setup: {
          wheelRateF: store.setupTabs.setup().wheelRateF,
          rideHeightF: store.setupTabs.setup().rideHeightF,
          aeroLevel: store.setupTabs.setup().aeroLevel,
          tireCompound: store.setupTabs.setup().tireCompound,
        },
        condition: {
          venue: store.excitationTabs.condition().venue,
          regime: store.excitationTabs.condition().regime,
          speedKph: store.excitationTabs.condition().speedKph,
          surfaceGrip: store.excitationTabs.condition().surfaceGrip,
        },
        view: {
          units: store.oscilloscopeStack.units(),
          playbackRate: store.playbackRate(),
        },
        storageKeysPresent: Boolean(localStorage.getItem('fs01.rig.setup.v3'))
          && Boolean(localStorage.getItem('fs01.rig.condition.v3'))
          && Boolean(localStorage.getItem('fs01.rig.view.v3')),
      };
    })()`);

    recordCheck(
      'pwa/pre-offline-settings-persisted',
      persistedBefore.storageKeysPresent
        && persistedBefore.setup.wheelRateF === 188
        && persistedBefore.condition.speedKph === 210
        && persistedBefore.view.units === 'kg'
        && persistedBefore.view.playbackRate === 0.5,
      persistedBefore,
    );

    // Phase 3: Go 100% OFFLINE — enable CDP offline emulation AND shut down the upstream HTTP server!
    const requestsBeforeOffline = server.getRequestCount();
    await cdp.send('Network.emulateNetworkConditions', {
      offline: true,
      latency: 0,
      downloadThroughput: 0,
      uploadThroughput: 0,
    });
    await server.close();

    // Reload completely offline from SW CacheStorage (ignoreCache: false so SW intercepts).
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
        backend: store.graphicsSettings.activeBackend(),
        restoredSetup: {
          wheelRateF: store.setupTabs.setup().wheelRateF,
          rideHeightF: store.setupTabs.setup().rideHeightF,
          aeroLevel: store.setupTabs.setup().aeroLevel,
          tireCompound: store.setupTabs.setup().tireCompound,
        },
        restoredCondition: {
          venue: store.excitationTabs.condition().venue,
          regime: store.excitationTabs.condition().regime,
          speedKph: store.excitationTabs.condition().speedKph,
          surfaceGrip: store.excitationTabs.condition().surfaceGrip,
        },
        restoredView: {
          units: store.oscilloscopeStack.units(),
          playbackRate: store.playbackRate(),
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
        controlledBySw: offlineDiag.controlledBySw,
        crossOriginIsolated: offlineDiag.crossOriginIsolated,
        sabOk: offlineDiag.sabOk,
        transport: offlineDiag.transport,
        backend: offlineDiag.backend,
        upstreamRequestsDuringOffline: server.getRequestCount() - requestsBeforeOffline,
      },
    );

    const persistenceRestoredOk =
      offlineDiag.restoredSetup.wheelRateF === 188
      && offlineDiag.restoredSetup.rideHeightF === 26
      && offlineDiag.restoredSetup.aeroLevel === 77
      && offlineDiag.restoredSetup.tireCompound === 'C5'
      && offlineDiag.restoredCondition.venue === 'rig'
      && offlineDiag.restoredCondition.regime === 'cruise'
      && offlineDiag.restoredCondition.speedKph === 210
      && offlineDiag.restoredCondition.surfaceGrip === 1.32
      && offlineDiag.restoredView.units === 'kg'
      && offlineDiag.restoredView.playbackRate === 0.5;
    recordCheck('pwa/offline-cross-session-persistence-restored', persistenceRestoredOk, {
      restoredSetup: offlineDiag.restoredSetup,
      restoredCondition: offlineDiag.restoredCondition,
      restoredView: offlineDiag.restoredView,
    });

    // Phase 4: Verify v0.10.0 dynamic episode solve, O(1) playback & ±10ms step (zero replay lock),
    // oscilloscope 100 Hz sampling & .fs01replay round-trip OFFLINE
    const offlineFunctional = await cdp.evaluate(`(async () => {
      const ws = window.__FS01_WORKSTATION__;
      const store = ws.store;
      const osc = window.__FS01_OSC__;
      const waitSolved = async () => {
        const dl = Date.now() + 15000;
        while (Date.now() < dl && store.physicsEpisode.status() === 'solving') {
          await new Promise((r) => setTimeout(r, 25));
        }
      };

      // 1. Solve a dynamic episode offline & play cleanly via main-thread transport
      store.transport.setPlaybackRate(1);
      const excPreset = store.excitationTabs.presets()[0];
      if (excPreset) {
        await store.excitationTabs.applyPreset(excPreset.id, { autoInject: false });
      }
      await waitSolved();
      const liveSamples = osc.controller.sampleCount();
      const tStart = store.transport.cursorTimeS();
      store.transport.play();
      const playDeadline = Date.now() + 6000;
      while (Date.now() < playDeadline && store.transport.cursorTimeS() <= tStart + 0.03) {
        await new Promise((r) => setTimeout(r, 40));
      }
      const tAfterRun = store.transport.cursorTimeS();
      store.transport.pause();
      const fbAfter = ws.getLatestFrameBuffers();
      const isFiniteOk = Boolean(fbAfter && fbAfter.core.every((v) => Number.isFinite(v)));

      // 2. O(1) ±10 ms step with zero Worker replay lock (replaySession === null)
      const tPaused = store.transport.cursorTimeS();
      store.transport.step(1);
      const tStepFwd = store.transport.cursorTimeS();
      store.transport.step(-1);
      const tStepBack1 = store.transport.cursorTimeS();
      store.transport.step(-1);
      const tStepBack2 = store.transport.cursorTimeS();
      const zeroReplayLock = store.replaySession() === null;

      // 3. Offline .fs01replay export + re-import round-trip + exitImportedFile()
      const exported = await osc.exportReplayFile('fs01replay', 'gzip', false);
      const exportBytes = exported && exported.data ? exported.data.byteLength : 0;
      let importSamples = 0;
      let seriesSamples = 0;
      let importedSourceKind = null;
      if (exported && exported.data) {
        const imported = await osc.importReplayFile(exported.data);
        importSamples = imported?.session?.sampleCount ?? 0;
        seriesSamples = imported?.series?.sampleCount ?? 0;
        importedSourceKind = store.physicsEpisode.sourceKind();
      }
      await store.physicsEpisode.exitImportedFile();
      const exitedImported = store.physicsEpisode.sourceKind() === 'live-experiment' && store.replaySession() === null;

      return {
        episodeMode: store.physicsEpisode.mode(),
        timeDeltaSec: Number((tAfterRun - tStart).toFixed(4)),
        liveSamples,
        isFiniteOk,
        dtFwdMs: Number(((tStepFwd - tPaused) * 1000).toFixed(3)),
        dtBack1Ms: Number(((tStepBack1 - tStepFwd) * 1000).toFixed(3)),
        dtBack2Ms: Number(((tStepBack2 - tStepBack1) * 1000).toFixed(3)),
        zeroReplayLock,
        exportBytes,
        importSamples,
        seriesSamples,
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
      && offlineFunctional.zeroReplayLock
      && offlineFunctional.exportBytes > 128
      && offlineFunctional.importSamples > 0
      && offlineFunctional.seriesSamples === offlineFunctional.importSamples
      && offlineFunctional.importedSourceKind === 'imported-file'
      && offlineFunctional.exitedImported;
    recordCheck('pwa/offline-sim-replay-oscilloscope-functional', functionalOk, offlineFunctional);

    // Filter out browser-spec background SW soft-update check for /sw.js while offline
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
        await store.excitationTabs.applyPreset(excPreset.id, { autoInject: false });
      }
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && store.physicsEpisode.status() === 'solving') {
        await new Promise((r) => setTimeout(r, 25));
      }
      store.transport.step(5);
      const fb = ws.getLatestFrameBuffers();
      return {
        crossOriginIsolated: window.crossOriginIsolated === true,
        transport: store.transportMode(),
        backend: store.graphicsSettings.activeBackend(),
        episodeMode: store.physicsEpisode.mode(),
        sampleCount: store.oscilloscopeStack.sampleCount(),
        cursorSampleIndex: store.transport.cursorSampleIndex(),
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
      try { process.kill(-preview.pid, signal); return; } catch { /* fallback below */ }
    }
    try { preview.kill(signal); } catch { /* ignore */ }
  };

  const stopPreview = async () => {
    killPreviewTree('SIGTERM');
    await sleep(150);
    killPreviewTree('SIGKILL');
    try { preview.stdout.destroy(); } catch { /* ignore */ }
    try { preview.stderr.destroy(); } catch { /* ignore */ }
    try { preview.unref(); } catch { /* ignore */ }
    activeCleanups.delete(stopPreview);
  };
  activeCleanups.add(stopPreview);

  let cdp = null;
  try {
    // Wait for vite preview HTTP readiness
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
        // retry
      }
      await sleep(100);
    }
    assert(ready, `vite preview failed to start on ${origin}: ${previewLog}`);

    // Verify key production preview endpoints & headers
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

    // Browser smoke against vite preview
    cdp = await launchCdpChrome(chromePath, origin, 1280, 800);
    await cdp.send('Page.navigate', { url: origin + '/' });
    const boot = await waitForAppReady(cdp);
    const swState = await waitForActivatedServiceWorker(cdp);
    const swProbe = await cdp.evaluate('window.__FS01_R5_SW_PROBE__.snapshot()');
    const runtimeDiag = await cdp.evaluate(`({
      crossOriginIsolated: window.crossOriginIsolated === true,
      transport: window.__FS01_WORKSTATION__.store.transportMode(),
      backend: window.__FS01_WORKSTATION__.store.graphicsSettings.activeBackend(),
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
      label: 'R5-2 PWA Verification',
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
