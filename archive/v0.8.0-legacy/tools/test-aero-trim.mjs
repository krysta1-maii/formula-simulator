#!/usr/bin/env node
/**
 * P3-1 verification for 07-aero.js, 08-trim.js and high-speed F1 composite maneuvers.
 */
import { loadPhysics, makeSetup, mulberry32 } from './audit/_harness.mjs';

const api = loadPhysics([
  'simApplyForceAt',
  'simReferencePoint',
  'simRetargetReference',
  'DRIVELINE_ROLL_RESIST',
  'DRIVELINE_POWER_KNEE_RAD'
]);

const {
  DEFAULTS,
  GRAVITY,
  SIM_DT,
  AERO_RHO,
  aeroConfigFromSource,
  aeroEvaluate,
  computeStatic,
  computeTrim,
  simApplyTrim,
  simCreate,
  simRetargetReference,
  simEvaluate,
  simStep,
  simRunFor,
  simBuildModel,
  simStartExcitation,
  simReferencePoint,
  simEulerFromQuat
} = api;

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

console.log('FS-01 P3-1 aerodynamics & steady-state trim verification');

console.log('\n[1] pure aerodynamic laws (v=0, v^2 scaling, CoP isolation, no double-counting)');
{
  const src = makeSetup(api, { aeroLevel: 80, aeroBalance: 44, aeroRefClA: 3.6, aeroRefCdA: 1.1 });
  const ref = computeStatic(src);
  const cfg = aeroConfigFromSource(src, ref.dims);
  const qIdentity = [1, 0, 0, 0];
  const cg = [ref.cgBody.x, ref.cgBody.y, ref.cgBody.z];

  const a0 = aeroEvaluate(cfg, [0, 0, 0], qIdentity, cg, [0, 0, 0]);
  check('v = 0 produces strictly zero downforce and drag',
    a0.downforceN === 0 && a0.dragN === 0 &&
    a0.downforceRoad[1] === 0 && a0.dragRoad[0] === 0,
    `D=${a0.downforceN} Fd=${a0.dragN}`);

  const a30 = aeroEvaluate(cfg, [0, 0, 0], qIdentity, cg, [30, 0, 0]);
  const a60 = aeroEvaluate(cfg, [0, 0, 0], qIdentity, cg, [60, 0, 0]);
  const a90 = aeroEvaluate(cfg, [0, 0, 0], qIdentity, cg, [90, 0, 0]);
  const ratio2 = a60.downforceN / a30.downforceN;
  const ratio3 = a90.downforceN / a30.downforceN;
  const expected60 = 0.5 * AERO_RHO * cfg.clA * 60 * 60;
  check('downforce scales strictly as v^2',
    Math.abs(ratio2 - 4) < 1e-12 && Math.abs(ratio3 - 9) < 1e-12 &&
    Math.abs(a60.downforceN - expected60) < 1e-9,
    `D(60)/D(30)=${ratio2.toFixed(6)} · D(90)/D(30)=${ratio3.toFixed(6)} · D(60)=${a60.downforceN.toFixed(1)} N`);

  const zeroWing = aeroConfigFromSource(makeSetup(api, { aeroLevel: 0 }), ref.dims);
  const aZeroWing = aeroEvaluate(zeroWing, [0, 0, 0], qIdentity, cg, [80, 0, 0]);
  check('aeroLevel = 0% yields zero downforce while preserving base chassis drag',
    aZeroWing.downforceN === 0 && aZeroWing.dragN > 1000,
    `D=${aZeroWing.downforceN} N · Fd=${aZeroWing.dragN.toFixed(0)} N`);

  // Balance isolation: changing aeroBalance keeps total D invariant, shifts xCoP and pitch moment Mz.
  const simRearBal = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'static', aeroLevel: 80, aeroBalance: 40 }));
  const simFwdBal = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'static', aeroLevel: 80, aeroBalance: 50 }));
  simRearBal.state.vx = 75;
  simFwdBal.state.vx = 75;
  const evRear = simEvaluate(simRearBal);
  const rearD = evRear.aero.downforceN;
  const rearXCoP = evRear.aero.xCoP;
  const rearMz = evRear.momentParts.aero[2];
  const rearSumN = evRear.sumNormal;
  const rearFy = evRear.force[1];
  const rearMomentZ = evRear.moment[2];
  const rearPartsZ = evRear.momentParts.normal[2] + evRear.momentParts.friction[2] + evRear.momentParts.impulse[2] + evRear.momentParts.aero[2];
  const evFwd = simEvaluate(simFwdBal);
  const fwdD = evFwd.aero.downforceN;
  const fwdXCoP = evFwd.aero.xCoP;
  const fwdMz = evFwd.momentParts.aero[2];
  check('changing aeroBalance keeps total downforce invariant while shifting CoP & pitch moment',
    Math.abs(rearD - fwdD) < 1e-9 &&
    fwdXCoP > rearXCoP + 0.3 &&
    fwdMz < rearMz - 1000,
    `D=${rearD.toFixed(1)}/${fwdD.toFixed(1)} N · xCoP=${rearXCoP.toFixed(3)}→${fwdXCoP.toFixed(3)} m · Mz=${rearMz.toFixed(0)}→${fwdMz.toFixed(0)} N·m`);

  // No double-counting: at static uncompressed pose with vx=75, wheel normal forces still equal mg,
  // while vertical body force equals -D (suspension has not compressed yet).
  check('downforce enters body via simApplyForceAt without double-counting into wheel normal loads',
    Math.abs(rearSumN - simRearBal.reference.totalWeight) < 1 &&
    Math.abs(rearFy + rearD) < 1 &&
    Math.abs(rearMomentZ - rearPartsZ) < 1e-9,
    `ΣN=${rearSumN.toFixed(1)} N vs mg=${simRearBal.reference.totalWeight.toFixed(1)} N · Fy=${rearFy.toFixed(1)} N vs -D=${(-rearD).toFixed(1)} N`);

  // P2-4: pure vertical heave velocity on stationary 7-post rig generates zero spurious downforce/drag/moment.
  const aVert = aeroEvaluate(cfg, [0, 0, 0], qIdentity, cg, [0, -1.5, 0]);
  check('stationary vertical heave velocity (vx=vz=0, vy!=0) produces strictly zero downforce and drag',
    aVert.downforceN === 0 && aVert.dragN === 0 && aVert.dragRoad[1] === 0,
    `D=${aVert.downforceN} · Fd=${aVert.dragN}`);
}

console.log('\n[2] straight-line cruise trim & 1.0 s zero-disturbance drift');
{
  const src300 = makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 300, aeroLevel: 65, aeroBalance: 44 });
  const ref300 = computeStatic(src300);
  const refLengthsBefore = ref300.suspension.design.map((row) => row.refLength);
  const trim300 = computeTrim(src300, ref300);
  const refLengthsAfter = ref300.suspension.design.map((row) => row.refLength);
  const refUnchanged = refLengthsBefore.every((val, i) => val === refLengthsAfter[i]);
  check('computeTrim never mutates suspension spring refLength', refUnchanged);

  const trim150 = computeTrim(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 150, aeroLevel: 65, aeroBalance: 44 }));
  check('300 km/h cruise trim is feasible and compresses ride height deeper than 150 km/h',
    trim300.feasible && trim150.feasible &&
    trim300.x0.heave < trim150.x0.heave - 0.008 &&
    trim300.aero.downforceN > 9000 &&
    trim300.u0.throttle > 0.2 && trim300.u0.throttle < 0.95,
    `h(150)=${(trim150.x0.heave * 1000).toFixed(2)} mm · h(300)=${(trim300.x0.heave * 1000).toFixed(2)} mm · D=${trim300.aero.downforceN.toFixed(0)} N · th=${(trim300.u0.throttle * 100).toFixed(1)}%`);

  // Verify aeroBalance shifts trimmed front load share without changing total normal load.
  const sBal40 = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 280, aeroLevel: 80, aeroBalance: 40 }));
  const sBal50 = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 280, aeroLevel: 80, aeroBalance: 50 }));
  const mBal40 = simBuildModel(sBal40);
  const mBal50 = simBuildModel(sBal50);
  check('trimmed 280 km/h total normal load equals mg + D and aeroBalance shifts front share',
    Math.abs(mBal40.sumLoads - (mBal40.totalWeight + mBal40.aero.downforceN)) < 2 &&
    Math.abs(mBal40.sumLoads - mBal50.sumLoads) < 5 &&
    mBal50.frontShare > mBal40.frontShare + 0.04 &&
    mBal50.poseDeg.pitch < mBal40.poseDeg.pitch - 0.05,
    `ΣN=${mBal40.sumLoads.toFixed(0)}/${mBal50.sumLoads.toFixed(0)} N · F%=${(mBal40.frontShare * 100).toFixed(2)}%→${(mBal50.frontShare * 100).toFixed(2)}% · pitch=${mBal40.poseDeg.pitch.toFixed(3)}°→${mBal50.poseDeg.pitch.toFixed(3)}°`);

  // 1.0 s zero-disturbance open-loop cruise stability at 300 km/h.
  const s300 = simCreate(src300, { settle: 0 });
  const v0 = Math.hypot(s300.state.vx, s300.state.vz);
  const h0 = simReferencePoint(s300).y;
  const e0 = simEulerFromQuat([s300.state.qw, s300.state.qx, s300.state.qy, s300.state.qz]);
  simRunFor(s300, 1.0);
  const v1 = Math.hypot(s300.state.vx, s300.state.vz);
  const h1 = simReferencePoint(s300).y;
  const e1 = simEulerFromQuat([s300.state.qw, s300.state.qx, s300.state.qy, s300.state.qz]);
  const dvRel = Math.abs(v1 - v0) / v0;
  const dh = Math.abs(h1 - h0);
  const dp = Math.abs(e1.pitch - e0.pitch);
  const dr = Math.abs(e1.roll - e0.roll);
  check('300 km/h cruise trim holds speed & attitude within < 1e-3 over 1.0 s open-loop',
    s300.flags.finite && dvRel < 1e-3 && dh < 1e-3 && dp < 1e-3 && dr < 1e-3,
    `Δv/v=${dvRel.toExponential(2)} · Δh=${(dh * 1000).toFixed(4)} mm · Δθ=${dp.toExponential(2)} rad · Δφ=${dr.toExponential(2)} rad`);

  // Power-limited cruise returns feasible: false, limitAxle: 'rear'.
  const weakTrim = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'cruise', speedKph: 330,
    maxDriveTorque: 2000, aeroLevel: 100, aeroRefCdA: 1.8
  }));
  check('power-limited 330 km/h high-drag cruise reports infeasible & rear power limit',
    weakTrim.feasible === false && weakTrim.limitAxle === 'rear' && weakTrim.reason === 'power',
    `feasible=${weakTrim.feasible} · reason=${weakTrim.reason} · label=${weakTrim.limitLabel}`);
}

console.log('\n[3] steady-state cornering trim, 1.0 s drift & over-envelope limit axle detection');
{
  const cornerSrc = makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 220, targetLatG: 2.0,
    aeroLevel: 65, aeroBalance: 44
  });
  const cornerTrim = computeTrim(cornerSrc);
  check('220 km/h · 2.0 G steady corner trim is feasible with non-zero steer, roll & throttle',
    cornerTrim.feasible === true &&
    Math.abs(cornerTrim.achievedLatG - 2.0) < 1e-4 &&
    cornerTrim.u0.steerDeg < -0.5 &&
    cornerTrim.x0.roll < -0.002 &&
    cornerTrim.u0.throttle > 0.05 && cornerTrim.u0.throttle < 1 &&
    cornerTrim.residual < 0.05,
    `steer=${cornerTrim.u0.steerDeg.toFixed(2)}° · roll=${(cornerTrim.x0.roll * 180 / Math.PI).toFixed(2)}° · beta=${cornerTrim.x0.betaDeg.toFixed(2)}° · th=${(cornerTrim.u0.throttle * 100).toFixed(1)}% · res=${cornerTrim.residual.toExponential(2)}`);

  // 1.0 s zero-disturbance open-loop steady cornering stability!
  const sCorner = simCreate(cornerSrc, { settle: 0 });
  const v0 = Math.hypot(sCorner.state.vx, sCorner.state.vz);
  const h0 = simReferencePoint(sCorner).y;
  const e0 = simEulerFromQuat([sCorner.state.qw, sCorner.state.qx, sCorner.state.qy, sCorner.state.qz]);
  simRunFor(sCorner, 1.0);
  const m1 = simBuildModel(sCorner);
  const v1 = Math.hypot(sCorner.state.vx, sCorner.state.vz);
  const h1 = simReferencePoint(sCorner).y;
  const e1 = simEulerFromQuat([sCorner.state.qw, sCorner.state.qx, sCorner.state.qy, sCorner.state.qz]);
  const dvRel = Math.abs(v1 - v0) / v0;
  const dh = Math.abs(h1 - h0);
  const dp = Math.abs(e1.pitch - e0.pitch);
  const dr = Math.abs(e1.roll - e0.roll);
  const dAy = Math.abs(m1.accelG.lat - 2.0);
  check('220 km/h · 2.0 G corner trim holds speed, pose & latG within < 1e-3 over 1.0 s open-loop',
    sCorner.flags.finite && dvRel < 1e-3 && dh < 1e-3 && dp < 1e-3 && dr < 1e-3 && dAy < 0.02,
    `Δv/v=${dvRel.toExponential(2)} · Δh=${(dh * 1000).toFixed(4)} mm · Δθ=${dp.toExponential(2)} · Δφ=${dr.toExponential(2)} · ay=${m1.accelG.lat.toFixed(4)} G`);

  // Left-hand corner (negative targetLatG) symmetry check.
  const leftTrim = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 220, targetLatG: -2.0,
    aeroLevel: 65, aeroBalance: 44
  }));
  check('left corner (-2.0 G) is mirror symmetric to right corner (+2.0 G)',
    leftTrim.feasible &&
    Math.abs(leftTrim.u0.steerDeg + cornerTrim.u0.steerDeg) < 1e-2 &&
    Math.abs(leftTrim.x0.roll + cornerTrim.x0.roll) < 1e-4 &&
    Math.abs(leftTrim.x0.betaRad + cornerTrim.x0.betaRad) < 1e-4,
    `steer=${leftTrim.u0.steerDeg.toFixed(2)}° vs ${cornerTrim.u0.steerDeg.toFixed(2)}°`);

  // turnRadiusM interface check (when targetLatG=0).
  const radiusTrim = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 180, targetLatG: 0, turnRadiusM: 160
  }));
  const expectedG = ((180 / 3.6) ** 2) / (160 * GRAVITY);
  check('turnRadiusM computes matching targetLatG when targetLatG is 0',
    radiusTrim.feasible && Math.abs(radiusTrim.achievedLatG - expectedG) < 1e-3,
    `R=160m -> ${radiusTrim.achievedLatG.toFixed(3)} G (exp ${expectedG.toFixed(3)} G)`);

  // Over-envelope corner: infeasible + maxLatG + front vs rear limit axle discrimination.
  const frontLimitTrim = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 140, targetLatG: 4.2,
    arbFront: 100, arbRear: 0, aeroBalance: 38, frontWeightPct: 48, tireCompound: 'C1'
  }));
  const rearLimitTrim = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 180, targetLatG: 4.5,
    arbFront: 0, arbRear: 100, aeroBalance: 52, frontWeightPct: 42, tireCompound: 'C1'
  }));
  check('over-envelope understeer setup reports infeasible with front limitAxle & finite maxLatG',
    frontLimitTrim.feasible === false && frontLimitTrim.limitAxle === 'front' &&
    frontLimitTrim.maxLatG > 1.0 && frontLimitTrim.maxLatG < 3.0,
    `maxLatG=${frontLimitTrim.maxLatG.toFixed(2)} G · limit=${frontLimitTrim.limitAxle} · ${frontLimitTrim.limitLabel}`);
  check('over-envelope oversteer setup reports infeasible with rear limitAxle & finite maxLatG',
    rearLimitTrim.feasible === false && rearLimitTrim.limitAxle === 'rear' &&
    rearLimitTrim.maxLatG > 1.0 && rearLimitTrim.maxLatG < 3.5,
    `maxLatG=${rearLimitTrim.maxLatG.toFixed(2)} G · limit=${rearLimitTrim.limitAxle} · ${rearLimitTrim.limitLabel}`);
}

console.log('\n[4] three high-speed F1 composite experiments');
{
  // 4a) 300 -> 80 km/h heavy braking: downforce decay triggers late-braking front lockup.
  const sBrake = simCreate(makeSetup(api, {
    venue: 'provingGround', regime: 'cruise', speedKph: 300,
    aeroLevel: 80, aeroBalance: 44, brakeBias: 58
  }), { settle: 0 });
  simStartExcitation(sBrake, 'aeroHeavyBrake');
  let earlyLock = false;
  let firstLockSpeed = null;
  let firstLockWheel = null;
  let minSpeed = 300;
  for (let i = 0; i < 1600; i += 1) {
    const ev = simStep(sBrake);
    const vKph = Math.hypot(sBrake.state.vx, sBrake.state.vz) * 3.6;
    if (vKph < minSpeed) minSpeed = vKph;
    for (let c = 0; c < 4; c += 1) {
      if (ev.corners[c].tire && ev.corners[c].tire.status === 'LOCK') {
        if (vKph > 220) earlyLock = true;
        if (firstLockSpeed === null) {
          firstLockSpeed = vKph;
          firstLockWheel = ev.corners[c].key;
        }
      }
    }
  }
  check('300->80 km/h heavy braking stays unlocked at high downforce and locks late as downforce decays',
    sBrake.flags.finite && !earlyLock && firstLockSpeed !== null && firstLockSpeed < 220 && firstLockSpeed > 30 && minSpeed < 120,
    `earlyLock=${earlyLock} · firstLock=${firstLockWheel} @ ${firstLockSpeed ? firstLockSpeed.toFixed(1) : 'none'} km/h · vMin=${minSpeed.toFixed(1)} km/h`);

  // 4b) 290 km/h high-speed kerb strike: aero compression + kerb triggers bottoming/bump-stop,
  // whereas 100 km/h same kerb clears cleanly.
  const runKerbAt = (speedKph) => {
    const s = simCreate(makeSetup(api, {
      venue: 'provingGround', regime: 'cruise', speedKph, speedHold: true,
      rideHeightF: 24, rideHeightR: 38, bumpStopGapF: 30, bumpStopGapR: 35,
      aeroLevel: 80, aeroBalance: 46
    }), { settle: 0 });
    simStartExcitation(s, 'aeroHighSpeedKerb', { speedKph, amplitudeMm: 22 });
    let minGap = Infinity;
    let maxBump = 0;
    let minRhF = Infinity;
    for (let i = 0; i < 650; i += 1) {
      const ev = simStep(s);
      const rhF = 30 + 0.5 * (ev.corners[0].cornerRelY + ev.corners[1].cornerRelY) * 1000;
      if (rhF < minRhF) minRhF = rhF;
      for (let c = 0; c < 4; c += 1) {
        if (ev.corners[c].remainingGapMm < minGap) minGap = ev.corners[c].remainingGapMm;
        if (ev.corners[c].bumpStopForce > maxBump) maxBump = ev.corners[c].bumpStopForce;
      }
    }
    return { minGap, maxBump, minRhF, finite: s.flags.finite };
  };
  const kerbLow = runKerbAt(100);
  const kerbHigh = runKerbAt(290);
  check('290 km/h kerb strike triggers bump-stop/bottoming due to aero compression while 100 km/h clears',
    kerbLow.finite && kerbHigh.finite && kerbLow.maxBump < 1 && kerbHigh.maxBump > 500 && kerbHigh.minGap < 0 && kerbLow.minGap > 2,
    `100 km/h: minGap=${kerbLow.minGap.toFixed(1)}mm bump=${kerbLow.maxBump.toFixed(0)}N · 290 km/h: minGap=${kerbHigh.minGap.toFixed(1)}mm bump=${kerbHigh.maxBump.toFixed(0)}N`);

  // 4c) 90 km/h slow corner vs 240 km/h fast corner: aeroBalance shift strongly alters fast corner balance.
  const runSteerBal = (kind, speedKph, steerDeg, aeroBalance) => {
    const s = simCreate(makeSetup(api, {
      venue: 'provingGround', regime: 'cruise', speedKph, speedHold: true,
      aeroLevel: 85, aeroBalance
    }), { settle: 0 });
    simStartExcitation(s, kind, { speedKph, steerDeg, duration: 2.5 });
    simRunFor(s, 2.0);
    return simBuildModel(s);
  };
  const slow40 = runSteerBal('aeroSlowSteer', 90, 5.0, 40);
  const slow50 = runSteerBal('aeroSlowSteer', 90, 5.0, 50);
  const fast40 = runSteerBal('aeroFastSteer', 240, 1.8, 40);
  const fast50 = runSteerBal('aeroFastSteer', 240, 1.8, 50);
  const slowDelta = slow40.balance.understeerDeg - slow50.balance.understeerDeg;
  const fastDelta = fast40.balance.understeerDeg - fast50.balance.understeerDeg;
  check('aeroBalance shift changes 240 km/h fast-corner balance much more strongly than 90 km/h slow-corner',
    slow40.sim.finite && fast40.sim.finite && fast50.sim.finite &&
    fastDelta > 0.4 && fastDelta > Math.abs(slowDelta) * 3,
    `90 km/h Δ=${slowDelta.toFixed(2)}° (${slow40.balance.understeerDeg.toFixed(2)}→${slow50.balance.understeerDeg.toFixed(2)}) · 240 km/h Δ=${fastDelta.toFixed(2)}° (${fast40.balance.understeerDeg.toFixed(2)}→${fast50.balance.understeerDeg.toFixed(2)})`);
}

console.log('\n[5] 500-case randomized aero/trim envelope robustness sweep');
{
  const rng = mulberry32(20261123);
  const compounds = ['C1', 'C3', 'C5', 'Inter'];
  let bad = 0;
  let feasibleCount = 0;
  let infeasibleCount = 0;
  for (let i = 0; i < 500; i += 1) {
    const isCorner = rng() > 0.45;
    const speedKph = 40 + rng() * 285;
    const targetLatG = isCorner ? (rng() * 2 - 1) * 4.2 : 0;
    const cfg = makeSetup(api, {
      venue: 'provingGround',
      regime: isCorner ? 'corner' : 'cruise',
      speedKph,
      targetLatG,
      aeroLevel: rng() * 100,
      aeroBalance: 38 + rng() * 14,
      aeroRefClA: 1.5 + rng() * 3.5,
      aeroRefCdA: 0.6 + rng() * 1.1,
      wheelRateF: 70 + rng() * 220,
      wheelRateR: 70 + rng() * 220,
      arbFront: rng() * 100,
      arbRear: rng() * 100,
      rideHeightF: 18 + rng() * 36,
      rideHeightR: 24 + rng() * 48,
      bumpStopGapF: 20 + rng() * 35,
      bumpStopGapR: 20 + rng() * 35,
      tireCompound: compounds[Math.floor(rng() * compounds.length)]
    });
    const trim = computeTrim(cfg);
    if (!trim || !Number.isFinite(trim.x0.heave) || !Number.isFinite(trim.x0.pitch) ||
        !Number.isFinite(trim.x0.roll) || !Number.isFinite(trim.u0.throttle) ||
        !Number.isFinite(trim.u0.steerDeg) || !trim.x0.wheelOmega.every(Number.isFinite)) {
      bad += 1;
      continue;
    }
    if (trim.feasible) feasibleCount += 1;
    else infeasibleCount += 1;
    // Spot-check 50 cases with 20 live 500 Hz steps to ensure zero NaN / divergence.
    if (i % 10 === 0) {
      const sim = simCreate(cfg, { settle: 0 });
      for (let s = 0; s < 20; s += 1) simStep(sim);
      if (!sim.flags.finite) bad += 1;
    }
  }
  check('500 random aero/trim cases stay finite with zero NaN and cover feasible & infeasible regimes',
    bad === 0 && feasibleCount > 100 && infeasibleCount > 50,
    `bad=${bad} · feasible=${feasibleCount} · infeasible=${infeasibleCount}`);
}

console.log('\n[6] P1-2 & P1-3 trim state isolation, tilted corner domain and failure classification');
{
  // P1-2a: simRetargetReference clears stale trim when switching corner -> static or changing aero.
  const retSim = simCreate(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 220, targetLatG: 2.0
  }), { settle: 0 });
  const hadTrim = retSim.trim && retSim.trim.feasible && Math.abs(retSim.rackShift) > 1e-4;
  simRetargetReference(retSim, makeSetup(api, {
    venue: 'rig', regime: 'static', speedKph: 0, steer: 0
  }));
  check('simRetargetReference corner -> static clears stale trim, rackShift and steerApplied',
    hadTrim && retSim.trim === null && retSim.rackShift === 0 && retSim.steerApplied === 0,
    `trim=${retSim.trim} · rack=${retSim.rackShift} · steer=${retSim.steerApplied}`);

  const aeroRetSim = simCreate(makeSetup(api, {
    venue: 'provingGround', regime: 'cruise', speedKph: 260, aeroLevel: 90
  }), { settle: 0 });
  simRetargetReference(aeroRetSim, makeSetup(api, {
    venue: 'provingGround', regime: 'cruise', speedKph: 260, aeroLevel: 10
  }));
  check('simRetargetReference invalidates stale cruise trim when aeroLevel changes',
    aeroRetSim.trim === null,
    `trim=${aeroRetSim.trim}`);

  // P1-2b: simApplyTrim(movingSim, staticTrim) resets velocity, wheelOmega, tireState, rack and contact.
  const movSim = simCreate(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 220, targetLatG: 1.8
  }), { settle: 0 });
  const staticTrim = computeTrim(makeSetup(api, { venue: 'rig', regime: 'static', speedKph: 0 }));
  simApplyTrim(movSim, staticTrim);
  check('simApplyTrim(static) resets body velocity, wheel spin, slip, rack and contact to HOLD',
    movSim.state.vx === 0 && movSim.state.vy === 0 && movSim.state.vz === 0 &&
    movSim.state.wx === 0 && movSim.state.wy === 0 && movSim.state.wz === 0 &&
    movSim.state.wheelOmega.every((w) => w === 0) &&
    movSim.tireState.kappa.every((k) => k === 0) &&
    movSim.tireState.sigmaY.every((s) => s === 0) &&
    movSim.rackShift === 0 && movSim.steerApplied === 0 &&
    movSim.contact.mode === 'HOLD' && movSim.flags.holding === true,
    `vx=${movSim.state.vx} · w0=${movSim.state.wheelOmega[0]} · mode=${movSim.contact.mode}`);

  // P1-3a: Corner trim rejects non-zero slope/bank as unsupported, while keeping flat cgLateral != 0 feasible.
  const slopedCorner = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 160, targetLatG: 1.5, slope: 5
  }));
  const bankedCorner = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 160, targetLatG: 1.5, bank: 5
  }));
  const latCgCorner = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 160, targetLatG: 1.5, slope: 0, bank: 0, cgLateral: 0.08
  }));
  check('corner trim rejects non-zero slope/bank as unsupported while allowing flat cgLateral != 0',
    slopedCorner.feasible === false && slopedCorner.reason === 'unsupported' && slopedCorner.limitAxle === null &&
    bankedCorner.feasible === false && bankedCorner.reason === 'unsupported' && bankedCorner.limitAxle === null &&
    latCgCorner.feasible === true && latCgCorner.residual < 0.05,
    `slope=${slopedCorner.reason} · bank=${bankedCorner.reason} · flatCgLat=${latCgCorner.feasible}`);

  // P1-3b: Low-friction corner seed failure reports traction (not power).
  const icyCorner = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'corner', speedKph: 300, targetLatG: 1.0, friction: 0.2, aeroLevel: 0
  }));
  check('low-friction corner cruise-seed failure classifies reason as traction rather than power',
    icyCorner.feasible === false && icyCorner.reason === 'traction' && icyCorner.limitAxle === 'rear',
    `reason=${icyCorner.reason} · label=${icyCorner.limitLabel}`);

  // P1-3c: Suspension solver failure during extreme high-aero soft-spring cruise does not misclassify as traction.
  const degCruise = computeTrim(makeSetup(api, {
    venue: 'provingGround', regime: 'cruise', speedKph: 330,
    wheelRateF: 50, wheelRateR: 50, aeroRefClA: 6.0, aeroLevel: 100, rideHeightF: 15, rideHeightR: 20
  }));
  check('degraded suspension cruise failure does not misclassify as rear traction limit',
    degCruise.feasible === false && (degCruise.reason === 'residual' || degCruise.reason === 'lift') && degCruise.limitAxle === null,
    `reason=${degCruise.reason} · axle=${degCruise.limitAxle} · label=${degCruise.limitLabel}`);
}

console.log('\n' + (failures === 0 ? 'PASS' : 'FAIL') + '  ' + (checks - failures) + '/' + checks + ' checks');
if (failures > 0) process.exitCode = 1;
