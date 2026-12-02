#!/usr/bin/env node
/**
 * Camera rig smoke test.
 *
 * Runs the built page in headless Chrome over CDP and checks the orbit/zoom
 * contract that the UI depends on: exact axis presets, object-following drag,
 * cursor-centred wheel zoom and the orthographic toggle.
 */
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { unlink } from 'node:fs/promises';
import { build } from './build.mjs';
import { browserGate, launchBrowser, BrowserEnvError } from './browser-runner.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
let failures = 0;
let envFailure = false;
let client = null;
let send;
let evaluate;
let evaluateJson;
let pageErrors = [];

function check(name, ok, detail = '') {
  console.log((ok ? 'ok   ' : 'FAIL ') + name + (detail ? '  ' + detail : ''));
  if (!ok) failures += 1;
}

function near(actual, expected, epsilon = 1e-5) {
  return Number.isFinite(actual) && Math.abs(actual - expected) <= epsilon;
}

const camera = () => evaluateJson('window.FSApp.getSnapshot().camera');
const buttonPressed = (id) => evaluate("document.getElementById('" + id + "').getAttribute('aria-pressed')");

async function waitFor(expression, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate('Boolean(' + expression + ')').catch(() => false)) return true;
    await sleep(50);
  }
  return false;
}

async function press(key, code, vk, modifiers = 0) {
  const event = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  await send('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, event));
  await send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, event));
}

async function projectedCarBounds() {
  return evaluateJson('window.FSApp.getSceneProbe().cameraFraming');
}

async function setReducedMotion(reduce) {
  await send('Emulation.setEmulatedMedia', {
    media: 'screen',
    features: [{ name: 'prefers-reduced-motion', value: reduce ? 'reduce' : 'no-preference' }]
  });
  const changed = await waitFor('window.matchMedia("(prefers-reduced-motion: reduce)").matches === ' + String(reduce));
  await sleep(80);
  return changed;
}

async function drag(dx, dy) {
  const rect = await evaluateJson("(function () { var r = document.querySelector('#viewport canvas').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()");
  const x = rect.x + rect.w / 2;
  const y = rect.y + rect.h / 2;
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 6;
  for (let i = 1; i <= steps; i += 1) {
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: x + (dx * i) / steps,
      y: y + (dy * i) / steps,
      button: 'left',
      buttons: 1
    });
    await sleep(20);
  }
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x: x + dx,
    y: y + dy,
    button: 'left',
    buttons: 0,
    clickCount: 1
  });
  await sleep(2200);
}

let artifact = null;
try {
  const chromePath = browserGate('camera');
  artifact = join(tmpdir(), 'fs-camera-' + process.pid + '.html');
  await build({ out: artifact });
  client = await launchBrowser({ chromePath, pagePath: artifact, width: 1280, height: 900, timeoutMs: 180000 });
  ({ send, evaluate, evaluateJson, pageErrors } = client);
  check('app boots and exposes FSApp', await evaluate('Boolean(window.FSApp && window.FSApp.ready)'));
  await sleep(1000);

  const initial = await camera();
  check('default is three-quarter perspective', initial.preset === 'threeQuarter' && initial.projection === 'perspective');
  check('default orbit angles', near(initial.theta, 0.62) && near(initial.phi, 1.22) && initial.zoom >= 5.79, JSON.stringify(initial));

  await evaluate("document.querySelector('#viewport canvas').focus()");
  await press('ArrowRight', 'ArrowRight', 39);
  const orbited = await waitFor('window.FSApp.getSnapshot().camera.theta > ' + (initial.theta + 0.04));
  const afterKeyOrbit = await camera();
  check('canvas ArrowRight provides keyboard orbit', orbited && afterKeyOrbit.theta > initial.theta + 0.04, initial.theta.toFixed(3) + ' -> ' + afterKeyOrbit.theta.toFixed(3));
  const focusStyle = await evaluateJson("(function () { var c = document.querySelector('#viewport canvas'); var s = getComputedStyle(c); return { focused: document.activeElement === c, visible: c.matches(':focus-visible'), outline: s.outlineStyle, width: s.outlineWidth }; })()");
  check('canvas keyboard focus has a visible ring', focusStyle.focused && focusStyle.visible && focusStyle.outline !== 'none' && parseFloat(focusStyle.width) >= 2, JSON.stringify(focusStyle));
  const beforeKeyPan = await camera();
  await press('ArrowRight', 'ArrowRight', 39, 8);
  await waitFor('Math.hypot(window.FSApp.getSnapshot().camera.target[0] - ' + beforeKeyPan.target[0] + ', window.FSApp.getSnapshot().camera.target[2] - ' + beforeKeyPan.target[2] + ') > 0.02');
  const afterKeyPan = await camera();
  const panDistance = Math.hypot(afterKeyPan.target[0] - beforeKeyPan.target[0], afterKeyPan.target[1] - beforeKeyPan.target[1], afterKeyPan.target[2] - beforeKeyPan.target[2]);
  check('Shift+ArrowRight provides keyboard pan', panDistance > 0.02, 'target moved ' + panDistance.toFixed(3) + ' m');
  const beforeKeyZoom = await camera();
  await press('PageUp', 'PageUp', 33);
  await waitFor('window.FSApp.getSnapshot().camera.zoom < ' + (beforeKeyZoom.zoom - 0.1));
  const afterKeyZoom = await camera();
  check('PageUp provides keyboard zoom', afterKeyZoom.zoom < beforeKeyZoom.zoom - 0.1, beforeKeyZoom.zoom.toFixed(3) + ' -> ' + afterKeyZoom.zoom.toFixed(3));
  await evaluate("window.FSApp.setCameraPreset('threeQuarter', true)");

  for (const preset of [
    { name: 'side', theta: Math.PI / 2, phi: Math.PI / 2, zoom: 6 },
    { name: 'front', theta: 0, phi: Math.PI / 2, zoom: 2.45 },
    { name: 'rear', theta: Math.PI, phi: Math.PI / 2, zoom: 2.45 },
    { name: 'top', theta: Math.PI / 2, phi: 0.002, zoom: 6 }
  ]) {
    await evaluate("window.FSApp.setCameraPreset('" + preset.name + "', true)");
    const state = await camera();
    check(
      preset.name + ' has exact axis angles and safe-area zoom',
      near(state.theta, preset.theta, 1e-6) &&
        near(state.phi, preset.phi, 1e-6) &&
        state.zoom >= preset.zoom - 1e-6 &&
        state.projection === 'orthographic' &&
        state.preset === preset.name,
      JSON.stringify(state)
    );
  }
  check('axis preset marks the toolbar button', (await buttonPressed('btnOrtho')) === 'true');
  const cameraAria = await evaluateJson("[].map.call(document.querySelectorAll('[data-camera]'), function (b) { return { name: b.dataset.camera, pressed: b.getAttribute('aria-pressed') }; })");
  check('camera selection exposes aria-pressed', cameraAria.find(function (b) { return b.name === 'top'; }).pressed === 'true' && cameraAria.filter(function (b) { return b.pressed === 'true'; }).length === 1, JSON.stringify(cameraAria));

  await evaluate("window.FSApp.setCameraPreset('side', true)");
  await evaluate("document.getElementById('btnAutoRotate').click()");
  await sleep(300);
  const orbitState = await camera();
  check('auto-rotate leaves the fixed preset', orbitState.preset === null && orbitState.projection === 'orthographic');
  check('auto-rotate marks its own button', (await buttonPressed('btnAutoRotate')) === 'true');
  await evaluate("document.getElementById('btnAutoRotate').click()");
  await sleep(200);

  await evaluate("window.FSApp.setCameraPreset('threeQuarter', true)");
  const beforeRight = await camera();
  await drag(160, 0);
  const afterRight = await camera();
  check('drag right increases azimuth (scene follows pointer)', afterRight.theta > beforeRight.theta + 0.5, beforeRight.theta.toFixed(3) + ' -> ' + afterRight.theta.toFixed(3));

  await evaluate("window.FSApp.setCameraPreset('threeQuarter', true)");
  const beforeDown = await camera();
  await drag(0, 120);
  const afterDown = await camera();
  check('drag down lowers polar angle (camera rises)', afterDown.phi < beforeDown.phi - 0.25, beforeDown.phi.toFixed(3) + ' -> ' + afterDown.phi.toFixed(3));
  check('manual drag clears the preset', afterDown.preset === null);

  await evaluate("window.FSApp.setCameraPreset('threeQuarter', true)");
  const beforeWheel = await camera();
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 430, y: 420, deltaX: 0, deltaY: -240 });
  await sleep(1800);
  const afterWheel = await camera();
  const moved = Math.hypot(
    afterWheel.target[0] - beforeWheel.target[0],
    afterWheel.target[1] - beforeWheel.target[1],
    afterWheel.target[2] - beforeWheel.target[2]
  );
  check('wheel zooms in', afterWheel.zoom < beforeWheel.zoom - 0.5, beforeWheel.zoom.toFixed(3) + ' -> ' + afterWheel.zoom.toFixed(3));
  check('wheel moves the orbit target toward the cursor', moved > 0.05, 'target moved ' + moved.toFixed(3) + ' m');

  await evaluate("document.getElementById('btnOrtho').click()");
  await sleep(300);
  check('orthographic button switches projection', (await camera()).projection === 'orthographic');
  check('orthographic button reports pressed state', (await buttonPressed('btnOrtho')) === 'true');
  await evaluate("document.getElementById('btnOrtho').click()");
  await sleep(300);
  check('orthographic button toggles back', (await camera()).projection === 'perspective');

  for (const name of ['threeQuarter', 'side', 'front', 'rear', 'top']) {
    await evaluate("window.FSApp.setCameraPreset('" + name + "', true)");
    const bounds = await projectedCarBounds();
    const inside = bounds.left >= bounds.safe.left - 2 && bounds.right <= bounds.safe.right + 2 && bounds.top >= bounds.safe.top - 2 && bounds.bottom <= bounds.safe.bottom + 2;
    check('1280 panels leave ' + name + ' car framing unobscured', inside && bounds.samples > 1000, JSON.stringify({ bounds: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom }, safe: bounds.safe }));
  }
  await evaluate("window.FSApp.setState({ showLoads: true, showLabels: true })");
  await sleep(1200);
  const labelFit = await evaluateJson("(function () { var panels = [document.getElementById('panelControls').getBoundingClientRect(), document.getElementById('panelTelemetry').getBoundingClientRect()]; var rows = [].map.call(document.querySelectorAll('.load-label:not(.is-hidden)'), function (el) { var r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, clear: panels.every(function (p) { return r.right <= p.left || r.left >= p.right || r.bottom <= p.top || r.top >= p.bottom; }) }; }); return { count: rows.length, clear: rows.every(function (r) { return r.clear; }) }; })()");
  check('1280 load labels avoid both open panels', labelFit.count === 4 && labelFit.clear, JSON.stringify(labelFit));
  await evaluate("window.FSApp.setState({ showLabels: false })");
  const safeExpanded = await projectedCarBounds();
  await evaluate("document.getElementById('btnOscDockToggle').click()");
  await sleep(300);
  const safeCollapsed = await projectedCarBounds();
  check('collapsing bottom oscilloscope dock expands vertical camera safe area',
    safeCollapsed.safe.bottom > safeExpanded.safe.bottom + 90,
    `${safeExpanded.safe.bottom.toFixed(0)} -> ${safeCollapsed.safe.bottom.toFixed(0)}`);
  await evaluate("document.getElementById('btnOscDockToggle').click()");
  await sleep(250);
  for (const width of [390, 320]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    for (const name of ['portrait', 'threeQuarter']) {
      await evaluate("window.FSApp.setCameraPreset('" + name + "', true)");
      const bounds = await projectedCarBounds();
      const inside = bounds.left >= -1 && bounds.right <= width + 1 && bounds.left >= bounds.safe.left - 2 && bounds.right <= bounds.safe.right + 2 && bounds.top >= bounds.safe.top - 2 && bounds.bottom <= bounds.safe.bottom + 2;
      check(width + 'px ' + name + ' fits the safe portrait framing', inside, JSON.stringify({ bounds: { left: bounds.left, right: bounds.right, top: bounds.top, bottom: bounds.bottom }, safe: bounds.safe }));
    }
    const bar = await evaluateJson("(function () { var b = document.querySelector('.bottom-bar'); return { client: b.clientWidth, scroll: b.scrollWidth }; })()");
    check(width + 'px bottom toolbar has no hidden overflow', bar.scroll <= bar.client + 1, JSON.stringify(bar));
  }

  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(250);

  check('reduced-motion emulation can be controlled', await setReducedMotion(false));
  await evaluate("window.FSApp.setCameraPreset('inspectSteering', true)");
  check('reduced-motion preference is observed at runtime', await setReducedMotion(true));
  await evaluate("window.FSApp.setCameraPreset('threeQuarter')");
  const reducedPreset = await camera();
  check('reduced motion makes camera presets immediate',
    !reducedPreset.transition && near(reducedPreset.theta, 0.62, 1e-6) && near(reducedPreset.phi, 1.22, 1e-6),
    JSON.stringify(reducedPreset));

  const normalMotionEnabled = await setReducedMotion(false);
  await evaluate("window.FSApp.setCameraPreset('inspectSteering', true)");
  await evaluate("window.FSApp.setCameraPreset('threeQuarter')");
  const normalTransition = await camera();
  check('normal motion still permits preset transitions', normalMotionEnabled && normalTransition.transition === true,
    JSON.stringify({ normalMotionEnabled, normalTransition }));
  await setReducedMotion(true);
  await waitFor('window.FSApp.getSnapshot().camera.transition === false');
  const frozenTransition = await camera();
  await sleep(250);
  const frozenTransitionLater = await camera();
  check('switching to reduced motion cancels the active transition immediately',
    !frozenTransition.transition && !frozenTransitionLater.transition &&
      near(frozenTransitionLater.theta, frozenTransition.theta, 1e-7) &&
      near(frozenTransitionLater.phi, frozenTransition.phi, 1e-7) &&
      near(frozenTransitionLater.zoom, frozenTransition.zoom, 1e-7),
    JSON.stringify({ before: frozenTransition, after: frozenTransitionLater }));

  const autoOrbitMotionEnabled = await setReducedMotion(false);
  await evaluate("window.FSApp.setCameraPreset('side', true)");
  await evaluate("document.getElementById('btnAutoRotate').click()");
  const beforeAutoOrbit = await camera();
  const autoOrbitMoved = await waitFor('window.FSApp.getSnapshot().camera.theta > ' + (beforeAutoOrbit.theta + 0.001));
  const duringAutoOrbit = await camera();
  check('auto-orbit runs while reduced motion is off',
    autoOrbitMotionEnabled && autoOrbitMoved && (await buttonPressed('btnAutoRotate')) === 'true',
    JSON.stringify({ autoOrbitMotionEnabled, autoOrbitMoved, before: beforeAutoOrbit.theta, during: duringAutoOrbit.theta }));

  await evaluate('window.FSApp.setSimRunning(true)');
  await setReducedMotion(true);
  await waitFor("document.getElementById('btnAutoRotate').getAttribute('aria-pressed') === 'false'");
  const stoppedOrbit = await evaluateJson('({ camera: window.FSApp.getSnapshot().camera, time: window.FSApp.getSnapshot().sim.time })');
  await sleep(500);
  const afterStoppedOrbit = await evaluateJson('({ camera: window.FSApp.getSnapshot().camera, time: window.FSApp.getSnapshot().sim.time })');
  check('runtime reduced-motion change stops auto-orbit and updates its button',
    (await buttonPressed('btnAutoRotate')) === 'false' && near(afterStoppedOrbit.camera.theta, stoppedOrbit.camera.theta, 1e-7),
    stoppedOrbit.camera.theta.toFixed(9) + ' -> ' + afterStoppedOrbit.camera.theta.toFixed(9));
  const physicsAfterReducedMotion = await evaluateJson('window.FSApp.advanceSimulation(0.5).sim.time');
  check('reduced motion does not stop physics integration',
    near(physicsAfterReducedMotion - afterStoppedOrbit.time, 0.5, 1e-9),
    afterStoppedOrbit.time.toFixed(3) + ' -> ' + physicsAfterReducedMotion.toFixed(3));
  await evaluate("document.getElementById('btnAutoRotate').click()");
  check('auto-orbit cannot be re-enabled while reduced motion is active', (await buttonPressed('btnAutoRotate')) === 'false');
  await setReducedMotion(false);
  check('leaving reduced motion does not spontaneously restart auto-orbit', (await buttonPressed('btnAutoRotate')) === 'false');

  // Proving-ground moving & turning heading-aligned views (Issue #2)
  await evaluate("window.FSApp.setState({ venue: 'provingGround', regime: 'corner', speedKph: 180, targetLatG: 1.6, slope: 0, bank: 0 }); window.FSApp.resetDynamics({ settle: 0 }); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(2.2);");
  const cornerSnap = await evaluateJson('({ pos: window.FSApp.getSnapshot().bodyPos, yawDeg: window.FSApp.getSnapshot().yawDeg })');
  const cornerYawRad = cornerSnap.yawDeg * Math.PI / 180;
  check('corner maneuver advances position and rotates car heading significantly',
    Math.hypot(cornerSnap.pos.x, cornerSnap.pos.z) > 40 && Math.abs(cornerYawRad) > 0.4,
    `pos=(${cornerSnap.pos.x.toFixed(1)}, ${cornerSnap.pos.z.toFixed(1)}) yaw=${cornerSnap.yawDeg.toFixed(1)}°`);

  const angleDiff = (a, b) => Math.abs((((a - b + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) - Math.PI);
  for (const preset of [
    { name: 'threeQuarter', theta: 0.62, proj: 'perspective' },
    { name: 'side', theta: Math.PI / 2, proj: 'orthographic' },
    { name: 'front', theta: 0, proj: 'orthographic' },
    { name: 'rear', theta: Math.PI, proj: 'orthographic' },
    { name: 'top', theta: Math.PI / 2, proj: 'orthographic' }
  ]) {
    await evaluate("window.FSApp.setCameraPreset('" + preset.name + "', true)");
    const st = await camera();
    const bounds = await projectedCarBounds();
    const inside = bounds.left >= bounds.safe.left - 3 && bounds.right <= bounds.safe.right + 3 && bounds.top >= bounds.safe.top - 3 && bounds.bottom <= bounds.safe.bottom + 3;
    const expectedTheta = preset.theta - cornerYawRad;
    check(
      'moving corner ' + preset.name + ' aligns heading and frames car inside safe area',
      st.headingLocked === true && st.projection === preset.proj && angleDiff(st.theta, expectedTheta) < 1e-4 && inside,
      JSON.stringify({ theta: st.theta, expectedTheta, headingLocked: st.headingLocked, inside })
    );
  }

  await evaluate("window.FSApp.setCameraPreset('inspectSteering', true)");
  const inspectSt = await camera();
  const expSteerX = cornerSnap.pos.x + 1.58 * Math.cos(cornerYawRad);
  const expSteerZ = cornerSnap.pos.z - 1.58 * Math.sin(cornerYawRad);
  const steerErr = Math.hypot(inspectSt.target[0] - expSteerX, inspectSt.target[1] - 0.34, inspectSt.target[2] - expSteerZ);
  check('moving corner inspectSteering rotates local target to live front steering rack',
    inspectSt.headingLocked === true && steerErr < 0.02,
    `err=${steerErr.toFixed(4)} m`);

  // Starting a maneuver while in side ortho view preserves side view and tracks the car
  await evaluate("window.FSApp.setCameraPreset('side', true)");
  await evaluate("window.FSApp.runManeuver('chicaneFlick'); window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(1.6);");
  const chicaneSide = await evaluateJson('({ cam: window.FSApp.getSnapshot().camera, yawDeg: window.FSApp.getSnapshot().yawDeg, pos: window.FSApp.getSnapshot().bodyPos, bounds: window.FSApp.getSceneProbe().cameraFraming })');
  const chicaneYawRad = chicaneSide.yawDeg * Math.PI / 180;
  const chicaneInside = chicaneSide.bounds.left >= chicaneSide.bounds.safe.left - 3 && chicaneSide.bounds.right <= chicaneSide.bounds.safe.right + 3;
  check('launching chicaneFlick from side view preserves orthographic side tracking through yaw',
    chicaneSide.cam.preset === 'side' && chicaneSide.cam.projection === 'orthographic' &&
      angleDiff(chicaneSide.cam.theta, Math.PI / 2 - chicaneYawRad) < 1e-4 && chicaneInside,
    JSON.stringify({ preset: chicaneSide.cam.preset, pos: chicaneSide.pos, yawDeg: chicaneSide.yawDeg, chicaneInside }));

  // Persisted provingGround cruise reload regression (Issue #1)
  for (const savedMode of ['followOrbit', 'preset']) {
    await evaluate(`localStorage.setItem('fs01.rig.condition.v2', JSON.stringify({ venue: 'provingGround', regime: 'cruise', slope: 0, bank: 0, surfaceGrip: 1.4, speedKph: 85, targetLatG: 0, turnRadiusM: 0, speedHold: false })); localStorage.setItem('fs01.rig.view.v2', JSON.stringify({ cameraMode: '${savedMode}' }));`);
    await send('Page.reload');
    await waitFor('Boolean(window.FSApp && window.FSApp.ready)', 8000);
    await evaluate('window.FSApp.setSimRunning(false); window.FSApp.advanceSimulation(3.0);');
    const reloaded = await evaluateJson('({ snap: { venue: window.FSApp.getSnapshot().venue, pos: window.FSApp.getSnapshot().bodyPos, cam: window.FSApp.getSnapshot().camera }, bounds: window.FSApp.getSceneProbe().cameraFraming })');
    const vis = reloaded.bounds.left >= reloaded.bounds.safe.left - 4 && reloaded.bounds.right <= reloaded.bounds.safe.right + 4 && reloaded.bounds.top >= reloaded.bounds.safe.top - 4 && reloaded.bounds.bottom <= reloaded.bounds.safe.bottom + 4;
    check('persisted provingGround cruise reload (' + savedMode + ') keeps car rendered in safe area after 3 s drive',
      reloaded.snap.venue === 'provingGround' && reloaded.snap.cam.mode === savedMode && reloaded.snap.pos.x > 50 && vis,
      JSON.stringify({ mode: reloaded.snap.cam.mode, x: reloaded.snap.pos.x.toFixed(1), vis }));
  }
  await evaluate("localStorage.clear(); window.FSApp.reset();");

  check('no page errors', pageErrors.length === 0, pageErrors.join(' | '));
} catch (error) {
  failures += 1;
  if (error instanceof BrowserEnvError) envFailure = true;
  console.error('FAIL camera test:', error && error.message ? error.message : error);
} finally {
  if (client) await client.close();
  if (artifact) {
    try { await unlink(artifact); } catch (_) { /* noop */ }
  }
}

console.log('');
if (failures) {
  console.log('FAIL  ' + failures + ' camera check(s) failed');
  process.exit(envFailure ? 2 : 1);
}
console.log('PASS  camera checks');