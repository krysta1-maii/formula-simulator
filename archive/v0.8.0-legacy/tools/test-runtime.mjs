#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadPhysics, loadThree } from './audit/_harness.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFileSync(join(root, name), 'utf8');
const THREE = loadThree();

const RUNTIME_EXPORTS = [
  'CAR', 'instanceMaterial', 'beginCarBuild', 'finishCarBuild', 'disposeGroupChildren',
  'disposeResourceOnce', 'updateCar', 'updateSuspension', 'buildCar', 'MAT', 'S'
];

function loadRuntime() {
  const source = [
    read('src/js/00-core.js'),
    read('src/js/03-suspension.js'),
    read('src/js/05-body-dynamics.js'),
    read('src/js/20-car.js'),
    read('src/js/22-car-dynamics.js')
  ].join('\n');
  const fields = RUNTIME_EXPORTS.map((name) => name + ': typeof ' + name + ' !== "undefined" ? ' + name + ' : undefined');
  const factory = new Function('THREE', 'localStorage', 'MAT', 'TEX', 'S',
    source + '\nreturn {' + fields.join(',') + '};');
  const S = { bodyPivot: new THREE.Group(), scene: new THREE.Scene(), roadGroup: new THREE.Group(), carRoot: new THREE.Group() };
  const MAT = {};
  const api = factory(THREE, { getItem: () => null, setItem: () => {} }, MAT, {}, S);
  api.MAT = MAT;
  api.S = S;
  return api;
}

let failures = 0;
let checks = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (ok) {
    console.log('  ok   ' + name + (detail ? '  [' + detail + ']' : ''));
    return;
  }
  failures += 1;
  console.error('  FAIL ' + name + (detail ? '  [' + detail + ']' : ''));
}

function group(name) {
  console.log('\n[' + name + ']');
}

function frames(api, fps, seconds = 1) {
  const sim = api.simCreate(api.DEFAULTS, { settle: 0 });
  const start = sim.time;
  const count = Math.round(fps * seconds);
  let dropped = 0;
  for (let i = 0; i < count; i += 1) {
    api.simAdvance(sim, 1 / fps);
    dropped += sim.droppedTime || 0;
  }
  return { sim, advanced: sim.time - start, timeScale: sim.timeScale, dropped: dropped, backlog: sim.accumulator };
}

function runFrame() {
  group('frame');
  const physics = loadPhysics(['geometrySignature', 'geometryRevisionFor', 'setActiveGeometry', 'SIM_MAX_BACKLOG']);
  check('SIM_MAX_SUBSTEPS is 128', physics.SIM_MAX_SUBSTEPS === 128, String(physics.SIM_MAX_SUBSTEPS));
  check('SIM_MAX_FRAME_DT is 0.5', physics.SIM_MAX_FRAME_DT === 0.5, String(physics.SIM_MAX_FRAME_DT));
  check('SIM_MAX_BACKLOG is 0.5', physics.SIM_MAX_BACKLOG === 0.5, String(physics.SIM_MAX_BACKLOG));
  for (const fps of [60, 30, 12, 10, 5, 4]) {
    const result = frames(physics, fps);
    check(fps + ' Hz advances one second', Math.abs(result.advanced - 1) <= 0.003, result.advanced.toFixed(5) + ' s');
    check(fps + ' Hz has no dropped time', result.dropped === 0, String(result.dropped));
    check(fps + ' Hz backs up less than a step', result.backlog < 2 * physics.SIM_DT, result.backlog.toExponential(2));
  }
  const slow = frames(physics, 2);
  check('2 Hz advances about 0.512 s/s', Math.abs(slow.advanced - 0.512) <= 0.003, slow.advanced.toFixed(4));
  check('2 Hz has explicit dropped time', Math.abs(slow.dropped - 0.244) <= 0.003, slow.dropped.toFixed(4));
  check('2 Hz timeScale is about 0.512', Math.abs(slow.timeScale - 0.512) <= 0.004, slow.timeScale.toFixed(4));

  const stall = physics.simCreate(physics.DEFAULTS, { settle: 0 });
  const before = stall.time;
  const steps = physics.simAdvance(stall, 2.0);
  check('stall frame executes 128 steps', steps === 128, String(steps));
  check('stall frame advances 0.256 s', Math.abs((stall.time - before) - 0.256) <= 0.003, (stall.time - before).toFixed(4));
  check('stall frame drops 1.5 s', Math.abs((stall.droppedTime || 0) - 1.5) <= 1e-9, String(stall.droppedTime));
  const scales = [];
  for (let i = 0; i < 3; i += 1) {
    physics.simAdvance(stall, 1 / 60);
    scales.push(stall.timeScale);
  }
  check('catch-up sequence [15.36, 1.20, 0.96]', Math.abs(scales[0] - 15.36) < 0.1 && Math.abs(scales[1] - 1.2) < 0.1 && Math.abs(scales[2] - 0.96) < 0.1, scales.map((v) => v.toFixed(2)).join(' / '));
  check('backlog drains below one step', stall.accumulator < 2 * physics.SIM_DT, stall.accumulator.toExponential(2));

  const clampSim = physics.simCreate(physics.DEFAULTS, { settle: 0 });
  const clampStart = clampSim.time;
  const clampSteps = physics.simAdvance(clampSim, 0.2);
  check('simAdvance(0.2) is not limited to 50 ms', clampSteps >= 90 && (clampSim.time - clampStart) >= 0.19, clampSteps + ' steps');

  // 0.05x slow-mo timeScale stability at 60 Hz (wallDt = 0.833 ms < SIM_DT) without altering determinism.
  const slowMo = physics.simCreate(physics.DEFAULTS, { settle: 0 });
  const slowMoRef = physics.simCreate(physics.DEFAULTS, { settle: 0 });
  let slowMoMin = Infinity;
  let slowMoMax = -Infinity;
  let slowMoSteps = 0;
  for (let i = 0; i < 60; i += 1) {
    slowMoSteps += physics.simAdvance(slowMo, (1 / 60) * 0.05);
    slowMoMin = Math.min(slowMoMin, slowMo.timeScale);
    slowMoMax = Math.max(slowMoMax, slowMo.timeScale);
  }
  physics.simRunFor(slowMoRef, slowMoSteps * physics.SIM_DT);
  const slowMoDrift = Math.abs(slowMo.state.y - slowMoRef.state.y) +
    Math.abs(slowMo.state.qx - slowMoRef.state.qx) +
    Math.abs(slowMo.time - slowMoRef.time);
  check('0.05x slow-mo timeScale stays smoothly ~1.0 without [0, 2.4] jitter and remains deterministic',
    slowMoSteps === 25 && slowMoMin >= 0.95 && slowMoMax <= 1.05 && slowMoDrift <= 1e-12,
    `steps=${slowMoSteps} · scale=[${slowMoMin.toFixed(3)}, ${slowMoMax.toFixed(3)}] · drift=${slowMoDrift.toExponential(1)}`);

  const ref = physics.simCreate(physics.DEFAULTS, { settle: 0 });
  physics.simRunFor(ref, 0.5);
  const refState = [ref.state.y, ref.state.qx, ref.state.qz];
  for (const fps of [60, 30, 12, 10]) {
    const sim = physics.simCreate(physics.DEFAULTS, { settle: 0 });
    while (sim.time < 0.5 - 1e-12) {
      const frameDt = Math.min(1 / fps, 0.5 - sim.time);
      physics.simAdvance(sim, frameDt);
    }
    const steps2 = Math.round(sim.time / physics.SIM_DT);
    physics.simRunFor(ref, 0);
    const refSteps = Math.round(ref.time / physics.SIM_DT);
    const delta = steps2 === refSteps
      ? Math.abs(sim.state.y - refState[0]) + Math.abs(sim.state.qx - refState[1]) + Math.abs(sim.state.qz - refState[2])
      : Infinity;
    check(fps + ' Hz state matches fixed stepping', delta <= 1e-12,
      'steps=' + steps2 + '/' + refSteps + ' delta=' + delta.toExponential(2));
  }
}

function runGeometry() {
  group('geometry');
  const physics = loadPhysics(['geometrySignature', 'geometryRevisionFor', 'setActiveGeometry', 'GEOMETRY_REVISIONS', 'simRetargetReference']);
  const base = Object.assign({}, physics.DEFAULTS);
  const active = physics.setActiveGeometry(base);
  check('active geometry has a numeric revision', Number.isFinite(active) && active > 0, String(active));
  for (let i = 0; i < 70; i += 1) {
    physics.geometryRevisionFor(Object.assign({}, base, { wheelbase: 3.2 + i * 0.001 }));
  }
  check('revision map stays bounded at 64', physics.GEOMETRY_REVISIONS.size <= 64, String(physics.GEOMETRY_REVISIONS.size));
  check('active revision survives 70 insertions', physics.geometryRevisionFor(base) === active, String(physics.geometryRevisionFor(base)));
  const same = physics.geometryRevisionFor(Object.assign({}, base));
  check('same dimensions return same revision', same === active, String(same));

  const sim = physics.simCreate(base, { settle: 0 });
  const model = physics.simBuildModel(sim);
  check('simCreate stamps geometryRevision', sim.geometryRevision === sim.reference.geometryRevision, String(sim.geometryRevision));
  check('simBuildModel carries geometryRevision', model.geometryRevision === sim.reference.geometryRevision, String(model.geometryRevision));
  check('simBuildModel carries physicsRevision', model.physicsRevision === sim.reference.geometryRevision, String(model.physicsRevision));

  const retarget = physics.simCreate(base, { settle: 0 });
  const stateBefore = [retarget.state.x, retarget.state.y, retarget.state.z, retarget.state.qx];
  const contactBefore = JSON.stringify(retarget.contact);
  physics.simRetargetReference(retarget, Object.assign({}, base, { mass: 820 }));
  check('retarget preserves body state', stateBefore.every((value, index) => value === [retarget.state.x, retarget.state.y, retarget.state.z, retarget.state.qx][index]));
  check('retarget preserves contact state', JSON.stringify(retarget.contact) === contactBefore);
  let threw = false;
  try {
    physics.simRetargetReference(retarget, Object.assign({}, base, { wheelbase: 3.90 }));
  } catch (error) {
    threw = /geometryRevision/.test(String(error && error.message));
  }
  check('retarget rejects a different geometry revision', threw);

  const runtime = loadRuntime();
  runtime.CAR.built = true;
  runtime.CAR.geometryRevision = 1;
  runtime.CAR.corners = [];
  runtime.CAR.diag.geometryMismatch = false;
  runtime.updateCar({ geometryRevision: 2 });
  check('updateCar rejects a different generation', runtime.CAR.diag.geometryMismatch === true);
  runtime.CAR.diag.geometryMismatch = false;
  runtime.updateSuspension({ geometryRevision: 2 });
  check('updateSuspension rejects a different generation', runtime.CAR.diag.geometryMismatch === true);
}

function loadUiForSetup(defaults) {
  const source = read('src/js/30-ui.js');
  const factory = new Function('THREE', 'document', 'window', 'state',
    source + '\nreturn { UI, setupSignature, noteSetupChange };');
  return factory(THREE, { querySelector: () => null, querySelectorAll: () => [] }, { innerWidth: 1280 }, Object.assign({}, defaults));
}

function runSelftest() {
  group('selftest');
  const physics = loadPhysics(['runDynamicSelfTests', 'runDynamicSelfTestsChunked']);
  const ui = loadUiForSetup(physics.DEFAULTS);
  let current = Object.assign({}, physics.DEFAULTS);
  let revision = ui.noteSetupChange(current);
  for (const key of ['mass', 'frontWeightPct', 'cgHeight', 'cgLateral', 'wheelbase', 'trackFront', 'trackRear', 'wheelRadius', 'tireWidthF', 'tireWidthR', 'wheelRateF', 'wheelRateR', 'dampingF', 'dampingR', 'arbFront', 'arbRear', 'slope', 'bank', 'friction']) {
    current = Object.assign({}, current, { [key]: physics.DEFAULTS[key] + (typeof physics.DEFAULTS[key] === 'number' ? 0.01 : 0) });
    const next = ui.noteSetupChange(current);
    check('setup revision changes for ' + key, next === revision + 1, String(next));
    revision = next;
  }
  const steerBefore = ui.noteSetupChange(Object.assign({}, current, { steer: 5 }));
  check('steer does not change setup revision', steerBefore === revision, String(steerBefore));
  const unitsBefore = ui.noteSetupChange(Object.assign({}, current, { units: 'kg' }));
  check('units do not change setup revision', unitsBefore === revision, String(unitsBefore));
  const tests = physics.runDynamicSelfTests(physics.DEFAULTS);
  check('dynamic self-tests return 16 checks', tests.length === 16, String(tests.length));
  check('all dynamic self-tests pass', tests.every((test) => test.ok), tests.filter((test) => !test.ok).map((test) => test.name).join(', '));
  check('new low-speed, P1, P2 and P3 checks are present',
    tests.some((test) => test.name === '低速驻车') &&
    tests.some((test) => test.name === '触底限位非负耗散') &&
    tests.some((test) => test.name === '制动分配切换前后先抱死') &&
    tests.some((test) => test.name === '轮胎载荷敏感与摩擦椭圆有界') &&
    tests.some((test) => test.name === '气动下压力平方律与平衡隔离') &&
    tests.some((test) => test.name === '高速稳态巡航与定弯配平'));
  return new Promise((resolve) => {
    const seen = [];
    physics.runDynamicSelfTestsChunked(physics.DEFAULTS, {
      sliceMs: 20,
      onTest: (test) => seen.push(test.name),
      onDone: (chunked) => {
        check('chunked self-tests return 16 checks', chunked.length === 16, String(chunked.length));
        check('chunked self-tests preserve order', seen.length === 16 && seen.join('|') === tests.map((test) => test.name).join('|'), seen.length + ' names');
        resolve();
      }
    });
  });
}

function runAssets() {
  group('assets');
  const runtime = loadRuntime();
  const THREE = loadThree();
  runtime.MAT.steel = new THREE.MeshStandardMaterial({ color: 0xffffff });
  const cached = new THREE.MeshBasicMaterial({ color: 0x00ff00 });
  runtime.CAR.decalCache.set('audit', cached);
  runtime.beginCarBuild();
  for (let i = 0; i < 7; i += 1) runtime.instanceMaterial(new THREE.MeshStandardMaterial({ color: 0x111111 }));
  const container = new THREE.Group();
  for (const material of runtime.CAR.assets.instanceMaterials) {
    container.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), material));
  }
  const sharedMesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), runtime.MAT.steel);
  sharedMesh.geometry.userData.shared = true;
  container.add(sharedMesh);
  container.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), cached));
  const stats = runtime.disposeGroupChildren(container);
  check('seven instance materials are released', stats.materialDisposed === 7, String(stats.materialDisposed));
  check('shared and cached materials are skipped', stats.skipped >= 2 && runtime.MAT.steel.userData.__disposed !== true && cached.userData.__disposed !== true, 'skipped ' + stats.skipped);
  check('non-shared geometry is released', stats.geometryDisposed === 8, String(stats.geometryDisposed));
  check('group is empty after dispose', container.children.length === 0, String(container.children.length));
  check('lastBuild material counts match', runtime.CAR.assets.lastBuild.instanceMaterialCreated === runtime.CAR.assets.lastBuild.instanceMaterialDisposed, JSON.stringify(runtime.CAR.assets.lastBuild));
  const again = runtime.disposeGroupChildren(container);
  check('second dispose is a no-op', again.materialDisposed === 0 && again.geometryDisposed === 0);
}

function runAppLifecycle() {
  group('app-lifecycle');
  const source = read('src/js/40-app.js');
  const makeEmitter = () => {
    const map = new Map();
    return {
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        if (map.has(type)) map.get(type).delete(fn);
      },
      dispatch(type, event = {}) {
        const list = map.get(type);
        if (!list) return;
        for (const fn of Array.from(list)) fn(event);
      },
      count(type) {
        return map.has(type) ? map.get(type).size : 0;
      }
    };
  };

  let rafId = 0;
  const rafQueue = new Map();
  let renderErrorCount = 0;
  let oscDrawCalls = 0;
  let fatalCalls = 0;
  let toastMessages = [];

  const winEmitter = makeEmitter();
  const docEmitter = makeEmitter();
  const canvasEmitter = makeEmitter();
  const errorScreen = { hidden: true };
  const errorMessage = { textContent: '' };

  const windowMock = {
    addEventListener: winEmitter.addEventListener,
    removeEventListener: winEmitter.removeEventListener,
    setTimeout: () => 1,
    clearTimeout: () => {},
    FSApp: null
  };
  const documentMock = {
    readyState: 'loading',
    hidden: false,
    documentElement: { dataset: {} },
    addEventListener: docEmitter.addEventListener,
    removeEventListener: docEmitter.removeEventListener,
    getElementById: (id) => (id === 'errorScreen' ? errorScreen : id === 'errorMessage' ? errorMessage : null)
  };
  const S = {
    scene: { updateMatrixWorld: () => {} },
    roadGroup: { quaternion: { copy: () => {} }, updateMatrixWorld: () => {} },
    carRoot: {},
    camera: {},
    renderer: {
      domElement: {
        addEventListener: canvasEmitter.addEventListener,
        removeEventListener: canvasEmitter.removeEventListener
      },
      render: () => {
        if (renderErrorCount > 0) {
          renderErrorCount -= 1;
          throw new Error('simulated render failure');
        }
      }
    }
  };
  const UI = {
    initialized: true,
    frameCount: 0,
    lastModel: null,
    selfTests: [],
    selfTestCache: { staticTests: [], runs: { static: 0, dynamic: 0 } },
    refreshTelemetry: () => {},
    refreshSelfTests: () => {},
    refreshLabelContent: () => {},
    updateLabelPositions: () => {},
    syncSimControls: () => {}
  };
  const OSC = { dirty: false };
  const SIM = {
    running: false,
    accumulator: 0,
    droppedTime: 0,
    reference: { geometryRevision: 1, physicsSignature: '' },
    geometryRevision: 1,
    state: { qx: 0, qy: 0, qz: 0, qw: 1 }
  };
  const CAR = { assets: { lastTeardown: { ok: true } }, diag: {} };
  const CAMERA = { theta: 0, phi: 0, zoom: 5, projection: 'perspective', preset: 'threeQuarter', mode: 'preset', target: { toArray: () => [0, 0, 0] } };

  const factory = new Function(
    'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame', 'console',
    'THREE', 'S', 'UI', 'OSC', 'SIM', 'CAR', 'CAMERA', 'RIG_CONFIG', 'state', 'APP_VERSION', 'SIM_DT',
    'clamp', 'nearly', 'cloneState', 'cloneRigConfig', 'loadPersistedState', 'syncRigFromFlat',
    'initScene', 'simCreate', 'simBuildModel', 'buildCar', 'applyXray', 'updateCar', 'updateOverlays',
    'initUI', 'syncControlsFromState', 'persistState', 'updateCamera', 'oscDraw', 'showToast',
    'teardownUI', 'teardownScene', 'setCameraPreset', 'setCameraProjection', 'cameraDistance', 'cameraFramingProbe',
    'getCarDiagnostics', 'solverStateOf', 'geometryRevisionFor', 'simAdvance',
    source + '\nreturn { boot, animate, disposeApp, getLifecycle: () => window.FSApp.getSnapshot().lifecycle };'
  );

  const app = factory(
    windowMock, documentMock, { now: () => 100 },
    (cb) => { rafId += 1; rafQueue.set(rafId, cb); return rafId; },
    (id) => { rafQueue.delete(id); },
    { info: () => {}, warn: () => {}, error: () => { fatalCalls += 1; } },
    THREE, S, UI, OSC, SIM, CAR, CAMERA,
    { spec: {}, setup: {}, condition: {}, input: {}, view: {} },
    { playbackRate: 1, regime: 'static', steer: 0 },
    '0.8.0', 1 / 500,
    (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
    (a, b, e = 1e-7) => Math.abs(a - b) <= e,
    (s) => Object.assign({}, s),
    (r) => Object.assign({}, r),
    () => null, () => {},
    () => {}, () => SIM, () => ({ frame: { q: {} }, loads: [0, 0, 0, 0], rawLoads: [0, 0, 0, 0], levelLoads: [0, 0, 0, 0], poseDeg: { pitch: 0, roll: 0, yaw: 0 }, travelMm: [0, 0, 0, 0], arbRate: { front: 0, rear: 0 }, heave: 0 }),
    () => {}, () => {}, () => {}, () => {},
    () => {}, () => {}, () => {}, () => {},
    () => { oscDrawCalls += 1; OSC.dirty = false; },
    (msg) => { toastMessages.push(msg); },
    () => {}, () => ({ ok: true }),
    () => {}, () => {}, () => 5, () => ({}),
    () => ({}), () => 'ok', () => 1,
    (sim, dt) => {
      if (!sim.running) return 0;
      if (dt > 0.5) sim.droppedTime += dt - 0.5;
      return 1;
    }
  );

  const runNextFrame = (ts) => {
    const entries = Array.from(rafQueue.entries());
    if (!entries.length) return false;
    const [id, cb] = entries[0];
    rafQueue.delete(id);
    cb(ts);
    return true;
  };

  app.boot();
  check('boot registers visibilitychange and webglcontext listeners',
    docEmitter.count('visibilitychange') === 1 &&
      canvasEmitter.count('webglcontextlost') === 1 &&
      canvasEmitter.count('webglcontextrestored') === 1,
    `vis=${docEmitter.count('visibilitychange')} lost=${canvasEmitter.count('webglcontextlost')}`);

  // 1. OSC.dirty flushes while simulation is paused (visualAdvanced === false after first frame).
  runNextFrame(1000);
  OSC.dirty = true;
  const oscBefore = oscDrawCalls;
  runNextFrame(1060);
  check('paused frame flushes OSC.dirty outside visualAdvanced',
    oscDrawCalls === oscBefore + 1 && OSC.dirty === false,
    `calls=${oscDrawCalls}`);

  // 2. visibilitychange cancels rAF while hidden and resumes with dt=0 (zero droppedTime).
  SIM.running = true;
  documentMock.hidden = true;
  docEmitter.dispatch('visibilitychange');
  const hiddenCancelled = rafQueue.size === 0;
  documentMock.hidden = false;
  docEmitter.dispatch('visibilitychange');
  const resumedScheduled = rafQueue.size === 1;
  runNextFrame(25000); // 24 seconds later
  check('visibilitychange resets frame clock so backgrounding adds zero droppedTime',
    hiddenCancelled && resumedScheduled && SIM.droppedTime === 0,
    `hiddenCancelled=${hiddenCancelled} resumed=${resumedScheduled} dropped=${SIM.droppedTime}`);

  // 3. webglcontextlost pauses rAF and webglcontextrestored resumes it.
  let prevented = false;
  canvasEmitter.dispatch('webglcontextlost', { preventDefault: () => { prevented = true; } });
  const afterLost = { prevented, queued: rafQueue.size, lost: app.getLifecycle().contextLost };
  canvasEmitter.dispatch('webglcontextrestored');
  const afterRestored = { queued: rafQueue.size, lost: app.getLifecycle().contextLost };
  check('webglcontextlost/restored pauses and resumes the render loop cleanly',
    afterLost.prevented && afterLost.queued === 0 && afterLost.lost === true &&
      afterRestored.queued === 1 && afterRestored.lost === false,
    JSON.stringify({ afterLost, afterRestored }));

  // 4. Transient single-frame render error recovers; 5 consecutive errors trip circuit breaker.
  renderErrorCount = 1;
  runNextFrame(25016);
  const afterSingleErr = { queued: rafQueue.size, errs: app.getLifecycle().consecutiveFrameErrors };
  runNextFrame(25032);
  const afterRecovered = { queued: rafQueue.size, errs: app.getLifecycle().consecutiveFrameErrors };
  check('transient animate() error keeps loop alive and resets error count on recovery',
    afterSingleErr.queued === 1 && afterSingleErr.errs === 1 &&
      afterRecovered.queued === 1 && afterRecovered.errs === 0,
    JSON.stringify({ afterSingleErr, afterRecovered }));

  renderErrorCount = 10;
  for (let i = 0; i < 5; i += 1) runNextFrame(25100 + i * 16);
  const afterBreaker = { queued: rafQueue.size, running: SIM.running, screenShown: errorScreen.hidden === false, errs: app.getLifecycle().consecutiveFrameErrors };
  check('5 consecutive animate() errors trip circuit breaker, pause sim and show error screen',
    afterBreaker.queued === 0 && afterBreaker.running === false && afterBreaker.screenShown && afterBreaker.errs === 5,
    JSON.stringify(afterBreaker));

  // 5. disposeApp removes visibilitychange & webglcontext listeners.
  app.disposeApp();
  check('disposeApp removes visibilitychange and webglcontext listeners',
    docEmitter.count('visibilitychange') === 0 &&
      canvasEmitter.count('webglcontextlost') === 0 &&
      canvasEmitter.count('webglcontextrestored') === 0,
    `vis=${docEmitter.count('visibilitychange')} lost=${canvasEmitter.count('webglcontextlost')}`);
}

function runOscilloscopeRing() {
  group('oscilloscope-ring');
  const source = read('src/js/32-oscilloscope.js');
  const factory = new Function(
    'window', 'document', 'performance', 'state', 'GRAVITY', 'clamp', '$$',
    source + '\nreturn { OSC, OSC_CAPACITY, oscResetBuffer, oscRecordSample, oscGetState, oscPinBaselineA, oscComputeSummary };'
  );
  const osc = factory(
    { devicePixelRatio: 1 },
    { getElementById: () => null },
    { now: () => 0 },
    { units: 'N', tireCompound: 'C3', brakeBias: 56, wheelRateF: 140, wheelRateR: 160, arbFront: 60, arbRear: 60 },
    9.80665,
    (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
    () => []
  );
  osc.oscResetBuffer();
  check('empty buffer oscPinBaselineA returns false', osc.oscPinBaselineA() === false);

  const mkSample = (idx) => ({
    t: idx * 0.01,
    heaveMm: 0, pitchDeg: 0, rollDeg: 0, rhF: 30, rhR: 45,
    loads: [1900, 1900, 2100, 2100],
    roadMm: [0, 0, 0, 0], travelMm: [0, 0, 0, 0], remGapMm: [50, 50, 55, 55],
    springF: [1900, 1900, 2100, 2100], damperF: [0, 0, 0, 0], arbF: [0, 0, 0, 0], bumpF: [0, 0, 0, 0],
    speedKph: 0, wheelKph: [0, 0, 0, 0], accelLongG: 0, accelLatG: 0, yawRateDeg: 0, understeerDeg: 0,
    lockWheel: null, steerDeg: 0, posX: 0, posZ: 0, lifted: false, bottomed: false
  });
  for (let i = 0; i < 1500; i += 1) osc.oscRecordSample(mkSample(i));
  check('100 Hz oscRecordSample defers summary via summaryDirty instead of computing per-sample',
    osc.OSC.summaryDirty === true && osc.OSC.lastSummary === null,
    `dirty=${osc.OSC.summaryDirty} last=${osc.OSC.lastSummary}`);
  const st = osc.oscGetState();
  check('ring buffer caps live samples at OSC_CAPACITY and lazily computes summary on read',
    st.ringCount === osc.OSC_CAPACITY && st.samplesCount === osc.OSC_CAPACITY &&
      Boolean(st.summary) && st.summary.samples === osc.OSC_CAPACITY && osc.OSC.summaryDirty === false,
    `ring=${st.ringCount} samples=${st.samplesCount}`);
  check('non-empty buffer oscPinBaselineA returns true', osc.oscPinBaselineA() === true && osc.oscGetState().hasBaselineA === true);
}

function runReplayEngine() {
  group('replay-engine');
  const physics = loadPhysics([
    'PLAYBACK_RATES', 'normalizePlaybackRate',
    'simCaptureReplaySnapshot', 'simBuildReplayModel', 'SIM_SAMPLE_STRIDE'
  ]);
  check('PLAYBACK_RATES expands to [0.05, 0.1, 0.25, 0.5, 1, 2]',
    JSON.stringify(physics.PLAYBACK_RATES) === JSON.stringify([0.05, 0.1, 0.25, 0.5, 1, 2]),
    JSON.stringify(physics.PLAYBACK_RATES));
  check('normalizePlaybackRate snaps cleanly across 0.05..2',
    physics.normalizePlaybackRate(0.05) === 0.05 &&
      physics.normalizePlaybackRate(0.1) === 0.1 &&
      physics.normalizePlaybackRate(0.25) === 0.25 &&
      physics.normalizePlaybackRate(0.5) === 0.5 &&
      physics.normalizePlaybackRate(1) === 1 &&
      physics.normalizePlaybackRate(2) === 2 &&
      physics.normalizePlaybackRate(0.01) === 0.05 &&
      physics.normalizePlaybackRate(5) === 2 &&
      physics.normalizePlaybackRate(NaN) === 1,
    'ok');

  const sim = physics.simCreate(physics.DEFAULTS, { settle: 0.5 });
  const control = physics.simCreate(physics.DEFAULTS, { settle: 0.5 });
  const samples = [];
  sim.onSample = (s) => samples.push(s);
  physics.simApplyImpulse(sim, 'roll', 1.2);
  physics.simApplyImpulse(control, 'roll', 1.2);
  physics.simRunFor(sim, 0.5);
  physics.simRunFor(control, 0.5);

  check('100 Hz sampling attaches immutable replay snapshots',
    samples.length >= 48 && samples.every((s) => s.replay && s.replay.state && Array.isArray(s.replay.cornerSeed) && Array.isArray(s.replay.roadHeight)),
    samples.length + ' samples');

  // Snapshot live solver state, time & seeds before non-destructive replay evaluation.
  const liveBefore = {
    time: sim.time,
    state: Object.assign({}, sim.state, {
      wheelOmega: sim.state.wheelOmega.slice(),
      wheelAngle: sim.state.wheelAngle.slice()
    }),
    seeds: sim.cornerSeed.map((s) => (s ? Object.assign({}, s) : null)),
    ratios: sim.cornerRatio.slice()
  };

  let peakIdx = 0;
  let peakRoll = -1;
  for (let i = 0; i < samples.length; i += 1) {
    if (Math.abs(samples[i].rollDeg) > peakRoll) {
      peakRoll = Math.abs(samples[i].rollDeg);
      peakIdx = i;
    }
  }
  const replayModel = physics.simBuildReplayModel(sim, samples[peakIdx].replay, physics.DEFAULTS, { index: peakIdx });
  // Scrub several other frames to stress seed restoration.
  physics.simBuildReplayModel(sim, samples[0].replay, physics.DEFAULTS, { index: 0 });
  physics.simBuildReplayModel(sim, samples[samples.length - 1].replay, physics.DEFAULTS, { index: samples.length - 1 });

  check('simBuildReplayModel reproduces exact historical timestamp, roll, torsion & ARB torques with 0.0 N osc-replay delta',
    replayModel && replayModel.replay && replayModel.replay.active === true &&
      replayModel.sim.running === false &&
      Math.abs(replayModel.sim.time - samples[peakIdx].t) <= 1e-12 &&
      Math.abs(replayModel.poseDeg.roll - samples[peakIdx].rollDeg) <= 1e-9 &&
      Math.abs(replayModel.dampingForce[0] - samples[peakIdx].damperF[0]) <= 1e-9 &&
      Math.abs(replayModel.arbForce[0] - samples[peakIdx].arbF[0]) <= 1e-9 &&
      Math.abs(replayModel.springForce[0] - samples[peakIdx].springF[0]) <= 1e-9 &&
      Math.abs(replayModel.bumpStopForce[0] - samples[peakIdx].bumpF[0]) <= 1e-9 &&
      Array.isArray(replayModel.torsionTorqueNm) && replayModel.torsionTorqueNm.length === 4 &&
      replayModel.torsionTorqueNm.every((v) => Number.isFinite(v) && v >= 0) &&
      replayModel.arbTorqueNm && Number.isFinite(replayModel.arbTorqueNm.front) && Number.isFinite(replayModel.arbTorqueNm.rear),
    `peakIdx=${peakIdx} t=${replayModel.sim.time.toFixed(3)} roll=${replayModel.poseDeg.roll.toFixed(2)}° ΔFd=${Math.abs(replayModel.dampingForce[0] - samples[peakIdx].damperF[0]).toExponential(1)}`);

  const seedUnchanged = JSON.stringify(sim.cornerSeed) === JSON.stringify(liveBefore.seeds) &&
    JSON.stringify(sim.cornerRatio) === JSON.stringify(liveBefore.ratios);
  const stateUnchanged = sim.time === liveBefore.time &&
    sim.state.x === liveBefore.state.x && sim.state.y === liveBefore.state.y &&
    sim.state.qw === liveBefore.state.qw && sim.state.qx === liveBefore.state.qx &&
    sim.state.wx === liveBefore.state.wx && sim.state.wz === liveBefore.state.wz;
  check('replay scrubbing never mutates live solver state, time or corner seeds (O1)',
    seedUnchanged && stateUnchanged,
    `seeds=${seedUnchanged} state=${stateUnchanged}`);

  // Continuing live integration after scrubbing must match untouched control bit-for-bit.
  physics.simRunFor(sim, 0.1);
  physics.simRunFor(control, 0.1);
  const drift = Math.abs(sim.state.y - control.state.y) +
    Math.abs(sim.state.qx - control.state.qx) +
    Math.abs(sim.state.wx - control.state.wx) +
    Math.abs(sim.time - control.time);
  check('continued live physics after replay scrubbing matches untouched control (<= 1e-12)',
    drift <= 1e-12,
    'drift=' + drift.toExponential(2));

  // Deterministic +10 ms single-step = exact 5 substeps of SIM_DT.
  const tBeforeStep = sim.time;
  const substeps = Math.round(0.01 / physics.SIM_DT);
  for (let i = 0; i < substeps; i += 1) physics.simStep(sim, physics.SIM_DT);
  check('deterministic +10 ms single-step advances sim.time by exact 0.010 s',
    substeps === 5 && Math.abs((sim.time - tBeforeStep) - 0.01) <= 1e-12,
    `dt=${(sim.time - tBeforeStep).toFixed(6)} s`);

  // P3-8: Replay snapshot captures & restores sim.trim cleanly inside try/finally (O1-safe).
  const cruiseSrc = Object.assign({}, physics.DEFAULTS, {
    venue: 'provingGround', regime: 'cruise', speedKph: 240
  });
  const cruiseSim = physics.simCreate(cruiseSrc, { settle: 0 });
  const cruiseSamples = [];
  cruiseSim.onSample = (s) => cruiseSamples.push(s);
  physics.simRunFor(cruiseSim, 0.05);
  const liveTrimThrottle = cruiseSim.trim && cruiseSim.trim.u0 ? cruiseSim.trim.u0.throttle : 0;
  const midSnap = cruiseSamples[cruiseSamples.length - 1].replay;
  cruiseSim.trim = null;
  const trimReplayModel = physics.simBuildReplayModel(cruiseSim, midSnap, cruiseSrc, { index: cruiseSamples.length - 1 });
  check('simBuildReplayModel restores captured sim.trim for exact cruise throttleEff and preserves live sim.trim in finally',
    liveTrimThrottle > 0.1 &&
      Boolean(midSnap && midSnap.trim && midSnap.trim.u0) &&
      Math.abs(trimReplayModel.sim.throttleEff - liveTrimThrottle) < 1e-6 &&
      cruiseSim.trim === null,
    `liveTrim=${liveTrimThrottle.toFixed(4)} · replayThrottle=${trimReplayModel.sim.throttleEff.toFixed(4)} · liveTrimAfter=${cruiseSim.trim}`);

  // P3-7: Impulse loop-wrap boundary agrees between live state and recorded 100 Hz snapshot at exact t = cycleEnd.
  const loopSim = physics.simCreate(physics.DEFAULTS, { settle: 0 });
  const loopSamples = [];
  loopSim.onSample = (s) => loopSamples.push(s);
  const loopExc = physics.simStartExcitation(loopSim, 'impulseHeave', { loop: true });
  const cycleEnd = loopExc.duration + loopExc.tailDuration;
  physics.simRunFor(loopSim, cycleEnd);
  const liveAtWrap = physics.simBuildModel(loopSim, physics.DEFAULTS);
  const lastLoopSample = loopSamples[loopSamples.length - 1];
  const snapAtWrap = physics.simBuildReplayModel(loopSim, lastLoopSample.replay, physics.DEFAULTS, { index: loopSamples.length - 1 });
  check('impulseHeave loop-wrap at exact t = cycleEnd matches between live model and recorded 100 Hz snapshot',
    Math.abs(loopSim.time - cycleEnd) <= 1e-9 &&
      Math.abs(lastLoopSample.t - cycleEnd) <= 1e-9 &&
      liveAtWrap.excitation && liveAtWrap.excitation.cycleCount === 2 &&
      snapAtWrap.excitation && snapAtWrap.excitation.cycleCount === 2 &&
      liveAtWrap.sim.impulse === '垂向脉冲' &&
      snapAtWrap.sim.impulse === '垂向脉冲',
    `t=${loopSim.time.toFixed(3)} · live=(c${liveAtWrap.excitation && liveAtWrap.excitation.cycleCount},${liveAtWrap.sim.impulse}) · snap=(c${snapAtWrap.excitation && snapAtWrap.excitation.cycleCount},${snapAtWrap.sim.impulse})`);
}

async function main() {
  runFrame();
  runGeometry();
  await runSelftest();
  runAssets();
  runAppLifecycle();
  runOscilloscopeRing();
  runReplayEngine();
  console.log('\n' + (failures ? 'FAIL  ' + failures + ' check(s) failed' : 'PASS') + '  ' + checks + '/' + checks + ' checks');
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error('ERROR', error && error.stack ? error.stack : error);
  process.exitCode = 2;
});
