/* =========================================================================
   06-driveline.js — four-wheel spin inertia, rear-axle drive, brake bias
   allocation and zero-crossing brake arrest clamp
   ========================================================================= */

const WHEEL_INERTIA = Object.freeze([1.15, 1.15, 1.45, 1.45]); // kg*m^2 [FL, FR, RL, RR]
const DRIVELINE_ROLL_RESIST = 0.012;
const DRIVELINE_SPIN_DAMP = 0.02;
const DRIVELINE_POWER_KNEE_RAD = 150; // ~195 km/h at R=0.36 m, constant-power taper above
const DRIVELINE_MAX_OMEGA = 400;
const DRIVELINE_LSD_DEADBAND_RAD = 6.0;
const DRIVELINE_LSD_VISCOUS = 55;
const DRIVELINE_LSD_MAX_SHARE = 0.38;

function drivelineCreateTorques() {
  return {
    throttleEff: 0,
    brakeEff: 0,
    drive: [0, 0, 0, 0],
    brakeCap: [0, 0, 0, 0]
  };
}

/**
 * Compute per-wheel drive torque (equal split on rear axle) and per-wheel
 * brake torque capacity (split by setup.brakeBias). Optional speedHold cruise
 * loop acts strictly through real rear-axle drive torque.
 */
function drivelineComputeTorques(params, out) {
  const res = out || drivelineCreateTorques();
  const maxDriveTorque = Number.isFinite(params.maxDriveTorque) ? Math.max(0, params.maxDriveTorque) : 4200;
  const maxBrakeTorque = Number.isFinite(params.maxBrakeTorque) ? Math.max(0, params.maxBrakeTorque) : 14000;
  const brakeBiasPct = Number.isFinite(params.brakeBias) ? clamp(params.brakeBias, 48, 68) : 56;
  let throttle = clamp(Number.isFinite(params.throttle) ? params.throttle : 0, 0, 1);
  const brake = clamp(Number.isFinite(params.brake) ? params.brake : 0, 0, 1);
  const wheelOmega = params.wheelOmega || [0, 0, 0, 0];

  // Optional closed-loop cruise speed hold, strictly via rear drive torque.
  if (params.speedHold && brake <= 1e-3 && Number.isFinite(params.targetSpeedMs) && params.targetSpeedMs > 1) {
    const vMeas = Number.isFinite(params.planarSpeed)
      ? params.planarSpeed
      : (Number.isFinite(params.bodyForwardSpeed) ? params.bodyForwardSpeed : 0);
    const vErr = params.targetSpeedMs - vMeas;
    const ff = Number.isFinite(params.trimThrottle) && params.trimThrottle >= 0 ? params.trimThrottle : 0.08;
    const rearSigma = Number.isFinite(params.rearLateralSlip) ? Math.abs(params.rearLateralSlip) : 0;
    const cornerGuard = clamp(1 - (rearSigma - 0.06) / 0.10, 0, 1);
    const wheelR = Number.isFinite(params.wheelRadius) && params.wheelRadius > 0.05 ? params.wheelRadius : 0.36;
    const rearSpinExcess = Math.max(0, Math.max(wheelOmega[2], wheelOmega[3]) * wheelR - Math.max(vMeas, 0) - 0.8);
    const spinGuard = clamp(1 - rearSpinExcess / 1.5, 0, 1);
    const gain = vErr >= 0 ? Math.min(0.18 * vErr, 0.36) * cornerGuard * spinGuard : 0.18 * vErr;
    const cruiseThrottle = clamp(ff * spinGuard + gain, 0, 1);
    throttle = Math.max(throttle, cruiseThrottle);
  }

  const omegaRearAvg = Math.max(0, 0.5 * (wheelOmega[2] + wheelOmega[3]));
  const powerFactor = omegaRearAvg > DRIVELINE_POWER_KNEE_RAD
    ? DRIVELINE_POWER_KNEE_RAD / omegaRearAvg
    : 1;
  const driveTotal = throttle * maxDriveTorque * powerFactor;
  const dOmegaRear = wheelOmega[3] - wheelOmega[2];
  const excessOmega = Math.abs(dOmegaRear) > DRIVELINE_LSD_DEADBAND_RAD
    ? Math.sign(dOmegaRear) * (Math.abs(dOmegaRear) - DRIVELINE_LSD_DEADBAND_RAD)
    : 0;
  const lsdCap = DRIVELINE_LSD_MAX_SHARE * driveTotal;
  const lsdBias = driveTotal > 0 ? clamp(DRIVELINE_LSD_VISCOUS * excessOmega, -lsdCap, lsdCap) : 0;

  const frontShare = brakeBiasPct / 100;
  const rearShare = 1 - frontShare;
  const brakeTotal = brake * maxBrakeTorque;
  const brakeFrontEach = 0.5 * frontShare * brakeTotal;
  const brakeRearEach = 0.5 * rearShare * brakeTotal;

  res.throttleEff = throttle;
  res.brakeEff = brake;
  res.drive[0] = 0;
  res.drive[1] = 0;
  res.drive[2] = 0.5 * driveTotal + lsdBias;
  res.drive[3] = 0.5 * driveTotal - lsdBias;
  res.brakeCap[0] = brakeFrontEach;
  res.brakeCap[1] = brakeFrontEach;
  res.brakeCap[2] = brakeRearEach;
  res.brakeCap[3] = brakeRearEach;
  return res;
}

/**
 * Semi-implicit wheel angular velocity integration with strict brake
 * zero-crossing clamp so braking never reverses wheel rotation or injects
 * spurious energy at low speed.
 */
function drivelineStepWheel(
  omega,
  driveTorque,
  brakeTorqueCap,
  tireFx,
  normalN,
  wheelRadius,
  wheelInertia,
  dFxDomega,
  vLong,
  dt,
  out
) {
  const I = Number.isFinite(wheelInertia) && wheelInertia > 0.05 ? wheelInertia : 1.25;
  const R = Number.isFinite(wheelRadius) && wheelRadius > 0.05 ? wheelRadius : 0.36;
  const N = Math.max(0, Number.isFinite(normalN) ? normalN : 0);
  const w0 = Number.isFinite(omega) ? omega : 0;
  const tDrive = Number.isFinite(driveTorque) ? driveTorque : 0;
  const tBrakeCap = Math.max(0, Number.isFinite(brakeTorqueCap) ? brakeTorqueCap : 0);
  const fx = Number.isFinite(tireFx) ? tireFx : 0;
  const jW = Math.max(0, Number.isFinite(dFxDomega) ? dFxDomega : 0);

  // Rolling resistance and viscous bearing/driveline spin damping strictly oppose rotation.
  const tRR = DRIVELINE_ROLL_RESIST * N * R * Math.tanh(w0 / 0.5);
  const tSpinDamp = DRIVELINE_SPIN_DAMP * w0;
  const tNonBrake = tDrive - fx * R - tRR - tSpinDamp;
  const denom = I + (jW * R + DRIVELINE_SPIN_DAMP) * dt;
  let wTrial = w0 + (tNonBrake * dt) / denom;

  // Prevent unpowered low-speed rolling resistance / tire lag from reversing spin.
  if (Math.abs(tDrive) < 1e-9 && Math.abs(vLong) < 0.05 && w0 * wTrial < 0) {
    wTrial = 0;
  }

  // Brake torque strictly opposes trial spin and clamps cleanly at 0 using the same implicit inertia denom.
  const maxBrakeDelta = (tBrakeCap * dt) / denom;
  let wNext;
  let appliedBrake;
  if (Math.abs(wTrial) <= maxBrakeDelta) {
    wNext = 0;
    appliedBrake = dt > 1e-12 ? (Math.abs(wTrial) * denom) / dt : 0;
  } else {
    wNext = wTrial - Math.sign(wTrial) * maxBrakeDelta;
    appliedBrake = tBrakeCap;
  }

  wNext = clamp(wNext, -DRIVELINE_MAX_OMEGA, DRIVELINE_MAX_OMEGA);
  if (out) {
    out.omega = wNext;
    out.appliedBrake = appliedBrake;
    return out;
  }
  return { omega: wNext, appliedBrake };
}

if (typeof FS !== 'undefined' && FS && FS.driveline) {
  Object.assign(FS.driveline, {
    WHEEL_INERTIA,
    DRIVELINE_ROLL_RESIST,
    DRIVELINE_SPIN_DAMP,
    DRIVELINE_POWER_KNEE_RAD,
    DRIVELINE_LSD_DEADBAND_RAD,
    DRIVELINE_LSD_VISCOUS,
    DRIVELINE_LSD_MAX_SHARE,
    drivelineCreateTorques,
    drivelineComputeTorques,
    drivelineStepWheel
  });
}
