#!/usr/bin/env node
/**
 * P1-2 Seven-post shaker, static ride-height, bump-stop and 5-layer state tests.
 */
import { loadPhysics, makeSetup, mulberry32 } from './audit/_harness.mjs';

const api = loadPhysics([
  'applyRigPatch', 'cloneRigConfig', 'syncRigFromFlat', 'persistState',
  'STORAGE_KEY_SETUP', 'STORAGE_KEY_CONDITION', 'STORAGE_KEY_VIEW',
  'simReferencePoint', 'computeBodyInertia'
]);

let checks = 0;
let failures = 0;
function check(name, ok, detail = '') {
  checks += 1;
  if (ok) {
    console.log('  ok   ' + name + (detail ? '  [' + detail + ']' : ''));
    return;
  }
  failures += 1;
  console.error('  FAIL ' + name + (detail ? '  [' + detail + ']' : ''));
}

function group(title) {
  console.log('\n[' + title + ']');
}

function randomBetween(rand, lo, hi) {
  return lo + rand() * (hi - lo);
}

console.log('FS-01 P1-2 seven-post & bump-stop verification');

/* 1. Static ride height & rake */
group('ride-height');
{
  const level = api.computeStatic(makeSetup(api, {}));
  const raised = api.computeStatic(makeSetup(api, { rideHeightF: 45, rideHeightR: 45 }));
  const rake = api.computeStatic(makeSetup(api, { rideHeightF: 20, rideHeightR: 65 }));

  check('default ride height has zero design heave and pitch',
    Math.abs(level.heave) < 1e-12 && Math.abs(level.pitch) < 1e-12,
    'h=' + (level.heave * 1000).toFixed(4) + ' mm');

  const raisedLoadErr = Math.max(...raised.loads.map((v, i) => Math.abs(v - level.loads[i])));
  check('raised front ride height shifts heave & pitch while preserving corner weights',
    raised.heave > 0.007 && raised.pitch > 0.003 && raisedLoadErr < 0.5 && raised.equilibriumOk,
    'h=' + (raised.heave * 1000).toFixed(2) + ' mm · pitch=' + (raised.poseDeg.pitch).toFixed(3) + '° · ΔN=' + raisedLoadErr.toFixed(3));

  const rakeSim = api.simCreate(makeSetup(api, { rideHeightF: 20, rideHeightR: 65 }), { settle: 1.5 });
  const rakeModel = api.simBuildModel(rakeSim);
  const expectedRakePitchDeg = Math.atan2(-0.030, api.RIG_DEFAULTS.spec.wheelbase) * 180 / Math.PI;
  check('high-rake setup settles to target dynamic ride heights (20 / 65 mm)',
    Math.abs(rakeModel.rideHeightDynamicMm.front - 20) < 0.25 &&
    Math.abs(rakeModel.rideHeightDynamicMm.rear - 65) < 0.25 &&
    Math.abs(rakeModel.poseDeg.pitch - expectedRakePitchDeg) < 0.02,
    'F=' + rakeModel.rideHeightDynamicMm.front.toFixed(2) + ' mm · R=' + rakeModel.rideHeightDynamicMm.rear.toFixed(2) + ' mm · θ=' + rakeModel.poseDeg.pitch.toFixed(3) + '°');
  check('high-rake static equilibrium matches dynamic settle',
    Math.abs(rake.forceError) < 0.05 && Math.abs(rakeModel.sumLoads - rakeModel.totalWeight) < 1.0,
    'err=' + Math.abs(rakeModel.sumLoads - rakeModel.totalWeight).toFixed(3) + ' N');
}

/* 2. In-phase heave sweep: damping monotonicity & zero ARB */
group('heave-sweep');
{
  const runHeaveSweep = (zeta) => {
    const sim = api.simCreate(makeSetup(api, {
      dampingF: zeta,
      dampingR: zeta,
      arbFront: 100,
      arbRear: 100
    }), { settle: 0.5 });
    const h0 = sim.reference.heave;
    api.simStartExcitation(sim, 'heaveSweep', { amplitudeMm: 10, fStartHz: 1, fEndHz: 8, sweepDuration: 3.0, duration: 3.4 });
    let peakHeaveMm = 0;
    let maxArbN = 0;
    let maxContactErr = 0;
    for (let step = 0; step < 1700; step += 1) {
      const ev = api.simStep(sim);
      const hMm = Math.abs((ev.refPos.y - h0) * 1000);
      if (hMm > peakHeaveMm) peakHeaveMm = hMm;
      for (const c of ev.corners) {
        maxArbN = Math.max(maxArbN, Math.abs(c.arbForce));
        maxContactErr = Math.max(maxContactErr, Math.abs(c.contact[1] - c.roadY));
      }
    }
    return { peakHeaveMm, maxArbN, maxContactErr, finite: sim.flags.finite };
  };

  const low = runHeaveSweep(0.15);
  const mid = runHeaveSweep(0.35);
  const high = runHeaveSweep(0.70);

  check('heave sweep resonance peak decreases monotonically with damping',
    low.peakHeaveMm > mid.peakHeaveMm * 1.15 && mid.peakHeaveMm > high.peakHeaveMm * 1.05 && high.peakHeaveMm > 5,
    low.peakHeaveMm.toFixed(2) + ' > ' + mid.peakHeaveMm.toFixed(2) + ' > ' + high.peakHeaveMm.toFixed(2) + ' mm');

  check('in-phase heave sweep produces strictly zero ARB force',
    low.maxArbN < 1e-5 && mid.maxArbN < 1e-5 && high.maxArbN < 1e-5,
    'max |ARB|=' + Math.max(low.maxArbN, mid.maxArbN, high.maxArbN).toExponential(2) + ' N');

  check('tire contact roadY matches actuator elevation during heave sweep',
    low.maxContactErr < 1e-6 && mid.maxContactErr < 1e-6,
    'max Δy=' + Math.max(low.maxContactErr, mid.maxContactErr).toExponential(2) + ' m');
}

/* 3. Anti-phase roll warp: ARB activation */
group('roll-warp');
{
  const runRoll = (arb) => {
    const sim = api.simCreate(makeSetup(api, { arbFront: arb, arbRear: arb }), { settle: 0.4 });
    api.simStartExcitation(sim, 'rollWarp', { amplitudeMm: 12, fStartHz: 1, fEndHz: 6, sweepDuration: 2.5, duration: 2.8 });
    let peakRollDeg = 0;
    let peakArbN = 0;
    for (let step = 0; step < 1400; step += 1) {
      const ev = api.simStep(sim);
      peakRollDeg = Math.max(peakRollDeg, Math.abs(ev.euler.roll * 180 / Math.PI));
      for (const c of ev.corners) peakArbN = Math.max(peakArbN, Math.abs(c.arbForce));
    }
    return { peakRollDeg, peakArbN, finite: sim.flags.finite };
  };

  const softArb = runRoll(0);
  const stiffArb = runRoll(100);
  check('anti-phase roll warp excites roll and activates ARB',
    stiffArb.peakRollDeg > 0.3 && stiffArb.peakArbN > 500 && softArb.peakArbN < 1e-9,
    'roll=' + stiffArb.peakRollDeg.toFixed(2) + '° · ARB(100%)=' + stiffArb.peakArbN.toFixed(0) + ' N · ARB(0%)=' + softArb.peakArbN.toFixed(2) + ' N');
}

/* 4. Kerb strike wheelbase delay & contact tracking */
group('kerb-strike');
{
  const setup = makeSetup(api, { wheelbase: 3.60 });
  const sim = api.simCreate(setup, { settle: 0.2 });
  const speedKph = 108; // 30 m/s -> delay = 3.60 / 30 = 0.120 s
  api.simStartExcitation(sim, 'kerbStrike', { amplitudeMm: 25, speedKph, side: 'left', pulseLengthM: 2.4, duration: 1.0 });
  let tFrontPeak = -1;
  let yFrontPeak = 0;
  let tRearPeak = -1;
  let yRearPeak = 0;
  let rightMax = 0;
  let maxContactErr = 0;
  for (let step = 0; step < 300; step += 1) {
    const ev = api.simStep(sim);
    const tRel = sim.time - 0.2;
    if (ev.corners[0].roadY > yFrontPeak) { yFrontPeak = ev.corners[0].roadY; tFrontPeak = tRel; }
    if (ev.corners[2].roadY > yRearPeak) { yRearPeak = ev.corners[2].roadY; tRearPeak = tRel; }
    rightMax = Math.max(rightMax, Math.abs(ev.corners[1].roadY), Math.abs(ev.corners[3].roadY));
    for (const c of ev.corners) maxContactErr = Math.max(maxContactErr, Math.abs(c.contact[1] - c.roadY));
  }
  const delay = tRearPeak - tFrontPeak;
  const expectedDelay = 3.60 / (speedKph / 3.6);
  check('kerb strike hits FL then RL with exact wheelbase delay L/v',
    Math.abs(delay - expectedDelay) <= 0.004 && Math.abs(yFrontPeak - 0.025) < 0.001 && rightMax < 1e-12,
    'delay=' + (delay * 1000).toFixed(1) + ' ms (expected ' + (expectedDelay * 1000).toFixed(1) + ' ms) · peak=' + (yFrontPeak * 1000).toFixed(2) + ' mm');
  check('kerb strike keeps tire contact locked to elevated road pad',
    maxContactErr < 1e-6,
    'max err=' + maxContactErr.toExponential(2) + ' m');
}

/* 5. Bump stop non-negativity, travel limiting & energy dissipation */
group('bump-stop');
{
  const runBump = (gapMm) => {
    const sim = api.simCreate(makeSetup(api, {
      wheelRateF: 80,
      wheelRateR: 90,
      dampingF: 0.20,
      dampingR: 0.20,
      bumpStopGapF: gapMm,
      bumpStopGapR: gapMm
    }), { settle: 0.4 });
    api.simApplyImpulse(sim, 'heave', 2.0);
    let maxCompMm = 0;
    let maxBumpN = 0;
    let minBumpN = Infinity;
    let nonZeroBelowGap = 0;
    for (let step = 0; step < 600; step += 1) {
      const ev = api.simStep(sim);
      for (const c of ev.corners) {
        const compMm = -c.cornerRelY * 1000;
        if (compMm > maxCompMm) maxCompMm = compMm;
        if (c.bumpStopForce > maxBumpN) maxBumpN = c.bumpStopForce;
        if (c.bumpStopForce < minBumpN) minBumpN = c.bumpStopForce;
        if (c.remainingGapMm > 1e-6 && c.bumpStopForce > 0) nonZeroBelowGap += 1;
      }
    }
    return { maxCompMm, maxBumpN, minBumpN, nonZeroBelowGap };
  };

  const openGap = runBump(55);
  const tightGap = runBump(15);
  check('bump stop is strictly non-negative and zero below gap',
    openGap.minBumpN >= 0 && tightGap.minBumpN >= 0 && openGap.nonZeroBelowGap === 0 && tightGap.nonZeroBelowGap === 0,
    'min=' + tightGap.minBumpN + ' N · belowGap=' + tightGap.nonZeroBelowGap);
  check('tight bump stop engages and reduces peak compression travel',
    tightGap.maxBumpN > 2000 && tightGap.maxCompMm < openGap.maxCompMm - 4,
    'tight=' + tightGap.maxCompMm.toFixed(2) + ' mm (' + tightGap.maxBumpN.toFixed(0) + ' N) vs open=' + openGap.maxCompMm.toFixed(2) + ' mm');

  // Energy dissipation check from deep bump-stop compression with zero external input.
  const freeSim = api.simCreate(makeSetup(api, {
    wheelRateF: 100, wheelRateR: 100, dampingF: 0.25, dampingR: 0.25,
    bumpStopGapF: 15, bumpStopGapR: 15
  }), { settle: 0.2 });
  freeSim.state.y -= 0.032; // push 32 mm into compression (17 mm past 15 mm bump stop!)
  const kineticEnergy = (sim) => {
    const s = sim.state;
    const I = sim.reference.inertia;
    return 0.5 * sim.reference.mass * (s.vx * s.vx + s.vy * s.vy + s.vz * s.vz) +
      0.5 * (I.Ixx * s.wx * s.wx + I.Iyy * s.wy * s.wy + I.Izz * s.wz * s.wz);
  };
  let peakKE = 0;
  for (let step = 0; step < 200; step += 1) {
    api.simStep(freeSim);
    peakKE = Math.max(peakKE, kineticEnergy(freeSim));
  }
  api.simRunFor(freeSim, 2.0);
  const tailKE = kineticEnergy(freeSim);
  const tailModel = api.simBuildModel(freeSim);
  check('bump-stop release dissipates energy monotonically without divergence',
    freeSim.flags.finite && peakKE > 5 && tailKE < peakKE * 1e-3 && Math.abs(tailModel.heave) < 0.0005,
    'peakKE=' + peakKE.toFixed(1) + ' J → tailKE=' + tailKE.toExponential(2) + ' J');
}

/* 6. Five-layer state, inertiaScale and chassis presets */
group('five-layer-state');
{
  const baseInertia = api.computeBodyInertia(makeSetup(api, { inertiaScale: 1.0 }), { L: 3.55, tf: 1.62, tr: 1.58 });
  const scaledInertia = api.computeBodyInertia(makeSetup(api, { inertiaScale: 0.85 }), { L: 3.55, tf: 1.62, tr: 1.58 });
  check('inertiaScale scales Ixx/Iyy/Izz linearly',
    Math.abs(scaledInertia.Ixx / baseInertia.Ixx - 0.85) < 1e-12 &&
    Math.abs(scaledInertia.Iyy / baseInertia.Iyy - 0.85) < 1e-12 &&
    Math.abs(scaledInertia.Izz / baseInertia.Izz - 0.85) < 1e-12,
    (scaledInertia.Ixx / baseInertia.Ixx).toFixed(4));

  const light = api.computeStatic(makeSetup(api, {
    wheelbase: api.CHASSIS_PRESETS.lightweight.wheelbase,
    trackFront: api.CHASSIS_PRESETS.lightweight.trackFront,
    trackRear: api.CHASSIS_PRESETS.lightweight.trackRear,
    wheelRadius: api.CHASSIS_PRESETS.lightweight.wheelRadius,
    dryMass: api.CHASSIS_PRESETS.lightweight.dryMass,
    mass: api.CHASSIS_PRESETS.lightweight.dryMass,
    inertiaScale: api.CHASSIS_PRESETS.lightweight.inertiaScale
  }));
  check('lightweight chassis preset produces valid equilibrium',
    light.equilibriumOk && light.contactOk && light.mass === 660,
    'mass=' + light.mass + ' kg · L=' + light.dims.L + ' m');

  const fuelCar = api.computeStatic(makeSetup(api, { dryMass: 798, fuelMass: 100, mass: 898 }));
  check('fuel mass increases total weight linearly',
    Math.abs(fuelCar.totalWeight - 898 * api.GRAVITY) < 0.05,
    fuelCar.totalWeight.toFixed(1) + ' N');
}

/* 7. Bit-for-bit determinism */
group('determinism');
{
  const runDet = () => {
    const sim = api.simCreate(makeSetup(api, { rideHeightF: 25, rideHeightR: 50, bumpStopGapF: 22, bumpStopGapR: 28 }), { settle: 0.3 });
    api.simStartExcitation(sim, 'kerbSawtooth', { amplitudeMm: 20, freqHz: 8, speedKph: 110 });
    api.simRunFor(sim, 1.2);
    return sim;
  };
  const a = runDet();
  const b = runDet();
  const keys = ['x', 'y', 'z', 'vx', 'vy', 'vz', 'qw', 'qx', 'qy', 'qz', 'wx', 'wy', 'wz'];
  const maxDiff = Math.max(...keys.map((k) => Math.abs(a.state[k] - b.state[k])));
  check('identical seven-post runs are bit-for-bit deterministic', maxDiff === 0, 'maxDiff=' + maxDiff);
}

/* 8. 500-case randomized envelope sweep */
group('random-envelope-500');
{
  const rand = mulberry32(20261123);
  const excKinds = ['kerbStrike', 'kerbSawtooth', 'heaveSweep', 'rollWarp'];
  let bad = 0;
  let minNormal = Infinity;
  let minBump = Infinity;
  for (let i = 0; i < 500; i += 1) {
    const dryMass = randomBetween(rand, 600, 900);
    const fuelMass = randomBetween(rand, 0, 100);
    const setup = makeSetup(api, {
      dryMass,
      fuelMass,
      mass: dryMass + fuelMass,
      inertiaScale: randomBetween(rand, 0.8, 1.2),
      frontWeightPct: randomBetween(rand, 41, 53),
      cgHeight: randomBetween(rand, 0.18, 0.50),
      wheelRateF: randomBetween(rand, 60, 300),
      wheelRateR: randomBetween(rand, 60, 300),
      dampingF: randomBetween(rand, 0.10, 1.10),
      dampingR: randomBetween(rand, 0.10, 1.10),
      arbFront: randomBetween(rand, 0, 100),
      arbRear: randomBetween(rand, 0, 100),
      rideHeightF: randomBetween(rand, 18, 55),
      rideHeightR: randomBetween(rand, 25, 72),
      bumpStopGapF: randomBetween(rand, 15, 55),
      bumpStopGapR: randomBetween(rand, 15, 55)
    });
    const sim = api.simCreate(setup, { settle: 0 });
    const kind = excKinds[i % excKinds.length];
    api.simStartExcitation(sim, kind, { amplitudeMm: randomBetween(rand, 5, 28) });
    for (let step = 0; step < 120; step += 1) {
      const ev = api.simStep(sim);
      if (!sim.flags.finite) { bad += 1; break; }
      for (const c of ev.corners) {
        if (!Number.isFinite(c.force) || c.force < 0) { bad += 1; break; }
        if (!Number.isFinite(c.bumpStopForce) || c.bumpStopForce < 0) { bad += 1; break; }
        if (c.force < minNormal) minNormal = c.force;
        if (c.bumpStopForce < minBump) minBump = c.bumpStopForce;
      }
    }
  }
  check('500 random 7-post + bump-stop + ride-height setups stay finite and non-negative',
    bad === 0 && minNormal >= 0 && minBump >= 0,
    'failures=' + bad + ' · minN=' + minNormal.toFixed(1) + ' · minBump=' + minBump.toFixed(1));
}

console.log('\n' + (failures ? 'FAIL  ' + failures + ' / ' + checks + ' check(s) failed' : 'PASS  ' + checks + '/' + checks + ' checks'));
if (failures) process.exitCode = 1;
