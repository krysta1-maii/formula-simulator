#!/usr/bin/env node
/**
 * Focused regressions for the 2026-11-24 physics review.
 * Covers F-01, F-02, F-06, F-14, F-15, F-19 and legacy storage inputs.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT, loadPhysics, loadThree, makeSetup, mulberry32 } from './audit/_harness.mjs';

const api = loadPhysics([
  'evalSawtoothBurst',
  'trimResidualNorm',
  'trimCreateScratchSim',
  'trimEvaluateCandidate',
  'suspWheelSteer',
  'TIRE_V_EPS'
]);

let checks = 0;
let failures = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (ok) {
    console.log('  ok   ' + name + (detail ? '  [' + detail + ']' : ''));
  } else {
    failures += 1;
    console.error('  FAIL ' + name + (detail ? '  [' + detail + ']' : ''));
  }
}
function maxAbs(values) {
  return Math.max(...values.map((value) => Math.abs(value)));
}
function finiteBody(sim) {
  const s = sim.state;
  return [
    s.x, s.y, s.z, s.vx, s.vy, s.vz,
    s.qw, s.qx, s.qy, s.qz, s.wx, s.wy, s.wz,
    ...s.wheelOmega
  ].every(Number.isFinite);
}
function actualFrontSteerDeg(sim) {
  const ev = api.simEvaluate(sim);
  return [0, 1].map((i) => (
    ev.corners[i].solved ? api.suspWheelSteer(ev.corners[i].solved.wheelQuat) * 180 / Math.PI : NaN
  ));
}
function startLaunch(sim) {
  api.simStartExcitation(sim, 'launch');
  for (let i = 0; i < 10; i += 1) api.simStep(sim);
}
function trimResidual6(source, trim) {
  const reference = api.computeStatic(source);
  const scratch = api.trimCreateScratchSim(reference, source);
  const z = [
    trim.x0.heave, trim.x0.pitch, trim.x0.roll,
    trim.x0.betaRad, trim.u0.rackShift, trim.u0.throttle
  ];
  return api.trimEvaluateCandidate(
    scratch, trim.speedKph / 3.6, trim.x0.yawRate, z, trim.regime === 'corner'
  ).res6;
}

console.log('FS-01 focused physics review regressions');

console.log('\n[1] F-01 corner -> static / launch / cruise / geometry reset');
{
  const cornerSource = makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 180, targetLatG: 1.6, turnRadiusM: 0
  });
  const staticSource = makeSetup(api, {
    venue: 'provingGround', regime: 'static', speedKph: 0, targetLatG: 0, turnRadiusM: 0,
    steer: 0, steerDeg: 0, throttle: 0, brake: 0
  });
  const sim = api.simCreate(cornerSource, { settle: 0 });
  check('corner seed has a non-zero trim and rack',
    sim.trim && sim.trim.feasible && Math.abs(sim.rackShift) > 1e-5,
    'rack=' + (sim.rackShift * 1000).toFixed(6) + ' mm');

  api.simReset(sim, staticSource, { settle: 0 });
  const freshStatic = api.simCreate(staticSource, { settle: 0 });
  const resetSteer = actualFrontSteerDeg(sim);
  const freshStaticSteer = actualFrontSteerDeg(freshStatic);
  check('static reset clears trim, displayed steer, rack and physical wheel steer',
    sim.trim === null && sim.steerApplied === 0 && sim.rackShift === 0 &&
    resetSteer.every(Number.isFinite) &&
    maxAbs(resetSteer.map((v, i) => v - freshStaticSteer[i])) < 1e-10,
    'steer=' + resetSteer.map((v) => v.toExponential(2)).join('/') + ' deg');

  const freshLaunch = api.simCreate(staticSource, { settle: 0 });
  startLaunch(sim);
  startLaunch(freshLaunch);
  const resetLaunchSteer = actualFrontSteerDeg(sim);
  const freshLaunchSteer = actualFrontSteerDeg(freshLaunch);
  check('corner -> launch matches a fresh static simulation after ten steps',
    sim.trim === null && sim.rackShift === freshLaunch.rackShift &&
    maxAbs(resetLaunchSteer.map((v, i) => v - freshLaunchSteer[i])) < 1e-10,
    'rack=' + (sim.rackShift * 1000).toFixed(6) + ' mm');

  const rebuiltSource = makeSetup(api, { ...staticSource, wheelbase: 3.70 });
  api.simReset(sim, cornerSource, { settle: 0 });
  api.simReset(sim, rebuiltSource, { settle: 0 });
  const rebuiltFresh = api.simCreate(rebuiltSource, { settle: 0 });
  const rebuiltSteer = actualFrontSteerDeg(sim);
  const rebuiltFreshSteer = actualFrontSteerDeg(rebuiltFresh);
  check('corner -> geometry rebuild clears stale rack and matches fresh wheel poses',
    sim.trim === null && sim.rackShift === 0 &&
    maxAbs(rebuiltSteer.map((v, i) => v - rebuiltFreshSteer[i])) < 1e-10,
    'wheelbase=' + sim.reference.dims.L.toFixed(2) + ' m');

  const cruiseSource = makeSetup(api, { ...staticSource, regime: 'cruise', speedKph: 180 });
  api.simReset(sim, cornerSource, { settle: 0 });
  api.simReset(sim, cruiseSource, { settle: 0 });
  check('corner -> straight cruise does not inherit corner steer',
    sim.trim && sim.trim.feasible && sim.trim.u0.steerDeg === 0 &&
    sim.steerApplied === 0 && sim.rackShift === 0,
    'rack=' + (sim.rackShift * 1000).toFixed(6) + ' mm');
}

console.log('\n[2] F-02 cruise domain and full six-component residuals');
{
  const unsupportedCases = [
    [{ slope: 5 }, '坡度'],
    [{ bank: 5 }, '横坡'],
    [{ cgLateral: 0.12 }, '横向质心偏移'],
    [{ slope: -3, bank: 4, cgLateral: -0.08 }, '坡度']
  ];
  for (const [patch, label] of unsupportedCases) {
    const source = makeSetup(api, {
      venue: 'provingGround', regime: 'cruise', speedKph: 180, ...patch
    });
    const trim = api.computeTrim(source);
    check('unsupported cruise ' + label + ' is explicitly infeasible',
      !trim.feasible && trim.reason === 'unsupported' && trim.limitAxle === null &&
      trim.limitLabel.includes(label),
      'reason=' + trim.reason + ' · residual=' + trim.residual.toFixed(6) + ' · ' + trim.limitLabel);
  }

  let lowSpeedBad = [];
  let lowSpeedWorst = 0;
  for (const speedKph of [0.2, 0.5, 1, 2, 3, 5, 120, 300]) {
    const source = makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph });
    const trim = api.computeTrim(source);
    if (!trim.feasible) {
      lowSpeedBad.push(speedKph + ':' + trim.reason);
      continue;
    }
    const residual = trimResidual6(source, trim);
    const worst = maxAbs(residual);
    lowSpeedWorst = Math.max(lowSpeedWorst, worst);
    if (!(worst < 0.5)) {
      lowSpeedBad.push(speedKph + ':res6=' + worst);
    }
  }
  check('supported low/high-speed feasible cruise results check all six residuals',
    lowSpeedBad.length === 0,
    'worst=' + lowSpeedWorst.toExponential(3) + (lowSpeedBad.length ? ' · ' + lowSpeedBad.join(', ') : ''));

  const rng = mulberry32(20261124);
  let feasibleCount = 0;
  let unsupportedCount = 0;
  let worstCruise = 0;
  let worstCorner = 0;
  const bad = [];
  for (let i = 0; i < 120; i += 1) {
    const isCorner = rng() > 0.5;
    const isLevel = i % 2 === 0;
    const slope = isLevel ? 0 : (rng() * 2 - 1) * 6;
    const bank = isLevel ? 0 : (rng() * 2 - 1) * 6;
    const cgLateral = isLevel && !isCorner ? 0 : (rng() * 2 - 1) * 0.12;
    const source = makeSetup(api, {
      venue: 'provingGround',
      regime: isCorner ? 'corner' : 'cruise',
      speedKph: 40 + rng() * 260,
      targetLatG: isCorner ? (rng() * 2 - 1) * 2.8 : 0,
      slope,
      bank,
      cgLateral,
      aeroLevel: rng() * 100,
      aeroBalance: 38 + rng() * 14
    });
    const trim = api.computeTrim(source);
    if (!isLevel) {
      if (trim.feasible || trim.reason !== 'unsupported') {
        bad.push(i + ':tilted-' + (isCorner ? 'corner' : 'cruise') + ':' + trim.reason);
      } else {
        unsupportedCount += 1;
      }
      continue;
    }
    if (!trim.feasible) {
      if (trim.reason === 'unsupported') unsupportedCount += 1;
      continue;
    }
    feasibleCount += 1;
    const residual = trimResidual6(source, trim);
    const worst = maxAbs(residual);
    if (trim.regime === 'cruise') worstCruise = Math.max(worstCruise, worst);
    else worstCorner = Math.max(worstCorner, worst);
    const limit = trim.regime === 'cruise' ? 0.5 : 2.0;
    if (!(worst < limit) || !Number.isFinite(worst)) bad.push(i + ':' + trim.regime + ':' + worst);
  }
  check('random feasible cruise/corner results have no unchecked Fz/My and tilted planes return unsupported',
    bad.length === 0 && feasibleCount > 0 && unsupportedCount > 0,
    'feasible=' + feasibleCount + ' · unsupported=' + unsupportedCount +
    ' · cruise=' + worstCruise.toExponential(2) + ' · corner=' + worstCorner.toExponential(2) +
    (bad.length ? ' · ' + bad.slice(0, 3).join(', ') : ''));
}

console.log('\n[3] F-06 sawtooth displacement / derivative consistency');
{
  const t0 = 0.05;
  const burst = 0.75;
  const freqHz = 8;
  const ampM = 0.018;
  const h = 1e-7;
  let platformCount = 0;
  let differentiableCount = 0;
  let platformBad = 0;
  let worstError = 0;
  let worstTime = 0;
  for (let i = 1; i < 1500; i += 1) {
    const t = t0 + burst * i / 1500;
    const center = api.evalSawtoothBurst(t, t0, burst, freqHz, ampM);
    const before = api.evalSawtoothBurst(t - h, t0, burst, freqHz, ampM);
    const after = api.evalSawtoothBurst(t + h, t0, burst, freqHz, ampM);
    if (center.y === 0 && before.y === 0 && after.y === 0) {
      platformCount += 1;
      if (center.dy !== 0) platformBad += 1;
      continue;
    }
    if (center.y > 0 && before.y > 0 && after.y > 0) {
      differentiableCount += 1;
      const numerical = (after.y - before.y) / (2 * h);
      const error = Math.abs(center.dy - numerical);
      if (error > worstError) {
        worstError = error;
        worstTime = t;
      }
    }
  }
  check('every sampled clipped platform has exactly zero road velocity',
    platformBad === 0 && platformCount > 100,
    'platform=' + platformCount + ' · bad=' + platformBad);
  check('analytic road velocity matches centered differences away from kinks',
    differentiableCount > 500 && worstError < 2e-6,
    'smooth=' + differentiableCount + ' · maxError=' + worstError.toExponential(3) +
    ' m/s @ ' + worstTime.toFixed(6) + ' s');
}

console.log('\n[4] F-14 exact wheel-speed inversion on both signs and all branches');
{
  const speeds = [-20, -3, -0.800001, -0.8, -0.799999, -0.6, -0.2, 0,
    0.2, 0.6, 0.799999, 0.8, 0.800001, 3, 20];
  const kappas = [-0.95, -0.92, -0.5, -0.1, 0, 0.1, 0.5, 0.9, 0.92];
  const radii = [0.31, 0.36, 0.39];
  const bad = [];
  let count = 0;
  let worst = 0;
  for (const vLong of speeds) {
    for (const kappa of kappas) {
      for (const radius of radii) {
        const omega = api.trimOmegaFromKappa(vLong, kappa, radius);
        const vWheel = omega * radius;
        const denominator = Math.max(Math.abs(vLong), Math.abs(vWheel), api.TIRE_V_EPS);
        const actual = Math.max(-2, Math.min(2, (vWheel - vLong) / denominator));
        const error = Math.abs(actual - kappa);
        count += 1;
        worst = Math.max(worst, error);
        if (!Number.isFinite(omega) || error > 2e-10) {
          bad.push({ vLong, kappa, radius, omega, actual });
        }
      }
    }
  }
  check('405 positive/negative and branch-boundary inversions back-substitute exactly',
    bad.length === 0 && count === 405,
    'count=' + count + ' · maxError=' + worst.toExponential(3) +
    (bad.length ? ' · ' + JSON.stringify(bad[0]) : ''));
  const example = api.trimOmegaFromKappa(0.6, 0.9, 0.36) * 0.36;
  check('review example v=0.6, kappa=0.9 selects the vWheel branch',
    Math.abs(example - 6.0) < 1e-10,
    'vWheel=' + example.toFixed(12) + ' m/s');
}

console.log('\n[5] F-15 non-finite recovery preserves frame time accounting');
{
  const sim = api.simCreate(makeSetup(api, { regime: 'static', speedKph: 0 }), { settle: 0 });
  sim.state.vy = NaN;
  const steps = api.simAdvance(sim, 0.02);
  check('recovery returns a finite body and executes the accepted fixed steps',
    sim.flags.recovered && finiteBody(sim) && steps === 10 &&
    Math.abs(sim.time - 0.02) < 1e-12,
    'steps=' + steps + ' · time=' + sim.time);
  check('recovery never creates negative accumulator or loses dropped-time accounting',
    sim.accumulator >= 0 && sim.accumulator < api.SIM_DT &&
    sim.droppedTime === 0 && Math.abs(sim.lastAdvance - 0.02) < 1e-12,
    'accumulator=' + sim.accumulator + ' · dropped=' + sim.droppedTime +
    ' · advance=' + sim.lastAdvance);
}

console.log('\n[6] F-19 residual norm rejects every non-finite component');
{
  check('NaN and Infinity propagate as an infinite residual norm',
    api.trimResidualNorm([NaN]) === Infinity &&
    api.trimResidualNorm([5, NaN]) === Infinity &&
    api.trimResidualNorm([0, Infinity]) === Infinity &&
    api.trimResidualNorm([0, -Infinity]) === Infinity,
    '[5, NaN]=' + api.trimResidualNorm([5, NaN]));
  check('ordinary finite residual norms remain unchanged',
    api.trimResidualNorm([]) === 0 && api.trimResidualNorm([3, -5, 4]) === 5);
}

console.log('\n[7] legacy persistence strips all runtime controls and excitation');
{
  const storage = new Map([
    ['fs01.dynamic.setup.v1', JSON.stringify({
      slope: 3,
      steer: 4,
      steerDeg: 4,
      throttle: 0.8,
      brake: 0.25,
      excitation: { kind: 'heaveSweep', startTime: 12 }
    })]
  ]);
  const localStorage = {
    getItem: (key) => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => storage.set(key, String(value))
  };
  const coreSource = readFileSync(join(ROOT, 'src/js/00-core.js'), 'utf8');
  const core = new Function('THREE', 'localStorage',
    coreSource + '\nreturn { loadPersistedState };')(loadThree(), localStorage);
  const loaded = core.loadPersistedState();
  check('legacy setup fields survive but steering, pedals and excitation reset',
    loaded && loaded.slope === 3 && loaded.steer === 0 && loaded.steerDeg === 0 &&
    loaded.throttle === 0 && loaded.brake === 0 && loaded.excitation == null,
    loaded ? 'slope=' + loaded.slope + ' · steer=' + loaded.steerDeg +
      ' · throttle=' + loaded.throttle + ' · brake=' + loaded.brake : 'null');
}

console.log('\n[8] P1-6 clean v0.7.0 -> v0.8.0 fs01.rig.setup.v2 migration & schemaVersion');
{
  const loadCoreWithStorage = (entries) => {
    const map = new Map(entries);
    const localStorage = {
      getItem: (key) => map.has(key) ? map.get(key) : null,
      setItem: (key, value) => map.set(key, String(value))
    };
    const coreSource = readFileSync(join(ROOT, 'src/js/00-core.js'), 'utf8');
    const core = new Function('THREE', 'localStorage',
      coreSource + '\nreturn { APP_VERSION, STORAGE_SCHEMA_VERSION, CHASSIS_PRESETS, loadPersistedState, persistState, applyRigPatch, state };')(loadThree(), localStorage);
    return { core, map };
  };

  // 8a. Stock unversioned v0.7.0 modern dimensions migrate cleanly to 2026 modern while keeping user setup tweaks.
  const v07Stock = {
    spec: {
      chassisPreset: 'modern',
      wheelbase: 3.55,
      trackFront: 1.62,
      trackRear: 1.58,
      wheelRadius: 0.36,
      tireWidthF: 0.305,
      tireWidthR: 0.405,
      dryMass: 798,
      inertiaScale: 1.0,
      maxDriveTorque: 4200,
      maxBrakeTorque: 14000,
      aeroRefClA: 3.6,
      aeroRefCdA: 1.1
    },
    setup: { rideHeightF: 33, wheelRateF: 155 }
  };
  const { core: c1, map: m1 } = loadCoreWithStorage([
    ['fs01.rig.setup.v2', JSON.stringify(v07Stock)]
  ]);
  const migrated = c1.loadPersistedState();
  check('unversioned stock v0.7.0 modern fs01.rig.setup.v2 migrates to 2026 modern preset dimensions',
    Boolean(migrated) &&
      migrated.chassisPreset === 'modern' &&
      Math.abs(migrated.wheelbase - 3.40) < 1e-6 &&
      Math.abs(migrated.trackFront - 1.60) < 1e-6 &&
      Math.abs(migrated.trackRear - 1.51) < 1e-6 &&
      Math.abs(migrated.wheelRadius - 0.355) < 1e-6 &&
      Math.abs(migrated.tireWidthF - 0.280) < 1e-6 &&
      Math.abs(migrated.tireWidthR - 0.375) < 1e-6 &&
      migrated.rideHeightF === 33 &&
      migrated.wheelRateF === 155,
    migrated ? `preset=${migrated.chassisPreset} L=${migrated.wheelbase} tf=${migrated.trackFront} tr=${migrated.trackRear} R=${migrated.wheelRadius} wF=${migrated.tireWidthF} wR=${migrated.tireWidthR} rhF=${migrated.rideHeightF}` : 'null');

  // 8b. Unversioned v0.7.0 stock modern without explicit tireWidth fields also migrates cleanly.
  const v07NoTireWidth = {
    spec: {
      chassisPreset: 'modern',
      wheelbase: 3.55,
      trackFront: 1.62,
      trackRear: 1.58,
      wheelRadius: 0.36
    },
    setup: { fuelMass: 40 }
  };
  const { core: c1b } = loadCoreWithStorage([
    ['fs01.rig.setup.v2', JSON.stringify(v07NoTireWidth)]
  ]);
  const migratedNoTw = c1b.loadPersistedState();
  check('unversioned stock v0.7.0 without tireWidthF/R migrates to 2026 modern preset',
    Boolean(migratedNoTw) &&
      migratedNoTw.chassisPreset === 'modern' &&
      Math.abs(migratedNoTw.wheelbase - 3.40) < 1e-6 &&
      Math.abs(migratedNoTw.tireWidthF - 0.280) < 1e-6 &&
      Math.abs(migratedNoTw.tireWidthR - 0.375) < 1e-6 &&
      migratedNoTw.fuelMass === 40,
    migratedNoTw ? `preset=${migratedNoTw.chassisPreset} L=${migratedNoTw.wheelbase} wF=${migratedNoTw.tireWidthF} wR=${migratedNoTw.tireWidthR}` : 'null');

  // 8c. Genuine custom user dimensions (e.g. wheelbase 3.70) stay preserved as custom.
  const { core: c2 } = loadCoreWithStorage([
    ['fs01.rig.setup.v2', JSON.stringify({
      spec: Object.assign({}, v07Stock.spec, { wheelbase: 3.70 }),
      setup: { rideHeightF: 32 }
    })]
  ]);
  const customLoaded = c2.loadPersistedState();
  check('genuine custom saved dimensions (wheelbase 3.70) stay preserved as custom',
    Boolean(customLoaded) &&
      customLoaded.chassisPreset === 'custom' &&
      Math.abs(customLoaded.wheelbase - 3.70) < 1e-6 &&
      customLoaded.rideHeightF === 32,
    customLoaded ? `preset=${customLoaded.chassisPreset} L=${customLoaded.wheelbase}` : 'null');

  // 8d. Versioned v0.8.0 custom save with explicit 3.55/1.62/1.58/0.36 is NOT overwritten.
  const { core: c3 } = loadCoreWithStorage([
    ['fs01.rig.setup.v2', JSON.stringify({
      schemaVersion: 2,
      appVersion: '0.8.0',
      spec: Object.assign({}, v07Stock.spec, { chassisPreset: 'custom' }),
      setup: {}
    })]
  ]);
  const versionedCustom = c3.loadPersistedState();
  check('schemaVersion=2 explicit 3.55 custom setup is preserved without migration',
    Boolean(versionedCustom) &&
      versionedCustom.chassisPreset === 'custom' &&
      Math.abs(versionedCustom.wheelbase - 3.55) < 1e-6,
    versionedCustom ? `preset=${versionedCustom.chassisPreset} L=${versionedCustom.wheelbase}` : 'null');

  // 8e. persistState writes schemaVersion and appVersion into fs01.rig.setup.v2.
  c1.persistState(['setup']);
  const written = JSON.parse(m1.get('fs01.rig.setup.v2') || '{}');
  check('persistState stamps schemaVersion and appVersion on fs01.rig.setup.v2',
    written.schemaVersion === c1.STORAGE_SCHEMA_VERSION &&
      written.appVersion === c1.APP_VERSION &&
      Boolean(written.spec) && Boolean(written.setup),
    `schemaVersion=${written.schemaVersion} appVersion=${written.appVersion}`);
}

console.log('\n' + (failures === 0 ? 'PASS' : 'FAIL') + '  ' + (checks - failures) + '/' + checks + ' checks');
if (failures > 0) process.exitCode = 1;
