#!/usr/bin/env node
/**
 * UI browser checks: viewport, keyboard, focus, state, solver display, load
 * arrows and offline. Uses the built temp artifact so the committed
 * index.html does not have to be refreshed by this round.
 */
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';
import { build } from './build.mjs';
import { browserGate, launchBrowser, BrowserEnvError, sleep } from './browser-runner.mjs';

let failures = 0;
let envFailure = 0;
let checks = 0;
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

const metricsScript = "(function () {" +
  "function rect(selector) { var el = document.querySelector(selector); if (!el) return null; var b = el.getBoundingClientRect(); var s = getComputedStyle(el); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right, width: b.width, height: b.height, display: s.display, visibility: s.visibility }; }" +
  "return { innerWidth: innerWidth, innerHeight: innerHeight, scrollWidth: document.documentElement.scrollWidth, scrollHeight: document.documentElement.scrollHeight, app: rect('#app'), topbar: rect('.topbar'), bottomBar: rect('.bottom-bar'), panel: rect('#panelControls') };" +
  "})()";

const keyEvent = (type, key, code, vk) => ({
  type,
  key,
  code,
  windowsVirtualKeyCode: vk,
  nativeVirtualKeyCode: vk
});

async function press(client, key, code, vk) {
  await client.send('Input.dispatchKeyEvent', keyEvent('keyDown', key, code, vk));
  await client.send('Input.dispatchKeyEvent', keyEvent('keyUp', key, code, vk));
  await sleep(180);
}

async function pressTab(client, shift = false) {
  const modifiers = shift ? 8 : 0;
  await client.send('Input.dispatchKeyEvent', Object.assign(keyEvent('keyDown', 'Tab', 'Tab', 9), { modifiers }));
  await client.send('Input.dispatchKeyEvent', Object.assign(keyEvent('keyUp', 'Tab', 'Tab', 9), { modifiers }));
  await sleep(60);
}

async function focusSelector(client, selector) {
  const target = JSON.stringify(selector);
  const focused = await waitFor(client, "(function () { var el = document.querySelector(" + target + "); if (!el) return false; el.focus(); return document.activeElement === el; })()", 1500, 25);
  if (!focused) throw new Error('could not focus ' + selector);
}

async function activeInfo(client) {
  return client.evaluateJson("(function () { var e = document.activeElement; return { id: e ? e.id : '', tag: e ? e.tagName : '', inPanel: Boolean(e && e.closest('#panelControls')), inModal: Boolean(e && e.closest('#modelModal')) }; })()");
}

async function waitReady(client) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const ready = await client.evaluate('Boolean(window.FSApp && window.FSApp.ready)').catch(() => false);
    if (ready) return true;
    await sleep(150);
  }
  return false;
}

async function waitFor(client, expression, timeoutMs = 3000, interval = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await client.evaluate('Boolean(' + expression + ')').catch(() => false);
    if (ok) return true;
    await sleep(interval);
  }
  return false;
}

async function waitForViewport(client, width, height) {
  await waitFor(client, 'innerWidth === ' + width + ' && Math.abs(innerHeight - ' + height + ') <= 1');
  await waitFor(client, "matchMedia('(max-width: 980px)').matches === " + (width <= 980 ? 'true' : 'false'));
  await client.evaluate('new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(function () { resolve(true); }); }); })');
  await sleep(80);
}

async function waitForModalClosed(client) {
  await client.evaluate("if (!document.getElementById('modelModal').hidden) window.FSApp.closeModel()");
  await waitFor(client, "document.getElementById('modelModal').hidden && !document.body.classList.contains('modal-open')");
  await waitFor(client, "document.querySelector('.topbar').inert === false");
}

function panelOpenExpression(id) {
  return "document.getElementById('" + id + "').classList.contains('is-open')";
}

async function ensurePanelOpen(client, id) {
  const toggle = id === 'panelControls' ? 'btnToggleControls' : 'btnToggleTelemetry';
  const expression = panelOpenExpression(id);
  if (!(await client.evaluate(expression))) {
    await client.evaluate("document.getElementById('" + toggle + "').click()");
  }
  if (!(await waitFor(client, expression))) {
    await client.evaluate("document.getElementById('" + toggle + "').click()");
    await waitFor(client, expression);
  }
  return client.evaluate(expression);
}

async function openPanelStable(client, id) {
  const expression = panelOpenExpression(id);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await ensurePanelOpen(client, id);
    if (!(await waitFor(client, expression))) {
      await closePanel(client, id);
      continue;
    }
    const stable = await client.evaluate('new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(function () { resolve(Boolean(' + expression + ')); }); }); })');
    if (stable) return true;
    await closePanel(client, id);
  }
  return false;
}

async function closePanel(client, id) {
  const expression = panelOpenExpression(id);
  if (await client.evaluate(expression)) {
    const selector = '[data-close-panel="' + id + '"]';
    await client.evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  }
  await waitFor(client, '!' + expression);
}

async function closePanels(client) {
  await closePanel(client, 'panelControls');
  await closePanel(client, 'panelTelemetry');
}

async function establishCleanUi(client) {
  await waitForModalClosed(client);
  await closePanels(client);
}

async function waitForRebuild(client) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const pending = await client.evaluateJson('window.FSApp.getSnapshot().pendingRebuild').catch(() => false);
    if (pending === false) return true;
    await sleep(100);
  }
  return false;
}

const chromePath = browserGate('ui');
const artifact = join(tmpdir(), 'fs-ui-' + process.pid + '.html');
const built = await build({ out: artifact });
let client = null;

try {
  client = await launchBrowser({ chromePath, pagePath: artifact, width: 1280, height: 900, timeoutMs: 240000 });
  const { send, evaluate, evaluateJson, pageErrors, networkRequests } = client;

  setGroup('viewport');
  const sizes = [[844, 390], [667, 375], [1024, 400], [1280, 720], [390, 844], [320, 844]];
  for (const [width, height] of sizes) {
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await waitForViewport(client, width, height);
    const metrics = await evaluateJson(metricsScript);
    const label = width + 'x' + height;
    const inView = (rect) => Boolean(rect) && rect.display !== 'none' && rect.top >= -1 && rect.bottom <= metrics.innerHeight + 1 && rect.left >= -1 && rect.right <= metrics.innerWidth + 1;
    check(label + ' has no page overflow', metrics.scrollWidth <= metrics.innerWidth + 1 && metrics.scrollHeight <= metrics.innerHeight + 1, metrics.scrollWidth + 'x' + metrics.scrollHeight);
    check(label + ' layout fits the viewport', Boolean(metrics.app) && Math.abs(metrics.app.height - metrics.innerHeight) <= 1 && inView(metrics.topbar) && inView(metrics.bottomBar), JSON.stringify({ app: metrics.app && metrics.app.height, topbar: metrics.topbar, bottomBar: metrics.bottomBar }));
    if (width <= 420) {
      const toolbar = await evaluateJson("(function () { var b = document.querySelector('.bottom-bar'); var buttons = [].map.call(b.querySelectorAll('button'), function (el) { var r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; }); return { client: b.clientWidth, scroll: b.scrollWidth, allVisible: buttons.every(function (r) { return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight; }) }; })()");
      check(label + ' toolbar has no overflow and exposes every button', toolbar.scroll <= toolbar.client + 1 && toolbar.allVisible, JSON.stringify(toolbar));
    }
    if (width === 1280) {
      const overlap = await evaluateJson("(function () { var h = document.querySelector('.viewport-hint'); var b = document.querySelector('.bottom-bar').getBoundingClientRect(); if (getComputedStyle(h).display === 'none') return { hidden: true, overlap: false }; var r = h.getBoundingClientRect(); return { hidden: false, overlap: !(r.right <= b.left || r.left >= b.right || r.bottom <= b.top || r.top >= b.bottom) }; })()");
      check('1280 viewport hint never overlaps the toolbar', overlap.hidden || !overlap.overlap, JSON.stringify(overlap));
    }
    if (width === 844 && height === 390) {
      const netHeight = metrics.bottomBar.top - metrics.topbar.bottom;
      check('844x390 leaves at least 55% for the scene', netHeight >= metrics.innerHeight * 0.55, netHeight.toFixed(1) + ' / ' + metrics.innerHeight);
      await closePanels(client);
      const panelStable = await openPanelStable(client, 'panelControls');
      await waitFor(client, panelOpenExpression('panelControls'));
      const panel = await evaluateJson("(function () { var p = document.getElementById('panelControls'); var b = p.getBoundingClientRect(); var s = document.getElementById('btnScreenshot'); var sb = s.getBoundingClientRect(); return { open: p.classList.contains('is-open'), top: b.top, bottom: b.bottom, screenshotTop: sb.top, screenshotBottom: sb.bottom, viewport: innerHeight }; })()");
      check('844x390 panel stays inside the viewport', panelStable && panel.open && panel.bottom <= panel.viewport + 1 && panel.top >= -1, JSON.stringify(panel));
      check('844x390 screenshot button is visible', panel.screenshotTop >= 0 && panel.screenshotBottom <= panel.viewport + 1, panel.screenshotTop.toFixed(1) + '..' + panel.screenshotBottom.toFixed(1));
      await closePanel(client, 'panelControls');
    }
  }
  await send('Emulation.clearDeviceMetricsOverride');
  await waitFor(client, 'innerWidth === 1280');
  await sleep(150);

  await ensurePanelOpen(client, 'panelTelemetry');
  const checkLayout = await evaluateJson("(function () { var row = document.querySelector('#checkList .check-item'); var n = row.querySelector('.check-name'); var v = row.querySelector('.check-val'); return { nameWidth: n.getBoundingClientRect().width, nameHeight: n.getBoundingClientRect().height, valueOverflow: v.scrollWidth > v.clientWidth + 1, rowOverflow: row.scrollWidth > row.clientWidth + 1 }; })()");
  check('1280 self-check name is readable and values do not squeeze it', checkLayout.nameWidth >= 100 && checkLayout.nameHeight <= 24 && !checkLayout.valueOverflow && !checkLayout.rowOverflow, JSON.stringify(checkLayout));
  await evaluate("document.querySelector('[data-road-preset=slope]').click()");
  const roadAria = await evaluateJson("[].map.call(document.querySelectorAll('[data-road-preset]'), function (b) { return { id: b.dataset.roadPreset, pressed: b.getAttribute('aria-pressed') }; })");
  check('road preset exposes its selected state', roadAria.find(function (b) { return b.id === 'slope'; }).pressed === 'true' && roadAria.filter(function (b) { return b.pressed === 'true'; }).length === 1, JSON.stringify(roadAria));
  await evaluate("document.querySelector('[data-road-preset=level]').click()");
  await evaluate("document.querySelector('[data-units=kg]').click()");
  const unitAria = await evaluate("document.querySelector('[data-units=kg]').getAttribute('aria-pressed') + '/' + document.querySelector('[data-units=N]').getAttribute('aria-pressed')");
  check('unit selection exposes aria-pressed', unitAria === 'true/false', unitAria);
  await evaluate("document.querySelector('[data-units=N]').click()");
  const contrast = await evaluateJson("(function () { function rgb(el) { return (getComputedStyle(el).color.match(/[0-9.]+/g) || []).slice(0, 3).map(Number); } function lum(c) { return c.map(function (v) { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }).reduce(function (s, v, i) { return s + v * [0.2126, 0.7152, 0.0722][i]; }, 0); } var bg = lum([12, 16, 23]); return ['.label-note', '.range-scale', '.data-list dt', '.motion-strip span', '.topbar-stat', '.viewport-hint'].map(function (selector) { var el = document.querySelector(selector); var ratio = (lum(rgb(el)) + 0.05) / (bg + 0.05); return { selector: selector, ratio: ratio }; }); })()");
  check('functional labels meet 4.5:1 text contrast', contrast.every(function (row) { return row.ratio >= 4.5; }), JSON.stringify(contrast));
  check('template footer reports 0.8.0', (await evaluate("document.querySelector('.modal-foot span').textContent")).indexOf('v0.8.0') >= 0);

  setGroup('keyboard');
  await evaluate('window.FSApp.setSimRunning(false)');
  await establishCleanUi(client);
  await focusSelector(client, '#btnHelp');
  const runningBeforeSpace = (await evaluateJson('window.FSApp.getSnapshot().sim.running'));
  await press(client, ' ', 'Space', 32);
  const modalOpen = await evaluate("!document.getElementById('modelModal').hidden");
  const runningAfterSpace = (await evaluateJson('window.FSApp.getSnapshot().sim.running'));
  check('Space on a focused button opens the modal', modalOpen === true);
  check('Space on a focused button does not toggle simulation', runningBeforeSpace === runningAfterSpace, runningBeforeSpace + ' -> ' + runningAfterSpace);
  await evaluate('window.FSApp.closeModel()');
  await sleep(250);
  await evaluate('document.activeElement.blur()');
  await press(client, ' ', 'Space', 32);
  check('Space on the page toggles simulation', (await evaluateJson('window.FSApp.getSnapshot().sim.running')) === true);

  await evaluate('window.FSApp.setState({ slope: 6 })');
  await ensurePanelOpen(client, 'panelControls');
  await focusSelector(client, '#slope');
  await press(client, 'h', 'KeyH', 72);
  check('h does not change slope while the range is focused', Math.abs((await evaluateJson('window.FSApp.getState().slope')) - 6) < 1e-9);
  await press(client, 'ArrowRight', 'ArrowRight', 39);
  check('ArrowRight keeps the range native behaviour', (await evaluateJson('window.FSApp.getState().slope')) > 6);
  await evaluate('window.FSApp.setState({ slope: 0 })');
  await closePanels(client);
  await focusSelector(client, '#btnToggleControls');
  await press(client, ' ', 'Space', 32);
  const panelOpened = await evaluate("document.getElementById('panelControls').classList.contains('is-open')");
  const panelExpanded = await evaluate("document.getElementById('btnToggleControls').getAttribute('aria-expanded')");
  await press(client, ' ', 'Space', 32);
  check('Space on the panel button toggles it and keeps aria in sync', panelOpened === true && panelExpanded === 'true' && (await evaluate("document.getElementById('panelControls').classList.contains('is-open')")) === false);

  await evaluate("document.getElementById('btnToggleControls').click()");
  await sleep(320);
  await evaluate("document.querySelector('#panelControls details summary').focus()");
  const detailsBefore = await evaluate("document.querySelector('#panelControls details').open");
  await press(client, ' ', 'Space', 32);
  const detailsAfter = await evaluate("document.querySelector('#panelControls details').open");
  check('Space on a summary toggles details natively', detailsBefore !== detailsAfter, String(detailsBefore) + ' -> ' + String(detailsAfter));
  await closePanels(client);

  await focusSelector(client, '#btnHelp');
  await press(client, ' ', 'Space', 32);
  await sleep(250);
  const modalSnapshotA = await evaluateJson('window.FSApp.getSnapshot()');
  await press(client, 'h', 'KeyH', 72);
  await press(client, ' ', 'Space', 32);
  await press(client, '1', 'Digit1', 49);
  const modalSnapshotB = await evaluateJson('window.FSApp.getSnapshot()');
  const modalShortcutsBlocked = modalSnapshotA.sim.running === modalSnapshotB.sim.running && Math.abs(modalSnapshotA.state.slope - modalSnapshotB.state.slope) < 1e-9 && modalSnapshotA.camera.preset === modalSnapshotB.camera.preset;
  await press(client, 'Escape', 'Escape', 27);
  check('modal blocks shortcuts and Escape returns focus', modalShortcutsBlocked && (await evaluate("document.getElementById('modelModal').hidden")) === true && (await activeInfo(client)).id === 'btnHelp');

  setGroup('focus');
  await waitForModalClosed(client);
  await closePanels(client);
  const openedForFocus = await ensurePanelOpen(client, 'panelControls');
  if (!openedForFocus) throw new Error('panelControls did not open for the focus check');
  await focusSelector(client, '#panelControls .panel-close');
  await waitFor(client, "document.activeElement === document.querySelector('#panelControls .panel-close')");
  await evaluate("document.querySelector('[data-close-panel=\"panelControls\"]').click()");
  await waitFor(client, "document.activeElement === document.getElementById('btnToggleControls')");
  const closedInfo = await activeInfo(client);
  const closedPanel = await evaluateJson("(function () { var p = document.getElementById('panelControls'); return { inert: p.inert === true, ariaHidden: p.getAttribute('aria-hidden'), visibility: getComputedStyle(p).visibility }; })()");
  check('closing a panel returns focus and marks it inert', closedInfo.id === 'btnToggleControls' && closedInfo.inPanel === false && closedPanel.inert === true && closedPanel.ariaHidden === 'true', JSON.stringify({ focus: closedInfo, panel: closedPanel }));
  let tabInsidePanel = false;
  for (let i = 0; i < 20; i += 1) {
    await pressTab(client);
    if ((await activeInfo(client)).inPanel) tabInsidePanel = true;
  }
  check('Tab never enters a closed panel', tabInsidePanel === false);
  await ensurePanelOpen(client, 'panelControls');
  await focusSelector(client, '#btnToggleControls');
  const openedPanel = await evaluateJson("(function () { var p = document.getElementById('panelControls'); return { inert: p.inert === true, ariaHidden: p.getAttribute('aria-hidden'), open: p.classList.contains('is-open') }; })()");
  check('opening a panel clears inert and aria-hidden', openedPanel.open === true && openedPanel.inert === false && openedPanel.ariaHidden === null, JSON.stringify(openedPanel));
  let tabEntered = false;
  for (let i = 0; i < 5; i += 1) {
    await pressTab(client);
    if ((await activeInfo(client)).inPanel) tabEntered = true;
  }
  check('Tab can enter an open panel', tabEntered === true);
  await closePanels(client);

  await focusSelector(client, '#btnHelp');
  await evaluate("document.getElementById('btnHelp').click()");
  await sleep(320);
  let modalTabOk = true;
  for (let i = 0; i < 15; i += 1) {
    await pressTab(client);
    if (!(await activeInfo(client)).inModal) modalTabOk = false;
  }
  for (let i = 0; i < 5; i += 1) {
    await pressTab(client, true);
    if (!(await activeInfo(client)).inModal) modalTabOk = false;
  }
  check('Tab and Shift+Tab stay inside the modal', modalTabOk === true);
  await press(client, 'Escape', 'Escape', 27);
  const afterModal = await activeInfo(client);
  const panelAfterModal = await evaluateJson("(function () { var p = document.getElementById('panelControls'); return { inert: p.inert === true }; })()");
  check('Escape restores focus and background inert state', afterModal.id === 'btnHelp' && panelAfterModal.inert === true);

  await send('Emulation.setDeviceMetricsOverride', { width: 844, height: 390, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 844, 390);
  await openPanelStable(client, 'panelControls');
  await evaluate("document.getElementById('btnToggleTelemetry').click()");
  await waitFor(client, "document.getElementById('panelTelemetry').classList.contains('is-open') && !document.getElementById('panelControls').classList.contains('is-open')");
  const exclusive = await evaluateJson("(function () { var l = document.getElementById('panelControls'); var r = document.getElementById('panelTelemetry'); return { leftOpen: l.classList.contains('is-open'), leftInert: l.inert === true, rightOpen: r.classList.contains('is-open') }; })()");
  check('exclusive panel opening closes and inerts the other', exclusive.leftOpen === false && exclusive.leftInert === true && exclusive.rightOpen === true, JSON.stringify(exclusive));
  await closePanels(client);
  await send('Emulation.clearDeviceMetricsOverride');
  await sleep(250);

  setGroup('state');
  await evaluate('window.FSApp.setSimRunning(true)');
  await evaluate('window.FSApp.setState({ slope: 0, bank: 0 })');
  await evaluate("document.getElementById('btnSimToggle').click()");
  await waitFor(client, 'window.FSApp.getSnapshot().sim.running === false');
  const paused = await evaluateJson("(function () { return { detail: document.getElementById('simDetail').textContent, telemetry: document.getElementById('telemetrySimState').textContent, status: document.getElementById('simStatus').textContent, button: document.getElementById('btnSimToggle').textContent, running: window.FSApp.getSnapshot().sim.running }; })()");
  check('pause updates every status field from one path', paused.running === false && paused.detail.indexOf('暂停') >= 0 && paused.detail.indexOf('运行') !== 0 && paused.telemetry === '暂停' && paused.status === '暂停' && paused.button === '继续', JSON.stringify(paused));
  await evaluate("document.getElementById('btnSimToggle').click()");
  await sleep(420);
  const resumed = await evaluateJson("(function () { return { detail: document.getElementById('simDetail').textContent, telemetry: document.getElementById('telemetrySimState').textContent, running: window.FSApp.getSnapshot().sim.running }; })()");
  check('resume keeps the status fields together', resumed.running === true && resumed.detail.indexOf('运行') === 0 && resumed.telemetry === '运行', JSON.stringify(resumed));
  await evaluate("document.getElementById('btnSimToggle').click()");
  await sleep(300);
  await evaluate("document.getElementById('btnSimReset').click()");
  await sleep(700);
  check('reset from pause returns to running', (await evaluateJson('window.FSApp.getSnapshot().sim.running')) === true && (await evaluate("document.getElementById('simStatus').textContent")) === '运行');
  await evaluate('document.activeElement.blur()');
  await press(client, ' ', 'Space', 32);
  check('Space pause keeps the four status fields consistent', (await evaluateJson('window.FSApp.getSnapshot().sim.running')) === false && (await evaluate("document.getElementById('simDetail').textContent")).indexOf('暂停') >= 0 && (await evaluate("document.getElementById('telemetrySimState').textContent")) === '暂停');
  await press(client, ' ', 'Space', 32);

  setGroup('solver');
  await evaluate('window.FSApp.reset()');
  await sleep(700);
  await evaluate('window.FSApp.resetDynamics({ settle: 1 })');
  await sleep(500);
  const defaultSnapshot = await evaluateJson('window.FSApp.getSnapshot()');
  const badgeDefault = await evaluateJson("(function () { var b = document.getElementById('solverBadge'); return { hidden: b.hidden, text: b.textContent, live: b.getAttribute('aria-live'), state: b.dataset.state }; })()");
  const rowIds = await evaluateJson("[].map.call(document.querySelectorAll('#checkList .check-item'), function (item) { return item.dataset.checkId; })");
  check('default solver state is ok and the badge is hidden', defaultSnapshot.solverOk === true && defaultSnapshot.solverState === 'ok' && badgeDefault.hidden === true && badgeDefault.live === 'polite', JSON.stringify({ state: defaultSnapshot.solverState, badge: badgeDefault }));
  check('check table has the frozen ten ids', JSON.stringify(rowIds) === JSON.stringify(['sim', 'contact', 'links', 'steer', 'arb', 'friction', 'rockerResidual', 'motionRatio', 'staticTests', 'dynamicTests']), JSON.stringify(rowIds));
  check('default residual row is ok', (await evaluate("document.querySelector('[data-check-id=rockerResidual]').className")).indexOf('is-ok') >= 0 && (await evaluate("document.getElementById('cornerSolveStatus').textContent")).indexOf('0.100 mm') >= 0);

  await evaluate("window.FSApp.setState({ mass: 600, wheelRateF: 50, wheelRateR: 50, dampingF: 0.05, dampingR: 0.05, arbFront: 0, arbRear: 0 })");
  await waitForRebuild(client);
  await sleep(400);
  await evaluate('window.FSApp.resetDynamics({ settle: 1.5 })');
  await sleep(300);
  await evaluate("window.FSApp.impulse('pitch')");
  await evaluate('window.FSApp.setSimRunning(false)');
  for (let i = 0; i < 40; i += 1) {
    await evaluate('window.FSApp.advanceSimulation(0.05)');
    const probe = await evaluateJson('window.FSApp.getSnapshot()');
    const residuals = probe.rockerResidualMm || [];
    const maxResidual = residuals.length ? Math.max.apply(null, residuals) : 0;
    if (probe.solverOk === false && maxResidual > 0.1) break;
  }
  await sleep(300);
  const splitSnapshot = await evaluateJson('window.FSApp.getSnapshot()');
  const splitFrame = splitSnapshot.solved && splitSnapshot.solved.some(function (row) { return row && row.converged === true && row.ok === false; });
  const splitBadge = await evaluateJson("(function () { var b = document.getElementById('solverBadge'); return { hidden: b.hidden, text: b.textContent, state: b.dataset.state }; })()");
  const splitWarning = await evaluate("document.getElementById('solverWarning').hidden ? '' : document.getElementById('solverWarning').textContent");
  const splitResidualRow = await evaluate("document.querySelector('[data-check-id=rockerResidual]').className");
  check('4.1 case splits frame.converged from solverOk', splitFrame === true && splitSnapshot.solverOk === false, JSON.stringify({ solverOk: splitSnapshot.solverOk, state: splitSnapshot.solverState }));
  check('4.1 badge reports degradation or failure', splitBadge.hidden === false && (splitBadge.text.indexOf('求解降级') >= 0 || splitBadge.text.indexOf('求解失败') >= 0), JSON.stringify(splitBadge));
  check('4.1 residual row and warning expose the residual', splitResidualRow.indexOf('is-error') >= 0 || splitResidualRow.indexOf('is-warn') >= 0, splitResidualRow + ' / ' + splitWarning.slice(0, 80));
  const dynamicTests = await evaluate('window.FSApp.runDynamicSelfTests().length');
  await evaluate('window.FSApp.openModel()');
  await waitFor(client, "document.querySelectorAll('#selfTestList li').length === 30", 8000);
  const modalItems = await evaluate("document.querySelectorAll('#selfTestList li').length");
  check('self-tests expose 16 dynamic and 30 total entries', dynamicTests === 16 && modalItems === 30, dynamicTests + ' dynamic / ' + modalItems + ' total');
  const beforeStale = await evaluateJson('window.FSApp.getSnapshot()');
  await evaluate('window.FSApp.setState({ mass: 650 })');
  await evaluate('window.FSApp.openModel()');
  const startedDynamic = await evaluateJson('window.FSApp.getSnapshot()');
  await evaluate('window.FSApp.setState({ mass: 651 })');
  const discardedDynamic = await evaluateJson('window.FSApp.getSnapshot()');
  await sleep(500);
  const afterStale = await evaluateJson('window.FSApp.getSnapshot()');
  check('dynamic self-test starts with a setup revision snapshot', startedDynamic.selfTestDynamic.running && startedDynamic.selfTestDynamic.setupRevision === startedDynamic.setupRevision, JSON.stringify(startedDynamic.selfTestDynamic));
  check('stale dynamic revision is cancelled without committing results', discardedDynamic.setupRevision > startedDynamic.setupRevision && !afterStale.selfTestDynamic.running && afterStale.selfTestDynamic.revision !== afterStale.setupRevision && afterStale.selfTestRuns.dynamic === beforeStale.selfTestRuns.dynamic, JSON.stringify({ before: startedDynamic.selfTestDynamic, after: afterStale.selfTestDynamic, runs: afterStale.selfTestRuns }));
  await evaluate('window.FSApp.closeModel()');
  await evaluate('window.FSApp.openModel()');
  await waitFor(client, 'window.FSApp.getSnapshot().selfTestDynamic.revision === window.FSApp.getSnapshot().setupRevision', 4000);
  const currentDynamic = await evaluateJson('window.FSApp.getSnapshot()');
  check('new setup revision reruns and commits dynamic self-tests', currentDynamic.selfTestDynamic.revision === currentDynamic.setupRevision && currentDynamic.selfTestRuns.dynamic === beforeStale.selfTestRuns.dynamic + 1, JSON.stringify(currentDynamic.selfTestDynamic));
  await evaluate('window.FSApp.closeModel()');
  await evaluate("document.getElementById('btnToggleTelemetry').click()");
  await sleep(300);
  const badgeWithPanelClosed = await evaluateJson("(function () { var b = document.getElementById('solverBadge'); return { hidden: b.hidden, visible: b.offsetParent !== null }; })()");
  check('solver badge stays visible with the telemetry panel closed', badgeWithPanelClosed.hidden === false && badgeWithPanelClosed.visible === true, JSON.stringify(badgeWithPanelClosed));
  await evaluate("document.getElementById('btnToggleTelemetry').click()");
  await evaluate('window.FSApp.reset()');
  await sleep(700);
  await evaluate('window.FSApp.resetDynamics({ settle: 1 })');
  await sleep(500);
  check('solver display recovers after reset', (await evaluateJson('window.FSApp.getSnapshot().solverState')) === 'ok' && (await evaluate("document.getElementById('solverBadge').hidden")) === true);

  setGroup('assets');
  const threeGlobal = await evaluate('Boolean(window.THREE && window.THREE.Material && window.THREE.BufferGeometry && window.THREE.Material.prototype && typeof window.THREE.Material.prototype.dispose === "function" && window.THREE.BufferGeometry.prototype && typeof window.THREE.BufferGeometry.prototype.dispose === "function")');
  if (!threeGlobal) {
    check('B5.4 rebuild releases materials and geometry', false, 'window.THREE Material/BufferGeometry prototype unavailable');
  } else {
    await evaluate("(function () { if (window.__uiDisposeHooked) return; window.__uiMatDispose = 0; window.__uiGeomDispose = 0; var materialProto = window.THREE.Material.prototype; var materialDispose = materialProto.dispose; materialProto.dispose = function () { window.__uiMatDispose += 1; return materialDispose.call(this); }; var geometryProto = window.THREE.BufferGeometry.prototype; var geometryDispose = geometryProto.dispose; geometryProto.dispose = function () { window.__uiGeomDispose += 1; return geometryDispose.call(this); }; window.__uiDisposeHooked = true; })()");
    await evaluate('window.FSApp.setState({ wheelbase: 3.70 })');
    const released = await waitFor(client, 'window.__uiMatDispose >= 3 && window.__uiGeomDispose > 0', 4000);
    const disposeCounts = await evaluateJson('({ materialDisposed: window.__uiMatDispose, geometryDisposed: window.__uiGeomDispose })');
    check('B5.4 rebuild releases materials and geometry', released === true, 'materialDisposed=' + disposeCounts.materialDisposed + ' geometryDisposed=' + disposeCounts.geometryDisposed);
    await evaluate('window.FSApp.setState({ wheelbase: 3.40 })');
    await waitForRebuild(client);
    await evaluate('window.FSApp.resetDynamics({ settle: 1 })');
  }

  setGroup('display');
  const copy = await evaluate("document.querySelector('#showLoads').closest('label').querySelector('small').textContent");
  check('load-arrow copy states the linear contract', /正比/.test(copy) && /0\.30 m/.test(copy) && /4\.5 倍封顶/.test(copy), copy.trim());
  const arrow = await evaluateJson("(function () { var probe = window.FSApp.getSceneProbe(); var snap = window.FSApp.getSnapshot(); var avg = snap.totalWeight / 4; var expected = 0.30 / avg; var worst = 0; for (var i = 0; i < 4; i += 1) { var load = snap.loads[i]; var height = probe.loadArrowHeights[i]; if (load > 0.5) worst = Math.max(worst, Math.abs(height / load - expected) / expected); } return { worst: worst, heights: probe.loadArrowHeights, loads: snap.loads, avg: avg }; })()");
  check('load-arrow height is linear in load', arrow.worst < 1e-12, 'worst rel ' + arrow.worst.toExponential(2));
  await evaluate("document.getElementById('showLoads').click()");
  await sleep(220);
  check('load-arrow toggle updates the setup state', (await evaluateJson('window.FSApp.getState().showLoads')) === false);
  await evaluate("document.getElementById('showLoads').click()");

  setGroup('p1-rig-osc');
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.resetDynamics({ settle: 1 })');
  await ensurePanelOpen(client, 'panelTelemetry');
  await sleep(250);
  const healthyDrawerCollapsed = await evaluate("document.getElementById('healthDrawer').classList.contains('is-collapsed')");
  const healthyDrawerA11y = await evaluateJson("(function () { var d = document.getElementById('healthDrawer'); return { inert: d.inert, hidden: d.getAttribute('aria-hidden') }; })()");
  const healthSummaryText = await evaluate("document.getElementById('healthSummary').textContent");
  check('healthy state collapses bottom diagnostics bar', healthyDrawerCollapsed === true && healthSummaryText.indexOf('求解正常') >= 0, healthSummaryText);
  check('collapsed diagnostics drawer is inert and hidden from assistive technology', healthyDrawerA11y.inert === true && healthyDrawerA11y.hidden === 'true', JSON.stringify(healthyDrawerA11y));

  const beforeViewInput = await evaluateJson('({ rev: window.FSApp.getSnapshot().setupRevision, runs: window.FSApp.getSnapshot().selfTestRuns })');
  await evaluate('window.FSApp.setView({ playbackRate: 0.25 })');
  await evaluate('window.FSApp.setInput({ steerDeg: 12 })');
  const afterViewInput = await evaluateJson('({ rev: window.FSApp.getSnapshot().setupRevision, runs: window.FSApp.getSnapshot().selfTestRuns, storedSetup: localStorage.getItem("fs01.rig.setup.v2") || "" })');
  check('view and input changes do not invalidate setupRevision or pollute setup storage',
    afterViewInput.rev === beforeViewInput.rev && afterViewInput.runs.static === beforeViewInput.runs.static &&
    afterViewInput.storedSetup.indexOf('steer') < 0,
    JSON.stringify({ before: beforeViewInput.rev, after: afterViewInput.rev }));
  await evaluate('window.FSApp.setView({ playbackRate: 1 })');
  await evaluate('window.FSApp.setInput({ steerDeg: 0 })');

  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate("document.getElementById('btnExcKerb').click()");
  await evaluate('window.FSApp.advanceSimulation(1.8)');
  await sleep(200);
  const oscA = await evaluateJson('({ state: window.FSApp.getOscilloscopeState(), cplv: document.getElementById("sumCplv").textContent })');
  check('kerb strike records oscilloscope trace and CPLV summary',
    oscA.state && oscA.state.samplesCount >= 100 && oscA.cplv && oscA.cplv !== '—',
    oscA.state.samplesCount + ' samples · CPLV ' + oscA.cplv);

  await evaluate("document.getElementById('btnPinA').click()");
  await sleep(120);
  const pinnedA = await evaluateJson('({ state: window.FSApp.getOscilloscopeState(), tagHidden: document.getElementById("oscBaselineTag").hidden })');
  check('Pin A freezes baseline trace and displays A badge',
    pinnedA.state && pinnedA.state.hasBaselineA === true && pinnedA.tagHidden === false,
    JSON.stringify(pinnedA.state && pinnedA.state.baselineA && pinnedA.state.baselineA.cplvN));

  await evaluate('window.FSApp.setSetup({ dampingF: 0.90, dampingR: 0.90 })');
  await evaluate('window.FSApp.resetDynamics({ settle: 0.5 })');
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate("document.getElementById('btnExcKerb').click()");
  await evaluate('window.FSApp.advanceSimulation(1.8)');
  await sleep(200);
  const oscB = await evaluateJson('({ cplv: document.getElementById("sumCplv").textContent, delta: document.getElementById("sumCplvDelta").textContent })');
  check('Compare B computes live delta against pinned baseline A',
    oscB.cplv !== '—' && oscB.delta.indexOf('Δ') >= 0,
    oscB.cplv + ' (' + oscB.delta + ')');

  await evaluate("document.querySelector('[data-osc-channel=\"loads\"]').click()");
  const oscCh = await evaluateJson('({ ch: window.FSApp.getOscilloscopeState().channel, pressed: document.querySelector("[data-osc-channel=\\"loads\\"]").getAttribute("aria-pressed") })');
  check('oscilloscope channel switch updates state and aria-pressed', oscCh.ch === 'loads' && oscCh.pressed === 'true', JSON.stringify(oscCh));
  await evaluate("document.querySelector('[data-osc-channel=\"attitude\"]').click()");
  await evaluate("document.getElementById('btnClearA').click()");

  await evaluate('window.FSApp.setSetup({ wheelRateF: 70, wheelRateR: 70, bumpStopGapF: 15, bumpStopGapR: 15, dampingF: 0.15, dampingR: 0.15 })');
  await evaluate('window.FSApp.resetDynamics({ settle: 0.5 }); window.FSApp.impulse("heave", 2.0); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.12);');
  await sleep(120);
  const alertExpand = await evaluateJson('({ bottomed: window.FSApp.getSnapshot().bottomed, collapsed: document.getElementById("healthDrawer").classList.contains("is-collapsed") })');
  check('bottoming/limit breach auto-expands diagnostics drawer',
    alertExpand.bottomed === true && alertExpand.collapsed === false,
    JSON.stringify(alertExpand));

  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.resetDynamics({ settle: 1 })');

  setGroup('p2-tire-maneuver');
  await evaluate("document.getElementById('btnVenuePG').click()");
  await sleep(150);
  const pgState = await evaluateJson('({ venue: window.FSApp.getSnapshot().venue, camMode: window.FSApp.getSnapshot().camera.mode })');
  check('proving ground toggle switches venue and enables follow camera',
    pgState.venue === 'provingGround' && pgState.camMode === 'followOrbit',
    JSON.stringify(pgState));

  await evaluate('window.FSApp.setCameraMode("chase")');
  const chaseState = await evaluateJson('window.FSApp.getSnapshot().camera.mode');
  check('camera mode switches to chase', chaseState === 'chase', chaseState);

  await evaluate('window.FSApp.setSetup({ brakeBias: 66 })');
  await evaluate("document.getElementById('btnManBrake').click()");
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate('window.FSApp.advanceSimulation(1.0)');
  await sleep(150);
  const brakeProbe = await evaluateJson('({ snap: window.FSApp.getSnapshot(), probe: window.FSApp.getSceneProbe(), osc: window.FSApp.getOscilloscopeState(), lockText: document.getElementById("sumBottomMs").textContent })');
  const spinConsistent = brakeProbe.snap.wheelAngle[0] > 1 &&
    Math.abs(brakeProbe.probe.wheelSpinZ[0] + brakeProbe.snap.wheelAngle[0]) < 1e-4;
  check('wheel spin angle matches forward rolling direction (-Z rotation)',
    spinConsistent,
    `angle=${brakeProbe.snap.wheelAngle[0].toFixed(2)} · spinZ=${brakeProbe.probe.wheelSpinZ[0].toFixed(2)}`);
  check('heavy brake activates wheelSpeed channel and reports front lockup',
    brakeProbe.osc && brakeProbe.osc.channel === 'wheelSpeed' &&
      brakeProbe.osc.summary && brakeProbe.osc.summary.firstLockup &&
      (brakeProbe.osc.summary.firstLockup.wheel === 'FL' || brakeProbe.osc.summary.firstLockup.wheel === 'FR') &&
      brakeProbe.lockText.indexOf('FL') >= 0,
    brakeProbe.lockText);

  await evaluate("document.getElementById('btnManSteer').click()");
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate('window.FSApp.advanceSimulation(1.5)');
  await sleep(150);
  const steerProbe = await evaluateJson('({ snap: window.FSApp.getSnapshot(), pkg: window.FSApp.getSuspensionPackaging(), fc: (function(){ var c = document.getElementById("frictionCanvas"); return c ? { w: c.width, h: c.height } : null; })() })');
  check('step steer updates lateral G, friction circles canvas and preserves 0 packaging leaks',
    Math.abs(steerProbe.snap.accelG.lat) > 0.5 &&
      steerProbe.fc && steerProbe.fc.w > 100 && steerProbe.fc.h > 100 &&
      steerProbe.pkg && steerProbe.pkg.outside === 0,
    `ay=${steerProbe.snap.accelG.lat.toFixed(2)}G · outside=${steerProbe.pkg && steerProbe.pkg.outside}`);

  await evaluate('window.FSApp.setInput({ throttle: 0.5, brake: 0.2 })');
  const pedalClean = await evaluateJson('({ storedSetup: localStorage.getItem("fs01.rig.setup.v2") || "" })');
  check('throttle and brake inputs never pollute setup storage',
    pedalClean.storedSetup.indexOf('throttle') < 0 && pedalClean.storedSetup.indexOf('brake"') < 0,
    'clean');

  setGroup('aero-p3');
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate('window.FSApp.setSetup({ aeroLevel: 80, aeroBalance: 40 })');
  const cop40 = await evaluateJson('({ rulerText: document.getElementById("rulerAeroVal").textContent, rulerDim: document.getElementById("rulerAeroRow").classList.contains("is-dim"), probe: window.FSApp.getSceneProbe() })');
  await evaluate('window.FSApp.setSetup({ aeroLevel: 80, aeroBalance: 50 })');
  const cop50 = await evaluateJson('({ rulerText: document.getElementById("rulerAeroVal").textContent, probe: window.FSApp.getSceneProbe() })');
  check('third balance ruler (Aero Balance) is active and updates with aeroBalance',
    !cop40.rulerDim && cop40.rulerText === '40.0%' && cop50.rulerText === '50.0%',
    `${cop40.rulerText} -> ${cop50.rulerText}`);
  check('3D CoP vector shifts longitudinally forward as aeroBalance moves from 40% to 50%',
    cop50.probe.aeroCopPos[0] > cop40.probe.aeroCopPos[0] + 0.30,
    `xCoP ${cop40.probe.aeroCopPos[0].toFixed(3)} -> ${cop50.probe.aeroCopPos[0].toFixed(3)} m`);

  // Paused real-time trim preview: 0 -> 300 km/h compresses heave & lights up downforce arrow while paused.
  const paused0 = await evaluateJson('({ running: window.FSApp.getSnapshot().sim.running, heaveMm: window.FSApp.getSnapshot().heaveMm, arrowLen: window.FSApp.getSceneProbe().aeroArrowLen })');
  await evaluate('window.FSApp.setCondition({ venue: "provingGround", regime: "cruise", speedKph: 300 })');
  const paused300 = await evaluateJson('({ running: window.FSApp.getSnapshot().sim.running, heaveMm: window.FSApp.getSnapshot().heaveMm, df: window.FSApp.getSnapshot().aero.downforceN, arrowLen: window.FSApp.getSceneProbe().aeroArrowLen, trimText: document.getElementById("trimStatusLine").textContent })');
  check('paused speed change previews aero compression & 3D downforce arrow without unpausing',
    paused0.running === false && paused300.running === false &&
      paused300.heaveMm < paused0.heaveMm - 10 &&
      paused300.df > 10000 && paused300.arrowLen > 0.3 &&
      paused300.trimText.indexOf('300 km/h') >= 0,
    `heave ${paused0.heaveMm.toFixed(1)} -> ${paused300.heaveMm.toFixed(1)} mm · D=${paused300.df.toFixed(0)} N · arrow=${paused300.arrowLen.toFixed(2)} m`);

  // High-speed 300->80 heavy braking: late-braking front lockup as downforce decays.
  await evaluate('window.FSApp.setSetup({ aeroLevel: 80, aeroBalance: 44, brakeBias: 58 })');
  await evaluate("document.getElementById('btnManAeroBrake').click()");
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate('window.FSApp.advanceSimulation(2.6)');
  const aeroBrakeProbe = await evaluateJson('({ osc: window.FSApp.getOscilloscopeState(), snap: window.FSApp.getSnapshot(), labels: [0, 1, 2, 3].map(function (i) { return document.getElementById("sumLabel" + i).textContent; }), lockText: document.getElementById("sumBottomMs").textContent })');
  check('300->80 aero heavy braking reproduces late-braking front lockup below 220 km/h',
    aeroBrakeProbe.osc && aeroBrakeProbe.osc.summary && aeroBrakeProbe.osc.summary.firstLockup &&
      aeroBrakeProbe.osc.summary.firstLockup.speedKph < 220 &&
      (aeroBrakeProbe.osc.summary.firstLockup.wheel === 'FL' || aeroBrakeProbe.osc.summary.firstLockup.wheel === 'FR'),
    JSON.stringify(aeroBrakeProbe.osc && aeroBrakeProbe.osc.summary && aeroBrakeProbe.osc.summary.firstLockup));
  check('P3 heavy brake renders the braking scorecard in the DOM',
    aeroBrakeProbe.labels[0] === '制动距离' && aeroBrakeProbe.labels[1] === '峰值减速度' &&
      aeroBrakeProbe.labels[2] === '首次抱死' && /F[LR]/.test(aeroBrakeProbe.lockText),
    aeroBrakeProbe.labels.join(' / ') + ' · ' + aeroBrakeProbe.lockText);

  // Restore defaults, then use the button directly: its preset must supply the low ride height.
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate("document.getElementById('btnManAeroKerb').click()");
  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate('window.FSApp.advanceSimulation(0.8)');
  const aeroKerbProbe = await evaluateJson('({ osc: window.FSApp.getOscilloscopeState(), minGapText: document.getElementById("sumMinGap").textContent, setup: window.FSApp.getState(), toast: document.getElementById("toast").textContent })');
  const kerbSetupApplied = aeroKerbProbe.setup.rideHeightF === 24 && aeroKerbProbe.setup.rideHeightR === 38 &&
    aeroKerbProbe.setup.bumpStopGapF === 30 && aeroKerbProbe.setup.bumpStopGapR === 35 &&
    aeroKerbProbe.setup.aeroLevel === 80 && aeroKerbProbe.setup.aeroBalance === 46;
  check('default 290 km/h kerb button applies its setup and triggers bottoming',
    kerbSetupApplied && aeroKerbProbe.toast.indexOf('24/38 mm') >= 0 &&
      aeroKerbProbe.osc && aeroKerbProbe.osc.summary && aeroKerbProbe.osc.summary.bottomMs > 0,
    `setup=${kerbSetupApplied} · bottomMs=${aeroKerbProbe.osc && aeroKerbProbe.osc.summary && aeroKerbProbe.osc.summary.bottomMs} · ${aeroKerbProbe.minGapText}`);

  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.resetDynamics({ settle: 1 })');

  setGroup('v08-visual-ui');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  // 1. Left 3-tab segmented architecture + ARIA tablist semantics.
  await evaluate("document.getElementById('tabBtnSetup').click()");
  const tabSetupState = await evaluateJson("({ tablist: Boolean(document.querySelector('[role=\"tablist\"]')), runHidden: document.getElementById('tabRun').hidden, setupHidden: document.getElementById('tabSetup').hidden, selected: document.getElementById('tabBtnSetup').getAttribute('aria-selected') })");
  await evaluate("document.getElementById('tabBtnSpec').click()");
  const tabSpecState = await evaluateJson("({ specHidden: document.getElementById('tabSpec').hidden, setupHidden: document.getElementById('tabSetup').hidden, selected: document.getElementById('tabBtnSpec').getAttribute('aria-selected') })");
  await evaluate("document.getElementById('tabBtnRun').click()");
  check('left sidebar 3-tab switch exposes ARIA tablist and toggles panels',
    tabSetupState.tablist && tabSetupState.runHidden && !tabSetupState.setupHidden && tabSetupState.selected === 'true' &&
      !tabSpecState.specHidden && tabSpecState.setupHidden && tabSpecState.selected === 'true',
    JSON.stringify({ tabSetupState, tabSpecState }));

  // 2. Non-destructive preset override banner & 1-click restore.
  await evaluate('window.FSApp.setSetup({ rideHeightF: 33 })');
  await evaluate("document.getElementById('btnManAeroKerb').click()");
  await evaluate('window.FSApp.setSimRunning(false)');
  const overrideBefore = await evaluateJson("({ hidden: document.getElementById('presetOverrideBanner').hidden, rhF: window.FSApp.getState().rideHeightF })");
  await evaluate("document.getElementById('btnRestoreUserSetup').click()");
  const overrideAfter = await evaluateJson("({ hidden: document.getElementById('presetOverrideBanner').hidden, rhF: window.FSApp.getState().rideHeightF })");
  check('preset override banner lets user restore original setup non-destructively',
    !overrideBefore.hidden && overrideBefore.rhF === 24 && overrideAfter.hidden && overrideAfter.rhF === 33,
    JSON.stringify({ overrideBefore, overrideAfter }));

  // 3. Bottom wide oscilloscope dock collapse/expand & 4-wheel complete cursor readout.
  await evaluate("window.FSApp.runExcitation('kerbStrike')");
  await evaluate('window.FSApp.advanceSimulation(0.35)');
  await evaluate('window.FSApp.setOscChannel("loads")');
  await evaluate("(function () { var c = document.getElementById('oscCanvas'); c.focus(); c.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })); })()");
  const oscReadout4W = await evaluate("document.getElementById('oscHoverReadout').textContent");
  check('oscilloscope cursor readout displays all four corners (FL/FR/RL/RR) without truncation',
    ['FL', 'FR', 'RL', 'RR'].every((code) => oscReadout4W.indexOf(code) >= 0),
    oscReadout4W);

  await evaluate("document.getElementById('btnOscDockToggle').click()");
  const dockCollapsed = await evaluateJson("({ collapsed: document.getElementById('oscDock').classList.contains('is-collapsed'), expanded: document.getElementById('btnOscDockToggle').getAttribute('aria-expanded') })");
  await evaluate("document.getElementById('btnOscDockToggle').click()");
  const dockRestored = await evaluateJson("({ collapsed: document.getElementById('oscDock').classList.contains('is-collapsed'), expanded: document.getElementById('btnOscDockToggle').getAttribute('aria-expanded') })");
  check('bottom oscilloscope dock toggles collapsed and expanded cleanly',
    dockCollapsed.collapsed && dockCollapsed.expanded === 'false' && !dockRestored.collapsed && dockRestored.expanded === 'true',
    JSON.stringify({ dockCollapsed, dockRestored }));

  // 4. 981-1180px narrow desktop exclusive side-panel guard.
  await send('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false });
  await sleep(120);
  await evaluate("if (!document.getElementById('panelControls').classList.contains('is-open')) document.getElementById('btnToggleControls').click()");
  await evaluate("if (!document.getElementById('panelTelemetry').classList.contains('is-open')) document.getElementById('btnToggleTelemetry').click()");
  const narrowGuard = await evaluateJson("({ leftOpen: document.getElementById('panelControls').classList.contains('is-open'), rightOpen: document.getElementById('panelTelemetry').classList.contains('is-open') })");
  check('981-1180px narrow desktop enforces exclusive side panels',
    !narrowGuard.leftOpen && narrowGuard.rightOpen,
    JSON.stringify(narrowGuard));
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
  await sleep(120);

  // 5. Zen viewport mode toggle + CJK functional typography floor (>= 10px).
  await evaluate("document.getElementById('btnToggleZen').click()");
  const zenOn = await evaluateJson("({ pressed: document.getElementById('btnToggleZen').getAttribute('aria-pressed'), dockHidden: document.getElementById('oscDock').classList.contains('is-zen-hidden'), leftOpen: document.getElementById('panelControls').classList.contains('is-open'), rightOpen: document.getElementById('panelTelemetry').classList.contains('is-open') })");
  await evaluate("document.getElementById('btnToggleZen').click()");
  const zenOff = await evaluateJson("({ pressed: document.getElementById('btnToggleZen').getAttribute('aria-pressed'), dockHidden: document.getElementById('oscDock').classList.contains('is-zen-hidden') })");
  check('Zen mode hides and restores floating panels and oscilloscope dock',
    zenOn.pressed === 'true' && zenOn.dockHidden && !zenOn.leftOpen && !zenOn.rightOpen &&
      zenOff.pressed === 'false' && !zenOff.dockHidden,
    JSON.stringify({ zenOn, zenOff }));

  const minCjkFontPx = await evaluateJson("(function () { var sels = ['.panel-tab', '.osc-tab', '.control-head label', '.corner-code', '.chip']; return sels.map(function (sel) { var el = document.querySelector(sel); return { sel: sel, px: el ? parseFloat(getComputedStyle(el).fontSize) : 0 }; }); })()");
  check('CJK functional UI labels meet >= 10px floor',
    minCjkFontPx.every((r) => r.px >= 10),
    JSON.stringify(minCjkFontPx));

  setGroup('p0-p1-regressions');
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.setSimRunning(false)');
  await ensurePanelOpen(client, 'panelControls');
  await evaluate("document.getElementById('tabBtnRun').click()");

  // P0-1: Real DOM input events on #steer, #friction, and clicking lowGrip preset must update physics state (not revert via aliases).
  const aliasRes = await evaluateJson(`(function () {
    var steer = document.getElementById('steer');
    steer.value = '10';
    steer.dispatchEvent(new Event('input', { bubbles: true }));
    var afterSteer = { state: window.FSApp.getState(), out: document.getElementById('steerOut').textContent };

    var fric = document.getElementById('friction');
    fric.value = '0.55';
    fric.dispatchEvent(new Event('input', { bubbles: true }));
    var afterFric = { state: window.FSApp.getState(), out: document.getElementById('frictionOut').textContent };

    document.querySelector('[data-road-preset="lowGrip"]').click();
    var afterLowGrip = { state: window.FSApp.getState(), out: document.getElementById('frictionOut').textContent };
    return { afterSteer: afterSteer, afterFric: afterFric, afterLowGrip: afterLowGrip };
  })()`);
  check('P0-1 #steer slider DOM input updates both steer and steerDeg without reverting',
    Math.abs(aliasRes.afterSteer.state.steer - 10) < 1e-6 &&
      Math.abs(aliasRes.afterSteer.state.steerDeg - 10) < 1e-6 &&
      aliasRes.afterSteer.out.indexOf('10.0') >= 0,
    JSON.stringify({ steer: aliasRes.afterSteer.state.steer, steerDeg: aliasRes.afterSteer.state.steerDeg, out: aliasRes.afterSteer.out }));
  check('P0-1 #friction slider DOM input updates both friction and surfaceGrip without reverting',
    Math.abs(aliasRes.afterFric.state.friction - 0.55) < 1e-6 &&
      Math.abs(aliasRes.afterFric.state.surfaceGrip - 0.55) < 1e-6 &&
      aliasRes.afterFric.out === '0.55',
    JSON.stringify({ friction: aliasRes.afterFric.state.friction, surfaceGrip: aliasRes.afterFric.state.surfaceGrip, out: aliasRes.afterFric.out }));
  check('P0-1 lowGrip road preset applies mu=0.20 in physics state and UI output',
    Math.abs(aliasRes.afterLowGrip.state.friction - 0.2) < 1e-6 &&
      Math.abs(aliasRes.afterLowGrip.state.surfaceGrip - 0.2) < 1e-6 &&
      Math.abs(aliasRes.afterLowGrip.state.slope - 10) < 1e-6 &&
      aliasRes.afterLowGrip.out === '0.20',
    JSON.stringify({ friction: aliasRes.afterLowGrip.state.friction, surfaceGrip: aliasRes.afterLowGrip.state.surfaceGrip, out: aliasRes.afterLowGrip.out }));

  const restoredLevel = await evaluateJson(`(function () {
    document.querySelector('[data-road-preset="level"]').click();
    return { state: window.FSApp.getState(), out: document.getElementById('frictionOut').textContent };
  })()`);
  check('leaving lowGrip via level road preset restores default mu=1.40',
    Math.abs(restoredLevel.state.friction - 1.4) < 1e-6 &&
      Math.abs(restoredLevel.state.surfaceGrip - 1.4) < 1e-6 &&
      restoredLevel.out === '1.40',
    JSON.stringify({ friction: restoredLevel.state.friction, out: restoredLevel.out }));

  // P1-8: ~1185px osc dock bar unclipped, short viewport (1280x600) has entry button & non-overlapping bottom bar.
  await send('Emulation.setDeviceMetricsOverride', { width: 1185, height: 820, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1185, 820);
  const dock1185 = await evaluateJson("(function () { var d = document.getElementById('oscDock').getBoundingClientRect(); var t = document.getElementById('btnOscDockToggle').getBoundingClientRect(); return { dockRight: d.right, toggleRight: t.right, toggleW: t.width }; })()");
  check('P1-8 1185px oscilloscope dock toggle button is not clipped',
    dock1185.toggleW > 20 && dock1185.toggleRight <= dock1185.dockRight + 1,
    JSON.stringify(dock1185));

  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 600, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1280, 600);
  const shortDock = await evaluateJson(`(function () {
    var btn = document.getElementById('btnToggleOscDock');
    var btnVisible = getComputedStyle(btn).display !== 'none';
    if (document.getElementById('oscDock').classList.contains('is-compact-hidden') || document.getElementById('oscDock').classList.contains('is-collapsed')) {
      btn.click();
    }
    var dr = document.getElementById('oscDock').getBoundingClientRect();
    var br = document.querySelector('.bottom-bar').getBoundingClientRect();
    var noOverlap = br.bottom <= dr.top + 1;
    btn.click();
    return { btnVisible: btnVisible, dockTop: dr.top, barBottom: br.bottom, noOverlap: noOverlap };
  })()`);
  check('P1-8 short viewport exposes topbar oscilloscope entry and keeps bottom bar above dock',
    shortDock.btnVisible && shortDock.noOverlap,
    JSON.stringify(shortDock));
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1280, 820);

  // P1-11: View/condition operations during aeroHighSpeedKerb temporary preset do not pollute persisted setup storage; maneuver button highlights is-running.
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.setSetup({ rideHeightF: 33 }); window.FSApp.setSimRunning(false)');
  await evaluate("document.getElementById('btnManAeroKerb').click(); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.05)");
  const p11State = await evaluateJson(`(function () {
    var runningClass = document.getElementById('btnManAeroKerb').classList.contains('is-running');
    document.getElementById('btnXray').click();
    document.querySelector('[data-units="kg"]').click();
    var stored = JSON.parse(localStorage.getItem('fs01.rig.setup.v2') || '{}');
    document.getElementById('btnXray').click();
    document.querySelector('[data-units="N"]').click();
    return { runningClass: runningClass, storedRhF: stored.setup && stored.setup.rideHeightF };
  })()`);
  check('P1-11 maneuver button exposes is-running and view toggles keep persisted user setup intact',
    p11State.runningClass === true && p11State.storedRhF === 33,
    JSON.stringify(p11State));

  // P1-10: Dynamic self-tests pass all 16 checks even when opened during high-speed cruise regime.
  await evaluate("window.FSApp.setCondition({ venue: 'provingGround', regime: 'cruise', speedKph: 240, slope: 0, bank: 0 }); window.FSApp.setSetup({ mass: 802 }); window.FSApp.openModel()");
  await waitFor(client, "document.querySelectorAll('#selfTestList li').length >= 30", 8000);
  const cruiseTests = await evaluateJson(`(function () {
    var items = [].slice.call(document.querySelectorAll('#selfTestList li'));
    var failed = items.filter(function (li) { return li.classList.contains('is-fail'); }).map(function (li) { return li.textContent; });
    return { total: items.length, failed: failed };
  })()`);
  await evaluate('window.FSApp.closeModel()');
  check('P1-10 dynamic self-tests pass all 30 checks during 240 km/h cruise',
    cruiseTests.total === 30 && cruiseTests.failed.length === 0,
    JSON.stringify(cruiseTests));

  // Wave 3 regressions: inline edit (empty cancel / Enter commit / Escape keeps compact panel open), dblclick reset,
  // 3-tab Arrow/Home/End, Zen Z shortcut, #mass max=1110, empty-buffer Pin A toast.
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.setSimRunning(false)');
  await ensurePanelOpen(client, 'panelControls');
  await evaluate("document.getElementById('tabBtnSetup').click()");
  const massMaxAttr = await evaluate("Number(document.getElementById('mass').max)");
  check('P2-17 #mass range slider max aligns with NUM_LIMITS.mass (1110)', massMaxAttr === 1110, String(massMaxAttr));

  const inlineEditRes = await evaluateJson(`(function () {
    var out = document.getElementById('wheelRateFOut');
    var before = window.FSApp.getState().wheelRateF;
    out.click();
    var ed = out.querySelector('input');
    ed.value = '';
    ed.dispatchEvent(new Event('blur'));
    var afterEmpty = window.FSApp.getState().wheelRateF;

    out.click();
    ed = out.querySelector('input');
    ed.value = '210';
    ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    var afterEnter = window.FSApp.getState().wheelRateF;

    var slider = document.getElementById('wheelRateF');
    slider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    var afterDbl = window.FSApp.getState().wheelRateF;
    return { before: before, afterEmpty: afterEmpty, afterEnter: afterEnter, afterDbl: afterDbl };
  })()`);
  check('P2-15 inline edit cancels on empty blur, commits on Enter, and dblclick resets to default',
    inlineEditRes.afterEmpty === inlineEditRes.before &&
      inlineEditRes.afterEnter === 210 &&
      inlineEditRes.afterDbl === 140,
    JSON.stringify(inlineEditRes));

  await send('Emulation.setDeviceMetricsOverride', { width: 844, height: 640, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 844, 640);
  await openPanelStable(client, 'panelControls');
  await evaluate("document.getElementById('tabBtnSetup').click()");
  const escCompact = await evaluateJson(`(function () {
    var out = document.getElementById('wheelRateFOut');
    out.click();
    var ed = out.querySelector('input');
    ed.value = '250';
    ed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return {
      panelOpen: document.getElementById('panelControls').classList.contains('is-open'),
      val: window.FSApp.getState().wheelRateF
    };
  })()`);
  check('P2-15 Escape inside inline numeric editor cancels edit without closing compact panel',
    escCompact.panelOpen === true && escCompact.val === 140,
    JSON.stringify(escCompact));
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1280, 820);

  await ensurePanelOpen(client, 'panelControls');
  const tabKeyNav = await evaluateJson(`(function () {
    var run = document.getElementById('tabBtnRun');
    var setup = document.getElementById('tabBtnSetup');
    var spec = document.getElementById('tabBtnSpec');
    run.click();
    run.focus();
    run.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    var afterRight = document.activeElement === setup && setup.getAttribute('aria-selected') === 'true';
    setup.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    var afterEnd = document.activeElement === spec && spec.getAttribute('aria-selected') === 'true';
    spec.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    var afterHome = document.activeElement === run && run.getAttribute('aria-selected') === 'true';
    return { afterRight: afterRight, afterEnd: afterEnd, afterHome: afterHome };
  })()`);
  check('P3 left 3-tab bar supports ArrowRight, End and Home keyboard navigation',
    tabKeyNav.afterRight && tabKeyNav.afterEnd && tabKeyNav.afterHome,
    JSON.stringify(tabKeyNav));

  await evaluate('document.activeElement.blur()');
  await press(client, 'z', 'KeyZ', 90);
  const zenKeyOn = await evaluate("document.getElementById('oscDock').classList.contains('is-zen-hidden') && document.getElementById('btnToggleZen').getAttribute('aria-pressed') === 'true'");
  await press(client, 'z', 'KeyZ', 90);
  const zenKeyOff = await evaluate("!document.getElementById('oscDock').classList.contains('is-zen-hidden') && document.getElementById('btnToggleZen').getAttribute('aria-pressed') === 'false'");
  check('P3 Z keyboard shortcut toggles Zen mode on and off', zenKeyOn && zenKeyOff, JSON.stringify({ zenKeyOn, zenKeyOff }));

  const emptyPinA = await evaluateJson(`(function () {
    document.getElementById('btnClearOsc').click();
    document.getElementById('btnClearA').click();
    document.getElementById('btnPinA').click();
    return {
      hasA: window.FSApp.getOscilloscopeState().hasBaselineA,
      toast: document.getElementById('toast').textContent
    };
  })()`);
  check('P2-17 empty oscilloscope buffer reports no-data toast instead of false Pin A success',
    emptyPinA.hasA === false && emptyPinA.toast.indexOf('暂无采样') >= 0,
    JSON.stringify(emptyPinA));

  // Issue #3: One-shot excitation & maneuver looping UI
  await evaluate("document.getElementById('tabBtnRun').click()");
  await evaluate("document.getElementById('excitationLoop').click()");
  const loopEnabledInfo = await evaluateJson(`({
    checked: document.getElementById('excitationLoop').checked,
    stateLoop: window.FSApp.getState().excitationLoop,
    status: document.getElementById('excitationLoopStatus').textContent,
    storedSetup: localStorage.getItem('fs01.rig.setup.v2') || '',
    storedCond: localStorage.getItem('fs01.rig.condition.v2') || ''
  })`);
  check('excitationLoop toggle updates UI and never pollutes persisted storage',
    loopEnabledInfo.checked && loopEnabledInfo.stateLoop === true &&
      loopEnabledInfo.storedSetup.indexOf('excitationLoop') < 0 &&
      loopEnabledInfo.storedCond.indexOf('excitationLoop') < 0,
    JSON.stringify({ status: loopEnabledInfo.status }));

  await evaluate("document.getElementById('btnExcKerb').click(); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(2.6);");
  const kerbLoopInfo = await evaluateJson(`({
    exc: window.FSApp.getSnapshot().excitation,
    status: document.getElementById('excitationLoopStatus').textContent,
    stopHidden: document.getElementById('btnStopLoop').hidden,
    btnRunning: document.getElementById('btnExcKerb').classList.contains('is-running')
  })`);
  check('7-post kerbStrike loops continuously in UI and shows cycle 2 with stop control',
    Boolean(kerbLoopInfo.exc && kerbLoopInfo.exc.loop && kerbLoopInfo.exc.cycleCount >= 2) &&
      kerbLoopInfo.status.indexOf('连续循环') >= 0 && kerbLoopInfo.status.indexOf('2') >= 0 &&
      kerbLoopInfo.stopHidden === false && kerbLoopInfo.btnRunning === true,
    JSON.stringify(kerbLoopInfo));

  await evaluate("document.getElementById('btnExcKerb').click()");
  const kerbStopped = await evaluateJson('({ exc: window.FSApp.getSnapshot().excitation, stopHidden: document.getElementById("btnStopLoop").hidden })');
  check('clicking active looping excitation button again stops the loop cleanly',
    kerbStopped.exc === null && kerbStopped.stopHidden === true,
    JSON.stringify(kerbStopped));

  await evaluate("window.FSApp.setCameraPreset('side', true); document.getElementById('btnManAeroBrake').click(); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(4.0);");
  const brakeLoopInfo = await evaluateJson(`({
    exc: window.FSApp.getSnapshot().excitation,
    cam: window.FSApp.getSnapshot().camera,
    status: document.getElementById('excitationLoopStatus').textContent,
    stopHidden: document.getElementById('btnStopLoop').hidden
  })`);
  check('transient aeroHeavyBrake loops via reset-replay while preserving orthographic side camera',
    Boolean(brakeLoopInfo.exc && brakeLoopInfo.exc.loop && brakeLoopInfo.exc.cycleCount >= 2) &&
      brakeLoopInfo.cam.preset === 'side' && brakeLoopInfo.cam.projection === 'orthographic' &&
      brakeLoopInfo.status.indexOf('复位重播') >= 0 && brakeLoopInfo.stopHidden === false,
    JSON.stringify({ cycle: brakeLoopInfo.exc && brakeLoopInfo.exc.cycleCount, cam: brakeLoopInfo.cam.preset, status: brakeLoopInfo.status }));

  await evaluate("document.getElementById('btnStopLoop').click(); document.getElementById('excitationLoop').click();");

  // Stationary slip warning fix, mechanism label toggle (L), tire rendering toggle (T), and toolbar layout checks.
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate("document.getElementById('btnManSteer').click(); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.2);");
  await evaluate("document.querySelector('[data-regime=\"static\"]').click()");
  const afterStaticClick = await evaluateJson("({ state: window.FSApp.getState(), snap: window.FSApp.getSnapshot(), warningHidden: document.getElementById('solverWarning').hidden })");
  check('switching from stepSteer back to static clears speedHold and keeps slip warning hidden',
    afterStaticClick.state.speedHold === false && afterStaticClick.snap.sim.sliding === false && afterStaticClick.warningHidden === true,
    JSON.stringify({ speedHold: afterStaticClick.state.speedHold, sliding: afterStaticClick.snap.sim.sliding, warningHidden: afterStaticClick.warningHidden }));

  await evaluate("window.FSApp.setCondition({ venue: 'provingGround', regime: 'static', speedKph: 0, speedHold: true }); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.5);");
  const heldStatic = await evaluateJson("({ snap: window.FSApp.getSnapshot(), warningHidden: document.getElementById('solverWarning').hidden })");
  check('stationary provingGround with speedHold=true and speedKph=0 stays parked without slip warning',
    heldStatic.snap.sim.sliding === false && heldStatic.warningHidden === true,
    JSON.stringify({ mode: heldStatic.snap.sim.mode, sliding: heldStatic.snap.sim.sliding, warningHidden: heldStatic.warningHidden }));

  await evaluate("document.getElementById('btnXray').click()");
  await waitFor(client, "document.querySelectorAll('.part-label:not(.is-hidden)').length === 5", 2000);
  const labelsVisibleBefore = await evaluate("document.querySelectorAll('.part-label:not(.is-hidden)').length");
  await evaluate("document.getElementById('btnPartLabels').click()");
  const labelsHiddenState = await evaluateJson("({ count: document.querySelectorAll('.part-label:not(.is-hidden)').length, showParts: window.FSApp.getState().showParts, checked: document.getElementById('showParts').checked, pressed: document.getElementById('btnPartLabels').getAttribute('aria-pressed') })");
  await evaluate('document.activeElement && document.activeElement.blur()');
  await press(client, 'l', 'KeyL', 76);
  const labelsRestoredCount = await evaluate("document.querySelectorAll('.part-label:not(.is-hidden)').length");
  check('mechanism label button and L shortcut hide and restore .part-label tags',
    labelsVisibleBefore === 5 && labelsHiddenState.count === 0 && labelsHiddenState.showParts === false &&
      labelsHiddenState.checked === false && labelsHiddenState.pressed === 'false' && labelsRestoredCount === 5,
    JSON.stringify({ labelsVisibleBefore, labelsHiddenState, labelsRestoredCount }));
  await evaluate("document.getElementById('btnXray').click()");

  await evaluate('window.FSApp.setSimRunning(false)');
  await evaluate("document.getElementById('btnTires').click()");
  const tiresHiddenState = await evaluateJson("({ showTires: window.FSApp.getState().showTires, checked: document.getElementById('showTires').checked, pressed: document.getElementById('btnTires').getAttribute('aria-pressed'), probe: window.FSApp.getSceneProbe(), stored: JSON.parse(localStorage.getItem('fs01.rig.view.v2') || '{}') })");
  await evaluate('document.activeElement && document.activeElement.blur()');
  await press(client, 't', 'KeyT', 84);
  const tiresRestoredProbe = await evaluateJson("({ showTires: window.FSApp.getState().showTires, probe: window.FSApp.getSceneProbe() })");
  check('tire toggle button and T shortcut hide and restore outer tires while preserving linkage closure',
    tiresHiddenState.showTires === false && tiresHiddenState.checked === false && tiresHiddenState.pressed === 'false' &&
      Array.isArray(tiresHiddenState.probe.tiresVisible) && tiresHiddenState.probe.tiresVisible.length === 4 &&
      tiresHiddenState.probe.tiresVisible.every(function (v) { return v === false; }) &&
      tiresHiddenState.probe.stretch.susp < 0.001 && tiresHiddenState.stored.showTires === false &&
      tiresRestoredProbe.showTires === true && tiresRestoredProbe.probe.tiresVisible.every(function (v) { return v === true; }),
    JSON.stringify({ hidden: tiresHiddenState.probe.tiresVisible, restored: tiresRestoredProbe.probe.tiresVisible }));

  for (const [vw, vh] of [[1280, 820], [1185, 820]]) {
    await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
    await waitForViewport(client, vw, vh);
    const barLayout = await evaluateJson("(function () { var bar = document.querySelector('.bottom-bar').getBoundingClientRect(); var dock = document.getElementById('oscDock').getBoundingClientRect(); return { left: bar.left, right: bar.right, width: bar.width, bottom: bar.bottom, dockTop: dock.top, vw: innerWidth }; })()");
    check('bottom toolbar fits cleanly without clipping or overlapping oscDock at ' + vw + 'x' + vh,
      barLayout.left >= 0 && barLayout.right <= barLayout.vw + 1 && barLayout.bottom <= barLayout.dockTop + 1,
      JSON.stringify(barLayout));
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1280, 820);

  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.resetDynamics({ settle: 1 })');

  setGroup('replay-transport');
  await ensurePanelOpen(client, 'panelControls');
  await ensurePanelOpen(client, 'panelTelemetry');
  await evaluate("document.getElementById('tabBtnRun').click(); window.FSApp.setOscDockCollapsed(false);");
  await sleep(120);

  // (a) Expanded playback rates 0.05..2 & topbar sync + - / = hotkeys.
  const rateButtons = await evaluateJson("[].map.call(document.querySelectorAll('[data-playback-rate]'), function (b) { return Number(b.dataset.playbackRate); })");
  await evaluate("document.querySelector('[data-playback-rate=\"0.05\"]').click()");
  const slowRate = await evaluateJson("({ rate: window.FSApp.getState().playbackRate, topLabel: document.getElementById('btnTopSpeedCycle').textContent, downDisabled: document.getElementById('btnTopSpeedDown').disabled })");
  await evaluate("document.querySelector('[data-playback-rate=\"2\"]').click()");
  const fastRate = await evaluateJson("({ rate: window.FSApp.getState().playbackRate, topLabel: document.getElementById('btnTopSpeedCycle').textContent, upDisabled: document.getElementById('btnTopSpeedUp').disabled })");
  await evaluate('document.activeElement && document.activeElement.blur()');
  await press(client, '-', 'Minus', 189);
  const afterMinusKey = await evaluateJson('window.FSApp.getState().playbackRate');
  await press(client, '=', 'Equal', 187);
  const afterEqualKey = await evaluateJson('window.FSApp.getState().playbackRate');
  await evaluate('window.FSApp.setView({ playbackRate: 1 })');
  check('expanded playback rates (0.05x..2x) synchronize panel, topbar and -/= hotkeys',
    JSON.stringify(rateButtons) === JSON.stringify([0.05, 0.1, 0.25, 0.5, 1, 2]) &&
      slowRate.rate === 0.05 && slowRate.topLabel === '0.05×' && slowRate.downDisabled === true &&
      fastRate.rate === 2 && fastRate.topLabel === '2×' && fastRate.upDisabled === true &&
      afterMinusKey === 1 && afterEqualKey === 2,
    JSON.stringify({ rateButtons, slowRate, fastRate, afterMinusKey, afterEqualKey }));

  // (b) Pause + deterministic +10 ms single-step advances sim.time by exact 0.010 s and updates 3D torsion & telemetry.
  await evaluate("window.FSApp.resetDynamics({ settle: 0.5 }); window.FSApp.setSimRunning(false); window.FSApp.runExcitation('kerbStrike'); window.FSApp.advanceSimulation(0.20);");
  const beforeStep = await evaluateJson("({ t: window.FSApp.getSnapshot().sim.time, tb: window.FSApp.getSceneProbe().torsionBars.map(function (b) { return b.rockerDeltaDeg; }), elTbFL: document.getElementById('elTbFL').textContent })");
  await evaluate("document.getElementById('btnTopStepForward').click()");
  const afterStepBtn = await evaluateJson("({ t: window.FSApp.getSnapshot().sim.time, running: window.FSApp.getSnapshot().sim.running, tb: window.FSApp.getSceneProbe().torsionBars.map(function (b) { return b.rockerDeltaDeg; }), elTbFL: document.getElementById('elTbFL').textContent, elDampFL: document.getElementById('elDampFL').textContent, elArbFront: document.getElementById('elArbFront').textContent })");
  await evaluate('document.activeElement && document.activeElement.blur()');
  await press(client, '.', 'Period', 190);
  const afterStepKey = await evaluateJson('window.FSApp.getSnapshot().sim.time');
  const stepTwistMoved = afterStepBtn.tb.some((val, idx) => Math.abs(val - beforeStep.tb[idx]) > 1e-4);
  check('pause + +10 ms single-step advances sim.time by exact 0.010 s and updates 3D torsion twist',
    afterStepBtn.running === false &&
      Math.abs((afterStepBtn.t - beforeStep.t) - 0.01) < 1e-9 &&
      Math.abs((afterStepKey - afterStepBtn.t) - 0.01) < 1e-9 &&
      stepTwistMoved &&
      afterStepBtn.elTbFL.indexOf('N·m') >= 0 && afterStepBtn.elDampFL.indexOf('mm') >= 0 && afterStepBtn.elArbFront.indexOf('N·m') >= 0,
    `t ${beforeStep.t.toFixed(3)} -> ${afterStepBtn.t.toFixed(3)} -> ${afterStepKey.toFixed(3)} · elTbFL=${afterStepBtn.elTbFL}`);

  // (c) 100 Hz Instant-Replay scrubbing + bidirectional oscilloscope click + live state preservation.
  await evaluate("window.FSApp.advanceSimulation(0.60)");
  const liveBeforeScrub = await evaluateJson("({ snap: window.FSApp.getSnapshot(), replay: window.FSApp.getReplayState() })");
  // Click directly on oscilloscope canvas around 35% of plot width to enter freeze-frame replay.
  const oscClickPt = await evaluateJson("(function () { var r = document.getElementById('oscCanvas').getBoundingClientRect(); var plotW = Math.max(20, r.width - 38 - 8); return { x: r.left + 38 + plotW * 0.35, y: r.top + r.height * 0.5 }; })()");
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: oscClickPt.x, y: oscClickPt.y });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: oscClickPt.x, y: oscClickPt.y });
  await sleep(120);
  const oscFrozen = await evaluateJson("({ snap: window.FSApp.getSnapshot(), replay: window.FSApp.getReplayState(), badge: document.getElementById('replayModeBadge').textContent, liveBtnHidden: document.getElementById('btnReplayLive').hidden, topLiveHidden: document.getElementById('btnTopReplayLive').hidden, oscLiveHidden: document.getElementById('btnOscReplayLive').hidden, elasticTag: document.getElementById('elasticClockTag').textContent })");
  // Seek to an earlier historical frame via API, verify 3D pose & telemetry update, and view toggle keeps replay active.
  await evaluate("window.FSApp.seekReplay(22)");
  await evaluate("document.getElementById('btnXray').click()");
  const scrubbed22 = await evaluateJson("({ snap: window.FSApp.getSnapshot(), replay: window.FSApp.getReplayState(), probe: window.FSApp.getSceneProbe(), xray: window.FSApp.getState().xray, elasticTag: document.getElementById('elasticClockTag').textContent, elTbFL: document.getElementById('elTbFL').textContent })");
  await evaluate("document.getElementById('btnXray').click()");
  // Exit replay without resuming and confirm live solver state/time were never mutated!
  const restoredLive = await evaluateJson("window.FSApp.exitReplay({ resume: false })");
  const liveBodyDelta = Math.hypot(
    restoredLive.bodyPos.x - liveBeforeScrub.snap.bodyPos.x,
    restoredLive.bodyPos.y - liveBeforeScrub.snap.bodyPos.y,
    restoredLive.bodyPos.z - liveBeforeScrub.snap.bodyPos.z
  );
  check('oscilloscope click & seekReplay freeze 3D pose and elastic telemetry without mutating live solver state',
    oscFrozen.replay.active === true && oscFrozen.snap.sim.running === false &&
      oscFrozen.badge === '回放定格' && !oscFrozen.liveBtnHidden && !oscFrozen.topLiveHidden && !oscFrozen.oscLiveHidden &&
      scrubbed22.replay.active === true && scrubbed22.replay.index === 22 && scrubbed22.xray === true &&
      Math.abs(scrubbed22.snap.sim.time - scrubbed22.replay.time) < 1e-9 &&
      scrubbed22.elasticTag.indexOf('定格') >= 0 &&
      restoredLive.replay.active === false &&
      Math.abs(restoredLive.sim.time - liveBeforeScrub.snap.sim.time) < 1e-12 &&
      liveBodyDelta < 1e-12,
    JSON.stringify({ oscIdx: oscFrozen.replay.index, t22: scrubbed22.replay.time, liveT: restoredLive.sim.time, liveBodyDelta }));

  // (d) Resuming via Space exits replay cleanly and resumes live simulation with zero page errors.
  await evaluate("window.FSApp.seekReplay(15)");
  await evaluate('document.activeElement && document.activeElement.blur()');
  await press(client, ' ', 'Space', 32);
  await sleep(160);
  const afterResume = await evaluateJson("({ replay: window.FSApp.getReplayState(), snap: window.FSApp.getSnapshot(), badge: document.getElementById('replayModeBadge').textContent })");
  check('resuming from replay via Space exits freeze-frame and resumes live simulation cleanly',
    afterResume.replay.active === false && afterResume.snap.sim.running === true &&
      afterResume.snap.sim.finite === true && afterResume.badge === '实时' &&
      afterResume.snap.sim.time >= liveBeforeScrub.snap.sim.time,
    JSON.stringify({ active: afterResume.replay.active, running: afterResume.snap.sim.running, t: afterResume.snap.sim.time, badge: afterResume.badge }));

  // (e) Verifier regressions: scrubber --fill sync, custom rideHeight 3D vernier/twist coherence,
  // zero truncation on ARB cards & forces oscHoverReadout at 1440x900, and zero -0 formatting.
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1440, 900);
  await ensurePanelOpen(client, 'panelControls');
  await ensurePanelOpen(client, 'panelTelemetry');
  await evaluate("document.getElementById('tabBtnRun').click(); window.FSApp.setOscDockCollapsed(false); document.getElementById('btnManAeroKerb').click(); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.8); window.FSApp.setOscChannel('forces');");
  const liveFill = await evaluate("document.getElementById('replayScrubber').style.getPropertyValue('--fill')");
  await evaluate("window.FSApp.seekReplay(27)");
  const kerbVerify = await evaluateJson(`(function () {
    var sc = document.getElementById('replayScrubber');
    var fill = parseFloat(sc.style.getPropertyValue('--fill'));
    var expectedFill = (Number(sc.value) / Math.max(1, Number(sc.max))) * 100;
    var snap = window.FSApp.getSnapshot();
    var probe = window.FSApp.getSceneProbe();
    var maxTwistDelta = 0;
    for (var i = 0; i < 4; i += 1) {
      maxTwistDelta = Math.max(maxTwistDelta, Math.abs(probe.torsionBars[i].rockerDeltaDeg - snap.torsionTwistDeg[i]));
      maxTwistDelta = Math.max(maxTwistDelta, Math.abs(probe.torsionBars[i].vernierNeedleDeg - snap.torsionTwistDeg[i]));
    }
    var arbF = document.getElementById('elArbFront');
    var arbR = document.getElementById('elArbRear');
    var hover = document.getElementById('oscHoverReadout');
    var texts = [arbF.textContent, arbR.textContent, hover.textContent, document.getElementById('elTbFL').textContent, document.getElementById('elDampFL').textContent];
    return {
      fill: fill,
      expectedFill: expectedFill,
      maxTwistDelta: maxTwistDelta,
      arbFClipped: arbF.scrollWidth > arbF.clientWidth + 1,
      arbRClipped: arbR.scrollWidth > arbR.clientWidth + 1,
      hoverClipped: hover.scrollWidth > hover.clientWidth + 1,
      hasNegZero: texts.some(function (t) { return /-0(?:\.0+)?(?:\D|$)/.test(t); }),
      arbF: arbF.textContent,
      arbR: arbR.textContent,
      hover: hover.textContent
    };
  })()`);
  check('replay scrubber --fill syncs with thumb, 3D twist/vernier match telemetry at custom ride height, and 1440x900 ARB/osc readouts never clip or show -0',
    Math.abs(parseFloat(liveFill) - 100) < 0.2 &&
      Math.abs(kerbVerify.fill - kerbVerify.expectedFill) < 0.2 &&
      kerbVerify.maxTwistDelta < 0.01 &&
      !kerbVerify.arbFClipped && !kerbVerify.arbRClipped && !kerbVerify.hoverClipped &&
      !kerbVerify.hasNegZero,
    JSON.stringify({ liveFill, kerbVerify }));
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1280, 820);

  setGroup('b1-carbon-regressions');
  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.resetDynamics({ settle: 0.5 }); window.FSApp.setSimRunning(true); window.FSApp.setView({ playbackRate: 1, xray: false });');
  await ensurePanelOpen(client, 'panelControls');
  await ensurePanelOpen(client, 'panelTelemetry');
  await evaluate("document.getElementById('tabBtnRun').click(); window.FSApp.setOscDockCollapsed(false);");
  await sleep(100);

  // (1) Clicking a button then dragging 3D canvas blurs button so Space/X work & focused canvas allows -/= speed keys.
  const canvasPt = await evaluateJson("(function () { var r = document.querySelector('#viewport canvas').getBoundingClientRect(); return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.45 }; })()");
  await evaluate("document.getElementById('btnTopSpeedCycle').focus(); document.getElementById('btnTopSpeedCycle').click();");
  const rateAfterClick = await evaluateJson('window.FSApp.getState().playbackRate');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: canvasPt.x, y: canvasPt.y });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: canvasPt.x + 36, y: canvasPt.y + 8 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: canvasPt.x + 36, y: canvasPt.y + 8 });
  await sleep(80);
  const activeAfterDrag = await evaluate("document.activeElement ? document.activeElement.id : ''");
  await press(client, 'x', 'KeyX', 88);
  const xrayAfterDrag = await evaluateJson('window.FSApp.getState().xray');
  await press(client, 'x', 'KeyX', 88);
  await press(client, ' ', 'Space', 32);
  const afterSpaceDrag = await evaluateJson('({ running: window.FSApp.getSnapshot().sim.running, rate: window.FSApp.getState().playbackRate })');
  // Also verify -/= playback speed hotkeys work when #viewport canvas itself has Tab focus.
  await evaluate("window.FSApp.setView({ playbackRate: 1 }); document.querySelector('#viewport canvas').focus();");
  await press(client, '-', 'Minus', 189);
  const rateCanvasMinus = await evaluateJson('window.FSApp.getState().playbackRate');
  await press(client, '=', 'Equal', 187);
  const rateCanvasEqual = await evaluateJson('window.FSApp.getState().playbackRate');
  check('dragging 3D canvas blurs focused button so Space/X work and focused canvas keeps -/= speed hotkeys',
    activeAfterDrag !== 'btnTopSpeedCycle' &&
      xrayAfterDrag === true &&
      afterSpaceDrag.running === false &&
      afterSpaceDrag.rate === rateAfterClick &&
      rateCanvasMinus === 0.5 &&
      rateCanvasEqual === 1,
    JSON.stringify({ activeAfterDrag, xrayAfterDrag, afterSpaceDrag, rateAfterClick, rateCanvasMinus, rateCanvasEqual }));

  // (2) Post-excitation -10ms / +10ms steps cleanly by 0.01s (no -7.6s warp to stale OSC.run) while keeping summary.
  await evaluate("window.FSApp.resetDynamics({ settle: 0.5 }); window.FSApp.runExcitation('kerbStrike'); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(10.0);");
  const postExcLive = await evaluateJson("({ t: window.FSApp.getSnapshot().sim.time, osc: window.FSApp.getOscilloscopeState(), replay: window.FSApp.getReplayState() })");
  await evaluate("window.FSApp.stepSimulation(-0.01)");
  const postExcBack = await evaluateJson("({ t: window.FSApp.getSnapshot().sim.time, replay: window.FSApp.getReplayState(), osc: window.FSApp.getOscilloscopeState() })");
  await evaluate("window.FSApp.stepSimulation(0.01)");
  const postExcFwd = await evaluateJson("({ t: window.FSApp.getSnapshot().sim.time, replay: window.FSApp.getReplayState() })");
  check('post-excitation -10ms / +10ms steps live ring by exact 0.01s without warping back to finished run',
    postExcLive.t > 10.0 &&
      postExcBack.replay.active === true &&
      Math.abs((postExcLive.t - postExcBack.t) - 0.01) < 1e-6 &&
      Math.abs((postExcFwd.t - postExcBack.t) - 0.01) < 1e-6 &&
      Boolean(postExcBack.osc && postExcBack.osc.summary && postExcBack.osc.summary.kind === 'kerbStrike'),
    JSON.stringify({ liveT: postExcLive.t, backT: postExcBack.t, fwdT: postExcFwd.t, summaryKind: postExcBack.osc && postExcBack.osc.summary && postExcBack.osc.summary.kind }));

  // (3) > 600 sample wraparound: seekReplayTime is strictly monotonic, #oscHoverReadout matches #replayTimeReadout, and NaN inputs are safe no-ops.
  const wrapProbe = await evaluateJson(`(function () {
    var targets = [1.5, 3.0, 4.5, 5.5, 7.0, 9.0, 12.0];
    var seq = targets.map(function (t) {
      window.FSApp.seekReplayTime(t);
      var r = window.FSApp.getReplayState();
      return { target: t, index: r.index, time: r.time };
    });
    window.FSApp.seekReplay(250);
    var r250 = window.FSApp.getReplayState();
    var replayReadout = document.getElementById('replayTimeReadout').textContent;
    var topClock = document.getElementById('topSimClock').textContent;
    var hoverReadout = document.getElementById('oscHoverReadout').textContent;
    window.FSApp.seekReplay(NaN);
    var afterNaNSeek = window.FSApp.getReplayState().index;
    window.FSApp.stepSimulation(NaN);
    var afterNaNStep = window.FSApp.getReplayState().index;
    return { seq: seq, r250: r250, replayReadout: replayReadout, topClock: topClock, hoverReadout: hoverReadout, afterNaNSeek: afterNaNSeek, afterNaNStep: afterNaNStep };
  })()`);
  const monotonicOk = wrapProbe.seq.every((row, idx) => idx === 0 || (row.index >= wrapProbe.seq[idx - 1].index && row.time >= wrapProbe.seq[idx - 1].time - 1e-9));
  const expectedStamp = wrapProbe.r250.time.toFixed(3);
  check('> 600 sample wraparound keeps seekReplayTime monotonic, unifies timestamps and guards NaN',
    monotonicOk &&
      wrapProbe.replayReadout.includes(expectedStamp) &&
      wrapProbe.topClock.includes(expectedStamp) &&
      wrapProbe.hoverReadout.includes('t ' + expectedStamp + 's') &&
      wrapProbe.afterNaNSeek === 250 &&
      wrapProbe.afterNaNStep === 250,
    JSON.stringify({ expectedStamp, replayReadout: wrapProbe.replayReadout, hoverReadout: wrapProbe.hoverReadout, indices: wrapProbe.seq.map((s) => s.index) }));

  // (4) Tuning wheelRateF mid-replay exits replay cleanly and disables stale scrubber / -10ms.
  await evaluate('window.FSApp.setSetup({ wheelRateF: 155 })');
  const afterPhysicsEdit = await evaluateJson("({ replay: window.FSApp.getReplayState(), scrubberDisabled: document.getElementById('replayScrubber').disabled, stepBackDisabled: document.getElementById('btnStepBack').disabled, topStepBackDisabled: document.getElementById('btnTopStepBack').disabled, toast: document.getElementById('toast').textContent })");
  check('tuning wheelRateF mid-replay exits replay and disables stale scrubber & -10ms cleanly',
    afterPhysicsEdit.replay.active === false &&
      afterPhysicsEdit.replay.count === 0 &&
      afterPhysicsEdit.scrubberDisabled === true &&
      afterPhysicsEdit.stepBackDisabled === true &&
      afterPhysicsEdit.topStepBackDisabled === true,
    JSON.stringify(afterPhysicsEdit));

  // (5) Stopping excitation during replay (#btnStopLoop) & pedal input during replay keep 3D & DOM synced (zero split-brain),
  // plus A/B ghost overhang clamping, Escape restoring REPLAY.wasRunning, kg/320px elasticCard, and sync reset+setSetup flush.
  await evaluate("window.FSApp.setSetup({ wheelRateF: 140 }); window.FSApp.setState({ excitationLoop: true }); window.FSApp.runExcitation('kerbStrike'); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.8); window.FSApp.seekReplay(20);");
  await evaluate("document.getElementById('btnStopLoop').click()");
  const afterStopLoop = await evaluateJson("({ replay: window.FSApp.getReplayState(), snap: window.FSApp.getSnapshot(), badgeHidden: document.getElementById('topReplayBadge').hidden, domFL: document.getElementById('loadFL').textContent.replace(/,/g, '') })");
  await evaluate("window.FSApp.setState({ excitationLoop: false }); window.FSApp.advanceSimulation(0.4); window.FSApp.seekReplay(15); window.FSApp.setInput({ throttle: 0.35 });");
  const afterPedalReplay = await evaluateJson("window.FSApp.getReplayState()");
  // A/B ghost overhang click clamps cleanly to B.length - 1 and enters replay!
  await evaluate("window.FSApp.setInput({ throttle: 0 }); window.FSApp.resetDynamics({ settle: 0.5 }); window.FSApp.setSimRunning(false); window.FSApp.runExcitation('heaveSweep'); window.FSApp.advanceSimulation(2.2); window.FSApp.pinBaselineA(); window.FSApp.runExcitation('kerbStrike'); window.FSApp.advanceSimulation(0.5);");
  const oscOverhangPt = await evaluateJson("(function () { var r = document.getElementById('oscCanvas').getBoundingClientRect(); var plotW = Math.max(20, r.width - 38 - 8); return { x: r.left + 38 + plotW * 0.85, y: r.top + r.height * 0.5 }; })()");
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, x: oscOverhangPt.x, y: oscOverhangPt.y });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, x: oscOverhangPt.x, y: oscOverhangPt.y });
  await sleep(100);
  const overhangReplay = await evaluateJson("window.FSApp.getReplayState()");
  await evaluate("window.FSApp.clearBaselineA();");
  // Global Escape restores REPLAY.wasRunning = true.
  await evaluate("window.FSApp.exitReplay({ resume: false, silent: true }); window.FSApp.setSimRunning(true); window.FSApp.seekReplay(12); document.body.focus();");
  await press(client, 'Escape', 'Escape', 27);
  const afterEscReplay = await evaluateJson("({ replay: window.FSApp.getReplayState(), running: window.FSApp.getSnapshot().sim.running })");
  await evaluate('window.FSApp.setSimRunning(false)');
  // Units = 'kg' on #elasticCard & 320x844 zero overflow.
  await evaluate("window.FSApp.setView({ units: 'kg' }); window.FSApp.runManeuver('aeroHighSpeedKerb'); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(0.4);");
  const kgElastic = await evaluateJson("({ damp: document.getElementById('elDampFL').textContent, bump: document.getElementById('elBumpFL').textContent, arb: document.getElementById('elArbFront').textContent })");
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 844, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 320, 844);
  await ensurePanelOpen(client, 'panelTelemetry');
  const mobileElastic = await evaluateJson(`(function () {
    var ids = ['elTbFL', 'elTbFR', 'elTbRL', 'elTbRR', 'elDampFL', 'elDampFR', 'elDampRL', 'elDampRR'];
    return ids.map(function (id) {
      var el = document.getElementById(id);
      return { id: id, clipped: el.scrollWidth > el.clientWidth + 1, sw: el.scrollWidth, cw: el.clientWidth, text: el.textContent };
    });
  })()`);
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false });
  await waitForViewport(client, 1280, 820);
  // Synchronous reset() + setSetup() flushes PENDING.rebuild cleanly without dropping setup.
  const syncResetSetup = await evaluateJson("(function () { window.FSApp.setView({ units: 'N' }); window.FSApp.reset(); return window.FSApp.setSetup({ wheelRateF: 185 }); })()");
  check('stopping excitation or moving pedals in replay avoids split-brain, A/B overhang clamps, Escape restores running, kg/320px elasticCard fits, and sync reset+setSetup flushes rebuild',
    afterStopLoop.replay.active === false &&
      afterStopLoop.badgeHidden === true &&
      Math.abs(Math.round(afterStopLoop.snap.loads[0]) - Number(afterStopLoop.domFL)) <= 1 &&
      afterPedalReplay.active === false &&
      overhangReplay.active === true && overhangReplay.index === overhangReplay.count - 1 &&
      afterEscReplay.replay.active === false &&
      afterEscReplay.running === true &&
      kgElastic.damp.includes('kg') && kgElastic.bump.includes('kg') && kgElastic.arb.includes('kg') &&
      mobileElastic.every((row) => !row.clipped) &&
      syncResetSetup.pendingRebuild === false &&
      syncResetSetup.state.wheelRateF === 185,
    JSON.stringify({ afterStopLoop: { active: afterStopLoop.replay.active, badgeHidden: afterStopLoop.badgeHidden }, afterPedal: afterPedalReplay.active, overhangReplay: { active: overhangReplay.active, idx: overhangReplay.index, count: overhangReplay.count }, afterEsc: afterEscReplay, kgElastic, mobileClipped: mobileElastic.filter((r) => r.clipped), syncPending: syncResetSetup.pendingRebuild, syncRate: syncResetSetup.state.wheelRateF }));

  await evaluate('window.FSApp.reset()');
  await waitForRebuild(client);
  await evaluate('window.FSApp.resetDynamics({ settle: 1 })');

  setGroup('offline');
  await send('Network.enable');
  networkRequests.length = 0;
  await send('Page.reload');
  const readyAfterReload = await waitReady(client);
  await sleep(700);
  const external = networkRequests.filter(function (url) { return !/^(file:|data:)/.test(url); });
  check('reload keeps every request local', readyAfterReload === true && networkRequests.length > 0 && external.length === 0, networkRequests.length + ' requests, ' + external.join(' | '));
  check('no page errors after reload', pageErrors.length === 0, pageErrors.join(' | '));
  setGroup('lifecycle');
  const beforeCache = await evaluateJson('window.FSApp.getSnapshot()');
  await evaluate("window.__bfCanvas = document.querySelector('#viewport canvas'); window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))");
  const cached = await evaluateJson('window.FSApp.getSnapshot()');
  await sleep(350);
  const cachedLater = await evaluateJson('window.FSApp.getSnapshot()');
  check('persisted pagehide preserves the scene and cancels RAF', cached.lifecycle.suspended && !cached.lifecycle.frameScheduled && cached.frameCount === cachedLater.frameCount && (await evaluate("document.querySelector('#viewport canvas') === window.__bfCanvas && Boolean(window.FSApp.getAssetStats().renderer)")), JSON.stringify(cached.lifecycle));
  const restored = await evaluate("new Promise(function (resolve) { window.addEventListener('pageshow', function () { requestAnimationFrame(function () { resolve(window.FSApp.getSnapshot()); }); }, { once: true }); window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })); })");
  check('pageshow resumes RAF with a reset frame clock', !restored.lifecycle.suspended && restored.lifecycle.lastFrameDt === 0 && restored.lifecycle.frameScheduled && restored.frameCount === cachedLater.frameCount + 1, JSON.stringify(restored.lifecycle));
  const disposal = await evaluateJson("(function () { var before = window.FSApp.getSnapshot(); var first = window.FSApp.dispose(); var second = window.FSApp.dispose(); var after = window.FSApp.getSnapshot(); return { same: first === second, ready: window.FSApp.ready, before: before.frameCount, after: after.frameCount, lifecycle: after.lifecycle, renderer: window.FSApp.getAssetStats().renderer, canvases: document.querySelectorAll('#viewport canvas').length, teardown: window.FSApp.getAssetStats().lastTeardown }; })()");
  await sleep(350);
  const disposedLater = await evaluateJson('window.FSApp.getSnapshot()');
  await evaluate("window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))");
  check('dispose is idempotent and fully releases the renderer', disposal.same && disposal.ready === false && disposal.renderer === null && disposal.canvases === 0 && disposal.lifecycle.disposed && !disposal.lifecycle.frameScheduled && Boolean(disposal.teardown), JSON.stringify(disposal));
  check('no frames or lifecycle exceptions occur after dispose', disposedLater.frameCount === disposal.after && disposedLater.lifecycle.disposed && pageErrors.length === 0, JSON.stringify({ before: disposal.after, after: disposedLater.frameCount, errors: pageErrors }));
} catch (error) {
  failures += 1;
  if (error instanceof BrowserEnvError) envFailure += 1;
  console.error('FAIL ui browser test [' + group + ']:', error && error.message ? error.message : error);
} finally {
  if (client) await client.close();
  try { await unlink(artifact); } catch (_) { /* noop */ }
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' / ' + checks + ' ui check(s) failed  [artifact ' + built.bytes + ' B  sha256 ' + built.sha256 + ']');
  process.exit(envFailure ? 2 : 1);
}
console.log('PASS  ' + checks + ' ui checks  [artifact ' + built.bytes + ' B  sha256 ' + built.sha256 + ']');
