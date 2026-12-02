/* =========================================================================
   04-tire.js — load-sensitive combined-slip tire model with relaxation length
   ========================================================================= */

const TIRE_N_REF = 2000;
const TIRE_WIDTH_REF = 0.305;
const TIRE_V_EPS = 0.8;
const TIRE_ROLL_MIN = 0.5;
const TIRE_MIN_LOAD_RATIO = 0.15;

const TIRE_COMPOUNDS = Object.freeze({
  C1: Object.freeze({
    id: 'C1',
    label: 'C1 硬胎',
    short: 'Hard',
    color: '#e6ebf0',
    hex: 0xe6ebf0,
    gripScale: 0.88,
    kLoad: 0.11,
    cx: 18.0,
    cy: 17.0,
    relaxLong: 0.28,
    relaxLat: 0.32
  }),
  C3: Object.freeze({
    id: 'C3',
    label: 'C3 中性胎',
    short: 'Medium',
    color: '#f2c94c',
    hex: 0xf2c94c,
    gripScale: 1.00,
    kLoad: 0.13,
    cx: 20.5,
    cy: 19.5,
    relaxLong: 0.26,
    relaxLat: 0.30
  }),
  C5: Object.freeze({
    id: 'C5',
    label: 'C5 软胎',
    short: 'Soft',
    color: '#ef4444',
    hex: 0xef4444,
    gripScale: 1.14,
    kLoad: 0.15,
    cx: 23.0,
    cy: 22.0,
    relaxLong: 0.24,
    relaxLat: 0.28
  }),
  Inter: Object.freeze({
    id: 'Inter',
    label: 'Inter 半雨胎',
    short: 'Inter',
    color: '#22c55e',
    hex: 0x22c55e,
    gripScale: 0.78,
    kLoad: 0.09,
    cx: 15.0,
    cy: 14.5,
    relaxLong: 0.32,
    relaxLat: 0.35
  })
});

function tireGetCompound(compound) {
  if (compound && typeof compound === 'object' && Number.isFinite(compound.gripScale)) return compound;
  return TIRE_COMPOUNDS[compound] || TIRE_COMPOUNDS.C3;
}

/**
 * Load-sensitive peak friction coefficient mu(N).
 * Because 0 < (1 - kLoad) < 1, F_max(N) = mu(N) * N is strictly concave in N,
 * so increasing lateral load transfer across an axle strictly reduces that
 * axle's combined lateral grip ceiling.
 */
function tireEffectiveMu(normalN, surfaceGrip = 1.4, compound = 'C3', tireWidth) {
  const comp = tireGetCompound(compound);
  const muBase = Number.isFinite(surfaceGrip) ? Math.max(0.05, surfaceGrip) : 1.4;
  const wRatio = (Number.isFinite(tireWidth) && tireWidth > 0.1)
    ? clamp(tireWidth / TIRE_WIDTH_REF, 0.70, 1.65)
    : 1.0;
  const nRef = TIRE_N_REF * wRatio;
  const nRatio = Math.max(normalN, TIRE_MIN_LOAD_RATIO * nRef) / nRef;
  return clamp(muBase * comp.gripScale * Math.pow(nRatio, -comp.kLoad), 0.15, 2.80);
}

function tirePeakForce(normalN, surfaceGrip = 1.4, compound = 'C3', tireWidth) {
  if (!(normalN > 0) || !Number.isFinite(normalN)) return 0;
  return tireEffectiveMu(normalN, surfaceGrip, compound, tireWidth) * normalN;
}

/**
 * Extract wheel planar forward and right unit vectors in the road XZ plane
 * from body quaternion qBody = [w, x, y, z] and wheel-in-body quaternion
 * qWheel = { x, y, z, w }. Allocation-free when out is supplied.
 */
function tireWheelHeading(qBody, qWheel, out) {
  const res = out || { fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1 };
  const aw = qBody[0], ax = qBody[1], ay = qBody[2], az = qBody[3];
  let qx, qy, qz, qw;
  if (qWheel) {
    const bx = qWheel.x, by = qWheel.y, bz = qWheel.z, bw = qWheel.w;
    qw = aw * bw - ax * bx - ay * by - az * bz;
    qx = ax * bw + aw * bx + ay * bz - az * by;
    qy = ay * bw + aw * by + az * bx - ax * bz;
    qz = az * bw + aw * bz + ax * by - ay * bx;
  } else {
    qw = aw; qx = ax; qy = ay; qz = az;
  }
  // Rotate wheel-local +X (1, 0, 0) into road frame and project onto road XZ plane.
  let fx = 1 - 2 * (qy * qy + qz * qz);
  let fz = 2 * (qx * qz - qw * qy);
  const len = Math.hypot(fx, fz);
  if (len > 1e-9) {
    fx /= len;
    fz /= len;
  } else {
    fx = 1;
    fz = 0;
  }
  // Right = fwd x (0, 1, 0) = (-fz, 0, fx).
  res.fwdX = fx;
  res.fwdZ = fz;
  res.rightX = -fz;
  res.rightZ = fx;
  return res;
}

function tireCreateResult() {
  return {
    vLong: 0,
    vLat: 0,
    vWheel: 0,
    vDenX: TIRE_V_EPS,
    kappaSS: 0,
    sigmaYSS: 0,
    nextKappa: 0,
    nextSigmaY: 0,
    alphaRad: 0,
    alphaDeg: 0,
    muEff: 0,
    fMax: 0,
    fx: 0,
    fy: 0,
    forceRoadX: 0,
    forceRoadZ: 0,
    usage: 0,
    dFxDomega: 0,
    status: 'GRIP'
  };
}

/**
 * Pure, side-effect-free evaluation of one tire contact patch.
 *
 * Uses low-speed denominator regularization + exact exponential first-order
 * relaxation length filtering for longitudinal slip kappa and lateral slip
 * tangent sigmaY, followed by tanh saturation on the combined friction circle
 * so hypot(fx, fy) <= mu(N) * N holds unconditionally.
 */
function tireEvaluateCorner(params, out) {
  const r = out || tireCreateResult();
  const comp = tireGetCompound(params.compound);
  const normalN = Number.isFinite(params.normalN) ? Math.max(0, params.normalN) : 0;
  const surfaceGrip = Number.isFinite(params.surfaceGrip) ? params.surfaceGrip : 1.4;
  const fwdX = params.fwdX;
  const fwdZ = params.fwdZ;
  const rightX = params.rightX;
  const rightZ = params.rightZ;
  const vPatchX = params.vPatchX;
  const vPatchZ = params.vPatchZ;
  const wheelOmega = Number.isFinite(params.wheelOmega) ? params.wheelOmega : 0;
  const wheelRadius = Number.isFinite(params.wheelRadius) && params.wheelRadius > 0.05 ? params.wheelRadius : 0.36;
  const prevKappa = Number.isFinite(params.prevKappa) ? params.prevKappa : 0;
  const prevSigmaY = Number.isFinite(params.prevSigmaY) ? params.prevSigmaY : 0;
  const dt = Number.isFinite(params.dt) && params.dt >= 0 ? params.dt : 0.002;
  const braking = params.braking === true;
  const driving = params.driving === true;

  const vLong = vPatchX * fwdX + vPatchZ * fwdZ;
  const vLat = vPatchX * rightX + vPatchZ * rightZ;
  const vWheel = wheelOmega * wheelRadius;
  const absVLong = Math.abs(vLong);
  const absVWheel = Math.abs(vWheel);

  const vDenX = Math.max(absVLong, absVWheel, TIRE_V_EPS);
  const vDenY = Math.max(absVLong, TIRE_V_EPS);
  const kappaSS = clamp((vWheel - vLong) / vDenX, -2.0, 2.0);
  const sigmaYSS = clamp(-vLat / vDenY, -2.5, 2.5);

  const vRoll = Math.max(absVLong, absVWheel, TIRE_ROLL_MIN);
  const ax = dt > 0 ? 1 - Math.exp(-(vRoll * dt) / comp.relaxLong) : 1;
  const ay = dt > 0 ? 1 - Math.exp(-(vRoll * dt) / comp.relaxLat) : 1;

  const alphaRad = absVLong > 0.15 || Math.abs(vLat) > 0.05
    ? Math.atan2(vLat, Math.max(absVLong, 0.5))
    : 0;

  r.vLong = vLong;
  r.vLat = vLat;
  r.vWheel = vWheel;
  r.vDenX = vDenX;
  r.kappaSS = kappaSS;
  r.sigmaYSS = sigmaYSS;
  r.alphaRad = alphaRad;
  r.alphaDeg = alphaRad * RAD;

  if (normalN <= 1e-6) {
    r.nextKappa = 0;
    r.nextSigmaY = 0;
    r.muEff = 0;
    r.fMax = 0;
    r.fx = 0;
    r.fy = 0;
    r.forceRoadX = 0;
    r.forceRoadZ = 0;
    r.usage = 0;
    r.dFxDomega = 0;
    r.status = 'LIFT';
    return r;
  }

  const nextKappa = prevKappa + ax * (kappaSS - prevKappa);
  const nextSigmaY = prevSigmaY + ay * (sigmaYSS - prevSigmaY);
  const muEff = tireEffectiveMu(normalN, surfaceGrip, comp, params.tireWidth);
  const fMax = muEff * normalN;

  const sx = comp.cx * nextKappa;
  const sy = comp.cy * nextSigmaY;
  const s = Math.hypot(sx, sy);
  const th = Math.tanh(s);
  const fComb = fMax * th;

  let fx = 0;
  let fy = 0;
  if (s > 1e-9) {
    const invS = 1 / s;
    fx = fComb * sx * invS;
    fy = fComb * sy * invS;
  }

  const sech2 = 1 - th * th;
  // Positive local tangent dFx/dOmega for semi-implicit wheel spin stabilization.
  // When |vWheel| dominates vDenX (wheelspin), d(kappaSS)/dvWheel = vLong / vWheel^2.
  const dKappaDvWheel = (absVWheel > absVLong && absVWheel > TIRE_V_EPS)
    ? Math.max(absVLong, TIRE_V_EPS * 0.25) / (absVWheel * absVWheel)
    : (1 / vDenX);
  const dFxDomega = fMax * comp.cx * Math.max(sech2, 0.08) * ax * wheelRadius * dKappaDvWheel;

  const usage = fMax > 1e-6 ? Math.hypot(fx, fy) / fMax : 0;
  const sameDir = vLong * vWheel >= 0;
  const signedSlip = vLong >= 0 ? nextKappa : -nextKappa;
  const lockByBrake = braking && (
    ((absVWheel < 0.72 * absVLong || !sameDir) && absVWheel <= absVLong) ||
    (sameDir && signedSlip < -0.25 && absVWheel < 0.78 * absVLong)
  );
  const spinBySlip = (sameDir && absVWheel > absVLong + 1.2 && signedSlip > 0.22) ||
    (driving && ((sameDir && absVWheel > Math.max(absVLong * 1.22, absVLong + 2.0)) || (!sameDir && absVWheel > 1.5)));
  let status = 'GRIP';
  if (normalN <= 1) {
    status = 'LIFT';
  } else if (absVLong > 1.5 && lockByBrake) {
    status = 'LOCK';
  } else if (spinBySlip) {
    status = 'SPIN';
  } else if (usage >= 0.90) {
    status = 'SLIDE';
  }

  r.nextKappa = nextKappa;
  r.nextSigmaY = nextSigmaY;
  r.muEff = muEff;
  r.fMax = fMax;
  r.fx = fx;
  r.fy = fy;
  r.forceRoadX = fx * fwdX + fy * rightX;
  r.forceRoadZ = fx * fwdZ + fy * rightZ;
  r.usage = usage;
  r.dFxDomega = dFxDomega;
  r.status = status;
  return r;
}

if (typeof FS !== 'undefined' && FS && FS.tire) {
  Object.assign(FS.tire, {
    TIRE_N_REF,
    TIRE_WIDTH_REF,
    TIRE_V_EPS,
    TIRE_ROLL_MIN,
    TIRE_COMPOUNDS,
    tireGetCompound,
    tireEffectiveMu,
    tirePeakForce,
    tireWheelHeading,
    tireCreateResult,
    tireEvaluateCorner
  });
}
