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

const CORE_WORKSTATION_IDS = [
  'workstationShell',
  'topInstrumentBar',
  'tuningPresetSelect',
  'excitationPresetSelect',
  'btnInjectPlay',
  'btnPauseFreeze',
  'departureLamp',
  'btnReplayIo',
  'btnPoster',
  'btnSelfTest',
  'wsMainBtn',
  'wsHeatmapBtn',
  'btnGfxModal',
  'mainWorkspace',
  'rigStagePane',
  'btnSummaryPop',
  'btnLayersPop',
  'viewport',
  'bottomLeftBench',
  'modeTuningBtn',
  'modeExcitationBtn',
  'btnAddTab',
  'btnSavePreset',
  'rightOscilloscopeColumn',
  'oscCompBar',
  'oscLanesWrap',
  'oscStateSpacePanel',
];

const DETACHED_OSC_DOM_IDS = [
  'detachedOscRoot',
  'detachedOscModeBadge',
  'detachedOscStats',
  'detachedOscWaveform',
  'detachedOscFriction',
  'btnDetachedRedock',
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
      'Boolean(window.__FS01_UI_HARNESS__ && window.__FS01_UI_HARNESS__.ready && window.__FS01_UI_HARNESS__.mode === "workstation")',
  });
  Object.assign(report.browser, await browser.send('Browser.getVersion'));

  // 1. Verify v0.9.0 3-zone desktop layout, Option A matte charcoal tokens, and zero legacy mobile drawer.
  const layoutProbe = await browser.evaluateJson(`(() => {
    const requiredIds = ${JSON.stringify(CORE_WORKSTATION_IDS)};
    const missingIds = requiredIds.filter((id) => !document.getElementById(id));
    const topBar = document.getElementById('topInstrumentBar')?.getBoundingClientRect();
    const rig = document.getElementById('rigStagePane')?.getBoundingClientRect();
    const bench = document.getElementById('bottomLeftBench')?.getBoundingClientRect();
    const osc = document.getElementById('rightOscilloscopeColumn')?.getBoundingClientRect();
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const hasMobileScrim = Boolean(document.getElementById('mobileScrim'));
    return {
      missingIds,
      bodyBg,
      hasMobileScrim,
      topBarH: topBar?.height ?? 0,
      rigRect: rig ? { w: rig.width, h: rig.height, bottom: rig.bottom, right: rig.right } : null,
      benchRect: bench ? { w: bench.width, h: bench.height, top: bench.top, right: bench.right } : null,
      oscRect: osc ? { w: osc.width, h: osc.height, left: osc.left } : null,
    };
  })()`);
  check(
    'v090-workstation-3zone-layout',
    layoutProbe.missingIds.length === 0
      && !layoutProbe.hasMobileScrim
      && layoutProbe.topBarH >= 40
      && layoutProbe.rigRect.w > 400
      && layoutProbe.rigRect.h > 250
      && layoutProbe.benchRect.w > 400
      && layoutProbe.benchRect.h > 250
      && layoutProbe.oscRect.w > 400
      && layoutProbe.oscRect.h > 600
      && layoutProbe.benchRect.top >= layoutProbe.rigRect.bottom - 2
      && layoutProbe.oscRect.left >= layoutProbe.rigRect.right - 2,
    layoutProbe,
  );

  // 2. Verify top-left [ⓘ 车辆摘要] & [👁 图层与标注] popovers inside 3D rig stage.
  const popoverProbe = await browser.evaluateJson(`(() => {
    const btnSummary = document.getElementById('btnSummaryPop');
    const btnLayers = document.getElementById('btnLayersPop');
    btnSummary?.click();
    const summaryVisible = Boolean(document.getElementById('summaryPopover'));
    const massText = document.getElementById('summaryTotalMass')?.textContent ?? '';
    const freqText = document.getElementById('summaryModalFreq')?.textContent ?? '';
    btnLayers?.click();
    const layersVisible = Boolean(document.getElementById('layersPopover'));
    const layerRow = document.querySelector('#layerCheckList [data-layer="linkageLayer"]');
    const beforePressed = layerRow?.getAttribute('aria-pressed');
    layerRow?.click();
    const afterPressed = layerRow?.getAttribute('aria-pressed');
    btnLayers?.click();
    return { summaryVisible, massText, freqText, layersVisible, beforePressed, afterPressed };
  })()`);
  check(
    'v090-rig-popovers-summary-and-layers',
    popoverProbe.summaryVisible
      && popoverProbe.massText.includes('kg')
      && popoverProbe.freqText.includes('Hz')
      && popoverProbe.layersVisible
      && popoverProbe.beforePressed !== popoverProbe.afterPressed,
    popoverProbe,
  );

  // 3. Verify [车辆调校] mode: [+] dynamic tabs, #FAF8F2 warm-white sketch plate, scrubbers & silent video fallback.
  const tuningProbe = await browser.evaluateJson(`(() => {
    document.getElementById('btnAddTab')?.click();
    const menuItems = document.querySelectorAll('#addTabMenu .add-menu-item').length;
    const brakeItem = document.querySelector('#addTabMenu [data-add-subsystem="brakesAndTires"]');
    brakeItem?.click();
    const plateCard = document.getElementById('sketchPlateCard');
    const plateBg = plateCard ? getComputedStyle(plateCard).backgroundColor : '';
    const activeSub = plateCard?.getAttribute('data-subsystem') ?? '';
    const hasSvgPlaceholder = Boolean(document.querySelector('[data-sketch-placeholder="brakesAndTires"]'));
    const scrubberCount = document.querySelectorAll('#scrubberList .scrubber-row').length;
    // Trigger silent video error fallback on the store and confirm placeholder stays active with 0 errors.
    window.__FS01_UI_HARNESS__.store.setupTabs.reportSketchVideoError('brakesAndTires', 'harness-simulated');
    const fallbackMode = document.getElementById('sketchPlateCard')?.getAttribute('data-plate-mode');
    return { menuItems, plateBg, activeSub, hasSvgPlaceholder, scrubberCount, fallbackMode };
  })()`);
  check(
    'v090-tuning-tabs-sketch-plate-and-scrubbers',
    tuningProbe.menuItems === 11
      && tuningProbe.activeSub === 'brakesAndTires'
      && tuningProbe.hasSvgPlaceholder
      && tuningProbe.scrubberCount >= 4
      && tuningProbe.fallbackMode === 'placeholder'
      && tuningProbe.plateBg.includes('250, 248, 242'),
    tuningProbe,
  );

  // 4. Verify [激励编排] mode: embedded ConditionV3 baseline bar + interactive FanCurveEditor + 5 waveforms + x->t preview.
  const excitationProbe = await browser.evaluateJson(`(() => {
    document.getElementById('modeExcitationBtn')?.click();
    const condBar = Boolean(document.getElementById('condBaselineBar'));
    const excAdd = document.getElementById('btnAddTab');
    excAdd?.click();
    const excChoices = document.querySelectorAll('#addTabMenu .add-menu-item').length;
    document.querySelector('#addTabMenu [data-add-exc="road"]')?.click();
    const curveSvg = Boolean(document.getElementById('fanCurveSvg'));
    const segButtons = document.querySelectorAll('#segWaveformBar .seg-btn').length;
    document.querySelector('#segWaveformBar [data-wf="chirp"]')?.click();
    const chirpActive = document.querySelector('#segWaveformBar [data-wf="chirp"]')?.classList.contains('active') ?? false;
    const previewText = document.getElementById('xtPreviewBadge')?.textContent ?? '';
    return { condBar, excChoices, curveSvg, segButtons, chirpActive, previewText };
  })()`);
  check(
    'v090-excitation-condition-bar-and-fancurve',
    excitationProbe.condBar
      && excitationProbe.excChoices === 4
      && excitationProbe.curveSvg
      && excitationProbe.segButtons === 5
      && excitationProbe.chirpActive
      && excitationProbe.previewText.includes('T ='),
    excitationProbe,
  );

  // 5. Verify right oscilloscope column: 4->5 lanes, cross-preset comparison, Δ B-A, caliper, and 2x2 Friction <-> G-G toggle.
  const oscProbe = await browser.evaluateJson(`(async () => {
    const lanesBefore = document.querySelectorAll('#oscLanesWrap .osc-lane').length;
    document.getElementById('btnAddOscLane')?.click();
    const lanesAfterAdd = document.querySelectorAll('#oscLanesWrap .osc-lane').length;
    const checks = Array.from(document.querySelectorAll('#presetCheckGroup .p-check-item'));
    // Presets 0 & 1 are pre-selected by default; toggle preset 2 to trigger 3-preset binary comparison.
    if (checks.length >= 3) {
      checks[2].click();
    } else if (checks.length >= 2) {
      await window.__FS01_UI_HARNESS__.store.oscilloscopeStack.runPresetCompare();
    }
    await new Promise((r) => setTimeout(r, 120));
    document.getElementById('btnDeltaMode')?.click();
    const deltaActive = document.getElementById('btnDeltaMode')?.classList.contains('active') ?? false;
    document.getElementById('btnCaliper')?.click();
    const caliperVisible = Boolean(document.getElementById('caliperReadout'));
    const compareTracks = window.__FS01_UI_HARNESS__.store.oscilloscopeStack.compareResults().length;
    document.getElementById('btnViewGG')?.click();
    const ggMounted = Boolean(document.getElementById('oscGgCanvas'));
    document.getElementById('btnViewFriction')?.click();
    const frictionMounted = Boolean(document.getElementById('oscFrictionCanvas'));
    return { lanesBefore, lanesAfterAdd, compareTracks, deltaActive, caliperVisible, ggMounted, frictionMounted };
  })()`);
  check(
    'v090-oscilloscope-multilane-compare-and-statespace',
    oscProbe.lanesBefore === 4
      && oscProbe.lanesAfterAdd === 5
      && oscProbe.compareTracks >= 2
      && oscProbe.deltaActive
      && oscProbe.caliperVisible
      && oscProbe.ggMounted
      && oscProbe.frictionMounted,
    oscProbe,
  );

  // 6. Verify Carpet Sweep Workspace switcher & ⚙ Graphics Settings Modal + 30-item SelfTest Modal.
  const modalAndWorkspaceProbe = await browser.evaluateJson(`(async () => {
    document.getElementById('wsHeatmapBtn')?.click();
    const sweepVisible = Boolean(document.getElementById('carpetSweepWorkspace'));
    document.getElementById('btnBackToRig')?.click();
    const rigRestored = Boolean(document.getElementById('mainWorkspace'));

    document.getElementById('btnGfxModal')?.click();
    const gfxOpen = Boolean(document.getElementById('graphicsSettingsModal'));
    document.querySelector('#gfxPresetsBar [data-gfx-preset="extreme"]')?.click();
    const shadow8kActive = document.querySelector('[data-gfx-shadow="8192"]')?.classList.contains('active') ?? false;
    const telemetryText = document.getElementById('gfxTelemetryStrip')?.textContent ?? '';
    document.getElementById('btnApplyGfx')?.click();
    const gfxClosed = !document.getElementById('graphicsSettingsModal');

    document.getElementById('btnSelfTest')?.click();
    await new Promise((r) => setTimeout(r, 80));
    const selfTestOpen = Boolean(document.getElementById('selfTestModal'));
    const selfTestSummary = document.getElementById('selfTestSummary')?.textContent ?? '';
    document.getElementById('btnCloseSelfTestModal')?.click();

    return {
      sweepVisible,
      rigRestored,
      gfxOpen,
      shadow8kActive,
      telemetryText,
      gfxClosed,
      selfTestOpen,
      selfTestSummary,
    };
  })()`);
  check(
    'v090-carpet-workspace-graphics-and-selftest-modals',
    modalAndWorkspaceProbe.sweepVisible
      && modalAndWorkspaceProbe.rigRestored
      && modalAndWorkspaceProbe.gfxOpen
      && modalAndWorkspaceProbe.shadow8kActive
      && modalAndWorkspaceProbe.telemetryText.includes('WebGPU')
      && modalAndWorkspaceProbe.gfxClosed
      && modalAndWorkspaceProbe.selfTestOpen
      && modalAndWorkspaceProbe.selfTestSummary.includes('30 / 30'),
    modalAndWorkspaceProbe,
  );

  // 7. Verify minimum desktop viewport 1280x800 cleanly renders without clipping.
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(100);
  const minDeskProbe = await browser.evaluateJson(`(() => {
    const shell = document.getElementById('workstationShell')?.getBoundingClientRect();
    const osc = document.getElementById('rightOscilloscopeColumn')?.getBoundingClientRect();
    return {
      shellW: shell?.width ?? 0,
      shellH: shell?.height ?? 0,
      oscW: osc?.width ?? 0,
      overflowX: document.documentElement.scrollWidth > 1282,
    };
  })()`);
  check(
    'v090-desktop-1280x800-fit',
    minDeskProbe.shellW >= 1278 && minDeskProbe.shellH >= 798 && minDeskProbe.oscW > 400 && !minDeskProbe.overflowX,
    minDeskProbe,
  );

  // 8. Verify detached second-screen oscilloscope mode (?mode=detached-osc).
  await browser.send('Page.navigate', { url: serverOrigin + '/?mode=detached-osc' });
  await waitForHarnessMode('detached-osc');
  const detachedProbe = await browser.evaluateJson(`(() => {
    const ids = ${JSON.stringify(DETACHED_OSC_DOM_IDS)};
    const missing = ids.filter((id) => !document.getElementById(id));
    document.getElementById('btnDetachedRedock')?.click();
    return { missing, redocked: Boolean(window.__FS01_DETACHED_REDOCKED__) };
  })()`);
  check(
    'v090-detached-osc-window',
    detachedProbe.missing.length === 0 && detachedProbe.redocked,
    detachedProbe,
  );

  // 9. Zero console/page errors & zero WASM network requests gate.
  const pageUrls = [...(browser.networkRequests ?? [])];
  const wasmNetworkReqs = pageUrls.filter((u) => /\.wasm(?:$|\?)/i.test(u));
  report.pageErrors = [...browser.pageErrors];
  report.network = {
    pageRequestCount: pageUrls.length,
    serverRequestCount: httpServer.serverRequests.length,
    wasmNetworkReqs,
  };
  check(
    'zero-console-and-page-errors',
    browser.pageErrors.length === 0 && wasmNetworkReqs.length === 0,
    {
      pageErrors: browser.pageErrors,
      wasmNetworkReqs,
    },
  );
}

const chromePath = browserGate('verify-ui-harness');

try {
  await main(chromePath);
} catch (err) {
  report.fatal = errorInfo(err);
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
  console.log(`\nv0.9.0 Workstation UI Harness: ${passed}/${report.checks.length} checks ${report.ok ? 'PASS' : 'FAIL'} -> ${REPORT_PATH}`);
  process.exitCode = report.ok ? 0 : 1;
}
