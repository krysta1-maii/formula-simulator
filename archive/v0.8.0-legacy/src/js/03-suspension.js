/* =========================================================================
   03-suspension.js — shared hardpoints and the kinematic suspension solver
   ========================================================================= */

const V = (x, y, z) => new THREE.Vector3(x, y, z);

// Motion-ratio guard rails. The 2026 torsion-bar + horizontal-damper linkage
// starts around 1.21 (front) / 0.50 (rear) and builds smoothly through deep
// bump without approaching collinear dead-center or toggle lockup. The
// instantaneous ratio state in 05-body-dynamics shares the same ceiling; the
// lower bound and the design-relative check remain in force.
const SUSP_RATIO_MIN = 0.2;
const SUSP_RATIO_MAX = 2.5;
const SUSP_INSTANT_RATIO_MIN = 0.05;

/* ------------------------------ scalar scratch pool ------------------------------ */
// Module-level reusable buffers for the hot kinematic solve path.
// Eliminates per-substep THREE.Vector3 / THREE.Quaternion allocations.

function makeEvalScratch() {
  return {
    f0: 0, f1: 0, f2: 0,
    blx: 0, bly: 0, blz: 0,
    bux: 0, buy: 0, buz: 0,
    cx: 0, cy: 0, cz: 0,
    tx: 0, ty: 0, tz: 0,
    px: 0, py: 0, pz: 0,
    linex: 0, liney: 0, linez: 0,
    segLen: 0,
    q0x: 0, q0y: 0, q0z: 0, q0w: 1,
    qSx: 0, qSy: 0, qSz: 0, qSw: 1,
    qUx: 0, qUy: 0, qUz: 0, qUw: 1,
    wqx: 0, wqy: 0, wqz: 0, wqw: 1,
    axlex: 0, axley: 0, axlez: 0,
    nbx: 0, nby: 1, nbz: 0,
    cb: 0,
    downProjection: 1
  };
}

const _sEval = makeEvalScratch();
const _sEvalEps = makeEvalScratch();
const _sJ = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];
const _sJLast = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];
const _sDelta = new Float64Array(3);
const _sDqdy = new Float64Array(3);
const _sRawWarm = { thL: 0, thU: 0, spin: 0, converged: false, error: 0, hasJ: false };
const _sRawCold = { thL: 0, thU: 0, spin: 0, converged: false, error: 0, hasJ: false };
const _sEvalCold = makeEvalScratch();
const _sJCold = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];
const _sMotionRatio = { ratio: 0, dThetaDy: 0 };

function suspSolve3Into(J, b0, b1, b2, out) {
  const j00 = J[0][0], j01 = J[0][1], j02 = J[0][2];
  const j10 = J[1][0], j11 = J[1][1], j12 = J[1][2];
  const j20 = J[2][0], j21 = J[2][1], j22 = J[2][2];
  const c00 = j11 * j22 - j12 * j21;
  const c01 = j10 * j22 - j12 * j20;
  const c02 = j10 * j21 - j11 * j20;
  const D = j00 * c00 - j01 * c01 + j02 * c02;
  if (!Number.isFinite(D) || Math.abs(D) < 1e-14) return false;
  const invD = 1 / D;
  const x0 = (b0 * c00 - j01 * (b1 * j22 - j12 * b2) + j02 * (b1 * j21 - j11 * b2)) * invD;
  const x1 = (j00 * (b1 * j22 - j12 * b2) - b0 * c01 + j02 * (j10 * b2 - b1 * j20)) * invD;
  const x2 = (j00 * (j11 * b2 - b1 * j21) - j01 * (j10 * b2 - b1 * j20) + b0 * c02) * invD;
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(x2)) return false;
  out[0] = x0;
  out[1] = x1;
  out[2] = x2;
  return true;
}

function suspCopyJ(src, dst) {
  dst[0][0] = src[0][0]; dst[0][1] = src[0][1]; dst[0][2] = src[0][2];
  dst[1][0] = src[1][0]; dst[1][1] = src[1][1]; dst[1][2] = src[1][2];
  dst[2][0] = src[2][0]; dst[2][1] = src[2][1]; dst[2][2] = src[2][2];
}

function suspCopyEval(src, dst) {
  dst.f0 = src.f0; dst.f1 = src.f1; dst.f2 = src.f2;
  dst.blx = src.blx; dst.bly = src.bly; dst.blz = src.blz;
  dst.bux = src.bux; dst.buy = src.buy; dst.buz = src.buz;
  dst.cx = src.cx; dst.cy = src.cy; dst.cz = src.cz;
  dst.tx = src.tx; dst.ty = src.ty; dst.tz = src.tz;
  dst.px = src.px; dst.py = src.py; dst.pz = src.pz;
  dst.linex = src.linex; dst.liney = src.liney; dst.linez = src.linez;
  dst.segLen = src.segLen;
  dst.q0x = src.q0x; dst.q0y = src.q0y; dst.q0z = src.q0z; dst.q0w = src.q0w;
  dst.qSx = src.qSx; dst.qSy = src.qSy; dst.qSz = src.qSz; dst.qSw = src.qSw;
  dst.qUx = src.qUx; dst.qUy = src.qUy; dst.qUz = src.qUz; dst.qUw = src.qUw;
  dst.wqx = src.wqx; dst.wqy = src.wqy; dst.wqz = src.wqz; dst.wqw = src.wqw;
  dst.axlex = src.axlex; dst.axley = src.axley; dst.axlez = src.axlez;
  dst.nbx = src.nbx; dst.nby = src.nby; dst.nbz = src.nbz;
  dst.cb = src.cb;
  dst.downProjection = src.downProjection;
}

/**
 * Hardpoints and design geometry for the four corners.
 *
 * This is the single source of truth shared by the dynamics and the renderer.
 * Body-frame points come from the chassis hardpoints; wheel-local points are
 * expressed in the upright/wheel frame and are rotated by the design camber.
 *
 * The layout is the 2026 F1 front pushrod + rear pullrod arrangement: the front
 * corners drive the rockers through a pushrod from the lower upright, the rear
 * corners drive them through a pullrod from the upper upright. Each rocker
 * twists a coaxial titanium torsion-bar spring along its Z-pivot shaft and
 * drives a longitudinal, near-horizontal hydraulic damper; bump travel rotates
 * the rocker, winds the torsion bar, and shortens the damper. The steering arms
 * sit close to the upright centre height to keep bump steer small.
 */
function buildCornerData(model) {
  return model.wheels.map((wheel, index) => {
    const front = wheel.axle === 'front';
    const zSign = wheel.zSign;
    const body = {
      lowerFront: front
        ? V(wheel.x + 0.240, 0.266, zSign * 0.106)
        : V(wheel.x + 0.260, 0.180, zSign * 0.104),
      lowerRear: front
        ? V(wheel.x - 0.300, 0.274, zSign * 0.132)
        : V(wheel.x - 0.015, 0.205, zSign * 0.088),
      upperFront: front
        ? V(wheel.x + 0.100, 0.386, zSign * 0.120)
        : V(wheel.x + 0.200, 0.348, zSign * 0.102),
      upperRear: front
        ? V(wheel.x - 0.320, 0.362, zSign * 0.156)
        : V(wheel.x - 0.180, 0.362, zSign * 0.084),
      track: front
        ? V(wheel.x - 0.120, 0.318, zSign * 0.092)
        : V(wheel.x + 0.060, 0.262, zSign * 0.102),
      rocker: front
        ? V(wheel.x - 0.275, 0.425, zSign * 0.112)
        : V(wheel.x + 0.240, 0.220, zSign * 0.072),
      damper: front
        ? V(wheel.x - 0.660, 0.305, zSign * 0.088)
        : V(wheel.x + 0.520, 0.360, zSign * 0.042),
      diff: V(wheel.x + 0.060, 0.275, zSign * 0.098)
    };
    body.trackBase = body.track.clone();
    const wheelLocal = {
      lower: V(0.015, -0.215, -zSign * 0.105),
      upper: V(-0.010, 0.215, -zSign * 0.105),
      track: front
        ? V(-0.102, -0.0105, -zSign * 0.105)
        : V(0.065, -0.0505, -zSign * 0.105),
      push: front
        ? V(0.020, -0.175, -zSign * 0.097)
        : V(0.000, 0.212, -zSign * 0.080),
      drive: V(0.000, 0.000, -zSign * 0.060)
    };
    const rocker = {
      pivot: body.rocker.clone(),
      pushArm: front ? V(-0.0160, -0.0230, 0) : V(-0.0268, -0.0085, 0),
      damperArm: front ? V(0.000, -0.125, 0) : V(-0.090, 0.026, 0),
      arbArm: front ? V(-0.034, 0.020, 0) : V(0.036, 0.018, 0),
      baseAngle: 0,
      gain: front ? 9.7 : 9.8,
      mesh: null,
      axle: null
    };
    const camber = -zSign * (front ? 1.15 : 0.8) * DEG;
    const restCenter = V(wheel.x, model.dims.R, wheel.z);
    const restQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), camber);
    return {
      key: wheel.key,
      index,
      front,
      zSign,
      wheel,
      body,
      wheelLocal,
      rocker,
      restCenter,
      restQuat,
      wheelRoot: null,
      wheelLocalPoints: null,
      pushTip: new THREE.Vector3(),
      damperTip: new THREE.Vector3(),
      arbTip: new THREE.Vector3(),
      angle: rocker.baseAngle,
      tieRodLength0: 0,
      pushRodLength0: 0,
      rackShift: 0,
      rockerSolveFailed: false
    };
  });
}

/* ------------------------------ design geometry ------------------------------ */

function suspRockerPoint(corner, arm, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return new THREE.Vector3(
    corner.rocker.pivot.x + arm.x * cos - arm.y * sin,
    corner.rocker.pivot.y + arm.x * sin + arm.y * cos,
    corner.rocker.pivot.z + arm.z
  );
}

function suspDesign(corner) {
  if (corner.designData) return corner.designData;
  const quat = corner.restQuat;
  const center = corner.restCenter;
  const toBody = (local) => local.clone().applyQuaternion(quat).add(center);
  const anchor = corner.body;
  const BL0 = toBody(corner.wheelLocal.lower);
  const BU0 = toBody(corner.wheelLocal.upper);
  const T0 = toBody(corner.wheelLocal.track);
  const P0 = toBody(corner.wheelLocal.push);
  const D0 = toBody(corner.wheelLocal.drive);
  const line0 = BU0.clone().sub(BL0).normalize();
  const axisL = anchor.lowerFront.clone().sub(anchor.lowerRear).normalize();
  const axisU = anchor.upperFront.clone().sub(anchor.upperRear).normalize();
  const pushTip0 = suspRockerPoint(corner, corner.rocker.pushArm, corner.rocker.baseAngle);
  const damperTip0 = suspRockerPoint(corner, corner.rocker.damperArm, corner.rocker.baseAngle);
  const axle0 = new THREE.Vector3(0, 0, 1).applyQuaternion(quat);
  const pivot = corner.rocker.pivot;
  const pushArm = corner.rocker.pushArm;
  const damperArm = corner.rocker.damperArm;
  const design = {
    BL0,
    BU0,
    T0,
    P0,
    D0,
    C0: center.clone(),
    line0,
    axisL,
    axisU,
    axisLPoint: anchor.lowerFront.clone(),
    axisUPoint: anchor.upperFront.clone(),
    d0: BU0.distanceTo(BL0),
    tie0: T0.distanceTo(anchor.track),
    pushLen0: pushTip0.distanceTo(P0),
    pushTip0,
    damperTip0,
    damperLength0: damperTip0.distanceTo(anchor.damper),
    innerTrack0: anchor.track.clone(),
    tireRadius: center.y,
    restQuat: quat.clone(),
    // Flat scalar cache for allocation-free hot path
    bl0x: BL0.x, bl0y: BL0.y, bl0z: BL0.z,
    bu0x: BU0.x, bu0y: BU0.y, bu0z: BU0.z,
    t0x: T0.x, t0y: T0.y, t0z: T0.z,
    p0x: P0.x, p0y: P0.y, p0z: P0.z,
    c0x: center.x, c0y: center.y, c0z: center.z,
    line0x: line0.x, line0y: line0.y, line0z: line0.z,
    axLx: axisL.x, axLy: axisL.y, axLz: axisL.z,
    axLPx: anchor.lowerFront.x, axLPy: anchor.lowerFront.y, axLPz: anchor.lowerFront.z,
    axUx: axisU.x, axUy: axisU.y, axUz: axisU.z,
    axUPx: anchor.upperFront.x, axUPy: anchor.upperFront.y, axUPz: anchor.upperFront.z,
    blOffLx: BL0.x - anchor.lowerFront.x,
    blOffLy: BL0.y - anchor.lowerFront.y,
    blOffLz: BL0.z - anchor.lowerFront.z,
    buOffUx: BU0.x - anchor.upperFront.x,
    buOffUy: BU0.y - anchor.upperFront.y,
    buOffUz: BU0.z - anchor.upperFront.z,
    cOffBLx: center.x - BL0.x,
    cOffBLy: center.y - BL0.y,
    cOffBLz: center.z - BL0.z,
    tOffBLx: T0.x - BL0.x,
    tOffBLy: T0.y - BL0.y,
    tOffBLz: T0.z - BL0.z,
    pOffBLx: P0.x - BL0.x,
    pOffBLy: P0.y - BL0.y,
    pOffBLz: P0.z - BL0.z,
    inTrx: anchor.track.x, inTry: anchor.track.y, inTrz: anchor.track.z,
    rQx: quat.x, rQy: quat.y, rQz: quat.z, rQw: quat.w,
    axle0x: axle0.x, axle0y: axle0.y, axle0z: axle0.z,
    pivotX: pivot.x, pivotY: pivot.y, pivotZ: pivot.z,
    pushArmX: pushArm.x, pushArmY: pushArm.y, pushArmZ: pushArm.z,
    pushArmRho: Math.hypot(pushArm.x, pushArm.y),
    pushArmPhi: Math.atan2(pushArm.y, pushArm.x),
    damperArmX: damperArm.x, damperArmY: damperArm.y, damperArmZ: damperArm.z,
    damperArmRho: Math.hypot(damperArm.x, damperArm.y),
    damperArmPhi: Math.atan2(damperArm.y, damperArm.x),
    damperX: anchor.damper.x, damperY: anchor.damper.y, damperZ: anchor.damper.z
  };
  corner.designData = design;
  return design;
}

/* ------------------------------ mechanism solve ------------------------------ */

function suspSolve3(J, b) {
  const out = [0, 0, 0];
  return suspSolve3Into(J, b[0], b[1], b[2], out) ? out : null;
}

let SUSP_EVAL_COUNT = 0;

function suspEvalReset() {
  SUSP_EVAL_COUNT = 0;
}

function suspEvalCount() {
  return SUSP_EVAL_COUNT;
}

function suspEvalInto(corner, bodyPos, bodyQuat, rackShift, thL, thU, spin, roadY, out) {
  SUSP_EVAL_COUNT += 1;
  const d = corner.designData || suspDesign(corner);
  const inTrx = d.inTrx;
  const inTry = d.inTry;
  const inTrz = d.inTrz + (corner.front ? (rackShift || 0) : 0);

  // Rotate BL0 - axisLPoint about axisL by thL (Rodrigues formula).
  const cL = Math.cos(thL), sL = Math.sin(thL), omcL = 1 - cL;
  const kLx = d.axLx, kLy = d.axLy, kLz = d.axLz;
  const vLx = d.blOffLx, vLy = d.blOffLy, vLz = d.blOffLz;
  const dotL = kLx * vLx + kLy * vLy + kLz * vLz;
  const blx = d.axLPx + vLx * cL + (kLy * vLz - kLz * vLy) * sL + kLx * dotL * omcL;
  const bly = d.axLPy + vLy * cL + (kLz * vLx - kLx * vLz) * sL + kLy * dotL * omcL;
  const blz = d.axLPz + vLz * cL + (kLx * vLy - kLy * vLx) * sL + kLz * dotL * omcL;

  // Rotate BU0 - axisUPoint about axisU by thU.
  const cU = Math.cos(thU), sU = Math.sin(thU), omcU = 1 - cU;
  const kUx = d.axUx, kUy = d.axUy, kUz = d.axUz;
  const vUx = d.buOffUx, vUy = d.buOffUy, vUz = d.buOffUz;
  const dotU = kUx * vUx + kUy * vUy + kUz * vUz;
  const bux = d.axUPx + vUx * cU + (kUy * vUz - kUz * vUy) * sU + kUx * dotU * omcU;
  const buy = d.axUPy + vUy * cU + (kUz * vUx - kUx * vUz) * sU + kUy * dotU * omcU;
  const buz = d.axUPz + vUz * cU + (kUx * vUy - kUy * vUx) * sU + kUz * dotU * omcU;

  // Kingpin unit vector line = normalize(BU - BL).
  const dx = bux - blx, dy = buy - bly, dz = buz - blz;
  const segLen = Math.hypot(dx, dy, dz);
  const invSeg = segLen > 1e-15 ? 1 / segLen : 0;
  const lx = dx * invSeg, ly = dy * invSeg, lz = dz * invSeg;

  // q0 = setFromUnitVectors(line0, line) matching THREE.Quaternion semantics.
  const l0x = d.line0x, l0y = d.line0y, l0z = d.line0z;
  let r = l0x * lx + l0y * ly + l0z * lz + 1;
  let q0x, q0y, q0z, q0w;
  if (r < 1e-6) {
    r = 0;
    if (Math.abs(l0x) > Math.abs(l0z)) {
      q0x = -l0y; q0y = l0x; q0z = 0; q0w = 0;
    } else {
      q0x = 0; q0y = -l0z; q0z = l0y; q0w = 0;
    }
  } else {
    q0x = l0y * lz - l0z * ly;
    q0y = l0z * lx - l0x * lz;
    q0z = l0x * ly - l0y * lx;
    q0w = r;
  }
  const q0Len = Math.hypot(q0x, q0y, q0z, q0w);
  if (q0Len > 0) {
    const invQ0 = 1 / q0Len;
    q0x *= invQ0; q0y *= invQ0; q0z *= invQ0; q0w *= invQ0;
  } else {
    q0x = 0; q0y = 0; q0z = 0; q0w = 1;
  }

  // qSpin = setFromAxisAngle(line, spin)
  const halfSpin = spin * 0.5;
  const sSpin = Math.sin(halfSpin);
  const qSx = lx * sSpin, qSy = ly * sSpin, qSz = lz * sSpin, qSw = Math.cos(halfSpin);

  // qU = qSpin * q0
  const qUx = qSx * q0w + qSw * q0x + qSy * q0z - qSz * q0y;
  const qUy = qSy * q0w + qSw * q0y + qSz * q0x - qSx * q0z;
  const qUz = qSz * q0w + qSw * q0z + qSx * q0y - qSy * q0x;
  const qUw = qSw * q0w - qSx * q0x - qSy * q0y - qSz * q0z;

  // Rotate C0-BL0, T0-BL0, P0-BL0, axle0 by qU (using v' = v + 2*q_v x (q_v x v + q_w * v)).
  let vx = d.cOffBLx, vy = d.cOffBLy, vz = d.cOffBLz;
  let tx = 2 * (qUy * vz - qUz * vy);
  let ty = 2 * (qUz * vx - qUx * vz);
  let tz = 2 * (qUx * vy - qUy * vx);
  const cx = blx + vx + qUw * tx + (qUy * tz - qUz * ty);
  const cy = bly + vy + qUw * ty + (qUz * tx - qUx * tz);
  const cz = blz + vz + qUw * tz + (qUx * ty - qUy * tx);

  vx = d.tOffBLx; vy = d.tOffBLy; vz = d.tOffBLz;
  tx = 2 * (qUy * vz - qUz * vy);
  ty = 2 * (qUz * vx - qUx * vz);
  tz = 2 * (qUx * vy - qUy * vx);
  const tpx = blx + vx + qUw * tx + (qUy * tz - qUz * ty);
  const tpy = bly + vy + qUw * ty + (qUz * tx - qUx * tz);
  const tpz = blz + vz + qUw * tz + (qUx * ty - qUy * tx);

  vx = d.pOffBLx; vy = d.pOffBLy; vz = d.pOffBLz;
  tx = 2 * (qUy * vz - qUz * vy);
  ty = 2 * (qUz * vx - qUx * vz);
  tz = 2 * (qUx * vy - qUy * vx);
  const ppx = blx + vx + qUw * tx + (qUy * tz - qUz * ty);
  const ppy = bly + vy + qUw * ty + (qUz * tx - qUx * tz);
  const ppz = blz + vz + qUw * tz + (qUx * ty - qUy * tx);

  vx = d.axle0x; vy = d.axle0y; vz = d.axle0z;
  tx = 2 * (qUy * vz - qUz * vy);
  ty = 2 * (qUz * vx - qUx * vz);
  tz = 2 * (qUx * vy - qUy * vx);
  const axlex = vx + qUw * tx + (qUy * tz - qUz * ty);
  const axley = vy + qUw * ty + (qUz * tx - qUx * tz);
  const axlez = vz + qUw * tz + (qUx * ty - qUy * tx);

  // nb = applyQuaternion((0, 1, 0), invert(bodyQuat))
  // For conjugate q* = (-qx, -qy, -qz, qw) rotating (0, 1, 0):
  let nbx = 0, nby = 1, nbz = 0;
  if (bodyQuat) {
    const bqx = bodyQuat.x, bqy = bodyQuat.y, bqz = bodyQuat.z, bqw = bodyQuat.w;
    nbx = 2 * (bqx * bqy + bqw * bqz);
    nby = 1 - 2 * (bqx * bqx + bqz * bqz);
    nbz = 2 * (bqy * bqz - bqw * bqx);
  }
  const cb = (roadY || 0) - bodyPos.y;
  const nbDotAxle = nbx * axlex + nby * axley + nbz * axlez;
  const downProjection = Math.sqrt(Math.max(0, 1 - nbDotAxle * nbDotAxle));

  // wheelQuat = qU * restQuat
  const rQx = d.rQx, rQy = d.rQy, rQz = d.rQz, rQw = d.rQw;
  const wqx = qUx * rQw + qUw * rQx + qUy * rQz - qUz * rQy;
  const wqy = qUy * rQw + qUw * rQy + qUz * rQx - qUx * rQz;
  const wqz = qUz * rQw + qUw * rQz + qUx * rQy - qUy * rQx;
  const wqw = qUw * rQw - qUx * rQx - qUy * rQy - qUz * rQz;

  out.f0 = segLen - d.d0;
  out.f1 = Math.hypot(tpx - inTrx, tpy - inTry, tpz - inTrz) - d.tie0;
  out.f2 = nbx * cx + nby * cy + nbz * cz - d.tireRadius * downProjection - cb;
  out.blx = blx; out.bly = bly; out.blz = blz;
  out.bux = bux; out.buy = buy; out.buz = buz;
  out.cx = cx; out.cy = cy; out.cz = cz;
  out.tx = tpx; out.ty = tpy; out.tz = tpz;
  out.px = ppx; out.py = ppy; out.pz = ppz;
  out.linex = lx; out.liney = ly; out.linez = lz;
  out.segLen = segLen;
  out.q0x = q0x; out.q0y = q0y; out.q0z = q0z; out.q0w = q0w;
  out.qSx = qSx; out.qSy = qSy; out.qSz = qSz; out.qSw = qSw;
  out.qUx = qUx; out.qUy = qUy; out.qUz = qUz; out.qUw = qUw;
  out.wqx = wqx; out.wqy = wqy; out.wqz = wqz; out.wqw = wqw;
  out.axlex = axlex; out.axley = axley; out.axlez = axlez;
  out.nbx = nbx; out.nby = nby; out.nbz = nbz;
  out.cb = cb;
  out.downProjection = downProjection;
  return out;
}

function suspEval(corner, bodyPos, bodyQuat, rackShift, thL, thU, spin, roadY = 0) {
  const e = suspEvalInto(corner, bodyPos, bodyQuat, rackShift, thL, thU, spin, roadY, _sEval);
  return {
    f: [e.f0, e.f1, e.f2],
    BL: new THREE.Vector3(e.blx, e.bly, e.blz),
    BU: new THREE.Vector3(e.bux, e.buy, e.buz),
    C: new THREE.Vector3(e.cx, e.cy, e.cz),
    T: new THREE.Vector3(e.tx, e.ty, e.tz),
    P: new THREE.Vector3(e.px, e.py, e.pz),
    qU: new THREE.Quaternion(e.qUx, e.qUy, e.qUz, e.qUw),
    axle: new THREE.Vector3(e.axlex, e.axley, e.axlez),
    nb: new THREE.Vector3(e.nbx, e.nby, e.nbz),
    cb: e.cb,
    downProjection: e.downProjection,
    wheelQuat: new THREE.Quaternion(e.wqx, e.wqy, e.wqz, e.wqw)
  };
}

function suspJacobianNumericInto(corner, bodyPos, bodyQuat, rackShift, e, thL, thU, spin, roadY, J) {
  const eps = 1e-6;
  const f0 = e.f0, f1 = e.f1, f2 = e.f2;
  suspEvalInto(corner, bodyPos, bodyQuat, rackShift, thL + eps, thU, spin, roadY, _sEvalEps);
  J[0][0] = (_sEvalEps.f0 - f0) / eps;
  J[1][0] = (_sEvalEps.f1 - f1) / eps;
  J[2][0] = (_sEvalEps.f2 - f2) / eps;
  suspEvalInto(corner, bodyPos, bodyQuat, rackShift, thL, thU + eps, spin, roadY, _sEvalEps);
  J[0][1] = (_sEvalEps.f0 - f0) / eps;
  J[1][1] = (_sEvalEps.f1 - f1) / eps;
  J[2][1] = (_sEvalEps.f2 - f2) / eps;
  suspEvalInto(corner, bodyPos, bodyQuat, rackShift, thL, thU, spin + eps, roadY, _sEvalEps);
  J[0][2] = (_sEvalEps.f0 - f0) / eps;
  J[1][2] = (_sEvalEps.f1 - f1) / eps;
  J[2][2] = (_sEvalEps.f2 - f2) / eps;
  return J;
}

function suspJacobianAnalyticInto(corner, e, rackShift, J) {
  const d = corner.designData || suspDesign(corner);
  const segLen = e.segLen;
  if (!(segLen > 1e-12)) return false;
  const invSeg = 1 / segLen;
  const lx = e.linex, ly = e.liney, lz = e.linez;
  const q0x = e.q0x, q0y = e.q0y, q0z = e.q0z, q0w = e.q0w;
  if (Math.abs(q0w) < 1e-12) return false;
  const qSx = e.qSx, qSy = e.qSy, qSz = e.qSz, qSw = e.qSw;
  const qUx = e.qUx, qUy = e.qUy, qUz = e.qUz, qUw = e.qUw;
  const l0x = d.line0x, l0y = d.line0y, l0z = d.line0z;
  const nrm = (1 + (l0x * lx + l0y * ly + l0z * lz)) / q0w;
  if (!Number.isFinite(nrm) || Math.abs(nrm) < 1e-12) return false;
  const invNrm = 1 / nrm;

  // dBL = axisL x (BL - axisLPoint)
  const rxL = e.blx - d.axLPx, ryL = e.bly - d.axLPy, rzL = e.blz - d.axLPz;
  const dBLx = d.axLy * rzL - d.axLz * ryL;
  const dBLy = d.axLz * rxL - d.axLx * rzL;
  const dBLz = d.axLx * ryL - d.axLy * rxL;

  // dBU = axisU x (BU - axisUPoint)
  const rxU = e.bux - d.axUPx, ryU = e.buy - d.axUPy, rzU = e.buz - d.axUPz;
  const dBUx = d.axUy * rzU - d.axUz * ryU;
  const dBUy = d.axUz * rxU - d.axUx * rzU;
  const dBUz = d.axUx * ryU - d.axUy * rxU;

  // dLineL = project(-dBL) / segLen
  const lDotNegBL = -(lx * dBLx + ly * dBLy + lz * dBLz);
  const dLLx = (-dBLx - lx * lDotNegBL) * invSeg;
  const dLLy = (-dBLy - ly * lDotNegBL) * invSeg;
  const dLLz = (-dBLz - lz * lDotNegBL) * invSeg;

  // dLineU = project(dBU) / segLen
  const lDotBU = lx * dBUx + ly * dBUy + lz * dBUz;
  const dLUx = (dBUx - lx * lDotBU) * invSeg;
  const dLUy = (dBUy - ly * lDotBU) * invSeg;
  const dLUz = (dBUz - lz * lDotBU) * invSeg;

  // Helper inline: omega = 2 * ((qSpin * dq0 + dqSpin * q0) * conj(qU)).xyz
  // where qSpin = (line * sSpin, cSpin), so dqSpin = (dLine * sSpin, 0).
  const sSpin = lx * qSx + ly * qSy + lz * qSz;
  // Column 0 (thL):
  let axdX = l0y * dLLz - l0z * dLLy;
  let axdY = l0z * dLLx - l0x * dLLz;
  let axdZ = l0x * dLLy - l0y * dLLx;
  let ad = l0x * dLLx + l0y * dLLy + l0z * dLLz;
  let dq0x = (axdX - ad * q0x * invNrm) * invNrm;
  let dq0y = (axdY - ad * q0y * invNrm) * invNrm;
  let dq0z = (axdZ - ad * q0z * invNrm) * invNrm;
  let dq0w = (ad - ad * q0w * invNrm) * invNrm;
  let dsx = dLLx * sSpin, dsy = dLLy * sSpin, dsz = dLLz * sSpin;
  let dqUx = qSx * dq0w + qSw * dq0x + qSy * dq0z - qSz * dq0y + (dsx * q0w + dsy * q0z - dsz * q0y);
  let dqUy = qSy * dq0w + qSw * dq0y + qSz * dq0x - qSx * dq0z + (dsy * q0w + dsz * q0x - dsx * q0z);
  let dqUz = qSz * dq0w + qSw * dq0z + qSx * dq0y - qSy * dq0x + (dsz * q0w + dsx * q0y - dsy * q0x);
  let dqUw = qSw * dq0w - qSx * dq0x - qSy * dq0y - qSz * dq0z - (dsx * q0x + dsy * q0y + dsz * q0z);
  const omLx = 2 * (dqUx * qUw - dqUw * qUx - dqUy * qUz + dqUz * qUy);
  const omLy = 2 * (dqUy * qUw - dqUw * qUy - dqUz * qUx + dqUx * qUz);
  const omLz = 2 * (dqUz * qUw - dqUw * qUz - dqUx * qUy + dqUy * qUx);

  // Column 1 (thU):
  axdX = l0y * dLUz - l0z * dLUy;
  axdY = l0z * dLUx - l0x * dLUz;
  axdZ = l0x * dLUy - l0y * dLUx;
  ad = l0x * dLUx + l0y * dLUy + l0z * dLUz;
  dq0x = (axdX - ad * q0x * invNrm) * invNrm;
  dq0y = (axdY - ad * q0y * invNrm) * invNrm;
  dq0z = (axdZ - ad * q0z * invNrm) * invNrm;
  dq0w = (ad - ad * q0w * invNrm) * invNrm;
  dsx = dLUx * sSpin; dsy = dLUy * sSpin; dsz = dLUz * sSpin;
  dqUx = qSx * dq0w + qSw * dq0x + qSy * dq0z - qSz * dq0y + (dsx * q0w + dsy * q0z - dsz * q0y);
  dqUy = qSy * dq0w + qSw * dq0y + qSz * dq0x - qSx * dq0z + (dsy * q0w + dsz * q0x - dsx * q0z);
  dqUz = qSz * dq0w + qSw * dq0z + qSx * dq0y - qSy * dq0x + (dsz * q0w + dsx * q0y - dsy * q0x);
  dqUw = qSw * dq0w - qSx * dq0x - qSy * dq0y - qSz * dq0z - (dsx * q0x + dsy * q0y + dsz * q0z);
  const omUx = 2 * (dqUx * qUw - dqUw * qUx - dqUy * qUz + dqUz * qUy);
  const omUy = 2 * (dqUy * qUw - dqUw * qUy - dqUz * qUx + dqUx * qUz);
  const omUz = 2 * (dqUz * qUw - dqUw * qUz - dqUx * qUy + dqUy * qUx);

  // Column 2 (spin): omegaS = line (exact: 2 * (0.5 * (line, 0) * qU * conj(qU)).xyz = line)
  const omSx = lx, omSy = ly, omSz = lz;

  const inTrx = d.inTrx;
  const inTry = d.inTry;
  const inTrz = d.inTrz + (corner.front ? (rackShift || 0) : 0);
  const tvx = e.tx - inTrx, tvy = e.ty - inTry, tvz = e.tz - inTrz;
  const tLen = Math.hypot(tvx, tvy, tvz);
  const invT = tLen > 1e-12 ? 1 / tLen : 0;
  const f1x = tvx * invT, f1y = tvy * invT, f1z = tvz * invT;

  const tRelX = e.tx - e.blx, tRelY = e.ty - e.bly, tRelZ = e.tz - e.blz;
  const cRelX = e.cx - e.blx, cRelY = e.cy - e.bly, cRelZ = e.cz - e.blz;
  const ax = e.axlex, ay = e.axley, az = e.axlez;
  const nbx = e.nbx, nby = e.nby, nbz = e.nbz;
  const down = e.downProjection;
  const nbDotAxle = nbx * ax + nby * ay + nbz * az;
  const downFactor = down > 1e-9 ? -(d.tireRadius * nbDotAxle) / down : 0;

  // Fill column 0 (thL): bl = dBL, bu = 0, omega = omL
  J[0][0] = -(lx * dBLx + ly * dBLy + lz * dBLz);
  let dTx = omLy * tRelZ - omLz * tRelY + dBLx;
  let dTy = omLz * tRelX - omLx * tRelZ + dBLy;
  let dTz = omLx * tRelY - omLy * tRelX + dBLz;
  J[1][0] = f1x * dTx + f1y * dTy + f1z * dTz;
  let dCx = omLy * cRelZ - omLz * cRelY + dBLx;
  let dCy = omLz * cRelX - omLx * cRelZ + dBLy;
  let dCz = omLx * cRelY - omLy * cRelX + dBLz;
  let dAx = omLy * az - omLz * ay;
  let dAy = omLz * ax - omLx * az;
  let dAz = omLx * ay - omLy * ax;
  J[2][0] = (nbx * dCx + nby * dCy + nbz * dCz) - downFactor * (nbx * dAx + nby * dAy + nbz * dAz);

  // Fill column 1 (thU): bl = 0, bu = dBU, omega = omU
  J[0][1] = lx * dBUx + ly * dBUy + lz * dBUz;
  dTx = omUy * tRelZ - omUz * tRelY;
  dTy = omUz * tRelX - omUx * tRelZ;
  dTz = omUx * tRelY - omUy * tRelX;
  J[1][1] = f1x * dTx + f1y * dTy + f1z * dTz;
  dCx = omUy * cRelZ - omUz * cRelY;
  dCy = omUz * cRelX - omUx * cRelZ;
  dCz = omUx * cRelY - omUy * cRelX;
  dAx = omUy * az - omUz * ay;
  dAy = omUz * ax - omUx * az;
  dAz = omUx * ay - omUy * ax;
  J[2][1] = (nbx * dCx + nby * dCy + nbz * dCz) - downFactor * (nbx * dAx + nby * dAy + nbz * dAz);

  // Fill column 2 (spin): bl = 0, bu = 0, omega = omS
  J[0][2] = 0;
  dTx = omSy * tRelZ - omSz * tRelY;
  dTy = omSz * tRelX - omSx * tRelZ;
  dTz = omSx * tRelY - omSy * tRelX;
  J[1][2] = f1x * dTx + f1y * dTy + f1z * dTz;
  dCx = omSy * cRelZ - omSz * cRelY;
  dCy = omSz * cRelX - omSx * cRelZ;
  dCz = omSx * cRelY - omSy * cRelX;
  dAx = omSy * az - omSz * ay;
  dAy = omSz * ax - omSx * az;
  dAz = omSx * ay - omSy * ax;
  J[2][2] = (nbx * dCx + nby * dCy + nbz * dCz) - downFactor * (nbx * dAx + nby * dAy + nbz * dAz);

  return Number.isFinite(J[0][0]) && Number.isFinite(J[0][1]) && Number.isFinite(J[0][2]) &&
    Number.isFinite(J[1][0]) && Number.isFinite(J[1][1]) && Number.isFinite(J[1][2]) &&
    Number.isFinite(J[2][0]) && Number.isFinite(J[2][1]) && Number.isFinite(J[2][2]);
}

function suspSolveRawFast(corner, bodyPos, bodyQuat, rackShift, seed, cold, roadY, evalOut, JOut, rawOut) {
  const start = seed && !cold ? seed : null;
  let thL = start && start.thL ? start.thL : 0;
  let thU = start && start.thU ? start.thU : 0;
  let spin = start && start.spin ? start.spin : 0;
  let hasLastJ = false;
  let convergedFinal = false;

  for (let iter = 0; iter < 12; iter += 1) {
    suspEvalInto(corner, bodyPos, bodyQuat, rackShift, thL, thU, spin, roadY, evalOut);
    const norm = Math.max(Math.abs(evalOut.f0), Math.abs(evalOut.f1), Math.abs(evalOut.f2));
    if (norm < 1e-9) {
      convergedFinal = true;
      break;
    }
    if (!suspJacobianAnalyticInto(corner, evalOut, rackShift, _sJ)) {
      suspJacobianNumericInto(corner, bodyPos, bodyQuat, rackShift, evalOut, thL, thU, spin, roadY, _sJ);
    }
    suspCopyJ(_sJ, _sJLast);
    hasLastJ = true;
    if (!suspSolve3Into(_sJ, -evalOut.f0, -evalOut.f1, -evalOut.f2, _sDelta)) break;
    const scale = Math.max(Math.abs(_sDelta[0]), Math.abs(_sDelta[1]), Math.abs(_sDelta[2]));
    const limiter = scale > 0.25 ? 0.25 / scale : 1;
    thL += _sDelta[0] * limiter;
    thU += _sDelta[1] * limiter;
    spin += _sDelta[2] * limiter;
    if (!Number.isFinite(thL) || !Number.isFinite(thU) || !Number.isFinite(spin)) break;
  }

  if (!convergedFinal) {
    suspEvalInto(corner, bodyPos, bodyQuat, rackShift, thL, thU, spin, roadY, evalOut);
  }
  const norm = Math.max(Math.abs(evalOut.f0), Math.abs(evalOut.f1), Math.abs(evalOut.f2));
  const converged = norm < 1e-6;

  // Prefer the Jacobian evaluated at the converged state. lastJ belongs to the
  // previous Newton iterate and biases the analytic motion ratio when the seed
  // chain is already close: the cold and warm paths must report the same ratio.
  let hasJ = suspJacobianAnalyticInto(corner, evalOut, rackShift, JOut);
  if (!hasJ) {
    if (hasLastJ) {
      suspCopyJ(_sJLast, JOut);
      hasJ = true;
    } else {
      suspJacobianNumericInto(corner, bodyPos, bodyQuat, rackShift, evalOut, thL, thU, spin, roadY, JOut);
      hasJ = true;
    }
  }
  rawOut.thL = thL;
  rawOut.thU = thU;
  rawOut.spin = spin;
  rawOut.converged = converged;
  rawOut.error = norm;
  rawOut.hasJ = hasJ;
  return rawOut;
}

function suspSolveRaw(corner, bodyPos, bodyQuat, rackShift, seed, cold, roadY = 0) {
  const J = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const raw = suspSolveRawFast(corner, bodyPos, bodyQuat, rackShift, seed, cold, roadY, _sEval, J, _sRawWarm);
  const e = _sEval;
  return {
    thL: raw.thL,
    thU: raw.thU,
    spin: raw.spin,
    converged: raw.converged,
    error: raw.error,
    evalState: {
      f: [e.f0, e.f1, e.f2],
      BL: new THREE.Vector3(e.blx, e.bly, e.blz),
      BU: new THREE.Vector3(e.bux, e.buy, e.buz),
      C: new THREE.Vector3(e.cx, e.cy, e.cz),
      T: new THREE.Vector3(e.tx, e.ty, e.tz),
      P: new THREE.Vector3(e.px, e.py, e.pz),
      qU: new THREE.Quaternion(e.qUx, e.qUy, e.qUz, e.qUw),
      axle: new THREE.Vector3(e.axlex, e.axley, e.axlez),
      nb: new THREE.Vector3(e.nbx, e.nby, e.nbz),
      cb: e.cb,
      downProjection: e.downProjection,
      wheelQuat: new THREE.Quaternion(e.wqx, e.wqy, e.wqz, e.wqw)
    },
    jacobian: J
  };
}

function suspRockerResidualFast(d, px, py, pz, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const rx = d.pivotX + d.pushArmX * cos - d.pushArmY * sin - px;
  const ry = d.pivotY + d.pushArmX * sin + d.pushArmY * cos - py;
  const rz = d.pivotZ + d.pushArmZ - pz;
  return Math.abs(Math.hypot(rx, ry, rz) - d.pushLen0);
}

function suspRockerResidual(corner, pushPoint, angle) {
  const d = corner.designData || suspDesign(corner);
  return suspRockerResidualFast(d, pushPoint.x, pushPoint.y, pushPoint.z, angle);
}

/**
 * Legacy Newton solver, kept only as a numerical reference for tests.
 * Production code uses the closed-form suspRockerAngle below.
 */
function suspRockerAngleNewton(corner, pushPoint, seed) {
  const d = corner.designData || suspDesign(corner);
  const target = d.pushLen0;
  let angle = Number.isFinite(seed) ? seed : corner.rocker.baseAngle;
  const px = pushPoint.x, py = pushPoint.y, pz = pushPoint.z;
  const distance = (a) => {
    const cos = Math.cos(a), sin = Math.sin(a);
    return Math.hypot(
      d.pivotX + d.pushArmX * cos - d.pushArmY * sin - px,
      d.pivotY + d.pushArmX * sin + d.pushArmY * cos - py,
      d.pivotZ + d.pushArmZ - pz
    );
  };
  for (let i = 0; i < 24; i += 1) {
    const error = distance(angle) - target;
    if (Math.abs(error) < 1e-11) break;
    const h = 1e-5;
    const derivative = (distance(angle + h) - distance(angle - h)) / (2 * h);
    if (!Number.isFinite(derivative) || Math.abs(derivative) < 1e-9) break;
    angle -= Math.max(-0.25, Math.min(0.25, error / derivative));
    if (!Number.isFinite(angle)) {
      angle = seed;
      break;
    }
  }
  return angle;
}

/** Unwrap angle to the branch within (-pi, pi] of ref so torsion twist stays continuous. */
function suspUnwrapNear(angle, ref) {
  let diff = angle - ref;
  while (diff > Math.PI) diff -= 2 * Math.PI;
  while (diff <= -Math.PI) diff += 2 * Math.PI;
  return ref + diff;
}

/** Shortest angular distance wrapped into (-pi, pi]. */
function suspWrappedAngleDiff(a, b) {
  let diff = a - b;
  while (diff > Math.PI) diff -= 2 * Math.PI;
  while (diff <= -Math.PI) diff += 2 * Math.PI;
  return Math.abs(diff);
}

/**
 * Closed-form pushrod-rocker closure. The rocker tip travels on a circle of
 * radius rho about the pivot; the pushrod length fixes its distance to the
 * push point, so the two circle intersections give at most two branches.
 */
function suspRockerAngleScalar(d, corner, px, py, pz, seed) {
  const target = d.pushLen0;
  const rho = d.pushArmRho;
  const phi = d.pushArmPhi;
  const ux = px - d.pivotX;
  const uy = py - d.pivotY;
  const uz = pz - (d.pivotZ + d.pushArmZ);
  const a = Math.hypot(ux, uy);
  const seedAngle = Number.isFinite(seed) ? seed : corner.rocker.baseAngle;
  const alpha = Math.atan2(uy, ux);
  const base = alpha - phi;
  const D2 = target * target - uz * uz;
  if (a < 1e-12 || D2 < 0) {
    const held = Number.isFinite(seedAngle) ? seedAngle : base;
    return { angle: held, residual: suspRockerResidualFast(d, px, py, pz, held), feasible: false, branch: 0 };
  }
  const c = (rho * rho + a * a - D2) / (2 * rho * a);
  if (!Number.isFinite(c) || Math.abs(c) > 1 + 1e-12) {
    const held = Number.isFinite(seedAngle) ? seedAngle : base;
    return { angle: held, residual: suspRockerResidualFast(d, px, py, pz, held), feasible: false, branch: 0 };
  }
  const psi = Math.acos(Math.max(-1, Math.min(1, c)));
  const c0 = base + psi;
  const c1 = base - psi;
  const useFirst = suspWrappedAngleDiff(c0, seedAngle) <= suspWrappedAngleDiff(c1, seedAngle);
  const angle = suspUnwrapNear(useFirst ? c0 : c1, seedAngle);
  const residual = suspRockerResidualFast(d, px, py, pz, angle);
  const degenerate = psi < 1e-9 || Math.PI - psi < 1e-9;
  return {
    angle,
    residual,
    feasible: residual <= 1e-9,
    branch: degenerate ? 0 : (useFirst ? 1 : -1)
  };
}

function suspRockerAngle(corner, pushPoint, seed) {
  const d = corner.designData || suspDesign(corner);
  return suspRockerAngleScalar(d, corner, pushPoint.x, pushPoint.y, pushPoint.z, seed);
}

function suspCoilLengthFast(d, angle) {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const rx = d.pivotX + d.damperArmX * cos - d.damperArmY * sin - d.damperX;
  const ry = d.pivotY + d.damperArmX * sin + d.damperArmY * cos - d.damperY;
  const rz = d.pivotZ + d.damperArmZ - d.damperZ;
  return Math.hypot(rx, ry, rz);
}

function suspCoilLength(corner, angle) {
  const d = corner.designData || suspDesign(corner);
  return suspCoilLengthFast(d, angle);
}

/** Close the visible rocker to a bounded equivalent coil length. */
function suspRockerAngleForCoil(corner, requestedLength, seed) {
  const d = corner.designData || suspDesign(corner);
  const rho = d.damperArmRho;
  const phi = d.damperArmPhi;
  const ux = d.damperX - d.pivotX;
  const uy = d.damperY - d.pivotY;
  const uz = d.damperZ - (d.pivotZ + d.damperArmZ);
  const a = Math.hypot(ux, uy);
  const minLength = Math.sqrt(uz * uz + Math.max(0, a - rho) ** 2);
  const maxLength = Math.sqrt(uz * uz + (a + rho) ** 2);
  const target = clamp(Number.isFinite(requestedLength) ? requestedLength : minLength, minLength, maxLength);
  const seedAngle = Number.isFinite(seed) ? seed : corner.rocker.baseAngle;
  const D2 = target * target - uz * uz;
  const c = a > 1e-12 && rho > 1e-12 ? (rho * rho + a * a - D2) / (2 * rho * a) : 1;
  const psi = Math.acos(clamp(c, -1, 1));
  const base = Math.atan2(uy, ux) - phi;
  const c0 = base + psi;
  const c1 = base - psi;
  const rawAngle = suspWrappedAngleDiff(c0, seedAngle) <= suspWrappedAngleDiff(c1, seedAngle) ? c0 : c1;
  const angle = suspUnwrapNear(rawAngle, seedAngle);
  return { angle, length: suspCoilLengthFast(d, angle), target };
}

/**
 * Analytic motion ratio. The linkage constraints depend on the reference-point
 * height y through f(q; y) = 0 with df/dy = [0, 0, 1]; the implicit derivative
 * dq/dy then propagates through the push point P and the pushrod closure.
 */
function suspMotionRatioAnalyticFast(d, e, J, rockerAngle) {
  if (!suspSolve3Into(J, 0, 0, -1, _sDqdy)) return null;
  const dthL = _sDqdy[0], dthU = _sDqdy[1], dspin = _sDqdy[2];
  const segLen = e.segLen;
  if (segLen < 1e-12) return null;
  const invSeg = 1 / segLen;
  const lx = e.linex, ly = e.liney, lz = e.linez;
  const q0x = e.q0x, q0y = e.q0y, q0z = e.q0z, q0w = e.q0w;
  if (Math.abs(q0w) < 1e-12) return null;
  const qSx = e.qSx, qSy = e.qSy, qSz = e.qSz, qSw = e.qSw;
  const qUx = e.qUx, qUy = e.qUy, qUz = e.qUz, qUw = e.qUw;
  const l0x = d.line0x, l0y = d.line0y, l0z = d.line0z;
  const nrm = (1 + (l0x * lx + l0y * ly + l0z * lz)) / q0w;
  if (!Number.isFinite(nrm) || Math.abs(nrm) < 1e-12) return null;
  const invNrm = 1 / nrm;

  const sSpin = lx * qSx + ly * qSy + lz * qSz;
  const pRelX = e.px - e.blx, pRelY = e.py - e.bly, pRelZ = e.pz - e.blz;

  const rxL = e.blx - d.axLPx, ryL = e.bly - d.axLPy, rzL = e.blz - d.axLPz;
  const dBLx = d.axLy * rzL - d.axLz * ryL;
  const dBLy = d.axLz * rxL - d.axLx * rzL;
  const dBLz = d.axLx * ryL - d.axLy * rxL;
  const lDotNegBL = -(lx * dBLx + ly * dBLy + lz * dBLz);
  const dLLx = (-dBLx - lx * lDotNegBL) * invSeg;
  const dLLy = (-dBLy - ly * lDotNegBL) * invSeg;
  const dLLz = (-dBLz - lz * lDotNegBL) * invSeg;
  let axdX = l0y * dLLz - l0z * dLLy;
  let axdY = l0z * dLLx - l0x * dLLz;
  let axdZ = l0x * dLLy - l0y * dLLx;
  let ad = l0x * dLLx + l0y * dLLy + l0z * dLLz;
  let dq0x = (axdX - ad * q0x * invNrm) * invNrm;
  let dq0y = (axdY - ad * q0y * invNrm) * invNrm;
  let dq0z = (axdZ - ad * q0z * invNrm) * invNrm;
  let dq0w = (ad - ad * q0w * invNrm) * invNrm;
  let dsx = dLLx * sSpin, dsy = dLLy * sSpin, dsz = dLLz * sSpin;
  let dqUx = qSx * dq0w + qSw * dq0x + qSy * dq0z - qSz * dq0y + (dsx * q0w + dsy * q0z - dsz * q0y);
  let dqUy = qSy * dq0w + qSw * dq0y + qSz * dq0x - qSx * dq0z + (dsy * q0w + dsz * q0x - dsx * q0z);
  let dqUz = qSz * dq0w + qSw * dq0z + qSx * dq0y - qSy * dq0x + (dsz * q0w + dsx * q0y - dsy * q0x);
  let dqUw = qSw * dq0w - qSx * dq0x - qSy * dq0y - qSz * dq0z - (dsx * q0x + dsy * q0y + dsz * q0z);
  const omLx = 2 * (dqUx * qUw - dqUw * qUx - dqUy * qUz + dqUz * qUy);
  const omLy = 2 * (dqUy * qUw - dqUw * qUy - dqUz * qUx + dqUx * qUz);
  const omLz = 2 * (dqUz * qUw - dqUw * qUz - dqUx * qUy + dqUy * qUx);
  const dP_Lx = dBLx + (omLy * pRelZ - omLz * pRelY);
  const dP_Ly = dBLy + (omLz * pRelX - omLx * pRelZ);
  const dP_Lz = dBLz + (omLx * pRelY - omLy * pRelX);

  const rxU = e.bux - d.axUPx, ryU = e.buy - d.axUPy, rzU = e.buz - d.axUPz;
  const dBUx = d.axUy * rzU - d.axUz * ryU;
  const dBUy = d.axUz * rxU - d.axUx * rzU;
  const dBUz = d.axUx * ryU - d.axUy * rxU;
  const lDotBU = lx * dBUx + ly * dBUy + lz * dBUz;
  const dLUx = (dBUx - lx * lDotBU) * invSeg;
  const dLUy = (dBUy - ly * lDotBU) * invSeg;
  const dLUz = (dBUz - lz * lDotBU) * invSeg;
  axdX = l0y * dLUz - l0z * dLUy;
  axdY = l0z * dLUx - l0x * dLUz;
  axdZ = l0x * dLUy - l0y * dLUx;
  ad = l0x * dLUx + l0y * dLUy + l0z * dLUz;
  dq0x = (axdX - ad * q0x * invNrm) * invNrm;
  dq0y = (axdY - ad * q0y * invNrm) * invNrm;
  dq0z = (axdZ - ad * q0z * invNrm) * invNrm;
  dq0w = (ad - ad * q0w * invNrm) * invNrm;
  dsx = dLUx * sSpin; dsy = dLUy * sSpin; dsz = dLUz * sSpin;
  dqUx = qSx * dq0w + qSw * dq0x + qSy * dq0z - qSz * dq0y + (dsx * q0w + dsy * q0z - dsz * q0y);
  dqUy = qSy * dq0w + qSw * dq0y + qSz * dq0x - qSx * dq0z + (dsy * q0w + dsz * q0x - dsx * q0z);
  dqUz = qSz * dq0w + qSw * dq0z + qSx * dq0y - qSy * dq0x + (dsz * q0w + dsx * q0y - dsy * q0x);
  dqUw = qSw * dq0w - qSx * dq0x - qSy * dq0y - qSz * dq0z - (dsx * q0x + dsy * q0y + dsz * q0z);
  const omUx = 2 * (dqUx * qUw - dqUw * qUx - dqUy * qUz + dqUz * qUy);
  const omUy = 2 * (dqUy * qUw - dqUw * qUy - dqUz * qUx + dqUx * qUz);
  const omUz = 2 * (dqUz * qUw - dqUw * qUz - dqUx * qUy + dqUy * qUx);
  const dP_Ux = omUy * pRelZ - omUz * pRelY;
  const dP_Uy = omUz * pRelX - omUx * pRelZ;
  const dP_Uz = omUx * pRelY - omUy * pRelX;

  const dP_Sx = ly * pRelZ - lz * pRelY;
  const dP_Sy = lz * pRelX - lx * pRelZ;
  const dP_Sz = lx * pRelY - ly * pRelX;

  const dPdyX = dP_Lx * dthL + dP_Ux * dthU + dP_Sx * dspin;
  const dPdyY = dP_Ly * dthL + dP_Uy * dthU + dP_Sy * dspin;
  const dPdyZ = dP_Lz * dthL + dP_Uz * dthU + dP_Sz * dspin;

  const cos = Math.cos(rockerAngle);
  const sin = Math.sin(rockerAngle);
  const tipX = d.pivotX + d.pushArmX * cos - d.pushArmY * sin;
  const tipY = d.pivotY + d.pushArmX * sin + d.pushArmY * cos;
  const tipZ = d.pivotZ + d.pushArmZ;
  const dTipX = -d.pushArmX * sin - d.pushArmY * cos;
  const dTipY = d.pushArmX * cos - d.pushArmY * sin;
  const wx = tipX - e.px, wy = tipY - e.py, wz = tipZ - e.pz;
  const denom = wx * dTipX + wy * dTipY;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return null;
  const dTheta = (wx * dPdyX + wy * dPdyY + wz * dPdyZ) / denom;

  const dmpTipX = d.pivotX + d.damperArmX * cos - d.damperArmY * sin;
  const dmpTipY = d.pivotY + d.damperArmX * sin + d.damperArmY * cos;
  const dmpTipZ = d.pivotZ + d.damperArmZ;
  const dDmpTipX = -d.damperArmX * sin - d.damperArmY * cos;
  const dDmpTipY = d.damperArmX * cos - d.damperArmY * sin;
  const vx = dmpTipX - d.damperX, vy = dmpTipY - d.damperY, vz = dmpTipZ - d.damperZ;
  const vLen = Math.hypot(vx, vy, vz);
  if (vLen < 1e-12) return null;
  const dLdTheta = (vx * dDmpTipX + vy * dDmpTipY) / vLen;
  const ratio = dLdTheta * dTheta;
  if (!Number.isFinite(dTheta) || !Number.isFinite(ratio)) return null;
  _sMotionRatio.ratio = ratio;
  _sMotionRatio.dThetaDy = dTheta;
  return _sMotionRatio;
}

/**
 * Solve one corner at a body pose and optional road elevation roadY (m, road +Y up).
 * The returned pose is in the body frame (plus road-frame contact/wheelPos).
 * motionRatio is the conventional damper ratio (dL/dy_body, m/m) and dThetaDy is
 * the rocker torsion-bar ratio (dθ/dy_body, rad/m).
 */
function suspSolveCorner(corner, bodyPos, bodyQuat, rackShift, seed, withRatio, roadY = 0) {
  const d = corner.designData || suspDesign(corner);
  const ry = Number.isFinite(roadY) ? roadY : 0;
  let raw = suspSolveRawFast(corner, bodyPos, bodyQuat, rackShift, seed, false, ry, _sEval, _sJ, _sRawWarm);
  let e = _sEval;
  let J = _sJ;
  if (!raw.converged) {
    const cold = suspSolveRawFast(corner, bodyPos, bodyQuat, rackShift, null, true, ry, _sEvalCold, _sJCold, _sRawCold);
    if (cold.error < raw.error) {
      raw = cold;
      e = _sEvalCold;
      J = _sJCold;
    }
  }
  const seedAngle = seed && Number.isFinite(seed.rockerAngle) ? seed.rockerAngle : corner.rocker.baseAngle;
  let rocker = suspRockerAngleScalar(d, corner, e.px, e.py, e.pz, seedAngle);
  let coilLength = suspCoilLengthFast(d, rocker.angle);
  let motionRatio = null;
  let dThetaDy = null;
  let motionRatioState = 'unavailable';
  if (withRatio && raw.hasJ) {
    const mr = suspMotionRatioAnalyticFast(d, e, J, rocker.angle);
    if (mr != null && Number.isFinite(mr.ratio)) {
      motionRatio = mr.ratio;
      dThetaDy = Number.isFinite(mr.dThetaDy) ? mr.dThetaDy : null;
      motionRatioState = (mr.ratio > SUSP_RATIO_MIN && mr.ratio < SUSP_RATIO_MAX) ? 'ok' : 'unavailable';
    }
  }
  const frame = { converged: raw.converged, error: raw.error };
  const ok = frame.converged && rocker.feasible && (!withRatio || motionRatioState === 'ok');

  // Down vector in body frame projected perpendicular to the wheel axle.
  const nbDotAxle = e.nbx * e.axlex + e.nby * e.axley + e.nbz * e.axlez;
  let dnx = -e.nbx + e.axlex * nbDotAxle;
  let dny = -e.nby + e.axley * nbDotAxle;
  let dnz = -e.nbz + e.axlez * nbDotAxle;
  const dnLenSq = dnx * dnx + dny * dny + dnz * dnz;
  if (dnLenSq > 1e-12) {
    const invDn = 1 / Math.sqrt(dnLenSq);
    dnx *= invDn; dny *= invDn; dnz *= invDn;
  } else {
    dnx = 0; dny = -1; dnz = 0;
  }

  let wBx = e.cx, wBy = e.cy, wBz = e.cz;
  let cBx = wBx + dnx * d.tireRadius;
  let cBy = wBy + dny * d.tireRadius;
  let cBz = wBz + dnz * d.tireRadius;
  let pBx = e.px, pBy = e.py, pBz = e.pz;

  const bqx = bodyQuat ? bodyQuat.x : 0;
  const bqy = bodyQuat ? bodyQuat.y : 0;
  const bqz = bodyQuat ? bodyQuat.z : 0;
  const bqw = bodyQuat ? bodyQuat.w : 1;

  // wheelPosRoad = bodyQuat * wheelPosBody + bodyPos
  let tx = 2 * (bqy * wBz - bqz * wBy);
  let ty = 2 * (bqz * wBx - bqx * wBz);
  let tz = 2 * (bqx * wBy - bqy * wBx);
  let wRx = bodyPos.x + wBx + bqw * tx + (bqy * tz - bqz * ty);
  let wRy = bodyPos.y + wBy + bqw * ty + (bqz * tx - bqx * tz);
  let wRz = bodyPos.z + wBz + bqw * tz + (bqx * ty - bqy * tx);

  // contactRoad = bodyQuat * contactBody + bodyPos
  tx = 2 * (bqy * cBz - bqz * cBy);
  ty = 2 * (bqz * cBx - bqx * cBz);
  tz = 2 * (bqx * cBy - bqy * cBx);
  let cRx = bodyPos.x + cBx + bqw * tx + (bqy * tz - bqz * ty);
  let cRy = bodyPos.y + cBy + bqw * ty + (bqz * tx - bqx * tz);
  let cRz = bodyPos.z + cBz + bqw * tz + (bqx * ty - bqy * tx);

  if (!ok && Number.isFinite(cRy)) {
    // Project degraded upright onto y_road = roadY and re-close rocker/coil.
    const dyCorr = ry - cRy;
    cRy += dyCorr;
    wRy += dyCorr;
    // correctionBody = invert(bodyQuat) * (0, dyCorr, 0) = dyCorr * nb
    const corrBx = e.nbx * dyCorr;
    const corrBy = e.nby * dyCorr;
    const corrBz = e.nbz * dyCorr;
    wBx += corrBx; wBy += corrBy; wBz += corrBz;
    cBx += corrBx; cBy += corrBy; cBz += corrBz;
    pBx += corrBx; pBy += corrBy; pBz += corrBz;
    rocker = suspRockerAngleScalar(d, corner, pBx, pBy, pBz, seedAngle);
    coilLength = suspCoilLengthFast(d, rocker.angle);
    motionRatio = null;
    dThetaDy = null;
    motionRatioState = 'unavailable';
  }

  const wheelPosBody = { x: wBx, y: wBy, z: wBz };
  const contactBody = { x: cBx, y: cBy, z: cBz };
  const wheelPosRoad = { x: wRx, y: wRy, z: wRz };
  const contactRoad = { x: cRx, y: cRy, z: cRz };
  const pushPoint = { x: pBx, y: pBy, z: pBz };
  return {
    thL: raw.thL,
    thU: raw.thU,
    spin: raw.spin,
    frame,
    rocker,
    coilLength,
    motionRatio,
    dThetaDy,
    motionRatioState,
    ok,
    seed: { thL: raw.thL, thU: raw.thU, spin: raw.spin, rockerAngle: rocker.angle },
    converged: raw.converged,
    error: raw.error,
    wheelPos: wheelPosBody,
    wheelQuat: { x: e.wqx, y: e.wqy, z: e.wqz, w: e.wqw },
    contact: contactBody,
    contactBody,
    wheelPosBody,
    contactRoad,
    wheelPosRoad,
    pushPoint,
    rockerAngle: rocker.angle,
    roadY: ry
  };
}

function suspWheelSteer(quat) {
  const x = quat.x, y = quat.y, z = quat.z, w = quat.w;
  const dirX = 1 - 2 * (y * y + z * z);
  const dirZ = 2 * (x * z - w * y);
  return Math.atan2(-dirZ, dirX);
}

// Rack calibration envelope. The fresh front geometry needs about 32.2 mm of
// rack travel for 18 deg of steer, so the scan covers +/-60 mm and is sampled
// before bisection. The bracket must be monotonic; every sample starts the
// corner solve cold so a previous branch or seed can never leak into this
// calibration (and no corner.rackSeed is written).
const SUSP_RACK_SCAN_RANGE = 0.060;
const SUSP_RACK_SCAN_STEPS = 24;
const SUSP_RACK_BISECT_ROUNDS = 42;
const SUSP_RACK_SHIFT_EPS = 1e-10;

const _rackEval = makeEvalScratch();
const _rackJ = [new Float64Array(3), new Float64Array(3), new Float64Array(3)];
const _rackRaw = { thL: 0, thU: 0, spin: 0, converged: false, error: 0, hasJ: false };

/**
 * Find the rack displacement that makes the mean front wheel angle match the
 * driver input. Called only when the steering input or the design changes.
 */
function suspRackForSteer(corners, bodyPos, bodyQuat, steerRad, hintShift = null, hintSeeds = null) {
  const fronts = corners.filter((corner) => corner.front);
  if (!fronts.length) return 0;
  const target = Number.isFinite(steerRad) ? steerRad : 0;
  const meanAt = (shift, seeds) => {
    let sum = 0;
    for (let i = 0; i < fronts.length; i += 1) {
      const corner = fronts[i];
      const seed = seeds ? seeds[corner.index] : null;
      const solved = suspSolveRawFast(corner, bodyPos, bodyQuat, shift, seed, !seed, 0, _rackEval, _rackJ, _rackRaw);
      if (!solved.converged) return NaN;
      const dirX = 1 - 2 * (_rackEval.wqy * _rackEval.wqy + _rackEval.wqz * _rackEval.wqz);
      const dirZ = 2 * (_rackEval.wqx * _rackEval.wqz - _rackEval.wqw * _rackEval.wqy);
      sum += Math.atan2(-dirZ, dirX);
    }
    return sum / fronts.length;
  };

  // Warm-start local secant solve for smooth hot-path steering ramps.
  // Cold callers omit hintShift and always execute the full branch-independent scan.
  if (Number.isFinite(hintShift) && Math.abs(hintShift) <= SUSP_RACK_SCAN_RANGE) {
    const NOMINAL_SLOPE = 0.1035; // ~32.50 mm / 18 deg
    const WARM_TOL_RAD = 1e-7; // ~5.7e-6 deg (< 1e-4 deg contract)
    const WARM_MAX_JUMP = 0.015;
    let s0 = hintShift;
    let a0 = meanAt(s0, hintSeeds);
    if (Number.isFinite(a0)) {
      if (Math.abs(a0 - target) <= WARM_TOL_RAD) return s0;
      let s1 = clamp(s0 + (target - a0) * NOMINAL_SLOPE, -SUSP_RACK_SCAN_RANGE, SUSP_RACK_SCAN_RANGE);
      if (Math.abs(s1 - s0) < 1e-9) {
        s1 = clamp(s0 + (target >= a0 ? 1e-4 : -1e-4), -SUSP_RACK_SCAN_RANGE, SUSP_RACK_SCAN_RANGE);
      }
      if (Math.abs(s1 - hintShift) <= WARM_MAX_JUMP) {
        let a1 = meanAt(s1, hintSeeds);
        for (let iter = 0; iter < 5 && Number.isFinite(a1); iter += 1) {
          if (Math.abs(a1 - target) <= WARM_TOL_RAD) return s1;
          const da = a1 - a0;
          const ds = s1 - s0;
          const invSlope = Math.abs(da) > 1e-12 ? clamp(ds / da, 0.03, 0.35) : NOMINAL_SLOPE;
          const s2 = clamp(s1 + (target - a1) * invSlope, -SUSP_RACK_SCAN_RANGE, SUSP_RACK_SCAN_RANGE);
          if (Math.abs(s2 - hintShift) > WARM_MAX_JUMP) break;
          s0 = s1;
          a0 = a1;
          s1 = s2;
          if (Math.abs(s1 - s0) <= SUSP_RACK_SHIFT_EPS) {
            if (Math.abs(a1 - target) <= WARM_TOL_RAD) return s1;
            break;
          }
          a1 = meanAt(s1, hintSeeds);
        }
        if (Number.isFinite(a1) && Math.abs(a1 - target) <= WARM_TOL_RAD) return s1;
      }
    }
  }

  const samples = [];
  const step = (2 * SUSP_RACK_SCAN_RANGE) / SUSP_RACK_SCAN_STEPS;
  let direction = 0;
  let monotonic = true;
  let previous = null;
  let minSample = null;
  let maxSample = null;
  for (let i = 0; i <= SUSP_RACK_SCAN_STEPS; i += 1) {
    const shift = -SUSP_RACK_SCAN_RANGE + i * step;
    const angle = meanAt(shift, null);
    if (!Number.isFinite(angle)) continue;
    const sample = { shift, angle };
    samples.push(sample);
    if (!minSample || angle < minSample.angle) minSample = sample;
    if (!maxSample || angle > maxSample.angle) maxSample = sample;
    if (previous) {
      const delta = angle - previous.angle;
      if (Math.abs(delta) > 1e-12) {
        const sign = Math.sign(delta);
        if (direction === 0) direction = sign;
        else if (sign !== direction) monotonic = false;
      }
    }
    previous = sample;
  }
  if (!samples.length) return 0;
  const brackets = [];
  for (let i = 1; i < samples.length; i += 1) {
    const a = samples[i - 1];
    const b = samples[i];
    const da = a.angle - target;
    const db = b.angle - target;
    if (da === 0) return a.shift;
    if (db === 0) return b.shift;
    if (da * db < 0) {
      const slope = (b.angle - a.angle) / (b.shift - a.shift);
      brackets.push({ lo: a, hi: b, slope, agrees: direction === 0 || Math.sign(slope) === direction });
    }
  }
  if (!brackets.length) {
    if (target <= minSample.angle) return minSample.shift;
    if (target >= maxSample.angle) return maxSample.shift;
    return 0;
  }
  let bracket = brackets[0];
  if (!monotonic) {
    bracket = brackets.find((candidate) => candidate.agrees) || brackets[0];
    for (const candidate of brackets) {
      if (candidate.agrees && Math.abs(candidate.slope) > Math.abs(bracket.slope)) bracket = candidate;
    }
  }
  let lo = bracket.lo.shift;
  let hi = bracket.hi.shift;
  let loAngle = bracket.lo.angle;
  for (let i = 0; i < SUSP_RACK_BISECT_ROUNDS && hi - lo > SUSP_RACK_SHIFT_EPS; i += 1) {
    const mid = 0.5 * (lo + hi);
    const angle = meanAt(mid, null);
    if (!Number.isFinite(angle)) break;
    if ((angle - target) * (loAngle - target) > 0) {
      lo = mid;
      loAngle = angle;
    } else {
      hi = mid;
    }
  }
  return 0.5 * (lo + hi);
}

/* ------------------------------ kinematics sweep (P1-3 garage card) ------------------------------ */

/**
 * Sample +/-rangeMm wheel travel for front-left and rear-left corners to expose
 * motion ratio i(delta), camber change and bump steer curves.
 */
function suspKinematicsSweep(corners, rangeMm = 30, steps = 12) {
  if (!Array.isArray(corners) || corners.length < 4) return null;
  const idQuat = { x: 0, y: 0, z: 0, w: 1 };
  const sampleCorner = (corner) => {
    const d = corner.designData || suspDesign(corner);
    const restSteer = suspWheelSteer(d.restQuat);
    const restCamber = Math.asin(clamp(d.axle0y, -1, 1));
    const points = [];
    for (let i = 0; i <= steps; i += 1) {
      const mm = -rangeMm + (2 * rangeMm * i) / steps;
      // Positive mm = bump (wheel rises relative to chassis, roadY = +mm/1000).
      const solved = suspSolveCorner(corner, { x: 0, y: 0, z: 0 }, idQuat, 0, null, true, mm / 1000);
      const wq = solved.wheelQuat;
      const steerDeg = (suspWheelSteer(wq) - restSteer) * RAD;
      // Axle vector in body frame = rotate (0, 0, 1) by wheelQuat.
      const axleY = 2 * (wq.y * wq.z - wq.w * wq.x);
      const camberDeg = (Math.asin(clamp(axleY, -1, 1)) - restCamber) * RAD * (-corner.zSign);
      points.push({
        bumpMm: mm,
        motionRatio: Number.isFinite(solved.motionRatio) ? solved.motionRatio : null,
        camberDeltaDeg: camberDeg,
        bumpSteerDeg: steerDeg,
        ok: solved.ok
      });
    }
    return points;
  };
  return {
    front: sampleCorner(corners[0]),
    rear: sampleCorner(corners[2])
  };
}

/* ------------------------------ design-row helpers ------------------------------ */

function suspensionBuild(model) {
  const corners = buildCornerData(model);
  return {
    corners,
    byKey: corners.reduce((acc, corner) => { acc[corner.key] = corner; return acc; }, {})
  };
}

if (typeof FS !== 'undefined' && FS && FS.suspension) {
  Object.assign(FS.suspension, {
    buildCornerData,
    suspDesign,
    suspRockerPoint,
    suspEval,
    suspEvalReset,
    suspEvalCount,
    suspSolveRaw,
    suspSolveCorner,
    suspRockerResidual,
    suspRockerAngle,
    suspRockerAngleNewton,
    suspCoilLength,
    suspRockerAngleForCoil,
    suspWheelSteer,
    suspRackForSteer,
    suspKinematicsSweep,
    suspensionBuild
  });
}
