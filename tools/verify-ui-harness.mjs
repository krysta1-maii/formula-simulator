#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { browserGate, launchBrowser, sleep } from './browser-runner.mjs';
import { buildCanvas2dUploadProbeScript } from './lib/cdp.mjs';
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
  'btnResetStart',
  'btnStepBack',
  'playPauseCapsule',
  'btnPause',
  'btnPlay',
  'btnStepFwd',
  'btnToggleLoop',
  'playbackRateGroup',
  'timelineScrubber',
  'transportTimeReadout',
  'btnSummaryPop',
  'btnLayersPop',
  'btnMacroCamMenu',
  'camProjectionCapsule',
  'btnCamPerspective',
  'btnCamOrthographic',
  'viewport',
  'bottomLeftBench',
  'modeTuningBtn',
  'modeExcitationBtn',
  'btnAddTab',
  'btnSavePreset',
  'rightOscilloscopeColumn',
  'oscCompBar',
  'oscEventFlagsBar',
  'oscTerminationStatus',
  'oscLanesWrap',
  'oscStateSpacePanel',
];

const REMOVED_LEGACY_IDS = [
  'btnInjectPlay',
  'btnSolveEpisode',
  'btnAutoSolve',
  'btnPlayPause',
  'btnPlaybackRate',
  'btnCamProjection',
  'mobileScrim',
];

export function normalizeBoundingRect(rect) {
  if (!rect || typeof rect !== 'object') return null;
  const left = Number(rect.left);
  const top = Number(rect.top);
  const right = rect.right !== undefined ? Number(rect.right) : left + Number(rect.width);
  const bottom = rect.bottom !== undefined ? Number(rect.bottom) : top + Number(rect.height);
  const width = rect.width !== undefined ? Number(rect.width) : right - left;
  const height = rect.height !== undefined ? Number(rect.height) : bottom - top;
  if (
    !Number.isFinite(left)
    || !Number.isFinite(top)
    || !Number.isFinite(right)
    || !Number.isFinite(bottom)
    || !Number.isFinite(width)
    || !Number.isFinite(height)
  ) {
    return null;
  }
  if (width <= 0 || height <= 0 || right < left || bottom < top) {
    return null;
  }
  return { left, top, right, bottom, width, height };
}

export function rectsIntersect(rectA, rectB, tolerancePx = 0) {
  const a = normalizeBoundingRect(rectA);
  const b = normalizeBoundingRect(rectB);
  if (!a || !b) {
    throw new Error('rectsIntersect requires two valid non-degenerate bounding rects');
  }
  const tol = Number.isFinite(tolerancePx) && tolerancePx >= 0 ? tolerancePx : 0;
  const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  const overlapWidth = Math.max(0, overlapX);
  const overlapHeight = Math.max(0, overlapY);
  const intersects = overlapX > tol && overlapY > tol;
  return {
    intersects,
    overlapWidth: Number(overlapWidth.toFixed(2)),
    overlapHeight: Number(overlapHeight.toFixed(2)),
    overlapArea: Number((overlapWidth * overlapHeight).toFixed(2)),
  };
}

export function validateNonOverlappingOverlayRects({
  bootErrorRect,
  suspendedCardRect,
  viewportLabel = 'unknown',
  tolerancePx = 0,
} = {}) {
  const errors = [];
  const normBoot = normalizeBoundingRect(bootErrorRect);
  const normCard = normalizeBoundingRect(suspendedCardRect);
  if (!normBoot) {
    errors.push(`[${viewportLabel}] missing or degenerate .rig-boot-error bounding rect`);
  }
  if (!normCard) {
    errors.push(`[${viewportLabel}] missing or degenerate .suspended-overlay-card bounding rect`);
  }
  if (errors.length > 0) {
    return {
      ok: false,
      intersects: false,
      overlapWidth: 0,
      overlapHeight: 0,
      overlapArea: 0,
      errors,
    };
  }
  const intersection = rectsIntersect(normBoot, normCard, tolerancePx);
  if (intersection.intersects) {
    errors.push(
      `[${viewportLabel}] .rig-boot-error (${normBoot.left},${normBoot.top}..${normBoot.right},${normBoot.bottom}) overlaps .suspended-overlay-card (${normCard.left},${normCard.top}..${normCard.right},${normCard.bottom}) by ${intersection.overlapWidth}x${intersection.overlapHeight}px`,
    );
  }
  return {
    ok: errors.length === 0,
    ...intersection,
    errors,
  };
}

export function validateUnderlayStackingIsolation({
  underlay,
  overlays,
  underlayChildren = null,
} = {}) {
  const errors = [];
  if (!underlay || typeof underlay !== 'object') {
    errors.push('#rigStageUnderlay stacking info is missing');
    return {
      ok: false,
      createsStackingContext: false,
      effectiveUnderlayZ: null,
      errors,
    };
  }
  const position = typeof underlay.position === 'string' ? underlay.position : 'static';
  const isolation = typeof underlay.isolation === 'string' ? underlay.isolation : 'auto';
  const rawZ = typeof underlay.zIndex === 'number' && Number.isFinite(underlay.zIndex)
    ? underlay.zIndex
    : null;
  const createsStackingContext = (position !== 'static' && rawZ !== null) || isolation === 'isolate';
  const effectiveUnderlayZ = rawZ !== null ? rawZ : (isolation === 'isolate' ? 0 : null);
  if (!createsStackingContext) {
    errors.push(
      `#rigStageUnderlay does not establish an isolated stacking context (position=${position}, zIndex=${String(underlay.zIndex)}, isolation=${isolation})`,
    );
  }
  if (effectiveUnderlayZ === null) {
    errors.push('#rigStageUnderlay effective z-index is not finite');
  }
  const stageFallbackZ = overlays?.stageFallbackZ;
  const suspendedOverlayZ = overlays?.suspendedOverlayZ;
  const bootErrorZ = overlays?.bootErrorZ;
  if (typeof stageFallbackZ !== 'number' || !Number.isFinite(stageFallbackZ)) {
    errors.push(`.rig-stage-fallback z-index must be finite (got ${String(stageFallbackZ)})`);
  }
  if (typeof suspendedOverlayZ !== 'number' || !Number.isFinite(suspendedOverlayZ)) {
    errors.push(`#rigSuspendedOverlay z-index must be finite (got ${String(suspendedOverlayZ)})`);
  }
  if (typeof bootErrorZ !== 'number' || !Number.isFinite(bootErrorZ)) {
    errors.push(`.rig-boot-error z-index must be finite (got ${String(bootErrorZ)})`);
  }
  if (
    effectiveUnderlayZ !== null
    && typeof stageFallbackZ === 'number'
    && Number.isFinite(stageFallbackZ)
    && !(effectiveUnderlayZ < stageFallbackZ)
  ) {
    errors.push(
      `#rigStageUnderlay z-index (${effectiveUnderlayZ}) must be strictly below .rig-stage-fallback (${stageFallbackZ})`,
    );
  }
  if (
    typeof stageFallbackZ === 'number'
    && Number.isFinite(stageFallbackZ)
    && typeof suspendedOverlayZ === 'number'
    && Number.isFinite(suspendedOverlayZ)
    && !(stageFallbackZ < suspendedOverlayZ)
  ) {
    errors.push(
      `.rig-stage-fallback z-index (${stageFallbackZ}) must be strictly below #rigSuspendedOverlay (${suspendedOverlayZ})`,
    );
  }
  if (
    typeof suspendedOverlayZ === 'number'
    && Number.isFinite(suspendedOverlayZ)
    && typeof bootErrorZ === 'number'
    && Number.isFinite(bootErrorZ)
    && !(suspendedOverlayZ < bootErrorZ)
  ) {
    errors.push(
      `#rigSuspendedOverlay z-index (${suspendedOverlayZ}) must be strictly below .rig-boot-error (${bootErrorZ})`,
    );
  }
  if (overlays?.stageFallbackOutsideUnderlay === false) {
    errors.push('.rig-stage-fallback must reside outside #rigStageUnderlay');
  }
  if (overlays?.suspendedOutsideUnderlay === false) {
    errors.push('#rigSuspendedOverlay must reside outside #rigStageUnderlay');
  }
  if (overlays?.bootErrorOutsideUnderlay === false) {
    errors.push('.rig-boot-error must reside outside #rigStageUnderlay');
  }
  if (overlays?.underlayHasFallbackOrError === true) {
    errors.push('#rigStageUnderlay must not contain .rig-stage-fallback or .rig-boot-error');
  }
  if (underlayChildren) {
    if (underlayChildren.pickHudInsideUnderlay === false) {
      errors.push('#rigPickHud must remain isolated inside #rigStageUnderlay');
    }
    if (underlayChildren.camBarInsideUnderlay === false) {
      errors.push('.rig-cam-bar must remain isolated inside #rigStageUnderlay');
    }
    if (underlayChildren.tlControlsInsideUnderlay === false) {
      errors.push('.rig-tl-controls must remain isolated inside #rigStageUnderlay');
    }
  }
  return {
    ok: errors.length === 0,
    createsStackingContext,
    effectiveUnderlayZ,
    errors,
  };
}

export function validateOverlayHitTargets(probes) {
  const errors = [];
  if (!Array.isArray(probes) || probes.length === 0) {
    return {
      ok: false,
      checkedCount: 0,
      errors: ['elementFromPoint hit-target probe list must be non-empty'],
    };
  }
  for (const probe of probes) {
    const label = probe?.label || '<unnamed-probe>';
    const mode = probe?.mode;
    const pt = probe?.point;
    if (!pt || !Number.isFinite(Number(pt.x)) || !Number.isFinite(Number(pt.y))) {
      errors.push(`[${label}] missing finite elementFromPoint coordinates`);
      continue;
    }
    if (probe.targetRect !== undefined && !normalizeBoundingRect(probe.targetRect)) {
      errors.push(`[${label}] target element has missing or degenerate bounding rect`);
      continue;
    }
    const hit = probe?.hit;
    if (!hit || typeof hit.tagName !== 'string' || hit.tagName.length === 0) {
      errors.push(`[${label}] elementFromPoint(${pt.x}, ${pt.y}) returned no element`);
      continue;
    }
    const hitDesc = `${hit.tagName}${hit.id ? `#${hit.id}` : ''}${hit.className ? `.${String(hit.className).trim().replace(/\s+/g, '.')}` : ''}`;
    if (mode === 'fallback-occludes') {
      if (!hit.insideFallback || hit.insideUnderlay || hit.hitsTarget) {
        errors.push(`[${label}] expected .rig-stage-fallback to intercept (${pt.x}, ${pt.y}), but hit ${hitDesc}`);
      }
    } else if (mode === 'overlay-occludes-underlay') {
      const hitOverlay = Boolean(hit.insideSuspendedOverlay || hit.insideBootError || hit.insideFallback);
      if (!hitOverlay || hit.insideUnderlay || hit.hitsTarget) {
        errors.push(`[${label}] expected active stage overlay to occlude underlay at (${pt.x}, ${pt.y}), but hit ${hitDesc}`);
      }
    } else if (mode === 'target-clickable') {
      if (!hit.hitsTarget || hit.insideFallback) {
        errors.push(`[${label}] expected interactive target to be clickable at (${pt.x}, ${pt.y}), but hit ${hitDesc}`);
        continue;
      }
      if (probe.expectContainer === 'boot-error' && !hit.insideBootError) {
        errors.push(`[${label}] expected target inside .rig-boot-error at (${pt.x}, ${pt.y}), but hit ${hitDesc}`);
      } else if (probe.expectContainer === 'suspended-overlay' && (!hit.insideSuspendedOverlay || hit.insideBootError)) {
        errors.push(`[${label}] expected target inside #rigSuspendedOverlay without .rig-boot-error occlusion at (${pt.x}, ${pt.y}), but hit ${hitDesc}`);
      } else if (probe.expectContainer === 'underlay' && (!hit.insideUnderlay || hit.insideSuspendedOverlay || hit.insideBootError)) {
        errors.push(`[${label}] expected target inside unoccluded #rigStageUnderlay at (${pt.x}, ${pt.y}), but hit ${hitDesc}`);
      }
    } else if (mode === 'viewport-unoccluded') {
      if (!hit.insideViewport || hit.insideFallback || hit.insideSuspendedOverlay || hit.insideBootError) {
        errors.push(`[${label}] expected unoccluded #viewport at (${pt.x}, ${pt.y}), but hit ${hitDesc}`);
      }
    } else {
      errors.push(`[${label}] unsupported hit-target validation mode: ${String(mode)}`);
    }
  }
  return {
    ok: errors.length === 0,
    checkedCount: probes.length,
    errors,
  };
}

export function validateStageOverlayHardening({ at1440, at1280 } = {}) {
  const errors = [];
  const stacking1440 = validateUnderlayStackingIsolation({
    underlay: at1440?.readyState?.underlayStacking ?? null,
    overlays: {
      stageFallbackZ: at1440?.zHierarchy?.stageFallback ?? null,
      suspendedOverlayZ: at1440?.zHierarchy?.suspendedOverlay ?? null,
      bootErrorZ: at1440?.zHierarchy?.bootError ?? null,
      stageFallbackOutsideUnderlay: at1440?.preparingState?.fallbackOutsideUnderlay,
      suspendedOutsideUnderlay: at1440?.failedAndSuspendedState?.suspendedOutsideUnderlay,
      bootErrorOutsideUnderlay: at1440?.failedState?.bootErrOutsideUnderlay,
      underlayHasFallbackOrError: at1440?.readyState?.underlayHasFallbackOrError,
    },
    underlayChildren: {
      pickHudInsideUnderlay: at1440?.readyState?.pickHudInsideUnderlay,
      camBarInsideUnderlay: at1440?.readyState?.camBarInsideUnderlay,
      tlControlsInsideUnderlay: at1440?.readyState?.tlControlsInsideUnderlay,
    },
  });
  errors.push(...stacking1440.errors);

  const allProbes = [
    ...(at1440?.readyState?.hitTargets ?? []),
    ...(at1440?.preparingState?.hitTargets ?? []),
    ...(at1440?.failedState?.hitTargets ?? []),
    ...(at1440?.failedAndSuspendedState?.hitTargets ?? []),
    ...(at1280?.failedAndSuspendedState1280?.hitTargets ?? []),
  ];
  const hitTargets = validateOverlayHitTargets(allProbes);
  errors.push(...hitTargets.errors);

  const nonOverlap1440 = validateNonOverlappingOverlayRects({
    bootErrorRect: at1440?.failedAndSuspendedState?.bootErrorRect ?? null,
    suspendedCardRect: at1440?.failedAndSuspendedState?.suspendedCardRect ?? null,
    viewportLabel: '1440x900',
  });
  errors.push(...nonOverlap1440.errors);

  const nonOverlap1280 = validateNonOverlappingOverlayRects({
    bootErrorRect: at1280?.failedAndSuspendedState1280?.bootErrorRect ?? null,
    suspendedCardRect: at1280?.failedAndSuspendedState1280?.suspendedCardRect ?? null,
    viewportLabel: '1280x800',
  });
  errors.push(...nonOverlap1280.errors);

  return {
    ok: errors.length === 0,
    stacking1440,
    hitTargets,
    nonOverlap1440,
    nonOverlap1280,
    errors,
  };
}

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
        `(() => {
          const h = window.__FS01_UI_HARNESS__;
          if (!h || !h.ready || h.mode !== ${JSON.stringify(expectedMode)}) return false;
          const s = h.store;
          if (s?.appReady?.() !== true) return false;
          const vp = s?.viewport;
          if (typeof vp?.presenting === 'function') return vp.presenting() === true;
          if (typeof vp?.presentationState === 'function') return vp.presentationState() === 'presenting';
          return true;
        })()`,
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

  const { build } = await import('vite');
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
      'Boolean(window.__FS01_UI_HARNESS__ && window.__FS01_UI_HARNESS__.ready && window.__FS01_UI_HARNESS__.mode === "workstation" && window.__FS01_UI_HARNESS__.store?.appReady?.() === true && (typeof window.__FS01_UI_HARNESS__.store?.viewport?.presenting === "function" ? window.__FS01_UI_HARNESS__.store.viewport.presenting() === true : (typeof window.__FS01_UI_HARNESS__.store?.viewport?.presentationState === "function" ? window.__FS01_UI_HARNESS__.store.viewport.presentationState() === "presenting" : true)))',
  });
  Object.assign(report.browser, await browser.send('Browser.getVersion'));
  await browser.send('Page.addScriptToEvaluateOnNewDocument', {
    source: buildCanvas2dUploadProbeScript({ globalName: '__FS01_UI_PROBE__' }),
  });

  const layoutProbe = await browser.evaluateJson(`(() => {
    const requiredIds = ${JSON.stringify(CORE_WORKSTATION_IDS)};
    const legacyIds = ${JSON.stringify(REMOVED_LEGACY_IDS)};
    const missingIds = requiredIds.filter((id) => !document.getElementById(id));
    const presentLegacyIds = legacyIds.filter((id) => Boolean(document.getElementById(id)));
    const topBarEl = document.getElementById('topInstrumentBar');
    const topBar = topBarEl?.getBoundingClientRect();
    const topBarOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
    const rig = document.getElementById('rigStagePane')?.getBoundingClientRect();
    const ttb = document.getElementById('timelineTransportBar')?.getBoundingClientRect();
    const camBar = document.querySelector('.rig-cam-bar')?.getBoundingClientRect();
    const bench = document.getElementById('bottomLeftBench')?.getBoundingClientRect();
    const osc = document.getElementById('rightOscilloscopeColumn')?.getBoundingClientRect();
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const rateButtons = document.querySelectorAll('#playbackRateGroup [data-rate]').length;
    const standardCamButtons = document.querySelectorAll('.rig-cam-bar .rig-cam-group [data-cam]').length;
    const hasBottomCam = Boolean(document.querySelector('.rig-cam-bar [data-cam="bottom"]'));
    return {
      missingIds,
      presentLegacyIds,
      topBarOverflow,
      bodyBg,
      topBarH: topBar?.height ?? 0,
      rigRect: rig ? { w: rig.width, h: rig.height, bottom: rig.bottom, right: rig.right } : null,
      ttbRect: ttb ? { w: ttb.width, h: ttb.height, top: ttb.top, bottom: ttb.bottom } : null,
      camAboveTtb: Boolean(camBar && ttb && camBar.bottom <= ttb.top + 1),
      benchRect: bench ? { w: bench.width, h: bench.height, top: bench.top, right: bench.right } : null,
      oscRect: osc ? { w: osc.width, h: osc.height, left: osc.left } : null,
      rateButtons,
      standardCamButtons,
      hasBottomCam,
    };
  })()`);
  check(
    'v0110-workstation-3zone-layout-and-fixed-target-capsules',
    layoutProbe.missingIds.length === 0
      && layoutProbe.presentLegacyIds.length === 0
      && !layoutProbe.topBarOverflow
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
      && layoutProbe.oscRect.left >= layoutProbe.rigRect.right - 2
      && layoutProbe.rateButtons === 5
      && layoutProbe.standardCamButtons === 6
      && layoutProbe.hasBottomCam,
    layoutProbe,
  );

  const popoverAndCameraProbe = await browser.evaluateJson(`(() => {
    const store = window.__FS01_UI_HARNESS__.store;
    const btnSummary = document.getElementById('btnSummaryPop');
    const btnLayers = document.getElementById('btnLayersPop');
    btnSummary?.click();
    const summaryVisible = Boolean(document.getElementById('summaryPopover'));
    const massText = document.getElementById('summaryTotalMass')?.textContent ?? '';
    const freqText = document.getElementById('summaryModalFreq')?.textContent ?? '';
    btnLayers?.click();
    const layersVisible = Boolean(document.getElementById('layersPopover'));
    const summaryAutoClosed = !document.getElementById('summaryPopover');
    const opaqueRow = document.querySelector('#layerCheckList [data-layer="opaqueBody"]');
    const layerRow = document.querySelector('#layerCheckList [data-layer="linkageLayer"]');
    const opaqueInitial = opaqueRow?.getAttribute('aria-pressed');
    const beforePressed = layerRow?.getAttribute('aria-pressed');
    const poseRevBeforeOverlay = store.camera.poseSnapshot().poseRevision;
    layerRow?.click();
    const afterPressed = layerRow?.getAttribute('aria-pressed');
    const opaqueAfterLinkage = opaqueRow?.getAttribute('aria-pressed');
    opaqueRow?.click();
    const opaqueAfterClick = opaqueRow?.getAttribute('aria-pressed');
    const linkageAfterOpaque = layerRow?.getAttribute('aria-pressed');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
    const opaqueAfterKeyX = opaqueRow?.getAttribute('aria-pressed');
    const poseRevAfterOverlay = store.camera.poseSnapshot().poseRevision;
    btnLayers?.click();

    const frontBtn = document.querySelector('.rig-cam-bar [data-cam="front"]');
    frontBtn?.click();
    const alignedAfterFront = store.camera.alignedAnchorId();
    const frontStateAttr = frontBtn?.getAttribute('data-cam-state');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
    const alignedAfterKey1 = store.camera.alignedAnchorId();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }));
    const alignedAfterKey2 = store.camera.alignedAnchorId();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '6', bubbles: true, cancelable: true }));
    const alignedAfterKey6 = store.camera.alignedAnchorId();
    const bottomStateAttr = document.querySelector('.rig-cam-bar [data-cam="bottom"]')?.getAttribute('data-cam-state');

    btnLayers?.click();
    const layersOpenBeforeMacro = Boolean(document.getElementById('layersPopover'));
    document.getElementById('btnMacroCamMenu')?.click();
    const layersClosedByMacro = !document.getElementById('layersPopover');
    const camBarElDuringMacro = document.querySelector('.rig-cam-bar');
    const camBarMacroZ = camBarElDuringMacro ? Number.parseInt(getComputedStyle(camBarElDuringMacro).zIndex, 10) : null;
    const macroCount = document.querySelectorAll('#macroCamPopover [data-cam]').length;
    const firstMacroItem = document.querySelector('#macroCamPopover [data-cam]');
    const firstMacroRect = firstMacroItem?.getBoundingClientRect() ?? null;
    const firstMacroHitEl = firstMacroRect && firstMacroRect.width > 0 && firstMacroRect.height > 0
      ? document.elementFromPoint(firstMacroRect.left + firstMacroRect.width * 0.5, firstMacroRect.top + firstMacroRect.height * 0.5)
      : null;
    const macroFirstItemClickable = Boolean(firstMacroItem && firstMacroHitEl && (firstMacroHitEl === firstMacroItem || firstMacroItem.contains(firstMacroHitEl)));
    document.querySelector('#macroCamPopover [data-cam="macroUnderfloorDiffuser"]')?.click();
    const alignedAfterMacro = store.camera.alignedAnchorId();
    const macroTriggerState = document.getElementById('btnMacroCamMenu')?.getAttribute('data-cam-state');

    window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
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
      summaryAutoClosed,
      opaqueInitial,
      beforePressed,
      afterPressed,
      opaqueAfterLinkage,
      opaqueAfterClick,
      linkageAfterOpaque,
      opaqueAfterKeyX,
      overlayCameraIsolated: poseRevBeforeOverlay === poseRevAfterOverlay,
      alignedAfterFront,
      frontStateAttr,
      alignedAfterKey1,
      alignedAfterKey2,
      alignedAfterKey6,
      bottomStateAttr,
      layersOpenBeforeMacro,
      layersClosedByMacro,
      camBarMacroZ,
      macroFirstItemClickable,
      macroCount,
      alignedAfterMacro,
      macroTriggerState,
      noOverlap1440,
    };
  })()`);
  check(
    'v0110-rig-popovers-overlays-6standard-8macro-and-3state-alignment',
    popoverAndCameraProbe.summaryVisible
      && popoverAndCameraProbe.massText.includes('kg')
      && popoverAndCameraProbe.freqText.includes('Hz')
      && popoverAndCameraProbe.layersVisible
      && popoverAndCameraProbe.summaryAutoClosed
      && popoverAndCameraProbe.opaqueInitial === 'true'
      && popoverAndCameraProbe.beforePressed !== popoverAndCameraProbe.afterPressed
      && popoverAndCameraProbe.opaqueAfterLinkage === 'true'
      && popoverAndCameraProbe.opaqueAfterClick === 'false'
      && popoverAndCameraProbe.linkageAfterOpaque === popoverAndCameraProbe.afterPressed
      && popoverAndCameraProbe.opaqueAfterKeyX === 'true'
      && popoverAndCameraProbe.overlayCameraIsolated
      && popoverAndCameraProbe.alignedAfterFront === 'front'
      && popoverAndCameraProbe.frontStateAttr === 'aligned'
      && popoverAndCameraProbe.alignedAfterKey1 === 'threeQuarter'
      && popoverAndCameraProbe.alignedAfterKey2 === 'front'
      && popoverAndCameraProbe.alignedAfterKey6 === 'bottom'
      && popoverAndCameraProbe.bottomStateAttr === 'aligned'
      && popoverAndCameraProbe.layersOpenBeforeMacro
      && popoverAndCameraProbe.layersClosedByMacro
      && popoverAndCameraProbe.camBarMacroZ === 28
      && popoverAndCameraProbe.macroFirstItemClickable
      && popoverAndCameraProbe.macroCount === 8
      && popoverAndCameraProbe.alignedAfterMacro === 'macroUnderfloorDiffuser'
      && popoverAndCameraProbe.macroTriggerState === 'aligned'
      && popoverAndCameraProbe.noOverlap1440,
    popoverAndCameraProbe,
  );

  const camProjProbe = await browser.evaluateJson(`(() => {
    const store = window.__FS01_UI_HARNESS__.store;
    const perspBtn = document.getElementById('btnCamPerspective');
    const orthoBtn = document.getElementById('btnCamOrthographic');
    const snapshot = () => ({
      aligned: store.camera.alignedAnchorId(),
      projection: store.camera.projection(),
      perspActive: perspBtn?.getAttribute('data-active') === 'true',
      orthoActive: orthoBtn?.getAttribute('data-active') === 'true',
    });
    const clickCam = (id) => {
      document.querySelector('.rig-cam-bar [data-cam="' + id + '"]')?.click();
      return snapshot();
    };
    const afterFront = clickCam('front');
    const afterBottom = clickCam('bottom');
    const afterThreeQuarter = clickCam('threeQuarter');
    const afterFrontAgain = clickCam('front');
    perspBtn?.click();
    const afterManualPerspOnFront = snapshot();
    const afterFrontReclick = clickCam('front');
    const restoredThreeQuarter = clickCam('threeQuarter');
    return {
      afterFront,
      afterBottom,
      afterThreeQuarter,
      afterFrontAgain,
      afterManualPerspOnFront,
      afterFrontReclick,
      restoredThreeQuarter,
    };
  })()`);
  check(
    'v0110-camera-projection-dual-capsule-sync',
    camProjProbe.afterFront.aligned === 'front'
      && camProjProbe.afterFront.projection === 'orthographic'
      && camProjProbe.afterFront.orthoActive === true
      && camProjProbe.afterFront.perspActive === false
      && camProjProbe.afterBottom.aligned === 'bottom'
      && camProjProbe.afterBottom.projection === 'orthographic'
      && camProjProbe.afterBottom.orthoActive === true
      && camProjProbe.afterThreeQuarter.aligned === 'threeQuarter'
      && camProjProbe.afterThreeQuarter.projection === 'perspective'
      && camProjProbe.afterThreeQuarter.perspActive === true
      && camProjProbe.afterThreeQuarter.orthoActive === false
      && camProjProbe.afterFrontAgain.orthoActive === true
      && camProjProbe.afterManualPerspOnFront.aligned === null
      && camProjProbe.afterManualPerspOnFront.projection === 'perspective'
      && camProjProbe.afterManualPerspOnFront.perspActive === true
      && camProjProbe.afterFrontReclick.aligned === 'front'
      && camProjProbe.afterFrontReclick.projection === 'orthographic'
      && camProjProbe.restoredThreeQuarter.projection === 'perspective'
      && camProjProbe.restoredThreeQuarter.perspActive === true,
    camProjProbe,
  );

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
    'v0110-rig-cam-bar-transport-readout-and-layers-fit-1280x800',
    !narrowFitProbe.topBarOverflow1280
      && narrowFitProbe.noOverlap1280
      && narrowFitProbe.camBarInsideRig
      && narrowFitProbe.camAboveTtb1280
      && narrowFitProbe.popoverFits1280
      && narrowFitProbe.readoutVisible1280
      && narrowFitProbe.canvasH >= 240,
    narrowFitProbe,
  );

  const tuningAndSuspensionProbe = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitForCondition = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };
    document.getElementById('btnAddTab')?.click();
    const menuItems = document.querySelectorAll('#addTabMenu .add-menu-item').length;
    document.querySelector('#addTabMenu [data-add-subsystem="frontTorsion"]')?.click();
    await waitForCondition(
      () =>
        Boolean(document.getElementById('sketchPlateCard'))
        && Boolean(document.querySelector('[data-sketch-placeholder="frontTorsion"]')),
    );

    const plateCard = document.getElementById('sketchPlateCard');
    const plateBg = plateCard ? getComputedStyle(plateCard).backgroundColor : '';
    const activeSub = plateCard?.getAttribute('data-subsystem') ?? '';
    const hasSvgPlaceholder = Boolean(document.querySelector('[data-sketch-placeholder="frontTorsion"]'));
    const scrubberCount = document.querySelectorAll('#scrubberList .scrubber-row').length;
    const hasFeasibilityBand = Boolean(document.querySelector('#scrubber-torsionRateF [data-feasibility-band]'));

    const numInput = document.getElementById('scrubber-torsionRateF-input');
    const origTorsionF = store.setupTabs.setup().torsionRateF;
    if (numInput) {
      numInput.focus();
      numInput.value = '1850';
      numInput.dispatchEvent(new Event('input', { bubbles: true }));
      numInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
    await sleep(40);
    const afterDirectInput = store.setupTabs.setup().torsionRateF;

    const track = document.querySelector('#scrubber-torsionRateF [data-scrubber-track]');
    let valueDuringDrag = null;
    let valueAfterPointerUp = null;
    if (track) {
      const rect = track.getBoundingClientRect();
      const midX = rect.left + rect.width * 0.72;
      const y = rect.top + rect.height * 0.5;
      track.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 11, button: 0, buttons: 1, clientX: rect.left + rect.width * 0.3, clientY: y }));
      track.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 11, button: 0, buttons: 1, clientX: midX, clientY: y }));
      valueDuringDrag = store.setupTabs.setup().torsionRateF;
      track.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 11, button: 0, buttons: 0, clientX: midX, clientY: y }));
      await sleep(40);
      valueAfterPointerUp = store.setupTabs.setup().torsionRateF;
    }

    store.setupTabs.updateSetupField('torsionRateF', origTorsionF);
    store.setupTabs.reportSketchVideoError('frontTorsion', 'harness-simulated');
    const fallbackMode = document.getElementById('sketchPlateCard')?.getAttribute('data-plate-mode');

    store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 5.0 });
    await sleep(50);
    const rigOverlayVisible = Boolean(document.getElementById('rigSuspendedOverlay'));
    const oscOverlayVisible = Boolean(document.getElementById('oscSuspendedOverlay'));
    const infeasibleBannerVisible = Boolean(document.getElementById('benchInfeasibleBanner'));
    const suspendedBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const playDisabledWhenSuspended = Boolean(document.getElementById('btnPlay')?.disabled);

    store.excitationTabs.updateBoundary({ speedKph: 0, targetLatG: 0 });
    await sleep(50);
    const recoveredRig = !document.getElementById('rigSuspendedOverlay');
    const recoveredOsc = !document.getElementById('oscSuspendedOverlay');

    return {
      menuItems,
      plateBg,
      activeSub,
      hasSvgPlaceholder,
      scrubberCount,
      hasFeasibilityBand,
      origTorsionF,
      afterDirectInput,
      valueDuringDrag,
      valueAfterPointerUp,
      fallbackMode,
      rigOverlayVisible,
      oscOverlayVisible,
      infeasibleBannerVisible,
      suspendedBadge,
      playDisabledWhenSuspended,
      recoveredRig,
      recoveredOsc,
    };
  })()`);
  check(
    'v0110-dual-channel-scrubber-feasibility-band-and-infeasible-recovery',
    tuningAndSuspensionProbe.menuItems === 11
      && tuningAndSuspensionProbe.activeSub === 'frontTorsion'
      && tuningAndSuspensionProbe.hasSvgPlaceholder
      && tuningAndSuspensionProbe.scrubberCount >= 1
      && tuningAndSuspensionProbe.hasFeasibilityBand
      && tuningAndSuspensionProbe.afterDirectInput === 1850
      && tuningAndSuspensionProbe.valueDuringDrag === 1850
      && tuningAndSuspensionProbe.valueAfterPointerUp !== null
      && tuningAndSuspensionProbe.valueAfterPointerUp !== 1850
      && tuningAndSuspensionProbe.fallbackMode === 'placeholder'
      && tuningAndSuspensionProbe.plateBg.includes('250, 248, 242')
      && tuningAndSuspensionProbe.rigOverlayVisible
      && tuningAndSuspensionProbe.oscOverlayVisible
      && tuningAndSuspensionProbe.infeasibleBannerVisible
      && tuningAndSuspensionProbe.suspendedBadge === '物理未闭合挂起'
      && tuningAndSuspensionProbe.playDisabledWhenSuspended
      && tuningAndSuspensionProbe.recoveredRig
      && tuningAndSuspensionProbe.recoveredOsc,
    tuningAndSuspensionProbe,
  );

  const excitationProbe = await browser.evaluateJson(`(() => {
    document.getElementById('modeExcitationBtn')?.click();
    const condBar = Boolean(document.getElementById('condBaselineBar'));
    const zeroSpeedBadge = Boolean(document.getElementById('condZeroSpeedNormBadge'));
    const hasLegacyDirtyBanner = Boolean(document.getElementById('benchDirtyBanner'));
    const excAdd = document.getElementById('btnAddTab');
    excAdd?.click();
    const excChoices = document.querySelectorAll('#addTabMenu .add-menu-item').length;
    document.querySelector('#addTabMenu [data-add-exc="road"]')?.click();
    const curveSvg = Boolean(document.getElementById('fanCurveSvg'));
    const segButtons = document.querySelectorAll('#segWaveformBar .seg-btn').length;
    document.querySelector('#segWaveformBar [data-wf="chirp"]')?.click();
    const chirpActive = document.querySelector('#segWaveformBar [data-wf="chirp"]')?.classList.contains('active') ?? false;
    const previewText = document.getElementById('xtPreviewBadge')?.textContent ?? '';
    return { condBar, zeroSpeedBadge, hasLegacyDirtyBanner, excChoices, curveSvg, segButtons, chirpActive, previewText };
  })()`);
  check(
    'v0110-excitation-boundary-bar-and-fancurve-endogenous-preview',
    excitationProbe.condBar
      && excitationProbe.zeroSpeedBadge
      && !excitationProbe.hasLegacyDirtyBanner
      && excitationProbe.excChoices === 4
      && excitationProbe.curveSvg
      && excitationProbe.segButtons === 5
      && excitationProbe.chirpActive
      && excitationProbe.previewText.includes('T_exc =')
      && excitationProbe.previewText.includes('自动收敛尾窗'),
    excitationProbe,
  );

  const dispatchTrustedClick = async (x, y) => {
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await sleep(30);
  };

  const dispatchTrustedDoubleClick = async (x, y) => {
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    });
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    });
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 2,
    });
    await browser.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 2,
    });
    await sleep(40);
  };

  const driverSubSetup = await browser.evaluateJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    document.getElementById('btnAddTab')?.click();
    document.querySelector('#addTabMenu [data-add-exc="driver"]')?.click();
    await sleep(30);
    const hammerOnDriver = Boolean(document.getElementById('roadModalHammerRow'));
    const throttleBtn = document.querySelector('[data-channel="throttle"]');
    throttleBtn?.click();
    await sleep(20);
    const throttleActive = throttleBtn?.classList.contains('active') ?? false;
    const svg = document.getElementById('fanCurveSvg');
    const rect = svg?.getBoundingClientRect();
    return {
      hammerOnDriver,
      throttleActive,
      clickX: rect ? rect.left + rect.width * 0.52 : 0,
      clickY: rect ? rect.top + rect.height * 0.35 : 0,
      rectValid: Boolean(rect && rect.width > 100 && rect.height > 60),
    };
  })()`);
  await dispatchTrustedClick(driverSubSetup.clickX, driverSubSetup.clickY);

  const brakeSubSetup = await browser.evaluateJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const store = window.__FS01_UI_HARNESS__.store;
    const throttleCurve = store.excitationTabs.excitation()?.driver?.throttle ?? null;
    const brakeBtn = document.querySelector('[data-channel="brake"]');
    brakeBtn?.click();
    await sleep(20);
    const brakeActive = brakeBtn?.classList.contains('active') ?? false;
    const svg = document.getElementById('fanCurveSvg');
    const rect = svg?.getBoundingClientRect();
    return {
      throttleKfCount: throttleCurve?.keyframes.length ?? 0,
      throttleAllInRange: Boolean(
        throttleCurve && throttleCurve.keyframes.every((k) => k.y >= 0 && k.y <= 1),
      ),
      throttleHasPositiveMid: Boolean(
        throttleCurve && throttleCurve.keyframes.some((k) => k.y > 0.05 && k.y <= 1),
      ),
      brakeActive,
      clickX: rect ? rect.left + rect.width * 0.56 : 0,
      clickY: rect ? rect.top + rect.height * 0.35 : 0,
    };
  })()`);
  await dispatchTrustedClick(brakeSubSetup.clickX, brakeSubSetup.clickY);

  const aeroSubSetup = await browser.evaluateJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const store = window.__FS01_UI_HARNESS__.store;
    const brakeCurve = store.excitationTabs.excitation()?.driver?.brake ?? null;
    document.getElementById('btnAddTab')?.click();
    document.querySelector('#addTabMenu [data-add-exc="aero"]')?.click();
    await sleep(30);
    const hammerOnAero = Boolean(document.getElementById('roadModalHammerRow'));
    const copBtn = document.querySelector('[data-channel="copDeltaPct"]');
    copBtn?.click();
    await sleep(20);
    const copActive = copBtn?.classList.contains('active') ?? false;
    const svg = document.getElementById('fanCurveSvg');
    const rect = svg?.getBoundingClientRect();
    return {
      brakeKfCount: brakeCurve?.keyframes.length ?? 0,
      brakeAllInRange: Boolean(
        brakeCurve && brakeCurve.keyframes.every((k) => k.y >= 0 && k.y <= 1),
      ),
      hammerOnAero,
      copActive,
      clickX: rect ? rect.left + rect.width * 0.54 : 0,
      clickY: rect ? rect.top + rect.height * 0.35 : 0,
    };
  })()`);
  await dispatchTrustedClick(aeroSubSetup.clickX, aeroSubSetup.clickY);

  const roadPtrSetup = await browser.evaluateJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const store = window.__FS01_UI_HARNESS__.store;
    const copCurve = store.excitationTabs.excitation()?.aero?.copDeltaPct ?? null;
    store.excitationTabs.activateDimension('road');
    await sleep(40);
    const hammerOnRoad = Boolean(document.getElementById('roadModalHammerRow'));
    const svg = document.getElementById('fanCurveSvg');
    const counters = { got: 0, lost: 0 };
    window.__FS01_CURVE_CAPTURE__ = counters;
    svg?.addEventListener('gotpointercapture', () => { counters.got += 1; });
    svg?.addEventListener('lostpointercapture', () => { counters.lost += 1; });
    const handleCircle = document.querySelector('#fanCurveSvg [data-kf-index="1"] circle');
    const hr = handleCircle?.getBoundingClientRect();
    const sr = svg?.getBoundingClientRect();
    const roadCurve = store.excitationTabs.excitation()?.road?.corners[0] ?? null;
    return {
      copKfCount: copCurve?.keyframes.length ?? 0,
      copBaselineZero: Boolean(copCurve && copCurve.keyframes[0]?.y === 0),
      copAllInRange: Boolean(
        copCurve && copCurve.keyframes.every((k) => k.y >= -25 && k.y <= 25),
      ),
      hammerOnRoad,
      kfCountBefore: roadCurve?.keyframes.length ?? 0,
      p1Before: roadCurve?.keyframes[1] ?? null,
      hx: hr ? hr.left + hr.width * 0.5 : 0,
      hy: hr ? hr.top + hr.height * 0.5 : 0,
      outX: sr ? Math.min(window.innerWidth - 10, sr.right + 40) : 0,
      outY: sr ? Math.max(10, sr.top - 40) : 0,
      hasHandle: Boolean(hr && hr.width > 0),
    };
  })()`);

  await browser.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: roadPtrSetup.hx,
    y: roadPtrSetup.hy,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: roadPtrSetup.hx + 1,
    y: roadPtrSetup.hy + 1,
    button: 'left',
    buttons: 1,
  });
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: roadPtrSetup.hx + 1,
    y: roadPtrSetup.hy + 1,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(40);

  const afterSmallClick = await browser.evaluateJson(`(() => {
    const store = window.__FS01_UI_HARNESS__.store;
    const roadCurve = store.excitationTabs.excitation()?.road?.corners[0] ?? null;
    return {
      kfCount: roadCurve?.keyframes.length ?? 0,
      p1: roadCurve?.keyframes[1] ?? null,
      gotCapture: window.__FS01_CURVE_CAPTURE__?.got ?? -1,
    };
  })()`);

  await browser.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x: roadPtrSetup.hx,
    y: roadPtrSetup.hy,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: roadPtrSetup.hx + 8,
    y: roadPtrSetup.hy - 8,
    button: 'left',
    buttons: 1,
  });
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x: roadPtrSetup.outX,
    y: roadPtrSetup.outY,
    button: 'left',
    buttons: 1,
  });
  await browser.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: roadPtrSetup.outX,
    y: roadPtrSetup.outY,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
  await sleep(40);

  const afterOutOfBoundsDrag = await browser.evaluateJson(`(() => {
    const store = window.__FS01_UI_HARNESS__.store;
    const roadCurve = store.excitationTabs.excitation()?.road?.corners[0] ?? null;
    const handleCircle = document.querySelector('#fanCurveSvg [data-kf-index="1"] circle');
    const hr = handleCircle?.getBoundingClientRect();
    return {
      kfCount: roadCurve?.keyframes.length ?? 0,
      p1: roadCurve?.keyframes[1] ?? null,
      gotCapture: window.__FS01_CURVE_CAPTURE__?.got ?? 0,
      lostCapture: window.__FS01_CURVE_CAPTURE__?.lost ?? 0,
      p1Hx: hr ? hr.left + hr.width * 0.5 : 0,
      p1Hy: hr ? hr.top + hr.height * 0.5 : 0,
    };
  })()`);

  await dispatchTrustedDoubleClick(afterOutOfBoundsDrag.p1Hx, afterOutOfBoundsDrag.p1Hy);
  const afterDblClick = await browser.evaluateJson(`(() => {
    const store = window.__FS01_UI_HARNESS__.store;
    const roadCurve = store.excitationTabs.excitation()?.road?.corners[0] ?? null;
    const handleCircle = document.querySelector('#fanCurveSvg [data-kf-index="1"] circle');
    const hr = handleCircle?.getBoundingClientRect();
    return {
      kfCount: roadCurve?.keyframes.length ?? 0,
      hx: hr ? hr.left + hr.width * 0.5 : 0,
      hy: hr ? hr.top + hr.height * 0.5 : 0,
    };
  })()`);

  await dispatchTrustedClick(afterDblClick.hx, afterDblClick.hy);
  const afterDeleteAndEnvelope = await browser.evaluateJson(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const store = window.__FS01_UI_HARNESS__.store;
    const delBtn = document.getElementById('btnDeleteKeyframe');
    const delEnabledBefore = Boolean(delBtn && !delBtn.disabled);
    delBtn?.click();
    await sleep(30);
    const roadAfterDelete = store.excitationTabs.excitation()?.road?.corners[0] ?? null;
    const delDisabledAtTwo = Boolean(document.getElementById('btnDeleteKeyframe')?.disabled);

    const timeSpanMax = Number(
      document.querySelector('#scrubberProgramSpan [role="slider"]')?.getAttribute('aria-valuemax') ?? 0,
    );
    store.excitationTabs.setSpan(25);
    await sleep(20);
    const domainBtns = Array.from(document.querySelectorAll('#condBaselineBar .seg-btn'));
    const timeBtn = domainBtns.find((b) => b.textContent?.includes('时间域'));
    const distBtn = domainBtns.find((b) => b.textContent?.includes('位置域'));
    timeBtn?.click();
    await sleep(20);
    const excBeforeDist = store.excitationTabs.excitation();
    const spanAfterSameDomainClick = excBeforeDist?.span ?? 0;
    const throttleLastXBeforeDist = excBeforeDist?.driver?.throttle?.keyframes.at(-1)?.x ?? 0;

    distBtn?.click();
    await sleep(30);
    const distSpanMax = Number(
      document.querySelector('#scrubberProgramSpan [role="slider"]')?.getAttribute('aria-valuemax') ?? 0,
    );
    const distExc = store.excitationTabs.excitation();
    const distSpan = distExc?.span ?? 0;
    const throttleLastXInDist = distExc?.driver?.throttle?.keyframes.at(-1)?.x ?? 0;
    const expectedThrottleLastX =
      spanAfterSameDomainClick > 0 ? throttleLastXBeforeDist * (distSpan / spanAfterSameDomainClick) : 0;
    timeBtn?.click();
    await sleep(30);

    const throttleBeforeHammer = JSON.stringify(store.excitationTabs.excitation()?.driver?.throttle ?? null);
    const brakeBeforeHammer = JSON.stringify(store.excitationTabs.excitation()?.driver?.brake ?? null);
    const copBeforeHammer = JSON.stringify(store.excitationTabs.excitation()?.aero?.copDeltaPct ?? null);
    const hammerRollBtn = Array.from(document.querySelectorAll('#roadModalHammerRow .seg-btn')).find((b) =>
      b.textContent?.includes('侧倾'),
    );
    hammerRollBtn?.click();
    await sleep(30);
    const afterHammer = store.excitationTabs.excitation();
    return {
      delEnabledBefore,
      kfCountAfterBtnDelete: roadAfterDelete?.keyframes.length ?? 0,
      delDisabledAtTwo,
      timeSpanMax,
      spanAfterSameDomainClick,
      distSpanMax,
      distSpan,
      throttleRescaledToDistSpan:
        distSpan > 0 && Math.abs(throttleLastXInDist - expectedThrottleLastX) < 1e-3,
      hammerRewroteRoadRoll:
        afterHammer?.road?.dispatchMode === 'antiPhase'
        && afterHammer?.road?.corners[0]?.segments[0]?.amplitude === 20
        && afterHammer?.road?.corners[1]?.segments[0]?.amplitude === -20,
      hammerPreservedThrottle: JSON.stringify(afterHammer?.driver?.throttle ?? null) === throttleBeforeHammer,
      hammerPreservedBrake: JSON.stringify(afterHammer?.driver?.brake ?? null) === brakeBeforeHammer,
      hammerPreservedCop: JSON.stringify(afterHammer?.aero?.copDeltaPct ?? null) === copBeforeHammer,
    };
  })()`);

  const fanCurveRemediationDetail = {
    driverSubSetup,
    brakeSubSetup,
    aeroSubSetup,
    roadPtrSetup,
    afterSmallClick,
    afterOutOfBoundsDrag,
    afterDblClick,
    afterDeleteAndEnvelope,
  };
  check(
    'v0121-fancurve-subchannels-delayed-pointer-capture-delete-and-envelope',
    driverSubSetup.rectValid
      && !driverSubSetup.hammerOnDriver
      && driverSubSetup.throttleActive
      && brakeSubSetup.throttleKfCount === 3
      && brakeSubSetup.throttleAllInRange
      && brakeSubSetup.throttleHasPositiveMid
      && brakeSubSetup.brakeActive
      && aeroSubSetup.brakeKfCount === 3
      && aeroSubSetup.brakeAllInRange
      && !aeroSubSetup.hammerOnAero
      && aeroSubSetup.copActive
      && roadPtrSetup.copKfCount === 3
      && roadPtrSetup.copBaselineZero
      && roadPtrSetup.copAllInRange
      && roadPtrSetup.hammerOnRoad
      && roadPtrSetup.hasHandle
      && roadPtrSetup.kfCountBefore === 4
      && afterSmallClick.kfCount === 4
      && afterSmallClick.gotCapture === 0
      && afterSmallClick.p1?.x === roadPtrSetup.p1Before?.x
      && afterSmallClick.p1?.y === roadPtrSetup.p1Before?.y
      && afterOutOfBoundsDrag.kfCount === 4
      && afterOutOfBoundsDrag.gotCapture >= 1
      && afterOutOfBoundsDrag.lostCapture >= 1
      && afterOutOfBoundsDrag.p1?.y === 100
      && afterOutOfBoundsDrag.p1?.x > (roadPtrSetup.p1Before?.x ?? 0)
      && afterDblClick.kfCount === 3
      && afterDeleteAndEnvelope.delEnabledBefore
      && afterDeleteAndEnvelope.kfCountAfterBtnDelete === 2
      && afterDeleteAndEnvelope.delDisabledAtTwo
      && afterDeleteAndEnvelope.timeSpanMax === 60
      && afterDeleteAndEnvelope.spanAfterSameDomainClick === 25
      && afterDeleteAndEnvelope.distSpanMax === 2000
      && afterDeleteAndEnvelope.throttleRescaledToDistSpan
      && afterDeleteAndEnvelope.hammerRewroteRoadRoll
      && afterDeleteAndEnvelope.hammerPreservedThrottle
      && afterDeleteAndEnvelope.hammerPreservedBrake
      && afterDeleteAndEnvelope.hammerPreservedCop,
    fanCurveRemediationDetail,
  );

  const oscProbe = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const lanesBefore = document.querySelectorAll('#oscLanesWrap .osc-lane').length;
    document.getElementById('btnAddOscLane')?.click();
    const lanesAfterAdd = document.querySelectorAll('#oscLanesWrap .osc-lane').length;
    const presetIds = store.setupTabs.presets().slice(0, 3).map((p) => p.id);
    store.oscilloscopeStack.setComparePresetIds(presetIds);
    await new Promise((r) => setTimeout(r, 120));
    document.getElementById('btnDeltaMode')?.click();
    const deltaActive = document.getElementById('btnDeltaMode')?.classList.contains('active') ?? false;
    document.getElementById('btnCaliper')?.click();
    const caliperVisible = Boolean(document.getElementById('caliperReadout'));
    const compareTracks = store.oscilloscopeStack.compareResults().length;

    const overlaysBeforeFlag = JSON.stringify(store.overlays.overlays());
    const flagPill = document.querySelector('#oscEventFlagsBar .osc-flag-pill');
    flagPill?.click();
    await new Promise((r) => setTimeout(r, 40));
    const flagAlignedAfterClick = flagPill?.getAttribute('data-aligned') === 'true';
    const overlaysUnchangedByFlag = JSON.stringify(store.overlays.overlays()) === overlaysBeforeFlag;
    const pausedAfterFlag = store.playback.mode() === 'paused';

    document.getElementById('btnViewGG')?.click();
    const ggMounted = Boolean(document.getElementById('oscGgCanvas'));
    document.getElementById('btnViewFriction')?.click();
    const frictionMounted = Boolean(document.getElementById('oscFrictionCanvas'));
    return {
      lanesBefore,
      lanesAfterAdd,
      compareTracks,
      deltaActive,
      caliperVisible,
      hasFlagPill: Boolean(flagPill),
      flagAlignedAfterClick,
      overlaysUnchangedByFlag,
      pausedAfterFlag,
      ggMounted,
      frictionMounted,
    };
  })()`);
  check(
    'v0110-oscilloscope-multilane-compare-pure-time-flags-and-statespace',
    oscProbe.lanesBefore === 4
      && oscProbe.lanesAfterAdd === 5
      && oscProbe.compareTracks >= 2
      && oscProbe.deltaActive
      && oscProbe.caliperVisible
      && oscProbe.hasFlagPill
      && oscProbe.flagAlignedAfterClick
      && oscProbe.overlaysUnchangedByFlag
      && oscProbe.pausedAfterFlag
      && oscProbe.ggMounted
      && oscProbe.frictionMounted,
    oscProbe,
  );

  const transportUiProbe = await browser.evaluateJson(`(async () => {
    const harness = window.__FS01_UI_HARNESS__;
    const store = harness.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    document.getElementById('btnExitCompare')?.click();
    await sleep(40);
    store.excitationTabs.clearExcitation();
    await sleep(40);

    const steadyBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const steadyPlayDisabled = Boolean(document.getElementById('btnPlay')?.disabled);
    const steadyPauseDisabled = Boolean(document.getElementById('btnPause')?.disabled);
    const steadyPlayTitle = document.getElementById('btnPlay')?.getAttribute('title') ?? '';
    const steadyReadout = document.getElementById('transportTimeReadout')?.textContent?.trim() ?? '';

    const excPreset = store.excitationTabs.presets()[0];
    store.excitationTabs.applyPreset(excPreset.id);
    await sleep(80);
    const dynamicBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const dynamicPlayEnabled = document.getElementById('btnPlay')?.disabled === false;

    document.getElementById('btnPlay')?.click();
    await sleep(20);
    const playBtnActive = document.getElementById('btnPlay')?.getAttribute('data-active') === 'true';
    document.getElementById('btnPause')?.click();
    await sleep(20);
    const pauseBtnActive = document.getElementById('btnPause')?.getAttribute('data-active') === 'true';
    document.getElementById('btnResetStart')?.click();
    await sleep(20);
    const startAlignedAtZero = document.getElementById('btnResetStart')?.getAttribute('data-aligned') === 'true';
    const dynamicReadout = document.getElementById('transportTimeReadout')?.textContent?.trim() ?? '';

    window.dispatchEvent(new KeyboardEvent('keydown', { key: ']', bubbles: true, cancelable: true }));
    const idxAfterBracket = store.playback.cursorSampleIndex();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
    const idxAfterAltRight = store.playback.cursorSampleIndex();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '[', bubbles: true, cancelable: true }));
    const idxAfterBracketLeft = store.playback.cursorSampleIndex();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true }));
    const loopAfterL = store.playback.loop();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    const playingAfterSpace = store.playback.mode() === 'playing';
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    const pausedAfterSpace2 = store.playback.mode() === 'paused';
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', shiftKey: true, bubbles: true, cancelable: true }));
    const idxAfterShiftR = store.playback.cursorSampleIndex();

    document.querySelector('#playbackRateGroup [data-rate="0.25"]')?.click();
    const rateAfterCapsule = store.playback.rate();
    const rate025Active = document.querySelector('#playbackRateGroup [data-rate="0.25"]')?.getAttribute('data-active') === 'true';
    document.querySelector('#playbackRateGroup [data-rate="1"]')?.click();

    const compareIds = store.setupTabs.presets().slice(0, 3).map((p) => p.id);
    store.oscilloscopeStack.setComparePresetIds(compareIds);
    await sleep(80);
    const compareBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const focusPills = Array.from(document.querySelectorAll('#transportContextBar [data-focus-track]'));
    focusPills[1]?.click();
    await sleep(30);
    const focusedTrackAfterPill = store.playback.focusTrackId();
    const oscFocusBtnActive = document.querySelector(
      '#presetCheckGroup [data-osc-focus-track="' + compareIds[1] + '"]',
    )?.getAttribute('aria-pressed');
    document.getElementById('btnExitCompare')?.click();
    await sleep(60);
    const compareExited = store.physics.tracks().length === 1;

    await harness.importSampleReplay('harness-demo.fs01replay');
    await sleep(60);
    const importedBadge = document.getElementById('transportStatusBadge')?.textContent?.trim() ?? '';
    const hasCloneBtn = Boolean(document.getElementById('btnCloneImported'));
    const hasExitBtn = Boolean(document.getElementById('btnExitImported'));
    const hasReadonlyBanner = Boolean(document.getElementById('importedReadonlyBanner'));
    const baseTorsionF = store.setupTabs.baselineSetup().torsionRateF;
    document.getElementById('btnCloneImported')?.click();
    await sleep(60);
    const clonedSourceKind = store.physics.sourceKind();
    const clonedTorsionF = store.setupTabs.setup().torsionRateF;

    document.getElementById('modeExcitationBtn')?.click();
    await sleep(30);
    store.excitationTabs.applyPreset(excPreset.id);
    await sleep(50);
    document.getElementById('btnClearExcitation')?.click();
    await sleep(60);
    const clearedMode = store.physics.mode();
    const clearedPlayDisabled = Boolean(document.getElementById('btnPlay')?.disabled);
    document.getElementById('modeTuningBtn')?.click();

    return {
      steadyBadge,
      steadyPlayDisabled,
      steadyPauseDisabled,
      steadyPlayTitle,
      steadyReadout,
      dynamicBadge,
      dynamicPlayEnabled,
      startAlignedAtZero,
      dynamicReadout,
      playBtnActive,
      pauseBtnActive,
      idxAfterBracket,
      idxAfterAltRight,
      idxAfterBracketLeft,
      loopAfterL,
      playingAfterSpace,
      pausedAfterSpace2,
      idxAfterShiftR,
      rateAfterCapsule,
      rate025Active,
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
      clonedTorsionDelta: Math.round(clonedTorsionF - baseTorsionF),
      clearedMode,
      clearedPlayDisabled,
    };
  })()`);
  check(
    'v0110-transport-capsules-shortcuts-compare-and-imported-clone',
    transportUiProbe.steadyBadge === '稳态配平'
      && transportUiProbe.steadyPlayDisabled
      && transportUiProbe.steadyPauseDisabled
      && transportUiProbe.steadyPlayTitle.includes('激励')
      && transportUiProbe.steadyReadout === 't = 0.000 s (稳态)'
      && transportUiProbe.dynamicBadge.startsWith('t_settle ')
      && transportUiProbe.dynamicPlayEnabled
      && transportUiProbe.startAlignedAtZero
      && transportUiProbe.dynamicReadout.includes('/ 2.390 s (#0)')
      && transportUiProbe.playBtnActive
      && transportUiProbe.pauseBtnActive
      && transportUiProbe.idxAfterBracket === 1
      && transportUiProbe.idxAfterAltRight === 2
      && transportUiProbe.idxAfterBracketLeft === 1
      && transportUiProbe.loopAfterL === true
      && transportUiProbe.playingAfterSpace === true
      && transportUiProbe.pausedAfterSpace2 === true
      && transportUiProbe.idxAfterShiftR === 0
      && transportUiProbe.rateAfterCapsule === 0.25
      && transportUiProbe.rate025Active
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
      && transportUiProbe.clonedTorsionDelta === 240
      && transportUiProbe.clearedMode === 'steady_trim'
      && transportUiProbe.clearedPlayDisabled,
    transportUiProbe,
  );

  const modalAndWorkspaceProbe = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitForCondition = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };

    document.getElementById('wsHeatmapBtn')?.click();
    const sweepVisible = await waitForCondition(
      () => Boolean(document.getElementById('carpetSweepWorkspace')) && Boolean(document.getElementById('btnBackToRig')),
    );
    document.getElementById('btnBackToRig')?.click();
    const rigRestored = await waitForCondition(
      () =>
        !document.getElementById('carpetSweepWorkspace')
        && Boolean(document.getElementById('mainWorkspace'))
        && (typeof store.viewport.presenting === 'function' ? store.viewport.presenting() === true : true),
    );

    document.getElementById('btnGfxModal')?.click();
    const gfxOpen = await waitForCondition(
      () =>
        Boolean(document.getElementById('graphicsSettingsModal'))
        && Boolean(document.querySelector('#gfxPresetsBar [data-gfx-preset="extreme"]'))
        && Boolean(document.getElementById('btnApplyGfx')),
    );
    document.querySelector('#gfxPresetsBar [data-gfx-preset="extreme"]')?.click();
    const shadow8kActive = document.querySelector('[data-gfx-shadow="8192"]')?.classList.contains('active') ?? false;
    const telemetryText = document.getElementById('gfxTelemetryStrip')?.textContent ?? '';
    document.getElementById('btnApplyGfx')?.click();
    const gfxClosed = await waitForCondition(() => !document.getElementById('graphicsSettingsModal'));

    document.getElementById('btnSelfTest')?.click();
    const selfTestOpen = await waitForCondition(
      () =>
        Boolean(document.getElementById('selfTestModal'))
        && Boolean(document.getElementById('btnCloseSelfTestModal'))
        && (document.getElementById('selfTestSummary')?.textContent ?? '').includes('30 / 30'),
    );
    const selfTestSummary = document.getElementById('selfTestSummary')?.textContent ?? '';
    document.getElementById('btnCloseSelfTestModal')?.click();
    await waitForCondition(() => !document.getElementById('selfTestModal'));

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
    'v0110-carpet-workspace-graphics-and-selftest-modals',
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

  const stage2aUiProbe = await browser.evaluateJson(`(async () => {
    const harness = window.__FS01_UI_HARNESS__;
    const store = harness.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    store.setWorkspaceMode('rig');
    store.setLeftBenchMode('setup');
    store.setupTabs.openTab('frontTorsion');
    await sleep(30);

    const origTorsionF = store.setupTabs.setup().torsionRateF;
    store.setupTabs.updateSetupField('torsionRateF', 3600);
    await sleep(30);
    const torsionInput = document.getElementById('scrubber-torsionRateF-input');
    let scrubberOobDomValueAfterBlur = '';
    if (torsionInput) {
      torsionInput.focus();
      torsionInput.value = '999999';
      torsionInput.dispatchEvent(new Event('input', { bubbles: true }));
      torsionInput.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
      await sleep(20);
      scrubberOobDomValueAfterBlur = torsionInput.value;
    }

    store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 5.0 });
    await sleep(60);

    const bannerJumpPaths = Array.from(
      document.querySelectorAll('#benchInfeasibleBanner .scrubber-jump-btn'),
    ).map((el) => el.getAttribute('data-jump-path') ?? '');
    const bannerJumpLabels = Array.from(
      document.querySelectorAll('#benchInfeasibleBanner .scrubber-jump-btn'),
    ).map((el) => el.textContent?.trim() ?? '');
    const lockedJumpCount = bannerJumpLabels.filter((t) => t.includes('前悬机构几何')).length;
    const lockedJumpIdx = bannerJumpPaths.findIndex((p) => p.startsWith('vehicle.frontSuspension'));
    const editableJumpLastIdx = bannerJumpPaths.reduce(
      (acc, p, i) => (p.startsWith('setup.') || p.startsWith('boundary.') ? i : acc),
      -1,
    );

    const reliefBtn = document.querySelector('#scrubber-torsionRateF [data-apply-relief="setup.torsionRateF"]');
    const reliefBtnVisible = Boolean(reliefBtn);
    reliefBtn?.click();
    await sleep(40);
    const torsionAfterRelief = store.setupTabs.setup().torsionRateF;

    store.setupTabs.openTab('brakesAndTires');
    await sleep(30);
    const tireRow = document.getElementById('scrubber-tireCompound');
    const tireInfeasibleClass = Boolean(tireRow?.classList.contains('is-infeasible'));
    const tireInfeasibleAttr = tireRow?.getAttribute('data-infeasible') === 'true';
    const tireConflictHintVisible = Boolean(
      document.querySelector('#scrubber-tireCompound [data-conflict-hint="setup.tireCompound"]'),
    );

    const suspExportReplayDisabled = Boolean(document.getElementById('btnExportReplay')?.disabled);
    const suspExportCsvDisabled = Boolean(document.getElementById('btnExportCsv')?.disabled);
    const suspPosterDisabled = Boolean(document.getElementById('btnPoster')?.disabled);
    const suspAddLaneDisabled = Boolean(document.getElementById('btnAddOscLane')?.disabled);

    const opaqueBeforeSuspKeys = store.overlays.overlays().opaqueBody;
    const loopBeforeSuspKeys = store.playback.loop();
    const camBeforeSuspKeys = JSON.stringify(store.camera.poseSnapshot().current);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true, cancelable: true }));
    await sleep(30);
    const suspShortcutsBlocked =
      store.overlays.overlays().opaqueBody === opaqueBeforeSuspKeys
      && store.playback.loop() === loopBeforeSuspKeys
      && JSON.stringify(store.camera.poseSnapshot().current) === camBeforeSuspKeys;

    store.setupTabs.updateSetupField('torsionRateF', origTorsionF);
    store.excitationTabs.updateBoundary({ speedKph: 0, targetLatG: 0 });
    await sleep(60);

    store.camera.driveToAnchor('side', { immediate: true });
    await sleep(30);
    const camBeforeSweep = JSON.stringify(store.camera.poseSnapshot().current);
    const mainBeforeSweep = document.getElementById('mainWorkspace');
    const rigBeforeSweep = document.getElementById('rigStagePane');
    const canvasBeforeSweep = document.querySelector('#viewport canvas');

    const waitForCondition = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };
    document.getElementById('wsHeatmapBtn')?.click();
    const sweepWorkspaceMounted = await waitForCondition(
      () =>
        Boolean(document.getElementById('carpetSweepWorkspace'))
        && Boolean(document.getElementById('sweepXMax'))
        && Boolean(document.getElementById('btnBackToRig')),
    );
    const mainKeptAlive = document.getElementById('mainWorkspace') === mainBeforeSweep;
    const mainHiddenInSweep = Boolean(mainBeforeSweep?.hidden);
    const mainInertInSweep = Boolean(mainBeforeSweep?.inert);
    const mainDisplayInSweep = mainBeforeSweep ? getComputedStyle(mainBeforeSweep).display : '';
    const rigKeptAlive = document.getElementById('rigStagePane') === rigBeforeSweep;
    const canvasKeptAlive = document.querySelector('#viewport canvas') === canvasBeforeSweep;
    const posterBtnInSweep = document.getElementById('btnPoster');
    const posterDisabledInSweep = Boolean(posterBtnInSweep?.disabled);
    const posterTitleInSweep = posterBtnInSweep?.getAttribute('title') ?? '';

    const origXMin = store.sweep.xMin();
    const origXMax = store.sweep.xMax();
    const xAxisMeta = store.sweep.axesCatalog.find((a) => a.path === store.sweep.xAxisPath());
    const axisMax = xAxisMeta ? xAxisMeta.max : origXMax;
    store.sweep.setXRange(origXMin, axisMax);
    await sleep(30);
    const sweepXMaxInput = document.getElementById('sweepXMax');
    let sweepOobBlurValue = '';
    let sweepOobEnterValue = '';
    if (sweepXMaxInput) {
      sweepXMaxInput.focus();
      sweepXMaxInput.value = String(axisMax + 9999);
      sweepXMaxInput.dispatchEvent(new Event('input', { bubbles: true }));
      sweepXMaxInput.dispatchEvent(new Event('change', { bubbles: true }));
      sweepXMaxInput.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
      await sleep(20);
      sweepOobBlurValue = sweepXMaxInput.value;

      sweepXMaxInput.focus();
      sweepXMaxInput.value = String(axisMax + 8888);
      sweepXMaxInput.dispatchEvent(new Event('input', { bubbles: true }));
      sweepXMaxInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await sleep(20);
      sweepOobEnterValue = sweepXMaxInput.value;
    }
    const expectedSweepMaxText = String(store.sweep.xMax());
    store.sweep.setXRange(origXMin, origXMax);

    document.getElementById('btnBackToRig')?.click();
    await waitForCondition(
      () =>
        Boolean(mainBeforeSweep)
        && !mainBeforeSweep.hidden
        && !mainBeforeSweep.inert
        && (typeof store.viewport.presenting === 'function' ? store.viewport.presenting() === true : true),
    );
    const mainVisibleAfterReturn =
      Boolean(mainBeforeSweep)
      && !mainBeforeSweep.hidden
      && !mainBeforeSweep.inert
      && getComputedStyle(mainBeforeSweep).display !== 'none';
    const rigSameAfterReturn = document.getElementById('rigStagePane') === rigBeforeSweep;
    const canvasSameAfterReturn = document.querySelector('#viewport canvas') === canvasBeforeSweep;
    const camPreservedAfterReturn = JSON.stringify(store.camera.poseSnapshot().current) === camBeforeSweep;
    const posterEnabledInRig = document.getElementById('btnPoster')?.disabled === false;
    store.camera.driveToAnchor('threeQuarter', { immediate: true });

    await harness.importSampleReplay('stage2a-readonly.fs01replay');
    await sleep(60);
    const readonlyTuningSelectDisabled = Boolean(document.getElementById('tuningPresetSelect')?.disabled);
    const readonlyExcSelectDisabled = Boolean(document.getElementById('excitationPresetSelect')?.disabled);
    const readonlyAddTabDisabled = Boolean(document.getElementById('btnAddTab')?.disabled);
    const compareButtons = Array.from(document.querySelectorAll('#presetCheckGroup [data-compare-preset]'));
    const readonlyAllCompareDisabled =
      compareButtons.length > 0 && compareButtons.every((b) => Boolean(b.disabled));
    const readonlyExportStillEnabled = document.getElementById('btnExportReplay')?.disabled === false;
    document.getElementById('btnExitImported')?.click();
    await sleep(60);
    const liveTuningSelectRestored = document.getElementById('tuningPresetSelect')?.disabled === false;

    return {
      scrubberOobDomValueAfterBlur,
      bannerJumpPaths,
      lockedJumpCount,
      lockedJumpIdx,
      editableJumpLastIdx,
      reliefBtnVisible,
      torsionAfterRelief,
      tireInfeasibleClass,
      tireInfeasibleAttr,
      tireConflictHintVisible,
      suspExportReplayDisabled,
      suspExportCsvDisabled,
      suspPosterDisabled,
      suspAddLaneDisabled,
      suspShortcutsBlocked,
      sweepWorkspaceMounted,
      mainKeptAlive,
      mainHiddenInSweep,
      mainInertInSweep,
      mainDisplayInSweep,
      rigKeptAlive,
      canvasKeptAlive,
      posterDisabledInSweep,
      posterTitleInSweep,
      sweepOobBlurValue,
      sweepOobEnterValue,
      expectedSweepMaxText,
      mainVisibleAfterReturn,
      rigSameAfterReturn,
      canvasSameAfterReturn,
      camPreservedAfterReturn,
      posterEnabledInRig,
      readonlyTuningSelectDisabled,
      readonlyExcSelectDisabled,
      readonlyAddTabDisabled,
      readonlyAllCompareDisabled,
      readonlyExportStillEnabled,
      liveTuningSelectRestored,
    };
  })()`);
  check(
    'v0121-stage2a-relief-exact-sweep-oob-keepalive-and-source-mode-locks',
    stage2aUiProbe.scrubberOobDomValueAfterBlur === '3600'
      && stage2aUiProbe.lockedJumpCount <= 1
      && (stage2aUiProbe.lockedJumpIdx === -1 || stage2aUiProbe.lockedJumpIdx > stage2aUiProbe.editableJumpLastIdx)
      && stage2aUiProbe.reliefBtnVisible
      && Math.abs(stage2aUiProbe.torsionAfterRelief - 1737.4) < 1e-6
      && stage2aUiProbe.tireInfeasibleClass
      && stage2aUiProbe.tireInfeasibleAttr
      && stage2aUiProbe.tireConflictHintVisible
      && stage2aUiProbe.suspExportReplayDisabled
      && stage2aUiProbe.suspExportCsvDisabled
      && stage2aUiProbe.suspPosterDisabled
      && stage2aUiProbe.suspAddLaneDisabled
      && stage2aUiProbe.suspShortcutsBlocked
      && stage2aUiProbe.sweepWorkspaceMounted
      && stage2aUiProbe.mainKeptAlive
      && stage2aUiProbe.mainHiddenInSweep
      && stage2aUiProbe.mainInertInSweep
      && stage2aUiProbe.mainDisplayInSweep === 'none'
      && stage2aUiProbe.rigKeptAlive
      && stage2aUiProbe.canvasKeptAlive
      && stage2aUiProbe.posterDisabledInSweep
      && stage2aUiProbe.posterTitleInSweep === '切回 3D 实验台即可导出工程海报'
      && stage2aUiProbe.sweepOobBlurValue === stage2aUiProbe.expectedSweepMaxText
      && stage2aUiProbe.sweepOobEnterValue === stage2aUiProbe.expectedSweepMaxText
      && stage2aUiProbe.mainVisibleAfterReturn
      && stage2aUiProbe.rigSameAfterReturn
      && stage2aUiProbe.canvasSameAfterReturn
      && stage2aUiProbe.camPreservedAfterReturn
      && stage2aUiProbe.posterEnabledInRig
      && stage2aUiProbe.readonlyTuningSelectDisabled
      && stage2aUiProbe.readonlyExcSelectDisabled
      && stage2aUiProbe.readonlyAddTabDisabled
      && stage2aUiProbe.readonlyAllCompareDisabled
      && stage2aUiProbe.readonlyExportStillEnabled
      && stage2aUiProbe.liveTuningSelectRestored,
    stage2aUiProbe,
  );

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
    'v0110-desktop-1280x800-fit',
    minDeskProbe.shellW >= 1278 && minDeskProbe.shellH >= 798 && minDeskProbe.oscW > 400 && !minDeskProbe.overflowX,
    minDeskProbe,
  );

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

    await drag(col, -90, 0);
    await drag(row, 0, 60);
    await sleep(450);
    const persisted = JSON.parse(localStorage.getItem('fs01.v011.pane-split') ?? 'null');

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
    'v0110-pane-splitter-drag-keyboard-and-reset',
    near(splitterProbe.beforePos.colLeft - splitterProbe.afterPos.colLeft, 60, 1.5)
      && near(splitterProbe.afterPos.rowTop - splitterProbe.beforePos.rowTop, 80, 1.5)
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
    'v0110-pane-splitter-ratio-restored-after-reload',
    splitterRestoreProbe.col === splitterProbe.persisted.leftColumnPct
      && splitterRestoreProbe.row === splitterProbe.persisted.stageRowPct
      && splitterRestoreProbe.rigW < splitterProbe.before.rigW
      && splitterRestoreProbe.rigH > splitterProbe.before.rigH,
    splitterRestoreProbe,
  );

  const transitions1280Probe = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitForCondition = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };
    const scanBadBlur = () => {
      const out = [];
      for (const el of document.querySelectorAll('*')) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') {
            out.push({ tag: el.tagName, id: el.id, pseudo, bf });
          }
        }
      }
      return out;
    };
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const topBarEl = document.getElementById('topInstrumentBar');
    const idleOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
    const posterP = store.exportPoster({ download: false });
    const selfTestP = store.runSelfTests();
    const replayBtn = document.getElementById('btnReplayIo');
    const posterBtn = document.getElementById('btnPoster');
    const selfTestBtn = document.getElementById('btnSelfTest');
    const replayBusyDisabled = Boolean(replayBtn?.disabled);
    const posterBusyDisabled = Boolean(posterBtn?.disabled);
    const selfTestBusyDisabled = Boolean(selfTestBtn?.disabled);
    const replayBusySpinner = (replayBtn?.querySelectorAll('.fs01-spinner').length ?? 0) >= 1;
    const selfTestBusySpinner = (selfTestBtn?.querySelectorAll('.fs01-spinner').length ?? 0) >= 1;
    const spinnerCanvasCount = document.querySelectorAll('.fs01-spinner canvas').length;
    const busyScrollW = topBarEl?.scrollWidth ?? 0;
    const busyClientW = topBarEl?.clientWidth ?? 0;
    const busyOverflow = Boolean(topBarEl && busyScrollW > busyClientW + 2);
    const badBlurBusy = scanBadBlur();
    await Promise.allSettled([posterP, selfTestP]);
    store.setSelfTestOpen(false);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const settledOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
    const busyCleared = !replayBtn?.disabled
      && !selfTestBtn?.disabled
      && (replayBtn?.querySelectorAll('.fs01-spinner').length ?? 0) === 0
      && (selfTestBtn?.querySelectorAll('.fs01-spinner').length ?? 0) === 0;

    document.getElementById('btnGfxModal')?.click();
    const gfxModalOpen = await waitForCondition(
      () => Boolean(document.getElementById('graphicsSettingsModal'))
        && Boolean(document.querySelector('#gfxPresetsBar [data-gfx-preset="high"]')),
    );
    const highBtn = document.querySelector('#gfxPresetsBar [data-gfx-preset="high"]');
    highBtn?.click();
    const gfxHighSyncActive = Boolean(highBtn?.classList.contains('active'))
      && highBtn?.getAttribute('aria-pressed') === 'true'
      && store.viewport.graphics().preset === 'high'
      && store.viewport.graphics().shadowResolution === 4096;
    const gfxBusyIndicatorShown = Boolean(
      document.querySelector('#gfxTelemetryStrip [data-gfx-busy-indicator="true"]'),
    );
    const badBlurGfxModal = scanBadBlur();
    const gfxSettled = await waitForCondition(
      () => !store.viewport.graphicsBusy?.()
        && !document.querySelector('#gfxTelemetryStrip [data-gfx-busy-indicator="true"]'),
    );
    const gfxTelemetryAligned = store.viewport.graphicsTelemetry().shadowResolution === 4096;
    store.viewport.setGraphicsPanelOpen(false);
    await waitForCondition(() => !document.getElementById('graphicsSettingsModal'));

    return {
      viewport: '1280x800',
      idleOverflow,
      busyOverflow,
      settledOverflow,
      busyScrollW,
      busyClientW,
      replayBusyDisabled,
      posterBusyDisabled,
      selfTestBusyDisabled,
      replayBusySpinner,
      selfTestBusySpinner,
      spinnerCanvasCount,
      busyCleared,
      gfxModalOpen,
      gfxHighSyncActive,
      gfxBusyIndicatorShown,
      gfxSettled,
      gfxTelemetryAligned,
      badBlurBusy,
      badBlurGfxModal,
    };
  })()`);

  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const transitions1440Probe = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const scanBadBlur = () => {
      const out = [];
      for (const el of document.querySelectorAll('*')) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') {
            out.push({ tag: el.tagName, id: el.id, pseudo, bf });
          }
        }
      }
      return out;
    };
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const topBarEl = document.getElementById('topInstrumentBar');
    const idleOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
    const posterP = store.exportPoster({ download: false });
    const selfTestP = store.runSelfTests();
    const replayBtn = document.getElementById('btnReplayIo');
    const posterBtn = document.getElementById('btnPoster');
    const selfTestBtn = document.getElementById('btnSelfTest');
    const replayBusyDisabled = Boolean(replayBtn?.disabled);
    const posterBusyDisabled = Boolean(posterBtn?.disabled);
    const selfTestBusyDisabled = Boolean(selfTestBtn?.disabled);
    const replayBusySpinner = (replayBtn?.querySelectorAll('.fs01-spinner').length ?? 0) >= 1;
    const selfTestBusySpinner = (selfTestBtn?.querySelectorAll('.fs01-spinner').length ?? 0) >= 1;
    const busyScrollW = topBarEl?.scrollWidth ?? 0;
    const busyClientW = topBarEl?.clientWidth ?? 0;
    const busyOverflow = Boolean(topBarEl && busyScrollW > busyClientW + 2);
    const badBlurBusy = scanBadBlur();
    await Promise.allSettled([posterP, selfTestP]);
    store.setSelfTestOpen(false);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const settledOverflow = Boolean(topBarEl && topBarEl.scrollWidth > topBarEl.clientWidth + 2);
    const uploadProbe = window.__FS01_UI_PROBE__?.snapshot?.() ?? null;
    return {
      viewport: '1440x900',
      idleOverflow,
      busyOverflow,
      settledOverflow,
      busyScrollW,
      busyClientW,
      replayBusyDisabled,
      posterBusyDisabled,
      selfTestBusyDisabled,
      replayBusySpinner,
      selfTestBusySpinner,
      badBlurBusy,
      uploadProbe,
    };
  })()`);
  check(
    'v0132-pr3-busy-topbar-fit-graphics-sync-zero-blur-and-zero-canvas2d-uploads',
    !transitions1280Probe.idleOverflow
      && !transitions1280Probe.busyOverflow
      && !transitions1280Probe.settledOverflow
      && transitions1280Probe.replayBusyDisabled
      && transitions1280Probe.posterBusyDisabled
      && transitions1280Probe.selfTestBusyDisabled
      && transitions1280Probe.replayBusySpinner
      && transitions1280Probe.selfTestBusySpinner
      && transitions1280Probe.spinnerCanvasCount === 0
      && transitions1280Probe.busyCleared
      && transitions1280Probe.gfxModalOpen
      && transitions1280Probe.gfxHighSyncActive
      && transitions1280Probe.gfxBusyIndicatorShown
      && transitions1280Probe.gfxSettled
      && transitions1280Probe.gfxTelemetryAligned
      && transitions1280Probe.badBlurBusy.length === 0
      && transitions1280Probe.badBlurGfxModal.length === 0
      && !transitions1440Probe.idleOverflow
      && !transitions1440Probe.busyOverflow
      && !transitions1440Probe.settledOverflow
      && transitions1440Probe.replayBusyDisabled
      && transitions1440Probe.posterBusyDisabled
      && transitions1440Probe.selfTestBusyDisabled
      && transitions1440Probe.replayBusySpinner
      && transitions1440Probe.selfTestBusySpinner
      && transitions1440Probe.badBlurBusy.length === 0
      && transitions1440Probe.uploadProbe !== null
      && transitions1440Probe.uploadProbe.canvas2dTextureUploads === 0,
    {
      at1280: transitions1280Probe,
      at1440: transitions1440Probe,
    },
  );

  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const suspendedCompareSetup = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitForCondition = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };
    document.getElementById('splitterLeftOsc')?.dispatchEvent(
      new MouseEvent('dblclick', { bubbles: true, cancelable: true }),
    );
    document.getElementById('splitterStageBench')?.dispatchEvent(
      new MouseEvent('dblclick', { bubbles: true, cancelable: true }),
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    store.setWorkspaceMode('rig');
    store.oscilloscopeStack.clearPresetCompare();
    store.setupTabs.resetAllToBaseline();
    store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 5.0 });
    await waitForCondition(() => Boolean(document.getElementById('oscSuspendedOverlay')));
    const nonCompareHasEscapeBtn = Boolean(document.getElementById('btnDropSuspendedCompare'));

    store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 3.5 });
    await waitForCondition(
      () => !store.physics.suspended() && store.physics.status() === 'ready',
    );
    const preCompareReady =
      store.sourceMode?.() === 'live-single'
      && store.physics.status() === 'ready'
      && !store.physics.suspended();

    store.oscilloscopeStack.setComparePresetIds([
      'builtin-standard-2026',
      'builtin-low-drag-high-speed',
    ]);
    await waitForCondition(
      () =>
        store.physics.suspended()
        && Boolean(document.getElementById('oscSuspendedOverlay'))
        && Boolean(document.getElementById('btnDropSuspendedCompare')),
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

    const overlay = document.getElementById('oscSuspendedOverlay');
    const card = overlay?.querySelector('.suspended-overlay-card');
    const btn = document.getElementById('btnDropSuspendedCompare');
    const oscCol = document.getElementById('rightOscilloscopeColumn');
    const overlayRect = overlay?.getBoundingClientRect() ?? null;
    const cardRect = card?.getBoundingClientRect() ?? null;
    const btnRect = btn?.getBoundingClientRect() ?? null;
    const oscRect = oscCol?.getBoundingClientRect() ?? null;
    const btnCs = btn ? getComputedStyle(btn) : null;
    const cardOverflowX = Boolean(card && card.scrollWidth > card.clientWidth + 1);
    const cardOverflowY = Boolean(card && card.scrollHeight > card.clientHeight + 1);
    const docOverflowX = document.documentElement.scrollWidth > 1282;
    const docOverflowY = document.documentElement.scrollHeight > 802;
    const btnInsideCard = Boolean(
      cardRect
      && btnRect
      && btnRect.width > 80
      && btnRect.height >= 24
      && btnRect.left >= cardRect.left - 1
      && btnRect.right <= cardRect.right + 1
      && btnRect.top >= cardRect.top - 1
      && btnRect.bottom <= cardRect.bottom + 1,
    );
    const cardInsideOverlay = Boolean(
      overlayRect
      && cardRect
      && cardRect.left >= overlayRect.left - 1
      && cardRect.right <= overlayRect.right + 1
      && cardRect.top >= overlayRect.top - 1
      && cardRect.bottom <= overlayRect.bottom + 1,
    );
    const overlayInsideOsc = Boolean(
      oscRect
      && overlayRect
      && overlayRect.left >= oscRect.left - 1
      && overlayRect.right <= oscRect.right + 1
      && overlayRect.top >= oscRect.top - 1
      && overlayRect.bottom <= oscRect.bottom + 1,
    );

    document.getElementById('splitterLeftOsc')?.focus();

    return {
      nonCompareHasEscapeBtn,
      preCompareReady,
      compareSuspendedMode: store.sourceMode?.() ?? null,
      compareSuspendedStatus: store.physics.status(),
      comparePresetIdsWhileSuspended: [...store.oscilloscopeStack.comparePresetIds()],
      btnTag: btn?.tagName ?? '',
      btnType: btn?.getAttribute('type') ?? '',
      btnText: btn?.textContent?.trim() ?? '',
      btnDisabled: Boolean(btn?.disabled),
      btnNotInert: Boolean(btn && !btn.closest('[inert]')),
      btnVisible: Boolean(btnCs && btnCs.display !== 'none' && btnCs.visibility !== 'hidden'),
      cardOverflowX,
      cardOverflowY,
      docOverflowX,
      docOverflowY,
      btnInsideCard,
      cardInsideOverlay,
      overlayInsideOsc,
      btnRect: btnRect ? { x: btnRect.left, y: btnRect.top, w: btnRect.width, h: btnRect.height } : null,
    };
  })()`);

  const visitedFocusTargets = [];
  let tabSteps = 0;
  let suspendedCompareFocus = {
    activeElementId: '',
    matchesFocusVisible: false,
    outlineStyle: '',
    outlineWidthPx: 0,
    tabSteps: 0,
    visitedFocusTargets,
  };
  for (let step = 1; step <= 16; step += 1) {
    await browser.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
    });
    await browser.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Tab',
      code: 'Tab',
      windowsVirtualKeyCode: 9,
      nativeVirtualKeyCode: 9,
    });
    await sleep(20);
    tabSteps = step;
    const focusProbe = await browser.evaluateJson(`(() => {
      const active = document.activeElement;
      const btn = document.getElementById('btnDropSuspendedCompare');
      const cs = btn ? getComputedStyle(btn) : null;
      return {
        activeElementId: active?.id ?? '',
        activeTag: active?.tagName ?? '',
        matchesFocusVisible: Boolean(btn && btn.matches(':focus-visible')),
        outlineStyle: cs?.outlineStyle ?? '',
        outlineWidthPx: cs ? Number.parseFloat(cs.outlineWidth) : 0,
      };
    })()`);
    visitedFocusTargets.push(focusProbe.activeElementId || focusProbe.activeTag);
    suspendedCompareFocus = {
      activeElementId: focusProbe.activeElementId,
      matchesFocusVisible: focusProbe.matchesFocusVisible,
      outlineStyle: focusProbe.outlineStyle,
      outlineWidthPx: focusProbe.outlineWidthPx,
      tabSteps,
      visitedFocusTargets,
    };
    if (focusProbe.activeElementId === 'btnDropSuspendedCompare') {
      break;
    }
  }

  await browser.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    text: '\r',
    unmodifiedText: '\r',
  });
  await browser.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  });

  const suspendedCompareRecovered = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitForCondition = async (predicate, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };
    const recovered = await waitForCondition(
      () =>
        !store.physics.suspended()
        && store.physics.status() === 'ready'
        && store.sourceMode?.() === 'live-single'
        && !document.getElementById('oscSuspendedOverlay'),
    );
    const snapshot = {
      recovered,
      sourceModeAfter: store.sourceMode?.() ?? null,
      statusAfter: store.physics.status(),
      suspendedAfter: store.physics.suspended(),
      comparePresetCountAfter: store.oscilloscopeStack.comparePresetIds().length,
      trackCountAfter: store.physics.tracks().length,
      overlayPresentAfter: Boolean(document.getElementById('oscSuspendedOverlay')),
      escapeBtnPresentAfter: Boolean(document.getElementById('btnDropSuspendedCompare')),
    };
    store.excitationTabs.updateBoundary({ speedKph: 0, targetLatG: 0 });
    await waitForCondition(() => !store.physics.suspended() && store.physics.status() === 'ready');
    return snapshot;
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
    'v0140-pr2-suspended-compare-escape-keyboard-and-1280x800-fit',
    !suspendedCompareSetup.nonCompareHasEscapeBtn
      && suspendedCompareSetup.preCompareReady
      && suspendedCompareSetup.compareSuspendedMode === 'live-suspended'
      && suspendedCompareSetup.compareSuspendedStatus === 'infeasible'
      && suspendedCompareSetup.comparePresetIdsWhileSuspended.length === 2
      && suspendedCompareSetup.btnTag === 'BUTTON'
      && suspendedCompareSetup.btnType === 'button'
      && suspendedCompareSetup.btnText === '退出对比，重新检查当前调校'
      && !suspendedCompareSetup.btnDisabled
      && suspendedCompareSetup.btnNotInert
      && suspendedCompareSetup.btnVisible
      && !suspendedCompareSetup.cardOverflowX
      && !suspendedCompareSetup.cardOverflowY
      && !suspendedCompareSetup.docOverflowX
      && !suspendedCompareSetup.docOverflowY
      && suspendedCompareSetup.btnInsideCard
      && suspendedCompareSetup.cardInsideOverlay
      && suspendedCompareSetup.overlayInsideOsc
      && suspendedCompareFocus.tabSteps >= 1
      && suspendedCompareFocus.tabSteps <= 16
      && suspendedCompareFocus.activeElementId === 'btnDropSuspendedCompare'
      && suspendedCompareFocus.matchesFocusVisible
      && suspendedCompareFocus.outlineStyle === 'solid'
      && suspendedCompareFocus.outlineWidthPx >= 2
      && suspendedCompareRecovered.recovered
      && suspendedCompareRecovered.sourceModeAfter === 'live-single'
      && suspendedCompareRecovered.statusAfter === 'ready'
      && !suspendedCompareRecovered.suspendedAfter
      && suspendedCompareRecovered.comparePresetCountAfter === 0
      && suspendedCompareRecovered.trackCountAfter === 1
      && !suspendedCompareRecovered.overlayPresentAfter
      && !suspendedCompareRecovered.escapeBtnPresentAfter,
    {
      setup: suspendedCompareSetup,
      focus: suspendedCompareFocus,
      recovered: suspendedCompareRecovered,
    },
  );

  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await browser.evaluateJson(`(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    return true;
  })()`);

  const driverUiProbe = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const waitFrame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const waitReady = async (minEpoch, timeoutMs = 4000) => {
      const start = performance.now();
      while (performance.now() - start < timeoutMs) {
        if (store.physics.episodeEpoch() >= minEpoch && store.physics.status() === 'ready') return true;
        await waitFrame();
      }
      return false;
    };

    const modeExcBtn = document.getElementById('modeExcitationBtn');
    modeExcBtn?.click();
    await waitFrame();

    const readPills = () => {
      const openBtn = document.getElementById('btnDriverOpenLoop');
      const f1Btn = document.getElementById('btnDriverF1Benchmark');
      const customBtn = document.getElementById('btnDriverCustom');
      return {
        mode: store.physics.driver().mode,
        openActive: openBtn?.getAttribute('data-active') === 'true'
          && openBtn?.getAttribute('aria-pressed') === 'true'
          && openBtn?.classList.contains('active'),
        f1Active: f1Btn?.getAttribute('data-active') === 'true'
          && f1Btn?.getAttribute('aria-pressed') === 'true'
          && f1Btn?.classList.contains('active'),
        customActive: customBtn?.getAttribute('data-active') === 'true'
          && customBtn?.getAttribute('aria-pressed') === 'true'
          && customBtn?.classList.contains('active'),
        panelPresent: Boolean(document.getElementById('driverCustomParamsPanel')),
      };
    };

    const initialState = readPills();

    const epochBeforeF1 = store.physics.episodeEpoch();
    document.getElementById('btnDriverF1Benchmark')?.click();
    const f1Ready = await waitReady(epochBeforeF1 + 1);
    const f1State = readPills();

    const epochBeforeCustom = store.physics.episodeEpoch();
    document.getElementById('btnDriverCustom')?.click();
    const customReady = await waitReady(epochBeforeCustom + 1);
    const customState = readPills();

    const scrubberIds = [
      'scrubber-driver-previewTimeS',
      'scrubber-driver-actuatorLagS',
      'scrubber-driver-maxSteerRateDegS',
      'scrubber-driver-speedTimeConstantS',
      'scrubber-driver-yawDampingRatio',
    ];
    const allCustomScrubbersPresent = scrubberIds.every((id) => Boolean(document.getElementById(id)));

    const epochBeforeEdit = store.physics.episodeEpoch();
    const lagInput = document.getElementById('scrubber-driver-actuatorLagS-input');
    if (lagInput instanceof HTMLInputElement) {
      lagInput.focus();
      lagInput.value = '120';
      lagInput.dispatchEvent(new Event('input', { bubbles: true }));
      lagInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    }
    const editReady = await waitReady(epochBeforeEdit + 1);
    const updatedLagS = store.physics.driver().params.actuatorLagS;

    const driverBarEl = document.getElementById('driverRegulatorBar');
    const customPanelEl = document.getElementById('driverCustomParamsPanel');
    const benchEl = document.getElementById('bottomLeftBench');
    const docOverflowX = document.documentElement.scrollWidth > 1282;
    const docOverflowY = document.documentElement.scrollHeight > 802;
    const driverBarOverflowX = Boolean(driverBarEl && driverBarEl.scrollWidth > driverBarEl.clientWidth + 2);
    const customPanelOverflowX = Boolean(customPanelEl && customPanelEl.scrollWidth > customPanelEl.clientWidth + 2);
    const benchOverflowX = Boolean(benchEl && benchEl.scrollWidth > benchEl.clientWidth + 2);

    const epochBeforeCorner = store.physics.episodeEpoch();
    document.getElementById('btnModeFlatCorner')?.click();
    const cornerReady = await waitReady(epochBeforeCorner + 1);
    const cornerActive = document.getElementById('btnModeFlatCorner')?.getAttribute('data-active') === 'true'
      && store.physics.boundary().speedKph > 0
      && Math.abs(store.physics.boundary().targetLatG) > 0
      && store.physics.boundary().slopeDeg === 0
      && store.physics.boundary().bankDeg === 0;
    const epochBeforeStatic = store.physics.episodeEpoch();
    document.getElementById('btnModeStatic')?.click();
    const staticReady = await waitReady(epochBeforeStatic + 1);
    const staticActive = document.getElementById('btnModeStatic')?.getAttribute('data-active') === 'true'
      && store.physics.boundary().speedKph === 0
      && store.physics.boundary().targetLatG === 0;

    const epochBeforeReset = store.physics.episodeEpoch();
    document.getElementById('btnDriverOpenLoop')?.click();
    const resetReady = await waitReady(epochBeforeReset + 1);
    const resetState = readPills();

    return {
      initialState,
      f1Ready,
      f1State,
      customReady,
      customState,
      allCustomScrubbersPresent,
      editReady,
      updatedLagS,
      docOverflowX,
      docOverflowY,
      driverBarOverflowX,
      customPanelOverflowX,
      benchOverflowX,
      cornerReady,
      cornerActive,
      staticReady,
      staticActive,
      resetReady,
      resetState,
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
    'v0140-pr5-driver-pills-custom-params-and-1280x800-fit',
    driverUiProbe.initialState.mode === 'open_loop_hold'
      && driverUiProbe.initialState.openActive
      && !driverUiProbe.initialState.f1Active
      && !driverUiProbe.initialState.customActive
      && !driverUiProbe.initialState.panelPresent
      && driverUiProbe.f1Ready
      && driverUiProbe.f1State.mode === 'f1_benchmark'
      && driverUiProbe.f1State.f1Active
      && !driverUiProbe.f1State.openActive
      && !driverUiProbe.f1State.customActive
      && !driverUiProbe.f1State.panelPresent
      && driverUiProbe.customReady
      && driverUiProbe.customState.mode === 'custom'
      && driverUiProbe.customState.customActive
      && !driverUiProbe.customState.openActive
      && !driverUiProbe.customState.f1Active
      && driverUiProbe.customState.panelPresent
      && driverUiProbe.allCustomScrubbersPresent
      && driverUiProbe.editReady
      && Math.abs(driverUiProbe.updatedLagS - 0.12) < 1e-6
      && !driverUiProbe.docOverflowX
      && !driverUiProbe.docOverflowY
      && !driverUiProbe.driverBarOverflowX
      && !driverUiProbe.customPanelOverflowX
      && !driverUiProbe.benchOverflowX
      && driverUiProbe.cornerReady
      && driverUiProbe.cornerActive
      && driverUiProbe.staticReady
      && driverUiProbe.staticActive
      && driverUiProbe.resetReady
      && driverUiProbe.resetState.mode === 'open_loop_hold'
      && driverUiProbe.resetState.openActive
      && !driverUiProbe.resetState.panelPresent,
    driverUiProbe,
  );

  const presetWrapProbe = await browser.evaluateJson(`(async () => {
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const group = document.getElementById('presetCheckGroup');
    const oscBar = document.getElementById('oscCompBar');
    const oscCol = document.getElementById('rightOscilloscopeColumn');
    const groupRect = group?.getBoundingClientRect() ?? null;
    const oscRect = oscCol?.getBoundingClientRect() ?? null;
    const buttons = Array.from(document.querySelectorAll('#presetCheckGroup [data-compare-preset]')).map((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 20 && r.height >= 20;
      const withinGroup = Boolean(
        groupRect
        && r.left >= groupRect.left - 1
        && r.right <= groupRect.right + 1
        && r.top >= groupRect.top - 1
        && r.bottom <= groupRect.bottom + 1,
      );
      const withinOsc = Boolean(
        oscRect
        && r.left >= oscRect.left - 1
        && r.right <= oscRect.right + 1
        && r.right <= 1441,
      );
      return {
        id: el.getAttribute('data-compare-preset'),
        visible,
        withinGroup,
        withinOsc,
        rect: {
          left: Number(r.left.toFixed(1)),
          right: Number(r.right.toFixed(1)),
          top: Number(r.top.toFixed(1)),
          bottom: Number(r.bottom.toFixed(1)),
          width: Number(r.width.toFixed(1)),
          height: Number(r.height.toFixed(1)),
        },
      };
    });
    return {
      buttonCount: buttons.length,
      groupScrollWidth: group?.scrollWidth ?? 0,
      groupClientWidth: group?.clientWidth ?? 0,
      groupOverflowX: Boolean(group && group.scrollWidth > group.clientWidth + 1),
      oscBarOverflowX: Boolean(oscBar && oscBar.scrollWidth > oscBar.clientWidth + 1),
      docOverflowX: document.documentElement.scrollWidth > 1442,
      groupRect: groupRect
        ? {
            left: Number(groupRect.left.toFixed(1)),
            right: Number(groupRect.right.toFixed(1)),
            width: Number(groupRect.width.toFixed(1)),
            height: Number(groupRect.height.toFixed(1)),
          }
        : null,
      allVisible: buttons.length === 5 && buttons.every((b) => b.visible),
      allWithinGroup: buttons.length === 5 && buttons.every((b) => b.withinGroup),
      allWithinOsc: buttons.length === 5 && buttons.every((b) => b.withinOsc),
      buttons,
    };
  })()`);
  check(
    'v0140-preset-compare-bar-wrap-all-5-visible-1440x900',
    presetWrapProbe.buttonCount === 5
      && !presetWrapProbe.groupOverflowX
      && !presetWrapProbe.oscBarOverflowX
      && !presetWrapProbe.docOverflowX
      && presetWrapProbe.allVisible
      && presetWrapProbe.allWithinGroup
      && presetWrapProbe.allWithinOsc,
    presetWrapProbe,
  );

  const stageOverlayProbe1440 = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitForCondition = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };
    const scanBadBlur = () => {
      const out = [];
      for (const el of document.querySelectorAll('*')) {
        for (const pseudo of [null, '::before', '::after']) {
          const cs = getComputedStyle(el, pseudo);
          const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
          if (bf && bf !== 'none') {
            out.push({ tag: el.tagName, id: el.id, className: el.className || '', pseudo, bf });
          }
        }
      }
      return out;
    };
    const parseRgbColor = (raw) => {
      const m = String(raw || '').match(/rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/i);
      if (!m) return null;
      return {
        r: Number(m[1]),
        g: Number(m[2]),
        b: Number(m[3]),
        a: m[4] === undefined ? 1 : Number(m[4]),
      };
    };
    const readZIndex = (el) => {
      if (!el) return null;
      const parsed = Number.parseInt(getComputedStyle(el).zIndex, 10);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const readStackingInfo = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      const parsed = Number.parseInt(cs.zIndex, 10);
      return {
        position: cs.position || 'static',
        zIndex: Number.isFinite(parsed) ? parsed : null,
        isolation: cs.isolation || 'auto',
      };
    };
    const readRect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: Number(r.left.toFixed(2)),
        top: Number(r.top.toFixed(2)),
        right: Number(r.right.toFixed(2)),
        bottom: Number(r.bottom.toFixed(2)),
        width: Number(r.width.toFixed(2)),
        height: Number(r.height.toFixed(2)),
      };
    };
    const probePointHit = (label, mode, targetEl, expectContainer = null) => {
      const targetRect = readRect(targetEl);
      if (!targetRect || targetRect.width <= 0 || targetRect.height <= 0) {
        return { label, mode, expectContainer, point: null, targetRect, hit: null };
      }
      const x = Number((targetRect.left + targetRect.width * 0.5).toFixed(2));
      const y = Number((targetRect.top + targetRect.height * 0.5).toFixed(2));
      const hitEl = document.elementFromPoint(x, y);
      const activeFallback = document.querySelector('.rig-stage-fallback');
      const activeBootErr = document.querySelector('.rig-boot-error');
      const activeSuspended = document.getElementById('rigSuspendedOverlay');
      const activeUnderlay = document.getElementById('rigStageUnderlay');
      const activeViewport = document.getElementById('viewport');
      return {
        label,
        mode,
        expectContainer,
        point: { x, y },
        targetRect,
        hit: hitEl
          ? {
              tagName: hitEl.tagName,
              id: hitEl.id || '',
              className: typeof hitEl.className === 'string' ? hitEl.className : '',
              hitsTarget: Boolean(targetEl && (hitEl === targetEl || targetEl.contains(hitEl))),
              insideFallback: Boolean(activeFallback && activeFallback.contains(hitEl)),
              insideBootError: Boolean(activeBootErr && activeBootErr.contains(hitEl)),
              insideSuspendedOverlay: Boolean(activeSuspended && activeSuspended.contains(hitEl)),
              insideUnderlay: Boolean(activeUnderlay && activeUnderlay.contains(hitEl)),
              insideViewport: Boolean(activeViewport && activeViewport.contains(hitEl)),
            }
          : null,
      };
    };

    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const topBarEl = document.getElementById('topInstrumentBar');
    const canvasAreaEl = document.querySelector('.rig-stage-canvas-area');
    const underlayEl = document.getElementById('rigStageUnderlay');
    const pickHudEl = document.getElementById('rigPickHud');
    const camBarEl = document.querySelector('.rig-cam-bar');
    const tlControlsEl = document.querySelector('.rig-tl-controls');
    const summaryBtnEl = document.getElementById('btnSummaryPop');
    const camPerspectiveBtnEl = document.getElementById('btnCamPerspective');
    const viewportNodeEl = document.getElementById('viewport');

    const readyState = {
      appReady: store.appReady?.() === true,
      presenting: store.viewport.presenting?.() === true,
      presentationState: store.viewport.presentationState?.() ?? null,
      fallbackResidueCount: document.querySelectorAll('.rig-stage-fallback').length,
      bootErrorResidueCount: document.querySelectorAll('.rig-boot-error').length,
      transitionPillResidueCount: document.querySelectorAll('[data-workspace-transition-pill]').length,
      underlayHasFallbackOrError: Boolean(underlayEl?.querySelector('.rig-stage-fallback, .rig-boot-error')),
      underlayInert: Boolean(underlayEl?.inert),
      underlayStacking: readStackingInfo(underlayEl),
      pickHudInsideUnderlay: Boolean(underlayEl && pickHudEl && underlayEl.contains(pickHudEl)),
      camBarInsideUnderlay: Boolean(underlayEl && camBarEl && underlayEl.contains(camBarEl)),
      tlControlsInsideUnderlay: Boolean(underlayEl && tlControlsEl && underlayEl.contains(tlControlsEl)),
      pickHudZ: readZIndex(pickHudEl),
      camBarZ: readZIndex(camBarEl),
      hitTargets: [
        probePointHit('ready-1440-viewport', 'viewport-unoccluded', viewportNodeEl),
        probePointHit('ready-1440-summary-btn', 'target-clickable', summaryBtnEl, 'underlay'),
        probePointHit('ready-1440-cam-perspective-btn', 'target-clickable', camPerspectiveBtnEl, 'underlay'),
      ],
      topBarOverflowPx1440: topBarEl ? Math.max(0, topBarEl.scrollWidth - topBarEl.clientWidth) : -1,
      badBlurReady: scanBadBlur(),
    };

    const rebuildPromise = store.viewport.setRenderBackend('webgpu');
    const preparingFallbackEl = document.querySelector('.rig-stage-fallback');
    const preparingFallbackCs = preparingFallbackEl ? getComputedStyle(preparingFallbackEl) : null;
    const fallbackColor = parseRgbColor(preparingFallbackCs?.backgroundColor ?? '');
    const preparingState = {
      presentationState: store.viewport.presentationState?.() ?? null,
      presentationCause: store.viewport.presentationCause?.() ?? null,
      fallbackMounted: Boolean(preparingFallbackEl),
      fallbackDirectChildOfCanvasArea: Boolean(preparingFallbackEl && preparingFallbackEl.parentElement === canvasAreaEl),
      fallbackOutsideUnderlay: Boolean(preparingFallbackEl && underlayEl && !underlayEl.contains(preparingFallbackEl)),
      underlayContainsFallback: Boolean(underlayEl?.querySelector('.rig-stage-fallback')),
      fallbackNotInert: Boolean(preparingFallbackEl && !preparingFallbackEl.closest('[inert]')),
      underlayInertDuringPreparing: Boolean(underlayEl?.inert),
      underlayAriaHiddenDuringPreparing: underlayEl?.getAttribute('aria-hidden') ?? null,
      fallbackZ: readZIndex(preparingFallbackEl),
      fallbackPointerEvents: preparingFallbackCs?.pointerEvents ?? '',
      fallbackBackdropFilter: preparingFallbackCs?.backdropFilter || 'none',
      fallbackWebkitBackdropFilter: preparingFallbackCs?.webkitBackdropFilter || 'none',
      fallbackBackgroundColor: preparingFallbackCs?.backgroundColor ?? '',
      fallbackColor,
      fallbackBackgroundImage: preparingFallbackCs?.backgroundImage ?? '',
      fallbackBackgroundSize: preparingFallbackCs?.backgroundSize ?? '',
      fallbackHasLinearGrid: Boolean(preparingFallbackCs?.backgroundImage?.includes('linear-gradient')),
      fallbackHasRadialBackdrop: Boolean(preparingFallbackCs?.backgroundImage?.includes('radial-gradient')),
      fallbackHas36pxGrid: Boolean(preparingFallbackCs?.backgroundSize?.includes('36px')),
      hitTargets: [
        probePointHit('preparing-1440-viewport-occluded', 'fallback-occludes', viewportNodeEl),
        probePointHit('preparing-1440-pick-hud-occluded', 'fallback-occludes', pickHudEl),
        probePointHit('preparing-1440-summary-btn-occluded', 'fallback-occludes', summaryBtnEl),
        probePointHit('preparing-1440-cam-btn-occluded', 'fallback-occludes', camPerspectiveBtnEl),
      ],
      badBlurPreparing: scanBadBlur(),
    };
    await rebuildPromise;
    const afterRebuildPresenting = await waitForCondition(
      () => store.viewport.presenting?.() === true && document.querySelectorAll('.rig-stage-fallback').length === 0,
    );
    const afterRebuildState = {
      presenting: afterRebuildPresenting,
      fallbackResidueCount: document.querySelectorAll('.rig-stage-fallback').length,
      transitionPillResidueCount: document.querySelectorAll('[data-workspace-transition-pill]').length,
      underlayInert: Boolean(underlayEl?.inert),
    };

    const realViewportEl = document.getElementById('viewport');
    let failedState = null;
    let failedAndSuspendedState = null;
    let retryRecoveredState = null;
    if (realViewportEl) {
      let failOnce = true;
      const origAppendChild = Node.prototype.appendChild;
      Object.defineProperty(realViewportEl, 'appendChild', {
        configurable: true,
        writable: true,
        value: function (child) {
          if (failOnce) {
            failOnce = false;
            throw new Error('harness-simulated-viewport-init-failure');
          }
          return origAppendChild.call(this, child);
        },
      });
      try {
        await store.viewport.mountViewport(realViewportEl);
      } finally {
        delete realViewportEl.appendChild;
      }
      await new Promise((r) => requestAnimationFrame(r));

      const bootErrEl = document.querySelector('.rig-boot-error');
      const bootErrCs = bootErrEl ? getComputedStyle(bootErrEl) : null;
      const failedFallbackEl = document.querySelector('.rig-stage-fallback');
      const retryBtnEl = document.getElementById('btnRetryPresentation') || bootErrEl?.querySelector('button') || null;
      failedState = {
        presentationState: store.viewport.presentationState?.() ?? null,
        presenting: store.viewport.presenting?.() === true,
        bootErrorText: store.bootError?.() ?? null,
        bootErrMounted: Boolean(bootErrEl),
        bootErrRole: bootErrEl?.getAttribute('role') ?? null,
        bootErrDirectChildOfCanvasArea: Boolean(bootErrEl && bootErrEl.parentElement === canvasAreaEl),
        bootErrOutsideUnderlay: Boolean(bootErrEl && underlayEl && !underlayEl.contains(bootErrEl)),
        underlayContainsBootErr: Boolean(underlayEl?.querySelector('.rig-boot-error')),
        bootErrNotInert: Boolean(bootErrEl && !bootErrEl.closest('[inert]')),
        bootErrZ: readZIndex(bootErrEl),
        bootErrPointerEvents: bootErrCs?.pointerEvents ?? '',
        bootErrBackdropFilter: bootErrCs?.backdropFilter || 'none',
        retryBtnPresent: Boolean(retryBtnEl),
        retryBtnNotInert: Boolean(retryBtnEl && !retryBtnEl.closest('[inert]')),
        failedFallbackMounted: Boolean(failedFallbackEl),
        failedFallbackOutsideUnderlay: Boolean(failedFallbackEl && underlayEl && !underlayEl.contains(failedFallbackEl)),
        underlayInertDuringFailed: Boolean(underlayEl?.inert),
        hitTargets: [
          probePointHit('failed-1440-retry-btn-clickable', 'target-clickable', retryBtnEl, 'boot-error'),
          probePointHit('failed-1440-viewport-occluded', 'fallback-occludes', viewportNodeEl),
          probePointHit('failed-1440-cam-btn-occluded', 'fallback-occludes', camPerspectiveBtnEl),
        ],
        badBlurFailed: scanBadBlur(),
      };

      store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 5.0 });
      await waitForCondition(() => Boolean(document.getElementById('rigSuspendedOverlay')));
      await new Promise((r) => requestAnimationFrame(r));
      const suspendedEl = document.getElementById('rigSuspendedOverlay');
      const suspendedCardEl = suspendedEl?.querySelector('.suspended-overlay-card') ?? null;
      const jumpBtn = suspendedEl?.querySelector('.suspended-jump-btn') ?? null;
      const bootErrDuringSuspended = document.querySelector('.rig-boot-error');
      const retryBtnDuringSuspended = document.getElementById('btnRetryPresentation') || bootErrDuringSuspended?.querySelector('button') || null;
      failedAndSuspendedState = {
        suspendedMounted: Boolean(suspendedEl),
        suspendedDirectChildOfCanvasArea: Boolean(suspendedEl && suspendedEl.parentElement === canvasAreaEl),
        suspendedOutsideUnderlay: Boolean(suspendedEl && underlayEl && !underlayEl.contains(suspendedEl)),
        suspendedNotInert: Boolean(suspendedEl && !suspendedEl.closest('[inert]')),
        suspendedZ: readZIndex(suspendedEl),
        jumpBtnPresent: Boolean(jumpBtn),
        jumpBtnEnabledAndNotInert: Boolean(jumpBtn && !jumpBtn.disabled && !jumpBtn.closest('[inert]')),
        fallbackHiddenWhileSuspended: document.querySelectorAll('.rig-stage-fallback').length === 0,
        bootErrStillOutsideUnderlay: Boolean(bootErrDuringSuspended && underlayEl && !underlayEl.contains(bootErrDuringSuspended)),
        bootErrStillNotInert: Boolean(bootErrDuringSuspended && !bootErrDuringSuspended.closest('[inert]')),
        bootErrorRect: readRect(bootErrDuringSuspended),
        suspendedCardRect: readRect(suspendedCardEl),
        hitTargets: [
          probePointHit('failed-suspended-1440-retry-btn-clickable', 'target-clickable', retryBtnDuringSuspended, 'boot-error'),
          probePointHit('failed-suspended-1440-jump-btn-clickable', 'target-clickable', jumpBtn, 'suspended-overlay'),
          probePointHit('failed-suspended-1440-cam-btn-occluded', 'overlay-occludes-underlay', camPerspectiveBtnEl),
        ],
        badBlurSuspended: scanBadBlur(),
      };

      store.excitationTabs.updateBoundary({ speedKph: 0, targetLatG: 0 });
      await waitForCondition(() => !store.physics.suspended() && !document.getElementById('rigSuspendedOverlay'));
      const activeRetryBtn = document.getElementById('btnRetryPresentation') || document.querySelector('.rig-boot-error button');
      if (activeRetryBtn) {
        activeRetryBtn.click();
      } else {
        store.viewport.retryPresentation?.();
      }
      const recovered = await waitForCondition(
        () =>
          store.viewport.presenting?.() === true
          && store.bootError?.() === null
          && document.querySelectorAll('.rig-stage-fallback').length === 0
          && document.querySelectorAll('.rig-boot-error').length === 0,
      );
      retryRecoveredState = {
        recovered,
        presenting: store.viewport.presenting?.() === true,
        presentationState: store.viewport.presentationState?.() ?? null,
        bootError: store.bootError?.() ?? null,
        fallbackResidueCount: document.querySelectorAll('.rig-stage-fallback').length,
        bootErrorResidueCount: document.querySelectorAll('.rig-boot-error').length,
        transitionPillResidueCount: document.querySelectorAll('[data-workspace-transition-pill]').length,
        underlayInert: Boolean(underlayEl?.inert),
      };
    }

    document.getElementById('wsHeatmapBtn')?.click();
    const enteredSweep = await waitForCondition(() => Boolean(document.getElementById('carpetSweepWorkspace')));
    const sweepResidue = {
      enteredSweep,
      transitionPillCount: document.querySelectorAll('[data-workspace-transition-pill]').length,
      fallbackCount: document.querySelectorAll('.rig-stage-fallback').length,
    };
    document.getElementById('btnBackToRig')?.click();
    const returnedRig = await waitForCondition(
      () =>
        !document.getElementById('carpetSweepWorkspace')
        && store.viewport.presenting?.() === true,
    );
    const rigReturnResidue = {
      returnedRig,
      presenting: store.viewport.presenting?.() === true,
      presentationState: store.viewport.presentationState?.() ?? null,
      transitionPillCount: document.querySelectorAll('[data-workspace-transition-pill]').length,
      fallbackCount: document.querySelectorAll('.rig-stage-fallback').length,
      underlayInert: Boolean(underlayEl?.inert),
    };

    return {
      readyState,
      preparingState,
      afterRebuildState,
      failedState,
      failedAndSuspendedState,
      retryRecoveredState,
      sweepResidue,
      rigReturnResidue,
      zHierarchy: {
        underlay: readyState.underlayStacking?.zIndex ?? null,
        bootError: failedState?.bootErrZ ?? null,
        suspendedOverlay: failedAndSuspendedState?.suspendedZ ?? null,
        stageFallback: preparingState.fallbackZ,
        pickHud: readyState.pickHudZ,
        camBar: readyState.camBarZ,
      },
    };
  })()`);

  await browser.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const stageOverlayProbe1280 = await browser.evaluateJson(`(async () => {
    const store = window.__FS01_UI_HARNESS__.store;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitForCondition = async (predicate, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(15);
      }
      return Boolean(predicate());
    };
    const readRect = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: Number(r.left.toFixed(2)),
        top: Number(r.top.toFixed(2)),
        right: Number(r.right.toFixed(2)),
        bottom: Number(r.bottom.toFixed(2)),
        width: Number(r.width.toFixed(2)),
        height: Number(r.height.toFixed(2)),
      };
    };
    const probePointHit = (label, mode, targetEl, expectContainer = null) => {
      const targetRect = readRect(targetEl);
      if (!targetRect || targetRect.width <= 0 || targetRect.height <= 0) {
        return { label, mode, expectContainer, point: null, targetRect, hit: null };
      }
      const x = Number((targetRect.left + targetRect.width * 0.5).toFixed(2));
      const y = Number((targetRect.top + targetRect.height * 0.5).toFixed(2));
      const hitEl = document.elementFromPoint(x, y);
      const activeFallback = document.querySelector('.rig-stage-fallback');
      const activeBootErr = document.querySelector('.rig-boot-error');
      const activeSuspended = document.getElementById('rigSuspendedOverlay');
      const activeUnderlay = document.getElementById('rigStageUnderlay');
      const activeViewport = document.getElementById('viewport');
      return {
        label,
        mode,
        expectContainer,
        point: { x, y },
        targetRect,
        hit: hitEl
          ? {
              tagName: hitEl.tagName,
              id: hitEl.id || '',
              className: typeof hitEl.className === 'string' ? hitEl.className : '',
              hitsTarget: Boolean(targetEl && (hitEl === targetEl || targetEl.contains(hitEl))),
              insideFallback: Boolean(activeFallback && activeFallback.contains(hitEl)),
              insideBootError: Boolean(activeBootErr && activeBootErr.contains(hitEl)),
              insideSuspendedOverlay: Boolean(activeSuspended && activeSuspended.contains(hitEl)),
              insideUnderlay: Boolean(activeUnderlay && activeUnderlay.contains(hitEl)),
              insideViewport: Boolean(activeViewport && activeViewport.contains(hitEl)),
            }
          : null,
      };
    };
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const topBarEl = document.getElementById('topInstrumentBar');
    const realViewportEl = document.getElementById('viewport');
    const camPerspectiveBtnEl = document.getElementById('btnCamPerspective');
    let failedAndSuspendedState1280 = null;
    let retryRecovered1280 = false;
    if (realViewportEl) {
      let failOnce = true;
      const origAppendChild = Node.prototype.appendChild;
      Object.defineProperty(realViewportEl, 'appendChild', {
        configurable: true,
        writable: true,
        value: function (child) {
          if (failOnce) {
            failOnce = false;
            throw new Error('harness-simulated-viewport-init-failure-1280');
          }
          return origAppendChild.call(this, child);
        },
      });
      try {
        await store.viewport.mountViewport(realViewportEl);
      } finally {
        delete realViewportEl.appendChild;
      }
      store.excitationTabs.updateBoundary({ speedKph: 200, targetLatG: 5.0 });
      await waitForCondition(() => Boolean(document.getElementById('rigSuspendedOverlay') && document.querySelector('.rig-boot-error')));
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const bootErrEl = document.querySelector('.rig-boot-error');
      const suspendedEl = document.getElementById('rigSuspendedOverlay');
      const suspendedCardEl = suspendedEl?.querySelector('.suspended-overlay-card') ?? null;
      const retryBtnEl = document.getElementById('btnRetryPresentation') || bootErrEl?.querySelector('button') || null;
      const jumpBtnEl = suspendedEl?.querySelector('.suspended-jump-btn') ?? null;
      failedAndSuspendedState1280 = {
        bootErrorRect: readRect(bootErrEl),
        suspendedCardRect: readRect(suspendedCardEl),
        hitTargets: [
          probePointHit('failed-suspended-1280-retry-btn-clickable', 'target-clickable', retryBtnEl, 'boot-error'),
          probePointHit('failed-suspended-1280-jump-btn-clickable', 'target-clickable', jumpBtnEl, 'suspended-overlay'),
          probePointHit('failed-suspended-1280-cam-btn-occluded', 'overlay-occludes-underlay', camPerspectiveBtnEl),
        ],
      };
      store.excitationTabs.updateBoundary({ speedKph: 0, targetLatG: 0 });
      await waitForCondition(() => !store.physics.suspended() && !document.getElementById('rigSuspendedOverlay'));
      const activeRetryBtn = document.getElementById('btnRetryPresentation') || document.querySelector('.rig-boot-error button');
      if (activeRetryBtn) {
        activeRetryBtn.click();
      } else {
        store.viewport.retryPresentation?.();
      }
      retryRecovered1280 = await waitForCondition(
        () =>
          store.viewport.presenting?.() === true
          && store.bootError?.() === null
          && document.querySelectorAll('.rig-stage-fallback').length === 0
          && document.querySelectorAll('.rig-boot-error').length === 0,
      );
      await new Promise((r) => requestAnimationFrame(r));
    }
    const badBlur1280 = [];
    for (const el of document.querySelectorAll('*')) {
      for (const pseudo of [null, '::before', '::after']) {
        const cs = getComputedStyle(el, pseudo);
        const bf = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
        if (bf && bf !== 'none') {
          badBlur1280.push({ tag: el.tagName, id: el.id, className: el.className || '', pseudo, bf });
        }
      }
    }
    return {
      topBarOverflowPx1280: topBarEl ? Math.max(0, topBarEl.scrollWidth - topBarEl.clientWidth) : -1,
      fallbackResidueCount1280: document.querySelectorAll('.rig-stage-fallback').length,
      bootErrorResidueCount1280: document.querySelectorAll('.rig-boot-error').length,
      transitionPillResidueCount1280: document.querySelectorAll('[data-workspace-transition-pill]').length,
      failedAndSuspendedState1280,
      retryRecovered1280,
      badBlur1280,
      uploadProbe: window.__FS01_UI_PROBE__?.snapshot?.() ?? null,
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

  const overlayHardeningValidation = validateStageOverlayHardening({
    at1440: stageOverlayProbe1440,
    at1280: stageOverlayProbe1280,
  });

  check(
    'v0150-pr3-stage-overlay-hardening-dom-decoupling-zindex-and-zero-residue',
    stageOverlayProbe1440.readyState.appReady
      && stageOverlayProbe1440.readyState.presenting
      && stageOverlayProbe1440.readyState.presentationState === 'presenting'
      && stageOverlayProbe1440.readyState.fallbackResidueCount === 0
      && stageOverlayProbe1440.readyState.bootErrorResidueCount === 0
      && stageOverlayProbe1440.readyState.transitionPillResidueCount === 0
      && !stageOverlayProbe1440.readyState.underlayHasFallbackOrError
      && !stageOverlayProbe1440.readyState.underlayInert
      && stageOverlayProbe1440.readyState.pickHudInsideUnderlay
      && stageOverlayProbe1440.readyState.camBarInsideUnderlay
      && stageOverlayProbe1440.readyState.tlControlsInsideUnderlay
      && stageOverlayProbe1440.readyState.topBarOverflowPx1440 === 0
      && stageOverlayProbe1440.readyState.badBlurReady.length === 0
      && stageOverlayProbe1440.preparingState.presentationState === 'preparing'
      && stageOverlayProbe1440.preparingState.presentationCause === 'rebuild'
      && stageOverlayProbe1440.preparingState.fallbackMounted
      && stageOverlayProbe1440.preparingState.fallbackDirectChildOfCanvasArea
      && stageOverlayProbe1440.preparingState.fallbackOutsideUnderlay
      && !stageOverlayProbe1440.preparingState.underlayContainsFallback
      && stageOverlayProbe1440.preparingState.fallbackNotInert
      && stageOverlayProbe1440.preparingState.underlayInertDuringPreparing
      && stageOverlayProbe1440.preparingState.underlayAriaHiddenDuringPreparing === 'true'
      && stageOverlayProbe1440.preparingState.fallbackPointerEvents === 'auto'
      && stageOverlayProbe1440.preparingState.fallbackBackdropFilter === 'none'
      && stageOverlayProbe1440.preparingState.fallbackWebkitBackdropFilter === 'none'
      && stageOverlayProbe1440.preparingState.fallbackBackgroundColor !== 'transparent'
      && stageOverlayProbe1440.preparingState.fallbackBackgroundColor !== 'rgba(0, 0, 0, 0)'
      && stageOverlayProbe1440.preparingState.fallbackColor !== null
      && stageOverlayProbe1440.preparingState.fallbackColor.a === 1
      && stageOverlayProbe1440.preparingState.fallbackColor.r === 17
      && stageOverlayProbe1440.preparingState.fallbackColor.g === 18
      && stageOverlayProbe1440.preparingState.fallbackColor.b === 20
      && stageOverlayProbe1440.preparingState.fallbackHasLinearGrid
      && stageOverlayProbe1440.preparingState.fallbackHasRadialBackdrop
      && stageOverlayProbe1440.preparingState.fallbackHas36pxGrid
      && stageOverlayProbe1440.preparingState.badBlurPreparing.length === 0
      && stageOverlayProbe1440.afterRebuildState.presenting
      && stageOverlayProbe1440.afterRebuildState.fallbackResidueCount === 0
      && stageOverlayProbe1440.afterRebuildState.transitionPillResidueCount === 0
      && !stageOverlayProbe1440.afterRebuildState.underlayInert
      && stageOverlayProbe1440.failedState !== null
      && stageOverlayProbe1440.failedState.presentationState === 'failed'
      && !stageOverlayProbe1440.failedState.presenting
      && stageOverlayProbe1440.failedState.bootErrMounted
      && stageOverlayProbe1440.failedState.bootErrRole === 'alert'
      && stageOverlayProbe1440.failedState.bootErrDirectChildOfCanvasArea
      && stageOverlayProbe1440.failedState.bootErrOutsideUnderlay
      && !stageOverlayProbe1440.failedState.underlayContainsBootErr
      && stageOverlayProbe1440.failedState.bootErrNotInert
      && stageOverlayProbe1440.failedState.bootErrPointerEvents === 'auto'
      && stageOverlayProbe1440.failedState.bootErrBackdropFilter === 'none'
      && stageOverlayProbe1440.failedState.retryBtnPresent
      && stageOverlayProbe1440.failedState.retryBtnNotInert
      && stageOverlayProbe1440.failedState.failedFallbackMounted
      && stageOverlayProbe1440.failedState.failedFallbackOutsideUnderlay
      && stageOverlayProbe1440.failedState.underlayInertDuringFailed
      && stageOverlayProbe1440.failedState.badBlurFailed.length === 0
      && stageOverlayProbe1440.failedAndSuspendedState !== null
      && stageOverlayProbe1440.failedAndSuspendedState.suspendedMounted
      && stageOverlayProbe1440.failedAndSuspendedState.suspendedDirectChildOfCanvasArea
      && stageOverlayProbe1440.failedAndSuspendedState.suspendedOutsideUnderlay
      && stageOverlayProbe1440.failedAndSuspendedState.suspendedNotInert
      && stageOverlayProbe1440.failedAndSuspendedState.jumpBtnPresent
      && stageOverlayProbe1440.failedAndSuspendedState.jumpBtnEnabledAndNotInert
      && stageOverlayProbe1440.failedAndSuspendedState.fallbackHiddenWhileSuspended
      && stageOverlayProbe1440.failedAndSuspendedState.bootErrStillOutsideUnderlay
      && stageOverlayProbe1440.failedAndSuspendedState.bootErrStillNotInert
      && stageOverlayProbe1440.failedAndSuspendedState.badBlurSuspended.length === 0
      && stageOverlayProbe1440.retryRecoveredState !== null
      && stageOverlayProbe1440.retryRecoveredState.recovered
      && stageOverlayProbe1440.retryRecoveredState.presenting
      && stageOverlayProbe1440.retryRecoveredState.presentationState === 'presenting'
      && stageOverlayProbe1440.retryRecoveredState.bootError === null
      && stageOverlayProbe1440.retryRecoveredState.fallbackResidueCount === 0
      && stageOverlayProbe1440.retryRecoveredState.bootErrorResidueCount === 0
      && stageOverlayProbe1440.retryRecoveredState.transitionPillResidueCount === 0
      && !stageOverlayProbe1440.retryRecoveredState.underlayInert
      && stageOverlayProbe1440.sweepResidue.enteredSweep
      && stageOverlayProbe1440.sweepResidue.transitionPillCount === 0
      && stageOverlayProbe1440.sweepResidue.fallbackCount === 0
      && stageOverlayProbe1440.rigReturnResidue.returnedRig
      && stageOverlayProbe1440.rigReturnResidue.presenting
      && stageOverlayProbe1440.rigReturnResidue.presentationState === 'presenting'
      && stageOverlayProbe1440.rigReturnResidue.transitionPillCount === 0
      && stageOverlayProbe1440.rigReturnResidue.fallbackCount === 0
      && !stageOverlayProbe1440.rigReturnResidue.underlayInert
      && stageOverlayProbe1440.zHierarchy.bootError === 30
      && stageOverlayProbe1440.zHierarchy.suspendedOverlay === 26
      && stageOverlayProbe1440.zHierarchy.stageFallback === 25
      && overlayHardeningValidation.ok
      && stageOverlayProbe1280.topBarOverflowPx1280 === 0
      && stageOverlayProbe1280.fallbackResidueCount1280 === 0
      && stageOverlayProbe1280.bootErrorResidueCount1280 === 0
      && stageOverlayProbe1280.transitionPillResidueCount1280 === 0
      && stageOverlayProbe1280.retryRecovered1280
      && stageOverlayProbe1280.badBlur1280.length === 0
      && stageOverlayProbe1280.uploadProbe !== null
      && stageOverlayProbe1280.uploadProbe.canvas2dTextureUploads === 0,
    {
      at1440: stageOverlayProbe1440,
      at1280: stageOverlayProbe1280,
      validation: overlayHardeningValidation,
    },
  );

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

async function runCli() {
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
    console.log(`\nv0.11.0 Workstation UI Harness: ${passed}/${report.checks.length} checks ${report.ok ? 'PASS' : 'FAIL'} -> ${REPORT_PATH}`);
    process.exitCode = report.ok ? 0 : 1;
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  await runCli();
}
