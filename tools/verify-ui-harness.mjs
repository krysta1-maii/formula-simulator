#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { browserGate, launchBrowser, sleep } from './browser-runner.mjs';
import { getChromeCliVersion } from './lib/chrome.mjs';
import { assert, createGateRecorder, errorInfo, writeJsonReport } from './lib/gate-report.mjs';
import { startStaticServer } from './lib/static-server.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TMP_ROOT = resolve(ROOT, 'target/.tmp-review/ui-harness');
const SITE_ROOT = resolve(TMP_ROOT, 'site');
const REPORT_PATH = resolve(ROOT, 'target/.tmp-review/ui-harness-report.json');
const FIXTURE_PATH = resolve(ROOT, 'apps/web/test/browser/ui-harness.html');

const RIGHT_PANEL_TELEMETRY_PARITY_IDS = [
  'dynAeroDown',
  'dynAeroDrag',
  'dynHeave',
  'dynPitch',
  'dynRhF',
  'dynRhR',
  'dynRoll',
  'dynSpeedKph',
  'dynYawRate',
  'loadFL',
  'loadFR',
  'loadRL',
  'loadRR',
];

const PARAM_SLIDER_IDS = [
  'aeroBalance',
  'aeroLevel',
  'aeroRefCdA',
  'aeroRefClA',
  'arbFront',
  'arbRear',
  'bank',
  'brake',
  'brakeBias',
  'bumpStopGapF',
  'bumpStopGapR',
  'cgHeight',
  'cgLateral',
  'dampingF',
  'dampingR',
  'dryMass',
  'frontWeightPct',
  'fuelMass',
  'inertiaScale',
  'maxBrakeTorque',
  'maxDriveTorque',
  'rideHeightF',
  'rideHeightR',
  'slope',
  'speedKph',
  'steerDeg',
  'surfaceGrip',
  'targetLatG',
  'throttle',
  'trackFront',
  'trackRear',
  'wheelRadius',
  'wheelRateF',
  'wheelRateR',
  'wheelbase',
];

const CORE_SHELL_IDS = [
  'panelControls',
  'panelTelemetry',
  'viewport',
  'healthBar',
  'btnTopSimToggle',
  'btnToggleControls',
  'btnToggleTelemetry',
  'btnOscToggle',
  'btnCarpetToggle',
  'btnSelfTest',
];

const DETACHED_OSC_DOM_IDS = [
  'btnDetachedRedock',
  'detachedOscFriction',
  'detachedOscRoot',
  'detachedOscStats',
  'detachedOscWaveform',
];

const report = {
  ok: false,
  startedAt: new Date().toISOString(),
  chromeBinary: null,
  browser: null,
  server: null,
  checks: [],
  network: null,
  pageErrors: [],
  fatal: null,
};

const gate = createGateRecorder({ logDetailOnPass: true, checks: report.checks });
const check = gate.record;
let browser = null;
let httpServer = null;

async function objectCount(expression) {
  const prototype = await browser.send('Runtime.evaluate', {
    expression,
    returnByValue: false,
  });
  const prototypeObjectId = prototype.result?.objectId;
  if (!prototypeObjectId) return null;
  let objectsObjectId = null;
  try {
    const query = await browser.send('Runtime.queryObjects', { prototypeObjectId });
    objectsObjectId = query.objects?.objectId ?? null;
    if (!objectsObjectId) return null;
    const count = await browser.send('Runtime.callFunctionOn', {
      objectId: objectsObjectId,
      functionDeclaration: 'function () { return this.length; }',
      returnByValue: true,
    });
    return count.result?.value ?? null;
  } finally {
    if (objectsObjectId) await browser.send('Runtime.releaseObject', { objectId: objectsObjectId });
    await browser.send('Runtime.releaseObject', { objectId: prototypeObjectId });
  }
}

async function waitForHarnessMode(expectedMode) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const ok = await browser
      .evaluate(
        `Boolean(window.__FS01_UI_HARNESS__ && window.__FS01_UI_HARNESS__.ready && window.__FS01_UI_HARNESS__.mode === ${JSON.stringify(expectedMode)})`,
      )
      .catch(() => false);
    if (ok) return;
    await sleep(50);
  }
  throw new Error(`UI harness did not become ready in mode=${expectedMode}`);
}

async function main(chromePath) {
  report.chromeBinary = chromePath;
  assert(existsSync(chromePath), `required Chrome is missing: ${chromePath}`);
  assert(existsSync(FIXTURE_PATH), `UI harness HTML fixture is missing: ${FIXTURE_PATH}`);
  const expectedTmp = resolve(ROOT, 'target/.tmp-review/ui-harness');
  assert(
    TMP_ROOT === expectedTmp && TMP_ROOT.startsWith(resolve(ROOT, 'target/.tmp-review') + sep),
    'refusing to clean an unexpected output path',
  );

  await rm(TMP_ROOT, { recursive: true, force: true });
  await mkdir(SITE_ROOT, { recursive: true });
  report.browser = getChromeCliVersion(chromePath);

  await build({
    root: resolve(ROOT, 'apps/web'),
    configFile: resolve(ROOT, 'apps/web/vite.config.ts'),
    base: './',
    publicDir: false,
    logLevel: 'warn',
    build: {
      outDir: SITE_ROOT,
      emptyOutDir: true,
      sourcemap: false,
      rollupOptions: { input: FIXTURE_PATH },
    },
  });

  httpServer = await startStaticServer(SITE_ROOT, {
    indexFile: 'test/browser/ui-harness.html',
    cacheControl: 'no-store',
  });
  const serverOrigin = httpServer.origin;
  report.server = { origin: serverOrigin, closed: false };

  browser = await launchBrowser({
    chromePath,
    pageUrl: serverOrigin + '/',
    width: 1440,
    height: 900,
    timeoutMs: 90000,
    readyExpression:
      'Boolean(window.__FS01_UI_HARNESS__ && window.__FS01_UI_HARNESS__.ready && window.__FS01_UI_HARNESS__.mode === "workbench")',
  });
  Object.assign(report.browser, await browser.send('Browser.getVersion'));

  // 1. Verify workbench core shell, 13 parity telemetry IDs, and drawn KinematicsChart canvas.
  const workbenchProbe = await browser.evaluateJson(`(() => {
    const parityIds = ${JSON.stringify(RIGHT_PANEL_TELEMETRY_PARITY_IDS)};
    const shellIds = ${JSON.stringify(CORE_SHELL_IDS)};
    const missingShell = shellIds.filter((id) => !document.getElementById(id));
    const parity = {};
    const badParity = [];
    for (const id of parityIds) {
      const el = document.getElementById(id);
      const text = el ? String(el.textContent || '').trim() : '';
      const match = /-?\\d+(?:\\.\\d+)?/.exec(text);
      const value = match ? Number(match[0]) : Number.NaN;
      parity[id] = { text, value };
      if (!el || !Number.isFinite(value)) badParity.push({ id, text });
    }
    const canvas = document.getElementById('kinematicsCanvas');
    let nonZeroAlpha = 0;
    let width = 0;
    let height = 0;
    if (canvas instanceof HTMLCanvasElement) {
      width = canvas.width;
      height = canvas.height;
      const ctx = canvas.getContext('2d');
      if (ctx && width > 0 && height > 0) {
        const data = ctx.getImageData(0, 0, width, height).data;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] > 0) nonZeroAlpha += 1;
        }
      }
    }
    const storeKeyCount = Object.keys(window.__FS01_UI_HARNESS__.store).length;
    return {
      missingShell,
      badParity,
      parityCount: parityIds.length - badParity.length,
      kinematics: { width, height, nonZeroAlpha },
      storeKeyCount,
    };
  })()`);
  check(
    'ui/workbench-shell-and-13-parity-ids',
    workbenchProbe.missingShell.length === 0
      && workbenchProbe.badParity.length === 0
      && workbenchProbe.parityCount === 13
      && workbenchProbe.storeKeyCount === 105,
    workbenchProbe,
  );
  check(
    'ui/kinematics-canvas-drawn',
    workbenchProbe.kinematics.width > 100
      && workbenchProbe.kinematics.height > 80
      && workbenchProbe.kinematics.nonZeroAlpha > 1000,
    workbenchProbe.kinematics,
  );

  // 2. Verify all 35 ParamSlider IDs (${id} + ${id}Out) across the 3 LeftPanel tabs.
  const slidersProbe = await browser.evaluateJson(`(async () => {
    const expected = ${JSON.stringify(PARAM_SLIDER_IDS)};
    const found = new Set();
    const missingOut = [];
    for (const tab of ['setup', 'condition', 'view']) {
      window.__FS01_UI_HARNESS__.store.setActiveLeftTab(tab);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      for (const id of expected) {
        const input = document.getElementById(id);
        if (input) {
          found.add(id);
          if (!document.getElementById(id + 'Out')) missingOut.push(id + 'Out');
        }
      }
    }
    window.__FS01_UI_HARNESS__.store.setActiveLeftTab('setup');
    const missing = expected.filter((id) => !found.has(id));
    return { expectedCount: expected.length, foundCount: found.size, missing, missingOut };
  })()`);
  check(
    'ui/all-35-param-sliders-across-3-tabs',
    slidersProbe.foundCount === 35
      && slidersProbe.missing.length === 0
      && slidersProbe.missingOut.length === 0,
    slidersProbe,
  );

  // 3. Verify mock-driven transitions: OscDock, SweepModal, SelfTestModal, and capabilities toggle.
  const transitionsProbe = await browser.evaluateJson(`(async () => {
    const h = window.__FS01_UI_HARNESS__;
    const s = h.store;
    const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    // Open OscilloscopeDock + activate replay + pin baseline A so all dock controls mount.
    s.setOscilloscopeOpen(true);
    h.setReplayActive(true);
    h.pinOscBaseline();
    await waitFrame();
    const oscSelectors = [
      '#oscDock',
      '#oscWaveformCanvas',
      '#oscFrictionCanvas',
      '#btnOscPinA',
      '#btnOscClearA',
      '#btnOscCompareToggle',
      '#btnOscReturnLive',
      '[data-osc-channel="loads"]',
    ];
    const missingOsc = oscSelectors.filter((sel) => !document.querySelector(sel));

    // Capabilities toggle without __TAURI_INTERNALS__.
    const hasTauriInternals = typeof window.__TAURI_INTERNALS__ !== 'undefined';
    const beforeCapTopOpen = Boolean(document.getElementById('btnTopOpenSetup'));
    const beforeCapOscPopout = Boolean(document.getElementById('btnOscPopout'));
    h.setCapabilities({ nativeFileDialog: true, oscPopout: true });
    await waitFrame();
    const afterCapTopOpen = Boolean(document.getElementById('btnTopOpenSetup'));
    const afterCapOscPopout = Boolean(document.getElementById('btnOscPopout'));
    h.setCapabilities({ nativeFileDialog: false, oscPopout: false });
    h.setReplayActive(false);
    s.setOscilloscopeOpen(false);
    await waitFrame();

    // Open SweepModal and verify required carpet plot & control IDs.
    s.setCarpetPlotOpen(true);
    await waitFrame();
    const sweepIds = [
      'sweepModal',
      'carpetPlotCanvas',
      'sweepAxisX',
      'sweepAxisY',
      'sweepGridSize',
      'sweepManeuver',
      'sweepMetric',
      'btnSweepRun',
      'btnSweepCancel',
    ];
    const missingSweep = sweepIds.filter((id) => !document.getElementById(id));
    s.setCarpetPlotOpen(false);
    await waitFrame();

    // Open SelfTestModal and verify modal + summary mount.
    await s.runSelfTests();
    await waitFrame();
    const selfTestOpenOk = Boolean(
      document.getElementById('selfTestModal') && document.getElementById('selfTestSummary'),
    );
    s.closeSelfTestModal();
    await waitFrame();

    return {
      missingOsc,
      missingSweep,
      selfTestOpenOk,
      hasTauriInternals,
      beforeCapTopOpen,
      beforeCapOscPopout,
      afterCapTopOpen,
      afterCapOscPopout,
    };
  })()`);
  check(
    'ui/mock-driven-osc-sweep-selftest-and-capabilities',
    transitionsProbe.missingOsc.length === 0
      && transitionsProbe.missingSweep.length === 0
      && transitionsProbe.selfTestOpenOk === true
      && transitionsProbe.hasTauriInternals === false
      && transitionsProbe.beforeCapTopOpen === false
      && transitionsProbe.beforeCapOscPopout === false
      && transitionsProbe.afterCapTopOpen === true
      && transitionsProbe.afterCapOscPopout === true,
    transitionsProbe,
  );

  const workerCountWorkbench = await objectCount('window.Worker.prototype');

  // 4. Navigate to /?mode=detached and verify all 5 DETACHED_OSC_DOM_IDS.
  await browser.send('Page.navigate', { url: serverOrigin + '/?mode=detached' });
  await waitForHarnessMode('detached');
  const detachedProbe = await browser.evaluateJson(`(() => {
    const ids = ${JSON.stringify(DETACHED_OSC_DOM_IDS)};
    const missing = ids.filter((id) => !document.getElementById(id));
    return { expectedCount: ids.length, foundCount: ids.length - missing.length, missing };
  })()`);
  check(
    'ui/detached-mode-5-contract-ids',
    detachedProbe.foundCount === 5 && detachedProbe.missing.length === 0,
    detachedProbe,
  );

  const workerCountDetached = await objectCount('window.Worker.prototype');

  // 5. Runtime isolation invariants: 0 .wasm requests, 0 live Workers, 0 page/console errors.
  const pageUrls = [...browser.networkRequests];
  const wasmNetworkReqs = [
    ...pageUrls.filter((u) => u.includes('.wasm')),
    ...httpServer.serverRequests.filter((r) => r.path.includes('.wasm')).map((r) => serverOrigin + r.path),
  ];
  report.network = {
    pageRequestCount: pageUrls.length,
    serverRequestCount: httpServer.serverRequests.length,
    wasmNetworkReqs,
  };
  report.pageErrors = [...browser.pageErrors];

  check(
    'isolation/zero-wasm-requests-and-zero-workers',
    wasmNetworkReqs.length === 0 && workerCountWorkbench === 0 && workerCountDetached === 0,
    {
      wasmNetworkReqs,
      workerCountWorkbench,
      workerCountDetached,
    },
  );
  check(
    'runtime/zero-page-and-console-errors',
    browser.pageErrors.length === 0,
    { pageErrors: browser.pageErrors },
  );
}

const chromePath = browserGate('verify-ui-harness');

try {
  await main(chromePath);
} catch (error) {
  report.fatal = errorInfo(error);
  console.error('FATAL ' + JSON.stringify(report.fatal));
} finally {
  if (browser) {
    try {
      await browser.close();
    } catch (error) {
      report.checks.push({ name: 'browser/close', ok: false, detail: errorInfo(error) });
    }
  }
  if (httpServer) {
    try {
      await httpServer.close();
      if (report.server) report.server.closed = httpServer.isClosed();
    } catch (error) {
      report.checks.push({ name: 'http/close', ok: false, detail: errorInfo(error) });
    }
  }
  const serverClosed = Boolean(httpServer && httpServer.isClosed());
  report.serverClosed = serverClosed;
  report.finishedAt = new Date().toISOString();
  report.ok = !report.fatal && serverClosed && gate.allPassed();
  await writeJsonReport(REPORT_PATH, report, { trailingNewline: true });
  const passed = report.checks.filter((c) => c.ok).length;
  console.log(`\nP2-9 Standalone UI Harness: ${passed}/${report.checks.length} checks ${report.ok ? 'PASS' : 'FAIL'} -> ${REPORT_PATH}`);
  process.exitCode = report.ok ? 0 : 1;
}
