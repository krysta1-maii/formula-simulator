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
  'departureLamp',
  'btnReplayIo',
  'btnPoster',
  'btnSelfTest',
  'wsMainBtn',
  'wsHeatmapBtn',
  'btnGfxModal',
  'mainWorkspace',
  'rigStagePane',
  'timelineTransportBar',
  'transportStatusBadge',
  'btnSolveEpisode',
  'btnAutoSolve',
  'btnResetStart',
  'btnStepBack',
  'btnPlayPause',
  'btnStepFwd',
  'btnToggleLoop',
  'btnPlaybackRate',
  'timelineScrubber',
  'transportTimeReadout',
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

  // 1. Verify v0.10.0 3-zone desktop layout, decluttered top bar, docked TimelineTransportBar & zero legacy mobile drawer.
  const layoutProbe = await browser.evaluateJson(`(() => {
    const requiredIds = ${JSON.stringify(CORE_WORKSTATION_IDS)};
    const missingIds = requiredIds.filter((id) => !document.getElementById(id));
    const hasLegacyInjectBtn = Boolean(document.getElementById('btnInjectPlay'));
    const topBarEl = document.getElementById('topInstrumentBar');
    const topBar = topBarEl?.getBoundingClientRect();
    const topBarOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
    const rig = document.getElementById('rigStagePane')?.getBoundingClientRect();
    const ttb = document.getElementById('timelineTransportBar')?.getBoundingClientRect();
    const camBar = document.querySelector('.rig-cam-bar')?.getBoundingClientRect();
    const bench = document.getElementById('bottomLeftBench')?.getBoundingClientRect();
    const osc = document.getElementById('rightOscilloscopeColumn')?.getBoundingClientRect();
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const hasMobileScrim = Boolean(document.getElementById('mobileScrim'));
    return {
      missingIds,
      hasLegacyInjectBtn,
      topBarOverflow,
      bodyBg,
      hasMobileScrim,
      topBarH: topBar?.height ?? 0,
      rigRect: rig ? { w: rig.width, h: rig.height, bottom: rig.bottom, right: rig.right } : null,
      ttbRect: ttb ? { w: ttb.width, h: ttb.height, top: ttb.top, bottom: ttb.bottom } : null,
      camAboveTtb: Boolean(camBar && ttb && camBar.bottom <= ttb.top + 1),
      benchRect: bench ? { w: bench.width, h: bench.height, top: bench.top, right: bench.right } : null,
      oscRect: osc ? { w: osc.width, h: osc.height, left: osc.left } : null,
    };
  })()`);
  check(
    'v0100-workstation-3zone-layout-and-docked-transport-bar',
    layoutProbe.missingIds.length === 0
      && !layoutProbe.hasLegacyInjectBtn
      && !layoutProbe.topBarOverflow
      && !layoutProbe.hasMobileScrim
      && layoutProbe.topBarH >= 40
      && layoutProbe.rigRect.w > 400
      && layoutProbe.rigRect.h > 250
      && layoutProbe.ttbRect.h >= 40
      && layoutProbe.camAboveTtb
      && layoutProbe.benchRect.w > 400
      && layoutProbe.benchRect.h > 250
      && layoutProbe.oscRect.w > 400
      && layoutProbe.oscRect.h > 600
      && layoutProbe.benchRect.top >= layoutProbe.rigRect.bottom - 2
      && layoutProbe.oscRect.left >= layoutProbe.rigRect.right - 2,
    layoutProbe,
  );

  // 2. Verify top-left [ⓘ 车辆摘要] & [👁 图层与标注] popovers, independent opaqueBody toggle, front camera & layout fit.
  const popoverProbe = await browser.evaluateJson(`(() => {
    const store = window.__FS01_UI_HARNESS__.store;
    const btnSummary = document.getElementById('btnSummaryPop');
    const btnLayers = document.getElementById('btnLayersPop');
    btnSummary?.click();
    const summaryVisible = Boolean(document.getElementById('summaryPopover'));
    const massText = document.getElementById('summaryTotalMass')?.textContent ?? '';
    const freqText = document.getElementById('summaryModalFreq')?.textContent ?? '';
    btnLayers?.click();
    const layersVisible = Boolean(document.getElementById('layersPopover'));
    const opaqueRow = document.querySelector('#layerCheckList [data-layer="opaqueBody"]');
    const layerRow = document.querySelector('#layerCheckList [data-layer="linkageLayer"]');
    const opaqueInitial = opaqueRow?.getAttribute('aria-pressed');
    const beforePressed = layerRow?.getAttribute('aria-pressed');
    layerRow?.click();
    const afterPressed = layerRow?.getAttribute('aria-pressed');
    const opaqueAfterLinkage = opaqueRow?.getAttribute('aria-pressed');
    opaqueRow?.click();
    const opaqueAfterClick = opaqueRow?.getAttribute('aria-pressed');
    const linkageAfterOpaque = layerRow?.getAttribute('aria-pressed');
    // Restore opaqueBody via 'x' hotkey and verify toast + state.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
    const opaqueAfterKeyX = opaqueRow?.getAttribute('aria-pressed');
    btnLayers?.click();

    // ISSUE-01: verify 'front' camera button, digit shortcuts '1'..'6', projection tooltip & zero overlap at 1440x900.
    const frontBtn = document.querySelector('.rig-cam-bar [data-cam="front"]');
    frontBtn?.click();
    const presetAfterFrontClick = store.rigViewport.cameraPreset();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
    const presetAfterKey1 = store.rigViewport.cameraPreset();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }));
    const presetAfterKey2 = store.rigViewport.cameraPreset();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '6', bubbles: true, cancelable: true }));
    const presetAfterKey6 = store.rigViewport.cameraPreset();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
    const projTitle = document.getElementById('btnCamProjection')?.getAttribute('title') ?? '';
    const stampRect = document.querySelector('.rig-bl-stamp')?.getBoundingClientRect();
    const camBarRect = document.querySelector('.rig-cam-bar')?.getBoundingClientRect();
    const noOverlap1440 = Boolean(
      stampRect && camBarRect && (stampRect.right + 4 <= camBarRect.left || camBarRect.bottom <= stampRect.top),
    );
    return {
      summaryVisible,
      massText,
      freqText,
      layersVisible,
      opaqueInitial,
      beforePressed,
      afterPressed,
      opaqueAfterLinkage,
      opaqueAfterClick,
      linkageAfterOpaque,
      opaqueAfterKeyX,
      hasFrontBtn: Boolean(frontBtn),
      presetAfterFrontClick,
      presetAfterKey1,
      presetAfterKey2,
      presetAfterKey6,
      projTitle,
      noOverlap1440,
      stampRight1440: stampRect?.right ?? 0,
      camLeft1440: camBarRect?.left ?? 0,
    };
  })()`);
  check(
    'v090-rig-popovers-summary-and-layers',
    popoverProbe.summaryVisible
      && popoverProbe.massText.includes('kg')
      && popoverProbe.freqText.includes('Hz')
      && popoverProbe.layersVisible
      && popoverProbe.opaqueInitial === 'true'
      && popoverProbe.beforePressed !== popoverProbe.afterPressed
      && popoverProbe.opaqueAfterLinkage === 'true'
      && popoverProbe.opaqueAfterClick === 'false'
      && popoverProbe.linkageAfterOpaque === popoverProbe.afterPressed
      && popoverProbe.opaqueAfterKeyX === 'true'
      && popoverProbe.hasFrontBtn
      && popoverProbe.presetAfterFrontClick === 'front'
      && popoverProbe.presetAfterKey1 === 'threeQuarter'
      && popoverProbe.presetAfterKey2 === 'front'
      && popoverProbe.presetAfterKey6 === 'inspectArbRear'
      && popoverProbe.projTitle.includes('透视投影')
      && popoverProbe.noOverlap1440,
    popoverProbe,
  );

  // 2b. Verify camera preset <-> #btnCamProjection ('透视' / '正交' + .active) synchronization and manual override.
  const camProjProbe = await browser.evaluateJson(`(() => {
    const store = window.__FS01_UI_HARNESS__.store;
    const projBtn = document.getElementById('btnCamProjection');
    const snapshot = () => ({
      preset: store.rigViewport.cameraPreset(),
      projection: store.rigViewport.cameraProjection(),
      text: projBtn?.textContent?.trim() ?? '',
      active: projBtn?.classList.contains('active') ?? false,
    });
    const clickCam = (id) => {
      document.querySelector('.rig-cam-bar [data-cam="' + id + '"]')?.click();
      return snapshot();
    };
    const afterFront = clickCam('front');
    const afterSide = clickCam('side');
    const afterThreeQuarter = clickCam('threeQuarter');
    const afterInspectSteering = clickCam('inspectSteering');
    const afterFrontAgain = clickCam('front');
    projBtn?.click();
    const afterManualToggleOnFront = snapshot();
    const afterFrontReclick = clickCam('front');
    const restoredThreeQuarter = clickCam('threeQuarter');
    return {
      afterFront,
      afterSide,
      afterThreeQuarter,
      afterInspectSteering,
      afterFrontAgain,
      afterManualToggleOnFront,
      afterFrontReclick,
      restoredThreeQuarter,
    };
  })()`);
  check(
    'v092-camera-preset-projection-sync',
    camProjProbe.afterFront.preset === 'front'
      && camProjProbe.afterFront.projection === 'orthographic'
      && camProjProbe.afterFront.text === '正交'
      && camProjProbe.afterFront.active === true
      && camProjProbe.afterSide.preset === 'side'
      && camProjProbe.afterSide.projection === 'orthographic'
      && camProjProbe.afterSide.text === '正交'
      && camProjProbe.afterSide.active === true
      && camProjProbe.afterThreeQuarter.preset === 'threeQuarter'
      && camProjProbe.afterThreeQuarter.projection === 'perspective'
      && camProjProbe.afterThreeQuarter.text === '透视'
      && camProjProbe.afterThreeQuarter.active === false
      && camProjProbe.afterInspectSteering.preset === 'inspectSteering'
      && camProjProbe.afterInspectSteering.projection === 'perspective'
      && camProjProbe.afterInspectSteering.text === '透视'
      && camProjProbe.afterInspectSteering.active === false
      && camProjProbe.afterFrontAgain.text === '正交'
      && camProjProbe.afterFrontAgain.active === true
      && camProjProbe.afterManualToggleOnFront.preset === 'front'
      && camProjProbe.afterManualToggleOnFront.projection === 'perspective'
      && camProjProbe.afterManualToggleOnFront.text === '透视'
      && camProjProbe.afterManualToggleOnFront.active === false
      && camProjProbe.afterFrontReclick.projection === 'orthographic'
      && camProjProbe.afterFrontReclick.text === '正交'
      && camProjProbe.afterFrontReclick.active === true
      && camProjProbe.restoredThreeQuarter.projection === 'perspective'
      && camProjProbe.restoredThreeQuarter.text === '透视'
      && camProjProbe.restoredThreeQuarter.active === false,
    camProjProbe,
  );

  // Verify 1280x800 viewport fit for .rig-cam-bar, #layersPopover, #topInstrumentBar single-row,
  // and ALWAYS-VISIBLE #transportTimeReadout (never display:none at 1280px).
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const narrowFitProbe = await browser.evaluateJson(`(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const topBarEl = document.getElementById('topInstrumentBar');
    const topBarOverflow1280 = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
    const rigRect = document.getElementById('rigStagePane')?.getBoundingClientRect();
    const canvasAreaRect = document.querySelector('.rig-stage-canvas-area')?.getBoundingClientRect();
    const ttbRect = document.getElementById('timelineTransportBar')?.getBoundingClientRect();
    const readoutEl = document.getElementById('transportTimeReadout');
    const readoutCs = readoutEl ? getComputedStyle(readoutEl) : null;
    const readoutRect = readoutEl?.getBoundingClientRect();
    const stampRect = document.querySelector('.rig-bl-stamp')?.getBoundingClientRect();
    const camBarRect = document.querySelector('.rig-cam-bar')?.getBoundingClientRect();
    document.getElementById('btnLayersPop')?.click();
    await new Promise((r) => requestAnimationFrame(r));
    const popRect = document.getElementById('layersPopover')?.getBoundingClientRect();
    const lastRow = document.querySelector('#layerCheckList .layer-row:last-child')?.getBoundingClientRect();
    document.getElementById('btnLayersPop')?.click();
    const noOverlap1280 = Boolean(
      stampRect && camBarRect && (stampRect.right + 4 <= camBarRect.left || camBarRect.bottom <= stampRect.top),
    );
    const camBarInsideRig = Boolean(
      canvasAreaRect && camBarRect && camBarRect.left >= canvasAreaRect.left && camBarRect.right <= canvasAreaRect.right + 1,
    );
    const camAboveTtb1280 = Boolean(
      camBarRect && ttbRect && camBarRect.bottom <= ttbRect.top + 1,
    );
    const popoverFits1280 = Boolean(
      canvasAreaRect && popRect && lastRow && popRect.bottom <= canvasAreaRect.bottom + 1 && lastRow.bottom <= popRect.bottom + 1,
    );
    const readoutVisible1280 = Boolean(
      readoutEl
      && readoutCs
      && readoutCs.display !== 'none'
      && readoutCs.visibility !== 'hidden'
      && readoutRect
      && readoutRect.width > 80
      && readoutRect.height > 10,
    );
    return {
      rigW: rigRect?.width ?? 0,
      rigH: rigRect?.height ?? 0,
      canvasH: canvasAreaRect?.height ?? 0,
      ttbH: ttbRect?.height ?? 0,
      topBarOverflow1280,
      stampRight: stampRect?.right ?? 0,
      camLeft: camBarRect?.left ?? 0,
      camRight: camBarRect?.right ?? 0,
      noOverlap1280,
      camBarInsideRig,
      camAboveTtb1280,
      popoverFits1280,
      readoutVisible1280,
      readoutText: readoutEl?.textContent?.trim() ?? '',
    };
  })()`);
  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await browser.evaluateJson(`(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  })()`);
  check(
    'v0100-rig-cam-bar-transport-readout-and-layers-fit-1280x800',
    !narrowFitProbe.topBarOverflow1280
      && narrowFitProbe.noOverlap1280
      && narrowFitProbe.camBarInsideRig
      && narrowFitProbe.camAboveTtb1280
      && narrowFitProbe.popoverFits1280
      && narrowFitProbe.readoutVisible1280
      && narrowFitProbe.canvasH >= 240,
    narrowFitProbe,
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

  // 5b. Verify v0.10.0 TimelineTransportBar 5 control groups, SteadyTrim play disable,
  // manual autoSolve=false amber-only-when-dirty, keyboard shortcuts, compare 3D focus pills,
  // imported-file clone/exit pills, and clear-excitation return to SteadyTrim.
  const transportUiProbe = await browser.evaluateJson(`(async () => {
    const harness = window.__FS01_UI_HARNESS__;
    const store = harness.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Exit compare & clear excitation first to verify clean SteadyTrim baseline.
    document.getElementById('btnExitCompare')?.click();
    await sleep(40);
    await store.excitationTabs.clearProgram();
    await sleep(40);

    const steadyBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const steadyPlayDisabled = Boolean(document.getElementById('btnPlayPause')?.disabled);
    const steadyPlayTitle = document.getElementById('btnPlayPause')?.getAttribute('title') ?? '';
    const steadySolveAmber = document.getElementById('btnSolveEpisode')?.getAttribute('data-amber');
    const steadyReadout = document.getElementById('transportTimeReadout')?.textContent?.trim() ?? '';

    // Manual mode (autoSolve=false): adding an excitation preset marks dirty -> [↻ 重算] turns amber!
    document.getElementById('btnAutoSolve')?.click();
    await sleep(20);
    const autoSolveOff = store.physicsEpisode.autoSolve() === false;
    const excPreset = store.excitationTabs.presets()[0];
    await store.excitationTabs.applyPreset(excPreset.id, { autoInject: false });
    await sleep(40);
    const dirtyBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const dirtySolveAmber = document.getElementById('btnSolveEpisode')?.getAttribute('data-amber');
    const dirtyBannerVisible = Boolean(document.getElementById('benchDirtyBanner'));

    // Click [↻ 重算] -> solves dynamic episode -> clears amber, enables Play, shows dynamic readout!
    document.getElementById('btnSolveEpisode')?.click();
    await sleep(60);
    const dynamicBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const dynamicSolveAmber = document.getElementById('btnSolveEpisode')?.getAttribute('data-amber');
    const dynamicPlayEnabled = document.getElementById('btnPlayPause')?.disabled === false;
    const dynamicReadout = document.getElementById('transportTimeReadout')?.textContent?.trim() ?? '';

    // Keyboard shortcuts: ] / Alt+ArrowRight / [ / L / Space / Shift+R
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }));
    const idxAfterBracket = store.transport.cursorSampleIndex();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
    const idxAfterAltRight = store.transport.cursorSampleIndex();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    const idxAfterBracketLeft = store.transport.cursorSampleIndex();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true }));
    const loopAfterL = store.transport.loop();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    const playingAfterSpace = store.transport.playState() === 'playing';
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    const pausedAfterSpace2 = store.transport.playState() === 'paused';
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', shiftKey: true, bubbles: true, cancelable: true }));
    const idxAfterShiftR = store.transport.cursorSampleIndex();

    // Re-enable autoSolve
    document.getElementById('btnAutoSolve')?.click();
    await sleep(20);

    // Multi-preset compare: verify 3D focus pills & exit compare button in Group 5
    const compareIds = store.setupTabs.presets().slice(0, 3).map((p) => p.id);
    await store.oscilloscopeStack.runPresetCompare(compareIds);
    await sleep(50);
    const compareBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const focusPills = Array.from(document.querySelectorAll('#transportContextBar [data-focus-track]'));
    focusPills[1]?.click();
    await sleep(30);
    const focusedTrackAfterPill = store.transport.focusTrackId();
    const oscFocusBtnActive = document.querySelector(
      '#presetCheckGroup [data-osc-focus-track="' + compareIds[1] + '"]',
    )?.getAttribute('aria-pressed');
    document.getElementById('btnExitCompare')?.click();
    await sleep(50);
    const compareExited = store.physicsEpisode.tracks().length === 1;

    // Imported file read-only mode: verify badge, clone/exit pills, and readonly bench banner
    await harness.importSampleReplay('harness-demo.fs01replay');
    await sleep(40);
    const importedBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const hasCloneBtn = Boolean(document.getElementById('btnCloneImported'));
    const hasExitBtn = Boolean(document.getElementById('btnExitImported'));
    const hasReadonlyBanner = Boolean(document.getElementById('importedReadonlyBanner'));
    document.getElementById('btnCloneImported')?.click();
    await sleep(50);
    const clonedSourceKind = store.physicsEpisode.sourceKind();
    const clonedWheelRateF = store.setupTabs.setup().wheelRateF;

    // Clear excitation button in BottomLeftBench -> back to SteadyTrim
    document.getElementById('modeExcitationBtn')?.click();
    await sleep(30);
    await store.excitationTabs.applyPreset(excPreset.id, { autoInject: false });
    await sleep(40);
    document.getElementById('btnClearExcitation')?.click();
    await sleep(50);
    const clearedMode = store.physicsEpisode.mode();
    const clearedPlayDisabled = Boolean(document.getElementById('btnPlayPause')?.disabled);
    document.getElementById('modeTuningBtn')?.click();

    return {
      steadyBadge,
      steadyPlayDisabled,
      steadyPlayTitle,
      steadySolveAmber,
      steadyReadout,
      autoSolveOff,
      dirtyBadge,
      dirtySolveAmber,
      dirtyBannerVisible,
      dynamicBadge,
      dynamicSolveAmber,
      dynamicPlayEnabled,
      dynamicReadout,
      idxAfterBracket,
      idxAfterAltRight,
      idxAfterBracketLeft,
      loopAfterL,
      playingAfterSpace,
      pausedAfterSpace2,
      idxAfterShiftR,
      compareBadge,
      focusPillCount: focusPills.length,
      focusedTrackAfterPill,
      expectedSecondPreset: compareIds[1],
      oscFocusBtnActive,
      compareExited,
      importedBadge,
      hasCloneBtn,
      hasExitBtn,
      hasReadonlyBanner,
      clonedSourceKind,
      clonedWheelRateF,
      clearedMode,
      clearedPlayDisabled,
    };
  })()`);
  check(
    'v0100-timeline-transport-bar-states-shortcuts-and-context-pills',
    transportUiProbe.steadyBadge === '稳态配平'
      && transportUiProbe.steadyPlayDisabled
      && transportUiProbe.steadyPlayTitle.includes('激励')
      && transportUiProbe.steadySolveAmber === 'false'
      && transportUiProbe.steadyReadout === 't = 0.000 s (稳态)'
      && transportUiProbe.autoSolveOff
      && transportUiProbe.dirtyBadge === '待重算'
      && transportUiProbe.dirtySolveAmber === 'true'
      && transportUiProbe.dirtyBannerVisible
      && transportUiProbe.dynamicBadge === '动态就绪'
      && transportUiProbe.dynamicSolveAmber === 'false'
      && transportUiProbe.dynamicPlayEnabled
      && transportUiProbe.dynamicReadout.includes('/ 2.390 s (#0)')
      && transportUiProbe.idxAfterBracket === 1
      && transportUiProbe.idxAfterAltRight === 2
      && transportUiProbe.idxAfterBracketLeft === 1
      && transportUiProbe.loopAfterL === true
      && transportUiProbe.playingAfterSpace === true
      && transportUiProbe.pausedAfterSpace2 === true
      && transportUiProbe.idxAfterShiftR === 0
      && transportUiProbe.compareBadge === '预设对比 (3)'
      && transportUiProbe.focusPillCount === 3
      && transportUiProbe.focusedTrackAfterPill === transportUiProbe.expectedSecondPreset
      && transportUiProbe.oscFocusBtnActive === 'true'
      && transportUiProbe.compareExited
      && transportUiProbe.importedBadge === '文件回放 (只读)'
      && transportUiProbe.hasCloneBtn
      && transportUiProbe.hasExitBtn
      && transportUiProbe.hasReadonlyBanner
      && transportUiProbe.clonedSourceKind === 'live-experiment'
      && transportUiProbe.clonedWheelRateF === 196
      && transportUiProbe.clearedMode === 'steady_trim'
      && transportUiProbe.clearedPlayDisabled,
    transportUiProbe,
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

  // 8. Verify draggable three-zone pane splitters: live pointer drag, keyboard nudge, double-click reset, persistence.
  const splitterProbe = await browser.evaluateJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const col = document.getElementById('splitterLeftOsc');
    const row = document.getElementById('splitterStageBench');
    const rectOf = (id) => document.getElementById(id).getBoundingClientRect();
    const geometry = () => ({
      rigW: rectOf('rigStagePane').width,
      rigH: rectOf('rigStagePane').height,
      oscW: rectOf('rightOscilloscopeColumn').width,
      benchH: rectOf('bottomLeftBench').height,
    });
    const valueOf = (el) => Number(el.getAttribute('aria-valuenow'));
    const drag = async (el, dx, dy) => {
      const r = el.getBoundingClientRect();
      const x0 = r.left + r.width / 2;
      const y0 = r.top + r.height / 2;
      const init = { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', button: 0, buttons: 1 };
      el.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: x0, clientY: y0 }));
      window.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: x0 + dx / 2, clientY: y0 + dy / 2 }));
      await sleep(40);
      window.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: x0 + dx, clientY: y0 + dy }));
      window.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0, clientX: x0 + dx, clientY: y0 + dy }));
      await sleep(40);
    };

    const before = geometry();
    const beforePos = { colLeft: col.getBoundingClientRect().left, rowTop: row.getBoundingClientRect().top };
    const defaults = { col: valueOf(col), row: valueOf(row) };
    await drag(col, -60, 0);
    await drag(row, 0, 80);
    const afterDrag = geometry();
    const afterPos = { colLeft: col.getBoundingClientRect().left, rowTop: row.getBoundingClientRect().top };
    const dragged = { col: valueOf(col), row: valueOf(row) };

    // Keyboard moves each splitter in the same direction as the arrow key.
    col.focus();
    col.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    const afterKey = valueOf(col);
    const colLeftAfterKey = col.getBoundingClientRect().left;
    col.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true, bubbles: true, cancelable: true }));
    const afterShiftKey = valueOf(col);
    row.focus();
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    const rowAfterDown = valueOf(row);
    const rowTopAfterDown = row.getBoundingClientRect().top;
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', shiftKey: true, bubbles: true, cancelable: true }));
    const rowAfterShiftUp = valueOf(row);

    // Far beyond the limit: the ratio must stop at the minimum (44%) instead of collapsing the zone.
    await drag(col, -600, 0);
    const clampedMin = valueOf(col);
    col.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    const homeValue = valueOf(col);
    col.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    const endValue = valueOf(col);

    col.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    await sleep(40);
    const afterReset = { col: valueOf(col), row: valueOf(row) };

    // Leave a non-default ratio behind and wait for the debounced persistence write.
    await drag(col, -90, 0);
    await drag(row, 0, 60);
    await sleep(450);
    const persisted = JSON.parse(localStorage.getItem('fs01.ui.pane-split.v1') ?? 'null');

    const containerW = before.rigW + before.oscW + 6;
    const containerH = before.rigH + before.benchH + 6;
    return {
      before, beforePos, afterDrag, afterPos, dragged, defaults,
      afterKey, colLeftAfterKey, afterShiftKey, rowAfterDown, rowTopAfterDown, rowAfterShiftUp,
      clampedMin, homeValue, endValue, afterReset, persisted, containerW, containerH,
    };
  })()`);
  const near = (a, b, eps) => Math.abs(a - b) <= eps;
  check(
    'v090-pane-splitter-drag-keyboard-and-reset',
    // The splitter itself must travel with the pointer: left 60px / down 80px.
    near(splitterProbe.beforePos.colLeft - splitterProbe.afterPos.colLeft, 60, 1.5)
      && near(splitterProbe.afterPos.rowTop - splitterProbe.beforePos.rowTop, 80, 1.5)
      // ... which grows the pane before it (left column / 3D stage) and shrinks the pane after it.
      && near(splitterProbe.before.rigW - splitterProbe.afterDrag.rigW, 60, 1.5)
      && near(splitterProbe.afterDrag.oscW - splitterProbe.before.oscW, 60, 1.5)
      && near(splitterProbe.afterDrag.rigH - splitterProbe.before.rigH, 80, 1.5)
      && near(splitterProbe.before.benchH - splitterProbe.afterDrag.benchH, 80, 1.5)
      && splitterProbe.dragged.col < splitterProbe.defaults.col
      && splitterProbe.dragged.row > splitterProbe.defaults.row
      && near(splitterProbe.afterKey, splitterProbe.dragged.col + 1, 0.05)
      && splitterProbe.colLeftAfterKey > splitterProbe.afterPos.colLeft
      && near(splitterProbe.afterShiftKey, splitterProbe.afterKey - 5, 0.05)
      && near(splitterProbe.rowAfterDown, splitterProbe.dragged.row + 1, 0.05)
      && splitterProbe.rowTopAfterDown > splitterProbe.afterPos.rowTop
      && near(splitterProbe.rowAfterShiftUp, splitterProbe.rowAfterDown - 5, 0.05)
      && splitterProbe.clampedMin === 44
      && splitterProbe.homeValue === 44
      && splitterProbe.endValue === 66
      && splitterProbe.afterReset.col === splitterProbe.defaults.col
      && splitterProbe.afterReset.row === splitterProbe.defaults.row
      && splitterProbe.persisted !== null
      && splitterProbe.persisted.schemaVersion === 1
      && near(splitterProbe.persisted.leftColumnPct, splitterProbe.defaults.col - (90 / splitterProbe.containerW) * 100, 0.6)
      && near(splitterProbe.persisted.stageRowPct, splitterProbe.defaults.row + (60 / splitterProbe.containerH) * 100, 0.6)
      && splitterProbe.persisted.stateSpaceCollapsed === false,
    splitterProbe,
  );

  await browser.send('Page.reload', { ignoreCache: true });
  await waitForHarnessMode('workstation');
  const splitterRestoreProbe = await browser.evaluateJson(`(() => ({
    col: Number(document.getElementById('splitterLeftOsc').getAttribute('aria-valuenow')),
    row: Number(document.getElementById('splitterStageBench').getAttribute('aria-valuenow')),
    rigW: document.getElementById('rigStagePane').getBoundingClientRect().width,
    rigH: document.getElementById('rigStagePane').getBoundingClientRect().height,
  }))()`);
  check(
    'v090-pane-splitter-ratio-restored-after-reload',
    splitterRestoreProbe.col === splitterProbe.persisted.leftColumnPct
      && splitterRestoreProbe.row === splitterProbe.persisted.stageRowPct
      && splitterRestoreProbe.rigW < splitterProbe.before.rigW
      && splitterRestoreProbe.rigH > splitterProbe.before.rigH,
    splitterRestoreProbe,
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
