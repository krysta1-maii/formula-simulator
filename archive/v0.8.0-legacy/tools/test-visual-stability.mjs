#!/usr/bin/env node
/**
 * Visual flicker & jitter regression suite.
 *
 * Verifies the four core visual-stability invariants in real headless Chrome:
 *   1. Zero per-frame label layout thrashing & synchronous label placement.
 *   2. Panel toggle safe-area smooth sync (no frame-0 teleport, no stale open rect).
 *   3. High-speed (290 km/h) and slow-motion (0.1x) camera tracking stability.
 *   4. Zero HUD/telemetry vertical layout shift & zero topbar horizontal wobble
 *      under kerb/bottoming maneuvers.
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';
import { build } from './build.mjs';
import { browserGate, launchBrowser, BrowserEnvError, sleep } from './browser-runner.mjs';

let failures = 0;
let checks = 0;
let envFailure = false;
let client = null;

function check(name, ok, detail = '') {
  checks += 1;
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures += 1;
}

const chromePath = browserGate('visual-stability');
const artifact = join(tmpdir(), 'fs-visual-stability-' + process.pid + '.html');
await build({ out: artifact });

try {
  client = await launchBrowser({ chromePath, pagePath: artifact, width: 1280, height: 900, timeoutMs: 150000 });
  const { evaluate, pageErrors } = client;
  const evalJson = async (expr) => JSON.parse(await evaluate('Promise.resolve(' + expr + ').then(function (v) { return JSON.stringify(v); })'));

  // 1. Per-frame layout thrashing budget + synchronous display-toggle label placement
  const labelBudget = await evalJson(`(async function () {
    let rectCalls = 0;
    const origGetRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      rectCalls += 1;
      return origGetRect.apply(this, arguments);
    };
    await new Promise(function (resolve) {
      let n = 0;
      function tick() {
        n += 1;
        if (n < 16) requestAnimationFrame(tick);
        else resolve();
      }
      requestAnimationFrame(tick);
    });
    Element.prototype.getBoundingClientRect = origGetRect;
    window.FSApp.setState({ showLoads: true, showLabels: true });
    const fl = Array.from(document.querySelectorAll('.load-label')).find(function (el) { return el.textContent.includes('FL'); });
    const flRect = fl ? fl.getBoundingClientRect() : null;
    window.FSApp.setState({ showLabels: false });
    return {
      rectCallsPerFrame: Number((rectCalls / 16).toFixed(2)),
      syncPlacedX: flRect ? Number(flRect.left.toFixed(1)) : 0,
      syncPlacedY: flRect ? Number(flRect.top.toFixed(1)) : 0
    };
  })()`);
  check('static loop stays free of per-frame label layout thrashing (<= 3 rect reads/frame)',
    labelBudget.rectCallsPerFrame <= 3,
    JSON.stringify(labelBudget));
  check('enabling load labels positions them synchronously away from origin (0,0)',
    labelBudget.syncPlacedX > 50 && labelBudget.syncPlacedY > 50,
    JSON.stringify({ x: labelBudget.syncPlacedX, y: labelBudget.syncPlacedY }));

  // 2. Panel toggle safe-area sync: no instant frame-0 teleport, open target recognized immediately
  const panelSync = await evalJson(`(async function () {
    const probe = function () {
      const f = window.FSApp.getSceneProbe().cameraFraming;
      return {
        carCenterX: Number(((f.left + f.right) / 2).toFixed(2)),
        safeLeft: Number(f.safe.left.toFixed(1))
      };
    };
    const btnLeft = document.getElementById('btnToggleControls');
    const beforeClose = probe();
    btnLeft.click();
    const atCloseT0 = probe();
    await new Promise(function (r) { setTimeout(r, 500); });
    btnLeft.click();
    const atOpenT0 = probe();
    await new Promise(function (r) { setTimeout(r, 600); });
    const atOpenSettled = probe();
    window.FSApp.setCameraPreset('threeQuarter', true);
    const afterPreset = probe();
    return {
      beforeClose,
      atCloseT0,
      atOpenT0,
      atOpenSettled,
      afterPreset,
      closeInstantJumpPx: Number(Math.abs(atCloseT0.carCenterX - beforeClose.carCenterX).toFixed(2)),
      openSettleDeltaPx: Number(Math.abs(afterPreset.carCenterX - atOpenSettled.carCenterX).toFixed(2))
    };
  })()`);
  check('closing left panel glides camera instead of teleporting on frame 0',
    panelSync.closeInstantJumpPx <= 1.5,
    JSON.stringify({ before: panelSync.beforeClose.carCenterX, atCloseT0: panelSync.atCloseT0.carCenterX, jumpPx: panelSync.closeInstantJumpPx }));
  check('reopening left panel immediately resolves target safeLeft and converges to preset',
    panelSync.atOpenT0.safeLeft >= 300 && panelSync.openSettleDeltaPx <= 6,
    JSON.stringify({ atOpenT0: panelSync.atOpenT0, settled: panelSync.atOpenSettled, preset: panelSync.afterPreset }));

  // 3. High-speed (290 km/h) & slow-mo (0.1x) camera tracking stability
  const highSpeed = await evalJson(`(async function () {
    async function measure(camMode, rate, nFrames) {
      window.FSApp.setState({ venue: 'provingGround', regime: 'cruise', speedKph: 290, speedHold: true, slope: 0, bank: 0, playbackRate: rate });
      window.FSApp.resetDynamics({ settle: 0 });
      window.FSApp.setCameraMode(camMode, { immediate: true });
      await new Promise(function (r) { setTimeout(r, 250); });
      const samples = [];
      await new Promise(function (resolve) {
        let n = 0;
        function tick() {
          const f = window.FSApp.getSceneProbe().cameraFraming;
          samples.push({
            sx: (f.left + f.right) / 2,
            sy: (f.top + f.bottom) / 2
          });
          n += 1;
          if (n < nFrames) requestAnimationFrame(tick);
          else resolve();
        }
        requestAnimationFrame(tick);
      });
      let maxStepX = 0;
      let maxStepY = 0;
      let signFlipsX = 0;
      for (let i = 1; i < samples.length; i += 1) {
        const dx = samples[i].sx - samples[i - 1].sx;
        const dy = samples[i].sy - samples[i - 1].sy;
        maxStepX = Math.max(maxStepX, Math.abs(dx));
        maxStepY = Math.max(maxStepY, Math.abs(dy));
        if (i >= 2 && dx * (samples[i - 1].sx - samples[i - 2].sx) < -0.5) signFlipsX += 1;
      }
      const sxArr = samples.map(function (s) { return s.sx; });
      const syArr = samples.map(function (s) { return s.sy; });
      return {
        camMode,
        rate,
        rangeX: Number((Math.max.apply(null, sxArr) - Math.min.apply(null, sxArr)).toFixed(2)),
        maxStepX: Number(maxStepX.toFixed(2)),
        signFlipsX,
        rangeY: Number((Math.max.apply(null, syArr) - Math.min.apply(null, syArr)).toFixed(2)),
        maxStepY: Number(maxStepY.toFixed(2))
      };
    }
    const r1 = await measure('followOrbit', 1, 24);
    const r2 = await measure('chase', 1, 24);
    const r3 = await measure('followOrbit', 0.1, 24);
    window.FSApp.setState({ playbackRate: 1 });
    return { followOrbit_1x: r1, chase_1x: r2, followOrbit_01x: r3 };
  })()`);
  for (const [label, stats] of Object.entries(highSpeed)) {
    check('290 km/h ' + label + ' stays locked without screen jitter',
      stats.maxStepX <= 2.5 && stats.maxStepY <= 2.5 && stats.signFlipsX === 0,
      JSON.stringify(stats));
  }

  // 4. Dynamic maneuvers: zero topbar wobble, zero telemetry vertical jump, stable labels & debounced drawer
  const uiStability = await evalJson(`(async function () {
    window.FSApp.runManeuver('aeroHighSpeedKerb');
    const topLefts = [];
    const topWidths = [];
    const cornerTops = [];
    let healthFlips = 0;
    let lastHealth = null;
    for (let i = 0; i < 36; i += 1) {
      await new Promise(function (r) { setTimeout(r, 45); });
      const tc = document.querySelector('.topbar-center');
      const cg = document.querySelector('.corner-grid');
      const hd = document.getElementById('healthDrawer');
      if (tc) {
        const r = tc.getBoundingClientRect();
        topLefts.push(r.left);
        topWidths.push(r.width);
      }
      if (cg) cornerTops.push(cg.getBoundingClientRect().top);
      const h = hd ? !hd.classList.contains('is-collapsed') : false;
      if (lastHealth !== null && h !== lastHealth) healthFlips += 1;
      lastHealth = h;
    }
    const range = function (arr) { return arr.length ? Number((Math.max.apply(null, arr) - Math.min.apply(null, arr)).toFixed(2)) : 0; };
    return {
      topbarLeftShiftPx: range(topLefts),
      topbarWidthShiftPx: range(topWidths),
      cornerGridTopJumpPx: range(cornerTops),
      healthDrawerFlips: healthFlips
    };
  })()`);
  check('aeroHighSpeedKerb produces zero topbar horizontal wobble',
    uiStability.topbarLeftShiftPx <= 0.5 && uiStability.topbarWidthShiftPx <= 0.5,
    JSON.stringify({ left: uiStability.topbarLeftShiftPx, width: uiStability.topbarWidthShiftPx }));
  check('aeroHighSpeedKerb produces zero telemetry corner-grid vertical jump',
    uiStability.cornerGridTopJumpPx <= 0.5,
    'cornerGridTopJumpPx=' + uiStability.cornerGridTopJumpPx);
  check('healthDrawer does not flap open/closed during transient kerb alert',
    uiStability.healthDrawerFlips <= 1,
    'healthDrawerFlips=' + uiStability.healthDrawerFlips);

  // 5. 7-post kerbSawtooth: stable FL label elevation & zero topbar wobble
  const rigLabels = await evalJson(`(async function () {
    document.getElementById('btnVenueRig').click();
    await new Promise(function (r) { setTimeout(r, 250); });
    window.FSApp.setState({ showLoads: true, showLabels: true });
    window.FSApp.runExcitation('kerbSawtooth');
    const flYs = [];
    const topLefts = [];
    for (let i = 0; i < 28; i += 1) {
      await new Promise(function (r) { setTimeout(r, 45); });
      const fl = Array.from(document.querySelectorAll('.load-label')).find(function (el) { return el.textContent.includes('FL'); });
      const tc = document.querySelector('.topbar-center');
      if (fl) flYs.push(fl.getBoundingClientRect().top);
      if (tc) topLefts.push(tc.getBoundingClientRect().left);
    }
    const range = function (arr) { return arr.length ? Number((Math.max.apply(null, arr) - Math.min.apply(null, arr)).toFixed(2)) : 0; };
    return { flYRangePx: range(flYs), topbarLeftShiftPx: range(topLefts) };
  })()`);
  check('kerbSawtooth load label stays vertically stable (<= 3 px) with zero topbar shift',
    rigLabels.flYRangePx <= 3.0 && rigLabels.topbarLeftShiftPx <= 0.5,
    JSON.stringify(rigLabels));

  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
} catch (error) {
  failures += 1;
  if (error instanceof BrowserEnvError) envFailure = true;
  console.error('FAIL visual-stability test:', error && error.message ? error.message : error);
} finally {
  if (client) await client.close();
  try { await unlink(artifact); } catch (_) { /* noop */ }
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' / ' + checks + ' visual-stability check(s) failed');
  process.exit(envFailure ? 2 : 1);
}
console.log('PASS  ' + checks + ' visual-stability checks');
