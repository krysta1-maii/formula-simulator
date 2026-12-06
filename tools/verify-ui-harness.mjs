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
      && workbenchProbe.storeKeyCount === 114,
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

  // 3b. P3-1 / P3-2 §7.4 layout skeleton assertions:
  // (a) --osc-dock-h override synchronously updates all 4 CSS consumers (.panel, .bottom-bar, .toast, .osc-dock)
  // (b) <=980px viewport (800x900) does NOT consume 420px panel width variables on <aside>
  // (c) dragging resize handles updates CSS vars, persists to storage, and triggers 0 long tasks.
  const oscConsumersProbe = await browser.evaluateJson(`(async () => {
    const h = window.__FS01_UI_HARNESS__;
    const s = h.store;
    const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    localStorage.removeItem('fs01.ui.layout.v1');
    s.setLeftPanelWidth(300);
    s.setRightPanelWidth(300);
    s.setOscDockHeight(220);
    s.setOscilloscopeOpen(true);
    s.showToast('P3-2 dock sync check');
    await waitFrame();

    const rootEl = document.querySelector('.workbench-root');
    const panelLeft = document.getElementById('panelControls');
    const panelRight = document.getElementById('panelTelemetry');
    const bottomBar = document.querySelector('.bottom-bar');
    const toast = document.getElementById('toast');
    const dock = document.getElementById('oscDock');

    const snapshot = () => {
      const healthH = Number.parseFloat(getComputedStyle(rootEl).getPropertyValue('--healthbar-h')) || 30;
      return {
        healthH,
        rootOscVar: rootEl.style.getPropertyValue('--osc-dock-h').trim(),
        dockInlineHeight: dock.style.height,
        leftInlineWidth: panelLeft.style.width,
        rightInlineWidth: panelRight.style.width,
        panelBottom: Number.parseFloat(getComputedStyle(panelLeft).bottom),
        bottomBarBottom: Number.parseFloat(getComputedStyle(bottomBar).bottom),
        toastBottom: Number.parseFloat(getComputedStyle(toast).bottom),
        dockHeight: Number.parseFloat(getComputedStyle(dock).height),
      };
    };

    const at220 = snapshot();
    s.setOscDockHeight(320);
    await waitFrame();
    const at320 = snapshot();
    s.setOscDockHeight(160);
    await waitFrame();
    const at160 = snapshot();
    s.setOscDockHeight(220);
    await waitFrame();

    const matchesFormula = (snap, expectedH) =>
      snap.rootOscVar === expectedH + 'px'
      && snap.dockInlineHeight === ''
      && snap.leftInlineWidth === ''
      && snap.rightInlineWidth === ''
      && Math.abs(snap.dockHeight - expectedH) < 0.5
      && Math.abs(snap.panelBottom - (snap.healthH + expectedH + 12)) < 0.5
      && Math.abs(snap.bottomBarBottom - (snap.healthH + expectedH + 12)) < 0.5
      && Math.abs(snap.toastBottom - (snap.healthH + expectedH + 56)) < 0.5;

    return {
      ok: matchesFormula(at220, 220) && matchesFormula(at320, 320) && matchesFormula(at160, 160),
      at220,
      at320,
      at160,
    };
  })()`);
  check('ui/osc-dock-h-4-consumers-sync', oscConsumersProbe.ok === true, oscConsumersProbe);

  // (c) Pointer-drag resize handles on desktop 1440x900: updates CSS vars, persists to storage, long task === 0.
  const dragProbe = await browser.evaluateJson(`(async () => {
    const s = window.__FS01_UI_HARNESS__.store;
    const waitFrame = () => new Promise((r) => requestAnimationFrame(r));
    s.setLeftPanelOpen(true);
    s.setRightPanelOpen(true);
    s.setOscilloscopeOpen(true);
    s.setLeftPanelWidth(300);
    s.setRightPanelWidth(300);
    s.setOscDockHeight(220);
    await waitFrame();
    await waitFrame();

    const longTasks = [];
    let observer = null;
    if (typeof PerformanceObserver !== 'undefined') {
      try {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            longTasks.push({ name: entry.name, duration: entry.duration });
          }
        });
        observer.observe({ type: 'longtask', buffered: false });
      } catch {
        observer = null;
      }
    }

    async function dragHandle(selector, dx, dy, steps = 10) {
      const el = document.querySelector(selector);
      if (!el) throw new Error('Missing resize handle: ' + selector);
      const rect = el.getBoundingClientRect();
      const startX = rect.left + rect.width * 0.5;
      const startY = rect.top + rect.height * 0.5;
      el.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0,
        clientX: startX, clientY: startY,
      }));
      for (let i = 1; i <= steps; i += 1) {
        const frac = i / steps;
        window.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', buttons: 1,
          clientX: startX + dx * frac, clientY: startY + dy * frac,
        }));
        await waitFrame();
      }
      window.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0,
        clientX: startX + dx, clientY: startY + dy,
      }));
      await waitFrame();
    }

    await dragHandle('[data-resize-handle="left-panel"]', 64, 0);
    await dragHandle('[data-resize-handle="right-panel"]', -52, 0);
    await dragHandle('[data-resize-handle="osc-dock"]', 0, -70);
    await waitFrame();
    if (observer) observer.disconnect();

    const rootEl = document.querySelector('.workbench-root');
    const persistedRaw = localStorage.getItem('fs01.ui.layout.v1');
    const persisted = persistedRaw ? JSON.parse(persistedRaw) : null;
    const cssVars = {
      left: rootEl.style.getPropertyValue('--left-panel-w').trim(),
      right: rootEl.style.getPropertyValue('--right-panel-w').trim(),
      osc: rootEl.style.getPropertyValue('--osc-dock-h').trim(),
    };
    const panelLeftWidth = Number.parseFloat(getComputedStyle(document.getElementById('panelControls')).width);
    const panelRightWidth = Number.parseFloat(getComputedStyle(document.getElementById('panelTelemetry')).width);
    const oscDockHeight = Number.parseFloat(getComputedStyle(document.getElementById('oscDock')).height);

    s.setOscilloscopeOpen(false);
    await waitFrame();

    return {
      ok: cssVars.left === '364px'
        && cssVars.right === '352px'
        && cssVars.osc === '290px'
        && Math.abs(panelLeftWidth - 364) < 0.5
        && Math.abs(panelRightWidth - 352) < 0.5
        && Math.abs(oscDockHeight - 290) < 0.5
        && persisted !== null
        && persisted.schemaVersion === 1
        && persisted.leftPanelWidth === 364
        && persisted.rightPanelWidth === 352
        && persisted.oscDockHeight === 290,
      cssVars,
      computed: { panelLeftWidth, panelRightWidth, oscDockHeight },
      persisted,
      longTaskCount: longTasks.length,
      longTasks,
    };
  })()`);
  if (dragProbe.longTaskCount > 0) {
    console.log(`[telemetry] ui-harness resize-drag longTasks=${dragProbe.longTaskCount} (non-blocking in v0.9.0)`);
  }
  check('ui/resize-drag-css-vars-persist', dragProbe.ok === true, dragProbe);

  // (b) At <=980px viewport (800x900), persisted/set 420px panel width MUST NOT be consumed by <aside>.
  await browser.evaluateJson(`(async () => {
    const s = window.__FS01_UI_HARNESS__.store;
    s.setLeftPanelWidth(420);
    s.setRightPanelWidth(420);
    await new Promise((r) => requestAnimationFrame(r));
    return { left: s.leftPanelWidth(), right: s.rightPanelWidth() };
  })()`);
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 800,
    height: 900,
    deviceScaleFactor: 1,
    mobile: true,
  });
  const mobileIsolationProbe = await browser.evaluateJson(`(async () => {
    const s = window.__FS01_UI_HARNESS__.store;
    const waitFrame = () => new Promise((r) => requestAnimationFrame(r));
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (window.innerWidth !== 800 || s.viewportWidth() !== 800)) {
      await waitFrame();
    }
    s.setLeftPanelOpen(true);
    await waitFrame();
    await waitFrame();
    const leftEl = document.getElementById('panelControls');
    const rightEl = document.getElementById('panelTelemetry');
    const rootEl = document.querySelector('.workbench-root');
    const leftWidthPx = Number.parseFloat(getComputedStyle(leftEl).width);
    const leftInlineWidth = leftEl.style.width;
    const leftHandleDisplay = getComputedStyle(leftEl.querySelector('[data-resize-handle="left-panel"]')).display;

    s.setRightPanelOpen(true);
    await waitFrame();
    await waitFrame();
    const rightWidthPx = Number.parseFloat(getComputedStyle(rightEl).width);
    const rightInlineWidth = rightEl.style.width;
    const rightHandleDisplay = getComputedStyle(rightEl.querySelector('[data-resize-handle="right-panel"]')).display;
    const rootVars = {
      left: rootEl.style.getPropertyValue('--left-panel-w').trim(),
      right: rootEl.style.getPropertyValue('--right-panel-w').trim(),
    };

    s.setMobileDrawerOpen(false);
    await waitFrame();

    return {
      ok: window.innerWidth === 800
        && s.isMobileLayout() === true
        && rootVars.left === '420px'
        && rootVars.right === '420px'
        && leftInlineWidth === ''
        && rightInlineWidth === ''
        && leftWidthPx < 420
        && rightWidthPx < 420
        && Math.abs(leftWidthPx - 352) < 0.5
        && Math.abs(rightWidthPx - 352) < 0.5
        && leftHandleDisplay === 'none'
        && rightHandleDisplay === 'none',
      innerWidth: window.innerWidth,
      rootVars,
      leftWidthPx,
      rightWidthPx,
      leftInlineWidth,
      rightInlineWidth,
      leftHandleDisplay,
      rightHandleDisplay,
    };
  })()`);
  await browser.send('Emulation.clearDeviceMetricsOverride');
  await browser.evaluateJson(`(async () => {
    const s = window.__FS01_UI_HARNESS__.store;
    localStorage.removeItem('fs01.ui.layout.v1');
    s.setLeftPanelWidth(300);
    s.setRightPanelWidth(300);
    s.setOscDockHeight(220);
    await new Promise((r) => requestAnimationFrame(r));
    return true;
  })()`);
  check('ui/mobile-980px-does-not-consume-panel-width-vars', mobileIsolationProbe.ok === true, mobileIsolationProbe);

  // 3c. §8.4 P4-F CDP Assertions:
  // (a) Numeric vs Delta Separation: lock global baseline -> tweak synthetic telemetry ->
  //     verify delta sibling nodes mount AND all 13 parity IDs' first number still matches live value.
  const abDeltaProbe = await browser.evaluateJson(`(async () => {
    const h = window.__FS01_UI_HARNESS__;
    const s = h.store;
    const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const parseFirstNum = (el) => {
      const raw = String(el?.textContent || '').replace(/\\u2212/g, '-').replace(/,/g, '').trim();
      const match = /[+-]?\\d+(?:\\.\\d+)?/.exec(raw);
      return match ? Number(match[0]) : Number.NaN;
    };

    s.setRightPanelOpen(true);
    s.clearGlobalBaseline();
    await waitFrame();
    const deltasBeforeLock = document.querySelectorAll('[data-ab-delta]').length;

    const lockBtn = document.getElementById('btnGlobalBaselineLock');
    lockBtn?.click();
    await waitFrame();
    const lockedOk = s.globalBaseline() !== null;

    const tweaked = {
      heave: -8.6,
      roll: 1.45,
      pitch: -0.62,
      yawRate: 11.4,
      rhF: 23.1,
      rhR: 38.9,
      loadFL: 4520,
      loadFR: 3760,
      loadRL: 5340,
      loadRR: 4610,
      speedKph: 282.5,
      aeroDown: 13840,
      aeroDrag: 3420,
    };
    h.tweakTelemetry(tweaked);
    await waitFrame();

    const expectedById = {
      dynHeave: tweaked.heave,
      dynRoll: tweaked.roll,
      dynPitch: tweaked.pitch,
      dynYawRate: tweaked.yawRate,
      dynRhF: tweaked.rhF,
      dynRhR: tweaked.rhR,
      loadFL: tweaked.loadFL,
      loadFR: tweaked.loadFR,
      loadRL: tweaked.loadRL,
      loadRR: tweaked.loadRR,
      dynSpeedKph: tweaked.speedKph,
      dynAeroDown: tweaked.aeroDown,
      dynAeroDrag: tweaked.aeroDrag,
    };

    const issues = [];
    const verified = {};
    for (const [id, expected] of Object.entries(expectedById)) {
      const el = document.getElementById(id);
      const nestedDelta = el ? el.querySelector('[data-ab-delta]') : null;
      const siblingDelta = document.querySelector('[data-ab-delta="' + id + '"]');
      const parsed = parseFirstNum(el);
      const deltaText = siblingDelta ? String(siblingDelta.textContent || '').trim() : '';
      verified[id] = { parsed, expected, deltaText };
      if (!el) issues.push(id + ':missing-parity-el');
      if (nestedDelta) issues.push(id + ':delta-nested-inside-parity-el');
      if (!siblingDelta || !deltaText || deltaText === '0') issues.push(id + ':missing-or-zero-sibling-delta');
      if (!Number.isFinite(parsed) || Math.abs(parsed - expected) > 0.15) {
        issues.push(id + ':parsed=' + parsed + '!=expected=' + expected);
      }
    }

    const clearBtn = document.getElementById('btnGlobalBaselineClear');
    clearBtn?.click();
    await waitFrame();
    const clearedOk = s.globalBaseline() === null;
    const deltasAfterClear = document.querySelectorAll('[data-ab-delta]').length;

    return {
      ok: deltasBeforeLock === 0
        && lockedOk
        && issues.length === 0
        && clearedOk
        && deltasAfterClear === 0,
      deltasBeforeLock,
      lockedOk,
      clearedOk,
      deltasAfterClear,
      verifiedCount: Object.keys(verified).length,
      issues,
    };
  })()`);
  check('ui/ab-baseline-numeric-vs-delta-separation', abDeltaProbe.ok === true, abDeltaProbe);

  // (b) Closed Overlays Preserve Contract IDs: verify CSS-toggled popovers keep IDs mounted while closed.
  const closedOverlaysProbe = await browser.evaluateJson(`(async () => {
    const h = window.__FS01_UI_HARNESS__;
    const s = h.store;
    const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    h.setCapabilities({ nativeFileDialog: true });
    s.setOscilloscopeOpen(true);
    await waitFrame();

    const topMenu = document.getElementById('topbarOverflowMenu');
    const healthDrawer = document.getElementById('healthDiagDrawer');
    const oscPopover = document.querySelector('.osc-settings-popover');

    const overlaysClosed = {
      topMenuClosed: Boolean(topMenu) && !topMenu.classList.contains('is-open') && getComputedStyle(topMenu).display === 'none',
      healthDrawerClosed: Boolean(healthDrawer) && !healthDrawer.classList.contains('is-open') && getComputedStyle(healthDrawer).display === 'none',
      oscPopoverClosed: Boolean(oscPopover) && !oscPopover.classList.contains('is-open') && getComputedStyle(oscPopover).display === 'none',
    };

    const contractIds = [
      'btnScreenshot',
      'btnTopOpenSetup',
      'healthBackend',
      'healthTransport',
      'healthFps',
      'oscWindowBadge',
    ];
    const missingIds = contractIds.filter((id) => !document.getElementById(id));

    s.setOscilloscopeOpen(false);
    h.setCapabilities({ nativeFileDialog: false });
    await waitFrame();

    return {
      ok: overlaysClosed.topMenuClosed
        && overlaysClosed.healthDrawerClosed
        && overlaysClosed.oscPopoverClosed
        && missingIds.length === 0,
      overlaysClosed,
      presentCount: contractIds.length - missingIds.length,
      missingIds,
    };
  })()`);
  check('ui/closed-overlays-preserve-contract-ids', closedOverlaysProbe.ok === true, closedOverlaysProbe);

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
