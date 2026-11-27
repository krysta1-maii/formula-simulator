#!/usr/bin/env node
/**
 * P2-1 standalone verification for 04-tire.js and 06-driveline.js:
 *   - Friction ellipse bound hypot(Fx, Fy) <= mu(N) * N across 500 random states
 *   - Load sensitivity concavity (larger lateral load transfer lowers axle peak grip)
 *   - Compound hierarchy (C5 > C3 > C1 > Inter) and combined-slip lateral reduction
 *   - Relaxation-length monotonic convergence and low/high speed stability
 *   - Rear equal-split drive torque, brakeBias split and speedHold rear controller
 *   - Heavy braking lockup to rest with strict zero-crossing clamp (no spin/vel reversal)
 *   - Unpowered total mechanical energy monotonic dissipation
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFileSync(join(root, name), 'utf8');

const threeModule = { exports: {} };
new Function('module', 'exports', 'globalThis', read('vendor/three.min.js') + '\n;')
  .call(threeModule.exports, threeModule, threeModule.exports, globalThis);
const THREE = threeModule.exports;

const factory = new Function(
  'THREE',
  'localStorage',
  read('src/js/00-core.js') + '\n' +
  read('src/js/04-tire.js') + '\n' +
  read('src/js/06-driveline.js') + '\nreturn {' +
  ' DEFAULTS, GRAVITY, DEG, RAD,' +
  ' TIRE_COMPOUNDS, TIRE_N_REF, tireGetCompound, tireEffectiveMu, tirePeakForce,' +
  ' tireWheelHeading, tireCreateResult, tireEvaluateCorner,' +
  ' WHEEL_INERTIA, drivelineCreateTorques, drivelineComputeTorques, drivelineStepWheel' +
  '};'
);

const api = factory(THREE, { getItem: () => null, setItem: () => {} });
const {
  DEG,
  TIRE_COMPOUNDS,
  tireEffectiveMu,
  tirePeakForce,
  tireWheelHeading,
  tireCreateResult,
  tireEvaluateCorner,
  WHEEL_INERTIA,
  drivelineCreateTorques,
  drivelineComputeTorques,
  drivelineStepWheel
} = api;

let checks = 0;
let failures = 0;
function check(name, condition, detail = '') {
  checks += 1;
  if (condition) {
    console.log('  ok   ' + name + (detail ? '  [' + detail + ']' : ''));
  } else {
    failures += 1;
    console.error('  FAIL ' + name + (detail ? '  [' + detail + ']' : ''));
  }
}

function mulberry32(seed) {
  return function random() {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

console.log('FS-01 P2-1 tire & driveline verification');

console.log('\n[1] compound hierarchy & load sensitivity');
{
  const fC5 = tirePeakForce(2000, 1.4, 'C5');
  const fC3 = tirePeakForce(2000, 1.4, 'C3');
  const fC1 = tirePeakForce(2000, 1.4, 'C1');
  const fIn = tirePeakForce(2000, 1.4, 'Inter');
  check(
    'compound peak grip order C5 > C3 > C1 > Inter',
    fC5 > fC3 && fC3 > fC1 && fC1 > fIn && fIn > 0,
    `${fC5.toFixed(0)} > ${fC3.toFixed(0)} > ${fC1.toFixed(0)} > ${fIn.toFixed(0)} N`
  );

  const muLow = tireEffectiveMu(1000, 1.4, 'C3');
  const muMid = tireEffectiveMu(2000, 1.4, 'C3');
  const muHigh = tireEffectiveMu(4000, 1.4, 'C3');
  check(
    'effective friction coefficient decreases with normal load',
    muLow > muMid && muMid > muHigh,
    `${muLow.toFixed(3)} > ${muMid.toFixed(3)} > ${muHigh.toFixed(3)}`
  );

  const axleLoad = 4000;
  const fEven = tirePeakForce(axleLoad / 2, 1.4, 'C3') * 2;
  const fMild = tirePeakForce(axleLoad / 2 + 600, 1.4, 'C3') + tirePeakForce(axleLoad / 2 - 600, 1.4, 'C3');
  const fHighTransfer = tirePeakForce(axleLoad / 2 + 1500, 1.4, 'C3') + tirePeakForce(axleLoad / 2 - 1500, 1.4, 'C3');
  check(
    'larger lateral load transfer (stiffer ARB) strictly lowers axle peak grip',
    fEven > fMild && fMild > fHighTransfer,
    `ΔN=0: ${fEven.toFixed(1)} N > ΔN=600: ${fMild.toFixed(1)} N > ΔN=1500: ${fHighTransfer.toFixed(1)} N`
  );

  check('zero normal load yields zero force capacity', tirePeakForce(0, 1.4, 'C3') === 0);

  const fNarrow = tirePeakForce(3000, 1.4, 'C3', 0.305);
  const fWide = tirePeakForce(3000, 1.4, 'C3', 0.405);
  check(
    'wider tire (0.405 m vs 0.305 m) increases peak grip capacity at equal normal load',
    fWide > fNarrow + 100 && tirePeakForce(3000, 1.4, 'C3') === fNarrow,
    `0.305m: ${fNarrow.toFixed(1)} N -> 0.405m: ${fWide.toFixed(1)} N`
  );
}

console.log('\n[2] wheel heading convention & combined-slip friction ellipse');
{
  // +15 deg yaw (left turn -> nose points toward -Z).
  const half = 15 * DEG * 0.5;
  const qYaw = [Math.cos(half), 0, Math.sin(half), 0];
  const h = tireWheelHeading(qYaw, null);
  check(
    'positive yaw rotates forward axis toward -Z (left) and right perpendicular',
    Math.abs(h.fwdX - Math.cos(15 * DEG)) < 1e-9 &&
      Math.abs(h.fwdZ + Math.sin(15 * DEG)) < 1e-9 &&
      Math.abs(h.fwdX * h.rightX + h.fwdZ * h.rightZ) < 1e-9 &&
      Math.abs(h.rightZ - Math.cos(15 * DEG)) < 1e-9,
    `fwd=(${h.fwdX.toFixed(3)},${h.fwdZ.toFixed(3)}) right=(${h.rightX.toFixed(3)},${h.rightZ.toFixed(3)})`
  );

  // Pure lateral vs combined braking+lateral at same slip angle.
  const outPure = tireCreateResult();
  tireEvaluateCorner({
    normalN: 2200, surfaceGrip: 1.4, compound: 'C3',
    vPatchX: 30, vPatchZ: 3.2, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: 30 / 0.36, wheelRadius: 0.36, prevKappa: 0, prevSigmaY: -3.2 / 30, dt: 0
  }, outPure);

  const outCombined = tireCreateResult();
  tireEvaluateCorner({
    normalN: 2200, surfaceGrip: 1.4, compound: 'C3',
    vPatchX: 30, vPatchZ: 3.2, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: 20 / 0.36, wheelRadius: 0.36, prevKappa: -0.33, prevSigmaY: -3.2 / 30, dt: 0, braking: true
  }, outCombined);

  check(
    'lateral force opposes positive vLat and drops under combined braking slip',
    outPure.fy < -2000 && outCombined.fx < -1500 && Math.abs(outCombined.fy) < Math.abs(outPure.fy) * 0.6 && outCombined.status === 'LOCK',
    `pure Fy=${outPure.fy.toFixed(0)} N · combined Fx=${outCombined.fx.toFixed(0)} Fy=${outCombined.fy.toFixed(0)} N (${outCombined.status})`
  );

  // 500-case randomized friction ellipse & finiteness sweep.
  const rand = mulberry32(20260601);
  const compounds = Object.keys(TIRE_COMPOUNDS);
  const res = tireCreateResult();
  let violations = 0;
  let maxUsage = 0;
  for (let i = 0; i < 500; i += 1) {
    const normalN = rand() < 0.05 ? 0 : rand() * 8000;
    const surfaceGrip = 0.2 + rand() * 1.6;
    const comp = compounds[Math.floor(rand() * compounds.length)];
    const yaw = (rand() - 0.5) * Math.PI * 2;
    const fwdX = Math.cos(yaw);
    const fwdZ = -Math.sin(yaw);
    const rightX = -fwdZ;
    const rightZ = fwdX;
    const vPatchX = (rand() - 0.5) * 160;
    const vPatchZ = (rand() - 0.5) * 40;
    const omega = (rand() - 0.3) * 320;
    const prevKappa = (rand() - 0.5) * 2;
    const prevSigmaY = (rand() - 0.5) * 2;
    tireEvaluateCorner({
      normalN, surfaceGrip, compound: comp,
      vPatchX, vPatchZ, fwdX, fwdZ, rightX, rightZ,
      wheelOmega: omega, wheelRadius: 0.36, prevKappa, prevSigmaY, dt: 0.002
    }, res);
    const mag = Math.hypot(res.fx, res.fy);
    const magRoad = Math.hypot(res.forceRoadX, res.forceRoadZ);
    const fMax = tirePeakForce(normalN, surfaceGrip, comp);
    if (!Number.isFinite(mag) || !Number.isFinite(magRoad) || mag > fMax + 1e-6 || Math.abs(mag - magRoad) > 1e-6) {
      violations += 1;
    }
    if (res.usage > maxUsage) maxUsage = res.usage;
  }
  check(
    '500 random states strictly obey hypot(Fx, Fy) <= mu(N)*N and finite outputs',
    violations === 0 && maxUsage <= 1.0 + 1e-9,
    `violations=${violations} · maxUsage=${maxUsage.toFixed(6)}`
  );
}

console.log('\n[3] relaxation length monotonic convergence');
{
  let kappa = 0;
  let sigmaY = 0;
  let monotonic = true;
  const out = tireCreateResult();
  for (let step = 0; step < 80; step += 1) {
    tireEvaluateCorner({
      normalN: 2000, surfaceGrip: 1.4, compound: 'C3',
      vPatchX: 25, vPatchZ: 2.0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
      wheelOmega: 27 / 0.36, wheelRadius: 0.36, prevKappa: kappa, prevSigmaY: sigmaY, dt: 0.002
    }, out);
    if (out.nextKappa < kappa - 1e-12 || out.nextSigmaY > sigmaY + 1e-12) monotonic = false;
    kappa = out.nextKappa;
    sigmaY = out.nextSigmaY;
  }
  check(
    'relaxation length converges monotonically to quasi-static slip without overshoot',
    monotonic && Math.abs(kappa - out.kappaSS) < 1e-3 && Math.abs(sigmaY - out.sigmaYSS) < 1e-3,
    `kappa ${kappa.toFixed(4)} -> ${out.kappaSS.toFixed(4)} · sigmaY ${sigmaY.toFixed(4)} -> ${out.sigmaYSS.toFixed(4)}`
  );
}

console.log('\n[4] driveline torque allocation & brake bias');
{
  const out = drivelineCreateTorques();
  drivelineComputeTorques({
    maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 60,
    throttle: 1.0, brake: 0.5, wheelOmega: [50, 50, 50, 50]
  }, out);
  const frontBrake = out.brakeCap[0] + out.brakeCap[1];
  const totalBrake = frontBrake + out.brakeCap[2] + out.brakeCap[3];
  check(
    'rear equal-split drive torque and exact 60/40 brakeBias split',
    out.drive[0] === 0 && out.drive[1] === 0 &&
      Math.abs(out.drive[2] - 2100) < 1e-6 && Math.abs(out.drive[3] - 2100) < 1e-6 &&
      Math.abs(frontBrake / totalBrake - 0.60) < 1e-9,
    `drive=${out.drive[2]} N·m/wheel · brakeFrontPct=${(frontBrake / totalBrake * 100).toFixed(1)}%`
  );

  // High-speed constant-power taper.
  const outHi = drivelineCreateTorques();
  drivelineComputeTorques({
    maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 56,
    throttle: 1.0, brake: 0, wheelOmega: [220, 220, 220, 220]
  }, outHi);
  check(
    'rear drive torque tapers under high-speed constant-power limit',
    outHi.drive[2] > 0 && outHi.drive[2] < out.drive[2],
    `low-speed ${out.drive[2].toFixed(0)} -> high-speed ${outHi.drive[2].toFixed(0)} N·m`
  );

  // speedHold closed-loop rear throttle.
  const outHold = drivelineCreateTorques();
  drivelineComputeTorques({
    maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 56,
    throttle: 0, brake: 0, speedHold: true, targetSpeedMs: 40, bodyForwardSpeed: 38,
    wheelOmega: [105, 105, 105, 105]
  }, outHold);
  check(
    'speedHold regulates speed strictly through positive rear drive torque',
    outHold.throttleEff > 0.2 && outHold.drive[0] === 0 && outHold.drive[2] > 0,
    `throttleEff=${outHold.throttleEff.toFixed(3)} · rearT=${outHold.drive[2].toFixed(0)} N·m`
  );

  // Rear LSD deadband and torque transfer + speedHold cornering guard.
  const lsdDead = drivelineCreateTorques();
  drivelineComputeTorques({
    maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 56,
    throttle: 0.6, brake: 0, wheelOmega: [50, 50, 50, 53]
  }, lsdDead);
  const lsdActive = drivelineCreateTorques();
  drivelineComputeTorques({
    maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 56,
    throttle: 0.6, brake: 0, wheelOmega: [50, 50, 50, 70]
  }, lsdActive);
  check(
    'rear LSD stays equal-split inside deadband and transfers torque under excess wheelspin difference',
    Math.abs(lsdDead.drive[2] - lsdDead.drive[3]) < 1e-9 &&
      lsdActive.drive[2] > lsdActive.drive[3] + 200 &&
      Math.abs((lsdActive.drive[2] + lsdActive.drive[3]) - (lsdDead.drive[2] + lsdDead.drive[3])) < 1e-6,
    `dead=(${lsdDead.drive[2].toFixed(0)},${lsdDead.drive[3].toFixed(0)}) · active=(${lsdActive.drive[2].toFixed(0)},${lsdActive.drive[3].toFixed(0)})`
  );

  const outHoldCorner = drivelineCreateTorques();
  drivelineComputeTorques({
    maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 56,
    throttle: 0, brake: 0, speedHold: true, targetSpeedMs: 40,
    planarSpeed: 38, bodyForwardSpeed: 34, wheelRadius: 0.36, rearLateralSlip: 0.20,
    wheelOmega: [105, 105, 105, 105]
  }, outHoldCorner);
  check(
    'speedHold cornering guard suppresses extra throttle boost under high rear lateral slip',
    outHoldCorner.throttleEff < outHold.throttleEff * 0.5,
    `straight=${outHold.throttleEff.toFixed(3)} -> cornering=${outHoldCorner.throttleEff.toFixed(3)}`
  );
}

console.log('\n[5] coupled braking lockup to rest & monotonic energy dissipation');
{
  const mass = 798;
  const R = 0.36;
  const dt = 0.002;
  let v = 60.0; // 216 km/h
  const omega = [v / R, v / R, v / R, v / R];
  const kappa = [0, 0, 0, 0];
  const sigmaY = [0, 0, 0, 0];
  const normal = [mass * 9.80665 * 0.27, mass * 9.80665 * 0.27, mass * 9.80665 * 0.23, mass * 9.80665 * 0.23];
  const torques = drivelineCreateTorques();
  const tireOut = tireCreateResult();

  const totalEnergy = () => {
    let e = 0.5 * mass * v * v;
    for (let i = 0; i < 4; i += 1) e += 0.5 * WHEEL_INERTIA[i] * omega[i] * omega[i];
    return e;
  };

  let prevE = totalEnergy();
  let energyIncrease = 0;
  let minV = v;
  let minOmega = Infinity;
  let lockedSaw = false;

  for (let step = 0; step < 3000; step += 1) {
    drivelineComputeTorques({
      maxDriveTorque: 4200, maxBrakeTorque: 16000, brakeBias: 60,
      throttle: 0, brake: 1.0, wheelOmega: omega
    }, torques);

    let sumFx = 0;
    for (let i = 0; i < 4; i += 1) {
      tireEvaluateCorner({
        normalN: normal[i], surfaceGrip: 1.4, compound: 'C3',
        vPatchX: v, vPatchZ: 0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
        wheelOmega: omega[i], wheelRadius: R,
        prevKappa: kappa[i], prevSigmaY: sigmaY[i], dt, braking: true
      }, tireOut);
      kappa[i] = tireOut.nextKappa;
      sigmaY[i] = tireOut.nextSigmaY;
      if (tireOut.status === 'LOCK') lockedSaw = true;
      sumFx += tireOut.fx;
      const wStep = drivelineStepWheel(
        omega[i], torques.drive[i], torques.brakeCap[i],
        tireOut.fx, normal[i], R, WHEEL_INERTIA[i], tireOut.dFxDomega, v, dt
      );
      omega[i] = wStep.omega;
      if (omega[i] < minOmega) minOmega = omega[i];
    }

    const vNext = v + (sumFx / mass) * dt;
    // Vehicle arrest clamp when braking to standstill.
    v = (v >= 0 && vNext < 0) ? 0 : vNext;
    if (v < minV) minV = v;
    const eNow = totalEnergy();
    if (eNow > prevE + 1e-5) energyIncrease = Math.max(energyIncrease, eNow - prevE);
    prevE = eNow;
  }

  check(
    'heavy braking triggers lockup, halts cleanly at 0 m/s with zero spin or velocity reversal',
    lockedSaw && v < 1e-4 && minV >= 0 && minOmega >= 0 && Math.max(...omega) < 1e-4,
    `vEnd=${v.toFixed(5)} m/s · minV=${minV.toFixed(5)} · minOmega=${minOmega.toFixed(5)}`
  );
  check(
    'unpowered total mechanical energy dissipates monotonically',
    energyIncrease === 0 && prevE < 1e-4,
    `maxIncrease=${energyIncrease.toExponential(2)} J · finalE=${prevE.toExponential(2)} J`
  );

  // P2-1: viscous spin damping decelerates an unloaded spinning wheel and supports scratch out.
  const scratch = { omega: 0, appliedBrake: 0 };
  const wOut = drivelineStepWheel(100, 0, 0, 0, 0, 0.36, 1.45, 0, 0, 0.002, scratch);
  check(
    'unloaded spinning wheel experiences viscous DRIVELINE_SPIN_DAMP decay and reuses out buffer',
    wOut === scratch && wOut.omega < 100 && wOut.omega > 99.99,
    `100 -> ${wOut.omega.toFixed(6)} rad/s`
  );

  // P2-6: pure rolling reverse while braking must report GRIP (not LOCK); locked reverse reports LOCK.
  const revRoll = tireEvaluateCorner({
    normalN: 2000, surfaceGrip: 1.4, compound: 'C3',
    vPatchX: -5, vPatchZ: 0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: -5 / 0.36, wheelRadius: 0.36, prevKappa: 0, prevSigmaY: 0,
    dt: 0.002, braking: true, driving: false
  });
  const revLock = tireEvaluateCorner({
    normalN: 2000, surfaceGrip: 1.4, compound: 'C3',
    vPatchX: -5, vPatchZ: 0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: -1 / 0.36, wheelRadius: 0.36, prevKappa: 0.8, prevSigmaY: 0,
    dt: 0.002, braking: true, driving: false
  });
  check(
    'reverse pure rolling braking reports GRIP while reverse wheel lock reports LOCK',
    revRoll.status === 'GRIP' && revLock.status === 'LOCK',
    `roll=${revRoll.status} · lock=${revLock.status}`
  );

  const backwardSpinout = tireEvaluateCorner({
    normalN: 2000, surfaceGrip: 1.4, compound: 'C3',
    vPatchX: -20, vPatchZ: 0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: 80 / 0.36, wheelRadius: 0.36, prevKappa: 1.0, prevSigmaY: 0,
    dt: 0.002, braking: false, driving: true
  });
  const unbrakedSlide = tireEvaluateCorner({
    normalN: 2000, surfaceGrip: 1.4, compound: 'C3',
    vPatchX: -4, vPatchZ: 0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: 2 / 0.36, wheelRadius: 0.36, prevKappa: 1.2, prevSigmaY: 0,
    dt: 0.002, braking: false, driving: false
  });
  check(
    'unbraked backwards spinout never misclassifies as LOCK',
    backwardSpinout.status === 'SPIN' && unbrakedSlide.status !== 'LOCK',
    `backwardSpinout=${backwardSpinout.status} · unbrakedSlide=${unbrakedSlide.status}`
  );

  const highSpeedTraction = tireEvaluateCorner({
    normalN: 3000, surfaceGrip: 1.4, compound: 'C3', tireWidth: 0.405,
    vPatchX: 25, vPatchZ: 0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
    wheelOmega: 27.1 / 0.36, wheelRadius: 0.36, prevKappa: 0.077, prevSigmaY: 0,
    dt: 0.002, braking: false, driving: true
  });
  check(
    'normal 7.5% driven traction slip at 90 km/h reports GRIP/SLIDE rather than SPIN',
    highSpeedTraction.status === 'GRIP' || highSpeedTraction.status === 'SLIDE',
    `status=${highSpeedTraction.status} · kappa=${highSpeedTraction.nextKappa.toFixed(3)}`
  );
}

console.log('\nSummary: ' + (checks - failures) + '/' + checks + ' checks passed');
process.exitCode = failures > 0 ? 1 : 0;
