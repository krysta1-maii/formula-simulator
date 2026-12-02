#!/usr/bin/env node
/**
 * Focused real-Chrome regressions for the 2026-11-24 UI review findings.
 * Builds a temporary artifact; never rewrites the committed index.html.
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';
import { build } from './build.mjs';
import { browserGate, launchBrowser, BrowserEnvError, sleep } from './browser-runner.mjs';

let failures = 0;
let checks = 0;
let envFailure = false;
let group = 'general';

function check(name, ok, detail = '') {
  checks += 1;
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures += 1;
}

function setGroup(name) {
  group = name;
  console.log('\n[' + name + ']');
}

async function waitFor(client, expression, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await client.evaluate('Boolean(' + expression + ')').catch(() => false)) return true;
    await sleep(50);
  }
  return false;
}

async function resetDefaults(client) {
  await client.evaluate('window.FSApp.reset()');
  const rebuilt = await waitFor(client, 'window.FSApp.getSnapshot().pendingRebuild === false', 8000);
  if (!rebuilt) throw new Error('default rebuild did not finish');
  await client.evaluate('window.FSApp.setSimRunning(false)');
  await sleep(80);
}

async function press(client, key, code, vk) {
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk
  });
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk
  });
  await sleep(70);
}

async function pressTab(client) {
  await press(client, 'Tab', 'Tab', 9);
}

async function ensurePanel(client, id) {
  const toggle = id === 'panelTelemetry' ? 'btnToggleTelemetry' : 'btnToggleControls';
  const expression = 'document.getElementById("' + id + '").classList.contains("is-open")';
  if (!(await client.evaluate(expression))) {
    await client.evaluate('document.getElementById("' + toggle + '").click()');
  }
  await waitFor(client, expression);
}

async function scorecard(client) {
  return client.evaluateJson(`(function () {
    return {
      labels: [0, 1, 2, 3].map(function (i) { return document.getElementById('sumLabel' + i).textContent; }),
      values: ['sumCplv', 'sumMinGap', 'sumBottomMs', 'sumLiftMs'].map(function (id) { return document.getElementById(id).textContent; }),
      osc: window.FSApp.getOscilloscopeState(),
      summary: window.FSApp.getOscilloscopeState().summary
    };
  })()`);
}

const chromePath = browserGate('review-ui');
const artifact = join(tmpdir(), 'fs-review-ui-' + process.pid + '.html');
const built = await build({ out: artifact });
let client = null;

try {
  client = await launchBrowser({ chromePath, pagePath: artifact, width: 1280, height: 900 });
  const { send, evaluate, evaluateJson, pageErrors } = client;

  setGroup('F-02 unsupported cruise warning');
  await resetDefaults(client);
  const unsupportedCruise = await evaluateJson(`(function () {
    var snap = window.FSApp.setState({ venue: 'provingGround', regime: 'cruise', speedKph: 180, slope: 0, bank: 5, cgLateral: 0 });
    var warning = document.getElementById('solverWarning');
    return {
      feasible: snap.trim && snap.trim.feasible,
      reason: snap.trim && snap.trim.reason,
      title: warning.querySelector('b').textContent,
      detail: warning.querySelector('span').textContent
    };
  })()`);
  check('unsupported cruise warning never claims a valid steady-state initial condition',
    unsupportedCruise.feasible === false && unsupportedCruise.reason === 'unsupported' &&
      unsupportedCruise.title.includes('不支持直道巡航') && unsupportedCruise.detail.includes('仅支持') &&
      unsupportedCruise.detail.includes('不能作为稳态初值') && !unsupportedCruise.detail.includes('有效稳态初值'),
    JSON.stringify(unsupportedCruise));

  setGroup('F-03 experiment lifecycle');
  await resetDefaults(client);
  await evaluate("window.FSApp.runExcitation('heaveSweep'); window.FSApp.advanceSimulation(0.30)");
  await evaluate('window.__reviewOldSink = window.FSApp.createOscilloscopeSampleSink()');
  const beforeReset = await evaluateJson('({ osc: window.FSApp.getOscilloscopeState(), snap: window.FSApp.getSnapshot() })');
  check('running excitation captures samples before reset',
    beforeReset.osc.runActive && beforeReset.osc.runSampleCount > 0 &&
      beforeReset.snap.rigConfig.input.excitation && beforeReset.snap.rigConfig.input.excitation.kind === 'heaveSweep',
    JSON.stringify({ run: beforeReset.osc.runKind, samples: beforeReset.osc.runSampleCount, generation: beforeReset.osc.generation }));

  await evaluate('window.FSApp.resetDynamics({ settle: 0 })');
  const afterReset = await evaluateJson('({ osc: window.FSApp.getOscilloscopeState(), snap: window.FSApp.getSnapshot(), oldAccepted: window.__reviewOldSink({ t: 100 }) })');
  check('reset clears physical excitation, configuration and active oscilloscope run together',
    !afterReset.snap.excitation && !afterReset.snap.rigConfig.input.excitation &&
      !afterReset.osc.runActive && afterReset.osc.runKind === null && afterReset.osc.runSampleCount === 0,
    JSON.stringify({ excitation: afterReset.snap.excitation, config: afterReset.snap.rigConfig.input.excitation, osc: afterReset.osc.runKind }));
  check('reset rejects a callback captured from the old generation',
    afterReset.oldAccepted === false && afterReset.osc.ringCount === 0 && afterReset.osc.generation > beforeReset.osc.generation,
    beforeReset.osc.generation + ' -> ' + afterReset.osc.generation + ', oldAccepted=' + afterReset.oldAccepted);

  await evaluate("window.FSApp.runExcitation('heaveSweep')");
  const earlyRejected = await evaluate("(function () { var osc = window.FSApp.getOscilloscopeState(); var before = osc.ringCount; var accepted = window.FSApp.createOscilloscopeSampleSink()({ t: -1 }); return { accepted, before, after: window.FSApp.getOscilloscopeState().ringCount }; })()");
  check('samples earlier than the current run start are rejected',
    earlyRejected.accepted === false && earlyRejected.after === earlyRejected.before,
    JSON.stringify(earlyRejected));
  await evaluate('window.FSApp.advanceSimulation(0.12)');
  const restarted = await evaluateJson('window.FSApp.getOscilloscopeState()');
  check('a new experiment starts immediately after reset without inheriting old samples',
    restarted.runKind === 'heaveSweep' && restarted.runActive && restarted.runSampleCount > 0 &&
      restarted.runGeneration === restarted.generation && restarted.generation > afterReset.osc.generation,
    JSON.stringify({ generation: restarted.generation, runGeneration: restarted.runGeneration, samples: restarted.runSampleCount }));
  await evaluate('window.FSApp.advanceSimulation(5)');
  const naturallyEnded = await evaluateJson('window.FSApp.getOscilloscopeState()');
  check('natural capture end finalizes the same run without resetting its samples',
    !naturallyEnded.runActive && naturallyEnded.runKind === 'heaveSweep' && naturallyEnded.runSampleCount > 0 && naturallyEnded.summary,
    'samples=' + naturallyEnded.runSampleCount);
  await evaluate('window.FSApp.advanceSimulation(0.08); window.FSApp.advanceSimulation(0.08)');
  const afterEndedSamples = await evaluateJson('window.FSApp.getOscilloscopeState()');
  check('samples after natural end cannot replace the finished experiment summary with live data',
    !afterEndedSamples.runActive && afterEndedSamples.summary && afterEndedSamples.summary.kind === 'heaveSweep' &&
      afterEndedSamples.summary.samples === naturallyEnded.summary.samples &&
      afterEndedSamples.runSampleCount === naturallyEnded.runSampleCount && afterEndedSamples.ringCount > naturallyEnded.ringCount,
    JSON.stringify({ kind: afterEndedSamples.summary && afterEndedSamples.summary.kind, samples: afterEndedSamples.runSampleCount, ring: afterEndedSamples.ringCount }));
  await evaluate("window.FSApp.runExcitation('heaveSweep'); window.FSApp.advanceSimulation(0.10); window.FSApp.stopExcitation()");
  const stopped = await evaluateJson('({ osc: window.FSApp.getOscilloscopeState(), snap: window.FSApp.getSnapshot() })');
  check('explicit stop also closes configuration and oscilloscope run state',
    !stopped.snap.excitation && !stopped.snap.rigConfig.input.excitation && !stopped.osc.runActive,
    stopped.osc.runKind + ', active=' + stopped.osc.runActive);

  await resetDefaults(client);
  await ensurePanel(client, 'panelTelemetry');
  await evaluate("window.FSApp.runExcitation('heaveSweep'); window.FSApp.advanceSimulation(7); window.FSApp.setSimRunning(false)");
  const fullA = await evaluateJson('window.FSApp.getOscilloscopeState()');
  await evaluate("window.FSApp.runExcitation('kerbStrike'); window.FSApp.setSimRunning(false)");
  const zeroB = await evaluateJson('window.FSApp.getOscilloscopeState()');
  check('direct A to B starts with an empty current run instead of the old 600-sample ring',
    fullA.ringCount === 600 && zeroB.runKind === 'kerbStrike' && zeroB.runActive &&
      zeroB.samplesCount === 0 && zeroB.runSampleCount === 0 && zeroB.ringCount === 0 && zeroB.summary === null,
    JSON.stringify({ oldRing: fullA.ringCount, newSamples: zeroB.samplesCount, newRing: zeroB.ringCount }));
  await evaluate("window.FSApp.advanceSimulation(0.01); document.getElementById('oscCanvas').scrollIntoView({ block: 'center' })");
  const oneBPoint = await evaluateJson("(function () { var r = document.getElementById('oscCanvas').getBoundingClientRect(); return { x: r.left + r.width * 0.6, y: r.top + r.height * 0.5 }; })()");
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: oneBPoint.x, y: oneBPoint.y, pointerType: 'mouse' });
  const oneB = await evaluateJson("(function () { var c = document.getElementById('oscCanvas'); var ctx = c.getContext('2d'); var originalLineTo = ctx.lineTo; var colors = ['#45d9c8', '#ddb573', '#ff6738', '#6eb2ff']; var traceLines = 0; ctx.lineTo = function (x, y) { if (colors.indexOf(ctx.strokeStyle) >= 0) traceLines += 1; return originalLineTo.call(ctx, x, y); }; window.FSApp.setOscChannel('attitude'); ctx.lineTo = originalLineTo; return { osc: window.FSApp.getOscilloscopeState(), traceLines, readout: document.getElementById('oscHoverReadout').textContent }; })()");
  check('one new sample draws no old trace and exposes no stale hover readout',
    oneB.osc.samplesCount === 1 && oneB.osc.runSampleCount === 1 && oneB.osc.ringCount === 1 &&
      oneB.traceLines === 0 && oneB.readout.includes('点击、触摸'),
    JSON.stringify(oneB));
  await evaluate("document.getElementById('btnPinA').click()");
  const pinnedSingleB = await evaluateJson('window.FSApp.getOscilloscopeState()');
  check('Pin A after one B sample locks only that current sample',
    pinnedSingleB.hasBaselineA && pinnedSingleB.baselineA && pinnedSingleB.baselineA.kind === 'kerbStrike' &&
      pinnedSingleB.baselineA.samples === 1 && pinnedSingleB.samplesCount === 1,
    JSON.stringify(pinnedSingleB.baselineA));
  await evaluate('window.FSApp.clearBaselineA()');

  setGroup('F-04 turn radius retarget');
  await resetDefaults(client);
  const corner160 = await evaluateJson("window.FSApp.setCondition({ venue: 'provingGround', regime: 'corner', speedKph: 180, targetLatG: 0, turnRadiusM: 160, speedHold: true })");
  const paused320 = await evaluateJson("window.FSApp.setCondition({ turnRadiusM: 320 })");
  const expected320 = (180 / 3.6) ** 2 / 320 / 9.80665;
  check('paused radius-only change recomputes trim and actual steering state',
    paused320.state.turnRadiusM === 320 && paused320.trim && Math.abs(paused320.trim.turnRadiusM - 320) < 1e-9 &&
      Math.abs(paused320.trim.achievedLatG - expected320) < 0.03 &&
      Math.abs(paused320.diag.rackTravelMm - corner160.diag.rackTravelMm) > 0.01,
    JSON.stringify({ radius: paused320.trim && paused320.trim.turnRadiusM, latG: paused320.trim && paused320.trim.achievedLatG, expected: expected320, rack160: corner160.diag.rackTravelMm, rack320: paused320.diag.rackTravelMm }));
  const running320 = await evaluateJson("(function () { window.FSApp.setCondition({ turnRadiusM: 160 }); window.FSApp.setSimRunning(true); var result = window.FSApp.setCondition({ turnRadiusM: 320 }); window.FSApp.setSimRunning(false); return result; })()");
  check('running radius-only change also replaces the old trim',
    running320.state.turnRadiusM === 320 && running320.trim && Math.abs(running320.trim.turnRadiusM - 320) < 1e-9 &&
      Math.abs(running320.trim.achievedLatG - expected320) < 0.03 &&
      Math.abs(Math.abs(running320.accelG.lat) - Math.abs(running320.trim.achievedLatG)) < 0.08,
    JSON.stringify({ radius: running320.trim && running320.trim.turnRadiusM, trimG: running320.trim && running320.trim.achievedLatG, actualG: running320.accelG.lat }));

  setGroup('F-05 default kerb preset');
  await resetDefaults(client);
  await evaluate("document.getElementById('btnManAeroKerb').click()");
  const kerbStart = await evaluateJson("({ state: window.FSApp.getState(), toast: document.getElementById('toast').textContent })");
  const kerbSetup = kerbStart.state.rideHeightF === 24 && kerbStart.state.rideHeightR === 38 &&
    kerbStart.state.bumpStopGapF === 30 && kerbStart.state.bumpStopGapR === 35 &&
    kerbStart.state.aeroLevel === 80 && kerbStart.state.aeroBalance === 46;
  check('default kerb button explicitly applies and announces every required setup field',
    kerbSetup && kerbStart.toast.includes('24/38 mm') && kerbStart.toast.includes('30/35 mm') &&
      kerbStart.toast.includes('80%') && kerbStart.toast.includes('46%'),
    kerbStart.toast);
  await evaluate('window.FSApp.advanceSimulation(0.8)');
  const kerbOsc = await evaluateJson('window.FSApp.getOscilloscopeState()');
  check('default kerb button reproduces bottoming without test-only setup',
    kerbOsc.summary && kerbOsc.summary.bottomMs > 0,
    'bottomMs=' + (kerbOsc.summary && kerbOsc.summary.bottomMs));

  setGroup('F-08 P3 DOM scorecards');
  await resetDefaults(client);
  await evaluate("window.FSApp.setSetup({ aeroLevel: 80, aeroBalance: 44, brakeBias: 58 }); document.getElementById('btnManAeroBrake').click(); window.FSApp.advanceSimulation(2.6)");
  const aeroBrake = await scorecard(client);
  check('P3 heavy brake shows distance, peak deceleration and first lockup in the DOM',
    aeroBrake.labels[0] === '制动距离' && aeroBrake.labels[1] === '峰值减速度' && aeroBrake.labels[2] === '首次抱死' &&
      aeroBrake.values[0].includes(' m') && /F[LR]/.test(aeroBrake.values[2]),
    aeroBrake.labels.slice(0, 3).join(' / ') + ' · ' + aeroBrake.values.slice(0, 3).join(' / '));
  await evaluate('window.FSApp.advanceSimulation(1.3)');
  const endedAeroBrake = await scorecard(client);
  await evaluate('window.FSApp.advanceSimulation(0.1); window.FSApp.advanceSimulation(0.1)');
  const postEndAeroBrake = await scorecard(client);
  check('post-end samples preserve the P3 summary and braking DOM',
    !endedAeroBrake.osc.runActive && !postEndAeroBrake.osc.runActive &&
      postEndAeroBrake.summary.kind === 'aeroHeavyBrake' &&
      postEndAeroBrake.summary.samples === endedAeroBrake.summary.samples &&
      postEndAeroBrake.osc.runSampleCount === endedAeroBrake.osc.runSampleCount &&
      JSON.stringify(postEndAeroBrake.labels) === JSON.stringify(endedAeroBrake.labels) &&
      JSON.stringify(postEndAeroBrake.values) === JSON.stringify(endedAeroBrake.values),
    postEndAeroBrake.labels.join(' / ') + ' · ' + postEndAeroBrake.values.join(' / '));

  for (const [button, kind] of [['btnManAeroSlow', 'aeroSlowSteer'], ['btnManAeroFast', 'aeroFastSteer']]) {
    await evaluate('document.getElementById("' + button + '").click(); window.FSApp.advanceSimulation(2.0)');
    const steer = await scorecard(client);
    check(kind + ' shows yaw delay and understeer in the DOM',
      steer.summary && steer.summary.kind === kind && steer.labels[1] === '横摆响应延迟' && steer.labels[2] === '不足转向 Δα' &&
        steer.values[1].includes('ms') && steer.values[2].includes('°'),
      steer.labels.slice(0, 3).join(' / ') + ' · ' + steer.values.slice(0, 3).join(' / '));
  }

  setGroup('F-10 drawer focus');
  await resetDefaults(client);
  await ensurePanel(client, 'panelTelemetry');
  const collapsed = await evaluateJson("(function () { var d = document.getElementById('healthDrawer'); var b = document.getElementById('btnHealthToggle'); if (!d.classList.contains('is-collapsed')) b.click(); b.focus(); return { inert: d.inert, hidden: d.getAttribute('aria-hidden'), expanded: b.getAttribute('aria-expanded') }; })()");
  await pressTab(client);
  const collapsedFocus = await evaluate("document.getElementById('healthDrawer').contains(document.activeElement)");
  check('collapsed drawer is inert, aria-hidden and skipped by Tab',
    collapsed.inert === true && collapsed.hidden === 'true' && collapsed.expanded === 'false' && collapsedFocus === false,
    JSON.stringify({ collapsed, focusInside: collapsedFocus }));
  await evaluate("document.getElementById('btnHealthToggle').focus(); document.getElementById('btnHealthToggle').click()");
  await pressTab(client);
  const expanded = await evaluateJson("(function () { var d = document.getElementById('healthDrawer'); return { inert: d.inert, hidden: d.getAttribute('aria-hidden'), focusInside: d.contains(document.activeElement), active: document.activeElement.tagName }; })()");
  check('expanded drawer restores Tab order and assistive visibility',
    expanded.inert === false && expanded.hidden === 'false' && expanded.focusInside,
    JSON.stringify(expanded));
  const returnedFocus = await evaluate("(function () { var d = document.getElementById('healthDrawer'); var b = document.getElementById('btnHealthToggle'); var summary = d.querySelector('summary'); summary.focus(); b.click(); return { focused: document.activeElement === b, inert: d.inert }; })()");
  check('collapsing from inside returns focus to the drawer toggle',
    returnedFocus.focused && returnedFocus.inert,
    JSON.stringify(returnedFocus));

  setGroup('F-11 oscilloscope input and text');
  await resetDefaults(client);
  await ensurePanel(client, 'panelTelemetry');
  await evaluate("window.FSApp.impulse('heave'); window.FSApp.advanceSimulation(0.4); document.getElementById('oscCanvas').scrollIntoView({ block: 'center' })");
  const canvasSemantics = await evaluateJson("(function () { var c = document.getElementById('oscCanvas'); var r = document.getElementById('oscHoverReadout'); c.focus(); return { tabIndex: c.tabIndex, role: c.getAttribute('role'), valueText: c.getAttribute('aria-valuetext'), live: r.getAttribute('aria-live'), focused: document.activeElement === c }; })()");
  check('canvas is keyboard focusable and exposes a live textual readout',
    canvasSemantics.tabIndex === 0 && canvasSemantics.role === 'slider' && canvasSemantics.live === 'polite' && canvasSemantics.focused,
    JSON.stringify(canvasSemantics));
  await press(client, 'Home', 'Home', 36);
  await press(client, 'ArrowRight', 'ArrowRight', 39);
  const keyboardReadout = await evaluateJson("(function () { var c = document.getElementById('oscCanvas'); var osc = window.FSApp.getOscilloscopeState(); return { text: document.getElementById('oscHoverReadout').textContent, value: c.getAttribute('aria-valuenow'), valueText: c.getAttribute('aria-valuetext'), index: osc.cursorIndex, keyboard: osc.cursorKeyboard }; })()");
  check('Home and ArrowRight select a sample and synchronize screen-reader text',
    keyboardReadout.index === 1 && keyboardReadout.keyboard && keyboardReadout.text.includes('t ') && keyboardReadout.valueText === keyboardReadout.text && Number(keyboardReadout.value) > 0,
    JSON.stringify(keyboardReadout));

  const focusedMousePoint = await evaluateJson("(function () { var r = document.getElementById('oscCanvas').getBoundingClientRect(); var plotW = Math.max(20, r.width - 38 - 8); return { x: r.left + 38 + plotW * 0.60, y: r.top + r.height * 0.5 }; })()");
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: focusedMousePoint.x, y: focusedMousePoint.y, pointerType: 'mouse' });
  await sleep(80);
  const focusedMouseReadout = await evaluateJson("(function () { var c = document.getElementById('oscCanvas'); var osc = window.FSApp.getOscilloscopeState(); return { text: document.getElementById('oscHoverReadout').textContent, valueText: c.getAttribute('aria-valuetext'), index: osc.cursorIndex, keyboard: osc.cursorKeyboard, focused: document.activeElement === c }; })()");
  check('real mouse hover takes over keyboard navigation while canvas stays focused',
    focusedMouseReadout.focused && !focusedMouseReadout.keyboard && focusedMouseReadout.index !== keyboardReadout.index &&
      focusedMouseReadout.text.includes('t ') && focusedMouseReadout.text !== keyboardReadout.text &&
      focusedMouseReadout.valueText === focusedMouseReadout.text,
    JSON.stringify({ before: keyboardReadout, after: focusedMouseReadout }));

  await press(client, 'Home', 'Home', 36);
  await press(client, 'ArrowRight', 'ArrowRight', 39);
  await evaluate("document.getElementById('btnHealthToggle').focus({ preventScroll: true })");
  const mousePoint = await evaluateJson("(function () { var r = document.getElementById('oscCanvas').getBoundingClientRect(); var plotW = Math.max(20, r.width - 38 - 8); return { x: r.left + 38 + plotW * 0.64, y: r.top + r.height * 0.5 }; })()");
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mousePoint.x, y: mousePoint.y, pointerType: 'mouse' });
  await sleep(80);
  const mouseReadout = await evaluateJson("(function () { var c = document.getElementById('oscCanvas'); var osc = window.FSApp.getOscilloscopeState(); return { text: document.getElementById('oscHoverReadout').textContent, valueText: c.getAttribute('aria-valuetext'), index: osc.cursorIndex, keyboard: osc.cursorKeyboard, focused: document.activeElement === c }; })()");
  check('real mouse hover after keyboard blur restores pointer-mode readout',
    !mouseReadout.keyboard && !mouseReadout.focused && mouseReadout.index !== keyboardReadout.index &&
      mouseReadout.text.includes('t ') && mouseReadout.text !== keyboardReadout.text && mouseReadout.valueText === mouseReadout.text,
    JSON.stringify({ before: keyboardReadout, after: mouseReadout }));

  const touchPoint = await evaluateJson("(function () { var r = document.getElementById('oscCanvas').getBoundingClientRect(); return { x: r.left + r.width * 0.72, y: r.top + r.height * 0.5 }; })()");
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: touchPoint.x, y: touchPoint.y, id: 1, radiusX: 2, radiusY: 2, force: 1 }] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await sleep(100);
  const touchReadout = await evaluateJson("(function () { var c = document.getElementById('oscCanvas'); c.dispatchEvent(new PointerEvent('pointerleave')); return { text: document.getElementById('oscHoverReadout').textContent, valueText: c.getAttribute('aria-valuetext'), pinned: window.FSApp.getOscilloscopeState().cursorPinned, focused: document.activeElement === c }; })()");
  check('real touch input pins a readable cursor that survives pointer leave',
    touchReadout.pinned && touchReadout.focused && touchReadout.text.includes('t ') && touchReadout.valueText === touchReadout.text,
    JSON.stringify(touchReadout));
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });

  setGroup('F-16 clipboard fallback');
  await ensurePanel(client, 'panelControls');
  const clipboardBefore = await evaluate("(function () { var b = document.getElementById('btnCopyConfig'); b.scrollIntoView({ block: 'center' }); b.focus(); window.__reviewTextareas = document.querySelectorAll('textarea').length; window.__reviewExecCommand = document.execCommand; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: function () { return Promise.reject(new Error('denied')); } } }); document.execCommand = function () { throw new Error('copy denied'); }; b.click(); return document.activeElement === b; })()");
  const copyFinished = await waitFor(client, "document.getElementById('toast').textContent.indexOf('浏览器未允许剪贴板访问') >= 0", 3000);
  const clipboardAfter = await evaluateJson("(function () { var b = document.getElementById('btnCopyConfig'); var result = { focused: document.activeElement === b, before: window.__reviewTextareas, after: document.querySelectorAll('textarea').length }; document.execCommand = window.__reviewExecCommand; return result; })()");
  check('clipboard failure restores focus and always removes its temporary textarea',
    clipboardBefore && copyFinished && clipboardAfter.focused && clipboardAfter.after === clipboardAfter.before,
    JSON.stringify({ clipboardBefore, copyFinished, clipboardAfter }));

  setGroup('P1-8 Zen oscDock inert');
  await resetDefaults(client);
  await evaluate("window.FSApp.setOscDockCollapsed(false)");
  const zenEntered = await evaluateJson(`(function () {
    var dock = document.getElementById('oscDock');
    var canvas = document.getElementById('oscCanvas');
    canvas.focus();
    var focusedBefore = document.activeElement === canvas;
    document.getElementById('btnToggleZen').click();
    return {
      focusedBefore: focusedBefore,
      zenHidden: dock.classList.contains('is-zen-hidden'),
      inert: dock.inert === true,
      ariaHidden: dock.getAttribute('aria-hidden'),
      focusStillInDock: dock.contains(document.activeElement)
    };
  })()`);
  let tabEnteredDock = false;
  for (let i = 0; i < 15; i += 1) {
    await pressTab(client);
    if (await evaluate("document.getElementById('oscDock').contains(document.activeElement)")) {
      tabEnteredDock = true;
    }
  }
  const zenExited = await evaluateJson(`(function () {
    document.getElementById('btnToggleZen').click();
    var dock = document.getElementById('oscDock');
    return {
      zenHidden: dock.classList.contains('is-zen-hidden'),
      inert: dock.inert === true,
      ariaHidden: dock.getAttribute('aria-hidden')
    };
  })()`);
  check('Zen mode marks oscDock inert/aria-hidden, moves focus out and keeps Tab out',
    zenEntered.focusedBefore && zenEntered.zenHidden && zenEntered.inert && zenEntered.ariaHidden === 'true' &&
      !zenEntered.focusStillInDock && !tabEnteredDock &&
      !zenExited.zenHidden && !zenExited.inert && zenExited.ariaHidden === null,
    JSON.stringify({ zenEntered, tabEnteredDock, zenExited }));

  check('no page errors in focused review regressions', pageErrors.length === 0, pageErrors.join(' | '));
} catch (error) {
  failures += 1;
  if (error instanceof BrowserEnvError) envFailure = true;
  console.error('FAIL review UI test [' + group + ']:', error && error.message ? error.message : error);
} finally {
  if (client) await client.close();
  try { await unlink(artifact); } catch (_) { /* noop */ }
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' / ' + checks + ' review UI check(s) failed  [artifact ' + built.bytes + ' B  sha256 ' + built.sha256 + ']');
  process.exit(envFailure ? 2 : 1);
}
console.log('PASS  ' + checks + ' review UI checks  [artifact ' + built.bytes + ' B  sha256 ' + built.sha256 + ']');
