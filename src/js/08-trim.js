/* =========================================================================
   08-trim.js — steady-state operating point trim solver (cruise & corner)
   ========================================================================= */

const TRIM_MAX_RACK_M = 0.0335; // slightly beyond ±18° rack (~32.5–32.7 mm on 2026 geometry)
const TRIM_MAX_KAPPA = 0.32;
const TRIM_MAX_USAGE = 0.992;

/** Gaussian elimination with partial pivoting for an n x n linear system. */
function trimSolveLinear(A, b) {
  const n = b.length;
  const M = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const row = new Array(n + 1);
    for (let j = 0; j < n; j += 1) row[j] = A[i][j];
    row[n] = b[i];
    M[i] = row;
  }
  for (let col = 0; col < n; col += 1) {
    let pivot = col;
    let best = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row += 1) {
      const mag = Math.abs(M[row][col]);
      if (mag > best) {
        best = mag;
        pivot = row;
      }
    }
    if (!(best > 1e-12) || !Number.isFinite(best)) return null;
    if (pivot !== col) {
      const tmp = M[pivot];
      M[pivot] = M[col];
      M[col] = tmp;
    }
    const diag = M[col][col];
    for (let row = col + 1; row < n; row += 1) {
      const factor = M[row][col] / diag;
      if (factor === 0) continue;
      for (let c = col; c <= n; c += 1) M[row][c] -= factor * M[col][c];
    }
  }
  const x = new Array(n).fill(0);
  for (let row = n - 1; row >= 0; row -= 1) {
    let sum = M[row][n];
    for (let c = row + 1; c < n; c += 1) sum -= M[row][c] * x[c];
    x[row] = sum / M[row][row];
    if (!Number.isFinite(x[row])) return null;
  }
  return x;
}

/**
 * Invert combined-slip longitudinal force:
 *   fx(kappa) = fMax * tanh(s) * (cx * kappa / s),  s = sqrt((cx*kappa)^2 + (cy*sigmaY)^2)
 * for kappa given target fxTarget at fixed sigmaY.
 */
function trimInvertTireKappa(fxTarget, fMax, cx, cy, sigmaY) {
  if (!(fMax > 1e-6) || !(cx > 1e-6)) {
    return { kappa: 0, saturated: Math.abs(fxTarget) > 1e-3 };
  }
  const y = fxTarget / fMax;
  if (Math.abs(y) < 1e-12) return { kappa: 0, saturated: false };
  if (Math.abs(y) >= 0.995) {
    return { kappa: Math.sign(y) * TRIM_MAX_KAPPA, saturated: true };
  }
  const b = Math.abs(cy * sigmaY);
  if (b < 1e-12) {
    const u = Math.atanh(clamp(y, -0.999999, 0.999999));
    const kappa = u / cx;
    return { kappa: clamp(kappa, -1.5, 1.5), saturated: Math.abs(kappa) > TRIM_MAX_KAPPA };
  }
  const tanhB = Math.tanh(b);
  let u = y * (b / Math.max(tanhB, 1e-9));
  u = clamp(u, -cx * 1.5, cx * 1.5);
  for (let iter = 0; iter < 12; iter += 1) {
    const s = Math.hypot(u, b);
    const th = Math.tanh(s);
    const g = (u / s) * th;
    const err = g - y;
    if (Math.abs(err) < 1e-13) break;
    const sech2 = 1 - th * th;
    const dg = (b * b * th) / (s * s * s) + (u * u * sech2) / (s * s);
    if (!(dg > 1e-12)) break;
    const step = clamp(err / dg, -3.0, 3.0);
    u -= step;
    if (Math.abs(u) > cx * 1.8) {
      u = Math.sign(u) * cx * 1.8;
      break;
    }
  }
  const kappa = u / cx;
  const sFinal = Math.hypot(u, b);
  const gFinal = (u / Math.max(sFinal, 1e-12)) * Math.tanh(sFinal);
  const saturated = Math.abs(kappa) > TRIM_MAX_KAPPA || Math.abs(gFinal - y) > 1e-3;
  return { kappa: clamp(kappa, -1.5, 1.5), saturated };
}

/** Exact inverse of tireEvaluateCorner's kappaSS formula for wheel spin omega. */
function trimOmegaFromKappa(vLong, kappa, wheelRadius) {
  const R = wheelRadius > 0.05 ? wheelRadius : 0.355;
  const vEps = typeof TIRE_V_EPS === 'number' ? TIRE_V_EPS : 0.8;
  const k = clamp(kappa, -0.95, 0.92);
  const absVLong = Math.abs(vLong);
  const candidates = [];

  // A formula derived on one max(|vLong|, |vWheel|, vEps) branch is
  // admissible only if its result satisfies that branch's assumptions.
  // Back-substitution also protects the branch boundaries from round-off.
  const accept = (vWheel) => {
    if (!Number.isFinite(vWheel)) return;
    const denominator = Math.max(absVLong, Math.abs(vWheel), vEps);
    const actual = clamp((vWheel - vLong) / denominator, -2, 2);
    if (Math.abs(actual - k) <= 1e-10) candidates.push(vWheel);
  };

  if (absVLong <= vEps) {
    const vWheel = vLong + k * vEps;
    if (Math.abs(vWheel) <= vEps) accept(vWheel);
  }

  if (absVLong >= vEps) {
    const vWheel = vLong + k * absVLong;
    if (Math.abs(vWheel) <= absVLong) accept(vWheel);
  }

  for (const sign of [-1, 1]) {
    const denominator = 1 - sign * k;
    if (Math.abs(denominator) <= 1e-12) continue;
    const vWheel = vLong / denominator;
    if (Math.sign(vWheel) === sign && Math.abs(vWheel) >= Math.max(absVLong, vEps)) {
      accept(vWheel);
    }
  }

  if (candidates.length === 0) return NaN;
  // The continuous inverse is unique away from branch boundaries; choosing
  // the smallest speed also makes coincident boundary candidates deterministic.
  let vWheel = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (Math.abs(candidates[i]) < Math.abs(vWheel)) vWheel = candidates[i];
  }
  return vWheel / R;
}

function trimCreateScratchSim(reference, source) {
  const q = simQuatFromEuler(0, reference.pitch, reference.roll);
  const c = reference.cgBody;
  const cg = simCgFromBodyPoint([0, reference.heave, 0], q, [c.x, c.y, c.z]);
  return {
    reference,
    state: {
      x: cg[0], y: cg[1], z: cg[2],
      vx: 0, vy: 0, vz: 0,
      qw: q[0], qx: q[1], qy: q[2], qz: q[3],
      wx: 0, wy: 0, wz: 0,
      wheelOmega: [0, 0, 0, 0],
      wheelAngle: [0, 0, 0, 0]
    },
    tireState: { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] },
    driverInput: { throttle: 0, brake: 0 },
    trim: null,
    time: 0,
    stepCount: 0,
    impulse: null,
    excitation: null,
    maneuverAlteredSpeed: false,
    onSample: null,
    contact: {
      mode: 'SLIP',
      branch: 'tire',
      dwell: 0,
      since: 0,
      changes: 0,
      lastChangeStep: 0,
      reason: 'trim',
      slipSpeed: 0,
      usage: 0
    },
    running: false,
    accumulator: 0,
    lastSubsteps: 0,
    cornerSeed: [null, null, null, null],
    cornerRatio: [null, null, null, null],
    solverDegraded: false,
    solverFailed: false,
    solverFailureSteps: 0,
    rackShift: 0,
    steerApplied: 0,
    flags: { holding: false, sliding: true, finite: true, boundary: false, recovered: false },
    resetCount: 0
  };
}

/**
 * Evaluate exact 6-DOF + 4-wheel spin steady-state residual for candidate vector:
 *   z = [heave, pitch, roll, betaRad, rackShift, throttle]
 * at target road-plane speed v0 and road-frame yaw rate r0.
 */
function trimEvaluateCandidate(scratch, v0, r0, z, isCorner) {
  const reference = scratch.reference;
  const source = reference.source;
  const mass = reference.mass;
  const inertia = reference.inertia;
  const wheelR = reference.dims && reference.dims.R > 0.05 ? reference.dims.R : 0.355;
  const wF = reference.dims && reference.dims.wF > 0.1 ? reference.dims.wF : 0.280;
  const wR = reference.dims && reference.dims.wR > 0.1 ? reference.dims.wR : 0.375;
  const muSurface = Number.isFinite(source.friction) ? source.friction : DEFAULTS.friction;
  const comp = typeof tireGetCompound === 'function' ? tireGetCompound(source.tireCompound || 'C3') : { cx: 20.5, cy: 19.5 };
  const maxDriveTorque = Number.isFinite(source.maxDriveTorque) ? source.maxDriveTorque : DEFAULTS.maxDriveTorque;
  const rollResist = typeof DRIVELINE_ROLL_RESIST === 'number' ? DRIVELINE_ROLL_RESIST : 0.012;
  const spinDamp = typeof DRIVELINE_SPIN_DAMP === 'number' ? DRIVELINE_SPIN_DAMP : 0.02;
  const powerKnee = typeof DRIVELINE_POWER_KNEE_RAD === 'number' ? DRIVELINE_POWER_KNEE_RAD : 150;
  const lsdDeadband = typeof DRIVELINE_LSD_DEADBAND_RAD === 'number' ? DRIVELINE_LSD_DEADBAND_RAD : 6.0;
  const lsdViscous = typeof DRIVELINE_LSD_VISCOUS === 'number' ? DRIVELINE_LSD_VISCOUS : 55;
  const lsdMaxShare = typeof DRIVELINE_LSD_MAX_SHARE === 'number' ? DRIVELINE_LSD_MAX_SHARE : 0.38;
  const vEps = typeof TIRE_V_EPS === 'number' ? TIRE_V_EPS : 0.8;

  const h = z[0];
  const pitch = z[1];
  const roll = z[2];
  const beta = isCorner ? z[3] : 0;
  const rackShift = isCorner ? z[4] : 0;
  const throttle = z[5];

  const q = simQuatFromEuler(0, pitch, roll);
  const c = reference.cgBody;
  const cg = simCgFromBodyPoint([0, h, 0], q, [c.x, c.y, c.z]);
  const vx = v0 * Math.cos(beta);
  const vz = v0 * Math.sin(beta);
  const omegaBody = simQuatRotateInverse(q, [0, r0, 0]);

  scratch.state.x = cg[0];
  scratch.state.y = cg[1];
  scratch.state.z = cg[2];
  scratch.state.vx = vx;
  scratch.state.vy = 0;
  scratch.state.vz = vz;
  scratch.state.qw = q[0];
  scratch.state.qx = q[1];
  scratch.state.qy = q[2];
  scratch.state.qz = q[3];
  scratch.state.wx = omegaBody[0];
  scratch.state.wy = omegaBody[1];
  scratch.state.wz = omegaBody[2];
  scratch.rackShift = rackShift;
  scratch.driverInput.throttle = clamp(throttle, 0, 1.5);
  scratch.driverInput.brake = 0;

  // Nominal wheel spin pass to obtain exact corner normal loads & contact geometry.
  const wNom = v0 / wheelR;
  for (let i = 0; i < 4; i += 1) {
    if (!Number.isFinite(scratch.state.wheelOmega[i]) || Math.abs(scratch.state.wheelOmega[i]) < 0.1) {
      scratch.state.wheelOmega[i] = wNom;
    }
  }
  const evGeom = simEvaluate(scratch, SIM_DT);

  // Solve exact wheel spin omega_i and steady-state slip (kappa_i, sigmaY_i).
  const head = { fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1 };
  const vLongs = [0, 0, 0, 0];
  const sigmaYs = [0, 0, 0, 0];
  const fMaxs = [0, 0, 0, 0];
  const normals = [0, 0, 0, 0];
  const kappas = [0, 0, 0, 0];
  const omegas = [wNom, wNom, wNom, wNom];
  let rearTractionSaturated = false;

  for (let i = 0; i < 4; i += 1) {
    const corner = evGeom.corners[i];
    normals[i] = corner.force;
    fMaxs[i] = typeof tirePeakForce === 'function'
      ? tirePeakForce(corner.force, muSurface, comp, i < 2 ? wF : wR)
      : (muSurface * corner.force);
    tireWheelHeading(q, corner.solved ? corner.solved.wheelQuat : null, head);
    const vLong = corner.slipVelocity[0] * head.fwdX + corner.slipVelocity[1] * head.fwdZ;
    const vLat = corner.slipVelocity[0] * head.rightX + corner.slipVelocity[1] * head.rightZ;
    vLongs[i] = vLong;
    sigmaYs[i] = clamp(-vLat / Math.max(Math.abs(vLong), vEps), -2.5, 2.5);
    omegas[i] = vLong / wheelR;
  }

  // Front wheels: zero drive torque, exact balance with rolling resistance + viscous spin damping.
  for (let i = 0; i < 2; i += 1) {
    for (let pass = 0; pass < 2; pass += 1) {
      const tRR = rollResist * normals[i] * wheelR * Math.tanh(omegas[i] / 0.5);
      const fxTarget = -(tRR + spinDamp * omegas[i]) / wheelR;
      const inv = trimInvertTireKappa(fxTarget, fMaxs[i], comp.cx, comp.cy, sigmaYs[i]);
      kappas[i] = inv.kappa;
      omegas[i] = trimOmegaFromKappa(vLongs[i], kappas[i], wheelR);
    }
  }

  // Rear wheels: iterate 4 times so constant-power taper powerFactor(omegaRearAvg)
  // and passive deadband LSD match drivelineComputeTorques to machine precision.
  const throttleEff = clamp(throttle, 0, 1);
  for (let pass = 0; pass < 4; pass += 1) {
    const omegaRearAvg = Math.max(0, 0.5 * (omegas[2] + omegas[3]));
    const powerFactor = omegaRearAvg > powerKnee ? powerKnee / omegaRearAvg : 1;
    const driveTotal = throttleEff * maxDriveTorque * powerFactor;
    const dOm = omegas[3] - omegas[2];
    const exOm = Math.abs(dOm) > lsdDeadband ? Math.sign(dOm) * (Math.abs(dOm) - lsdDeadband) : 0;
    const lsdCap = lsdMaxShare * driveTotal;
    const lsdBias = driveTotal > 0 ? clamp(lsdViscous * exOm, -lsdCap, lsdCap) : 0;
    rearTractionSaturated = false;
    for (let i = 2; i < 4; i += 1) {
      const rearDriveTorque = i === 2 ? (0.5 * driveTotal + lsdBias) : (0.5 * driveTotal - lsdBias);
      const tRR = rollResist * normals[i] * wheelR * Math.tanh(omegas[i] / 0.5);
      const fxTarget = (rearDriveTorque - tRR - spinDamp * omegas[i]) / wheelR;
      const inv = trimInvertTireKappa(fxTarget, fMaxs[i], comp.cx, comp.cy, sigmaYs[i]);
      if (inv.saturated) rearTractionSaturated = true;
      kappas[i] = inv.kappa;
      omegas[i] = trimOmegaFromKappa(vLongs[i], kappas[i], wheelR);
    }
  }

  for (let i = 0; i < 4; i += 1) {
    scratch.state.wheelOmega[i] = omegas[i];
    scratch.tireState.kappa[i] = kappas[i];
    scratch.tireState.sigmaY[i] = sigmaYs[i];
  }
  scratch.driverInput.throttle = throttleEff;

  const ev = simEvaluate(scratch, SIM_DT);

  // Centripetal acceleration in road frame: a_req = omega_road x v_road = [r0*vz, 0, -r0*vx].
  const aReqX = r0 * vz;
  const aReqZ = -r0 * vx;
  const inertiaMoment = [
    inertia.Ixx * omegaBody[0],
    inertia.Iyy * omegaBody[1],
    inertia.Izz * omegaBody[2]
  ];
  const gyroRoad = simQuatRotate(q, simCross(omegaBody, inertiaMoment));

  const res6 = [
    ev.force[0] - mass * aReqX,
    ev.force[1],
    ev.force[2] - mass * aReqZ,
    ev.moment[0] - gyroRoad[0],
    ev.moment[1] - gyroRoad[1],
    ev.moment[2] - gyroRoad[2]
  ];

  // If candidate throttle exceeded 1.0 (unclamped search), add smooth penalty to Fx residual
  // so Newton can report whether required throttle > 1.0 (power-limited).
  if (throttle > 1) {
    const omegaRearAvg = Math.max(1, 0.5 * (omegas[2] + omegas[3]));
    const powerFactor = omegaRearAvg > powerKnee ? powerKnee / omegaRearAvg : 1;
    const extraFx = ((throttle - 1) * maxDriveTorque * powerFactor) / wheelR;
    res6[0] += extraFx;
  } else if (throttle < 0) {
    const extraFx = (throttle * maxDriveTorque) / wheelR;
    res6[0] += extraFx;
  }

  return { ev, res6, omegas, kappas, sigmaYs, rearTractionSaturated };
}

function trimResidualNorm(vec) {
  let m = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const value = vec[i];
    if (!Number.isFinite(value)) return Infinity;
    const v = Math.abs(value);
    if (v > m) m = v;
  }
  return m;
}

/**
 * Solve 4-variable straight-line cruise trim [heave, pitch, roll, throttle]
 * at speed v0 (m/s).
 */
function trimSolveCruise(scratch, v0, zInit, maxIter = 16) {
  const z = zInit ? zInit.slice() : [scratch.reference.heave, scratch.reference.pitch, scratch.reference.roll, 0, 0, 0.2];
  z[3] = 0;
  z[4] = 0;
  // Estimate initial throttle from aero drag + rolling resistance.
  const aeroCfg = scratch.reference.aero;
  const estDrag = aeroCfg && aeroCfg.enabled !== false ? 0.5 * (aeroCfg.rho || 1.225) * aeroCfg.cdA * v0 * v0 : 0;
  const estDown = aeroCfg && aeroCfg.enabled !== false ? 0.5 * (aeroCfg.rho || 1.225) * aeroCfg.clA * v0 * v0 : 0;
  const estRR = 0.012 * (scratch.reference.totalWeight + estDown);
  const wheelR = scratch.reference.dims && scratch.reference.dims.R > 0.05 ? scratch.reference.dims.R : 0.355;
  const wNom = v0 / wheelR;
  const powerKnee = typeof DRIVELINE_POWER_KNEE_RAD === 'number' ? DRIVELINE_POWER_KNEE_RAD : 150;
  const powerFactor = wNom > powerKnee ? powerKnee / wNom : 1;
  const maxDrive = Number.isFinite(scratch.reference.source.maxDriveTorque) ? scratch.reference.source.maxDriveTorque : DEFAULTS.maxDriveTorque;
  if (!zInit) {
    z[5] = clamp(((estDrag + estRR) * wheelR) / Math.max(maxDrive * powerFactor, 1), 0.01, 0.99);
    const kHeave = scratch.reference.stiffness && scratch.reference.stiffness.heave > 1000 ? scratch.reference.stiffness.heave : 600000;
    z[0] = scratch.reference.heave - estDown / kHeave;
  }

  const activeIdx = [0, 1, 2, 5];
  const resIdx = [0, 1, 3, 5]; // Fx, Fy, Mx, Mz
  const eps = [1e-5, 1e-5, 1e-5, 1e-4];
  const maxStep = [0.018, 0.02, 0.02, 0.30];

  let cur = trimEvaluateCandidate(scratch, v0, 0, z, false);
  let rCur = resIdx.map((idx) => cur.res6[idx]);
  let norm = trimResidualNorm(rCur);
  let iterations = 0;

  for (let iter = 0; iter < maxIter; iter += 1) {
    if (norm < 1e-5) break;
    iterations = iter + 1;
    const J = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0]
    ];
    for (let col = 0; col < 4; col += 1) {
      const zPert = z.slice();
      zPert[activeIdx[col]] += eps[col];
      const pert = trimEvaluateCandidate(scratch, v0, 0, zPert, false);
      for (let row = 0; row < 4; row += 1) {
        J[row][col] = (pert.res6[resIdx[row]] - rCur[row]) / eps[col];
      }
    }
    const delta = trimSolveLinear(J, rCur.map((v) => -v));
    if (!delta) break;

    let stepScale = 1;
    for (let col = 0; col < 4; col += 1) {
      if (Math.abs(delta[col]) > maxStep[col]) {
        stepScale = Math.min(stepScale, maxStep[col] / Math.abs(delta[col]));
      }
    }

    let accepted = false;
    for (let ls = 0; ls < 6; ls += 1) {
      const alpha = stepScale * Math.pow(0.5, ls);
      const zTry = z.slice();
      for (let col = 0; col < 4; col += 1) {
        zTry[activeIdx[col]] += alpha * delta[col];
      }
      zTry[0] = clamp(zTry[0], -0.12, 0.12);
      zTry[1] = clamp(zTry[1], -0.18, 0.18);
      zTry[2] = clamp(zTry[2], -0.18, 0.18);
      zTry[5] = clamp(zTry[5], -0.2, 1.8);
      const cand = trimEvaluateCandidate(scratch, v0, 0, zTry, false);
      const rTry = resIdx.map((idx) => cand.res6[idx]);
      const nTry = trimResidualNorm(rTry);
      if (nTry < norm) {
        for (let k = 0; k < 6; k += 1) z[k] = zTry[k];
        cur = cand;
        rCur = rTry;
        norm = nTry;
        accepted = true;
        break;
      }
    }
    if (!accepted) break;
  }

  const powerLimited = z[5] > 1.0005;
  const solverFailed = !cur.ev.solverOk;
  const baseConverged = norm < 0.5 && !powerLimited && !cur.rearTractionSaturated && !solverFailed;
  // The four-variable Newton solve is only a candidate. Cruise feasibility
  // also requires the otherwise unconstrained Fz and My residuals to vanish.
  const fullResidual = trimResidualNorm(cur.res6);
  const converged = baseConverged && fullResidual < 0.5;
  return {
    z,
    evalPack: cur,
    residual: fullResidual,
    iterations,
    baseConverged,
    converged,
    powerLimited,
    solverFailed,
    rearTractionSaturated: cur.rearTractionSaturated
  };
}

/**
 * Solve 6-variable steady-state cornering trim [heave, pitch, roll, beta, rackShift, throttle]
 * at speed v0 (m/s) and lateral acceleration latG * g (positive = right turn, +Z).
 */
function trimSolveCornerPoint(scratch, v0, latG, zWarm, maxIter = 18) {
  const r0 = -(latG * GRAVITY) / v0;
  const z = zWarm.slice();
  const eps = [1e-5, 1e-5, 1e-5, 1e-5, 1e-5, 1e-4];
  const maxStep = [0.015, 0.02, 0.03, 0.04, 0.006, 0.25];

  let cur = trimEvaluateCandidate(scratch, v0, r0, z, true);
  let rCur = cur.res6;
  let norm = trimResidualNorm(rCur);
  let iterations = 0;

  for (let iter = 0; iter < maxIter; iter += 1) {
    if (norm < 1e-4) break;
    iterations = iter + 1;
    const J = [
      [0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0],
      [0, 0, 0, 0, 0, 0]
    ];
    for (let col = 0; col < 6; col += 1) {
      const zPert = z.slice();
      zPert[col] += eps[col];
      const pert = trimEvaluateCandidate(scratch, v0, r0, zPert, true);
      for (let row = 0; row < 6; row += 1) {
        J[row][col] = (pert.res6[row] - rCur[row]) / eps[col];
      }
    }
    const delta = trimSolveLinear(J, rCur.map((v) => -v));
    if (!delta) break;

    let stepScale = 1;
    for (let col = 0; col < 6; col += 1) {
      if (Math.abs(delta[col]) > maxStep[col]) {
        stepScale = Math.min(stepScale, maxStep[col] / Math.abs(delta[col]));
      }
    }

    let accepted = false;
    for (let ls = 0; ls < 6; ls += 1) {
      const alpha = stepScale * Math.pow(0.5, ls);
      const zTry = z.slice();
      for (let col = 0; col < 6; col += 1) zTry[col] += alpha * delta[col];
      zTry[0] = clamp(zTry[0], -0.12, 0.12);
      zTry[1] = clamp(zTry[1], -0.18, 0.18);
      zTry[2] = clamp(zTry[2], -0.22, 0.22);
      zTry[3] = clamp(zTry[3], -0.35, 0.35);
      zTry[4] = clamp(zTry[4], -TRIM_MAX_RACK_M, TRIM_MAX_RACK_M);
      zTry[5] = clamp(zTry[5], -0.1, 1.6);
      const cand = trimEvaluateCandidate(scratch, v0, r0, zTry, true);
      const nTry = trimResidualNorm(cand.res6);
      if (nTry < norm) {
        for (let k = 0; k < 6; k += 1) z[k] = zTry[k];
        cur = cand;
        rCur = cand.res6;
        norm = nTry;
        accepted = true;
        break;
      }
    }
    if (!accepted) break;
  }

  const ev = cur.ev;
  const frontSteerRad = (ev.corners[0].solved && ev.corners[1].solved && typeof suspWheelSteer === 'function')
    ? 0.5 * (suspWheelSteer(ev.corners[0].solved.wheelQuat) + suspWheelSteer(ev.corners[1].solved.wheelQuat))
    : 0;
  const steerDeg = frontSteerRad * RAD;
  let maxUsage = 0;
  let minLoad = Infinity;
  for (let i = 0; i < 4; i += 1) {
    const c = ev.corners[i];
    if (c.force < minLoad) minLoad = c.force;
    if (c.tire && c.tire.usage > maxUsage) maxUsage = c.tire.usage;
  }
  const powerLimited = z[5] > 1.0005;
  const steerLimited = Math.abs(steerDeg) > 17.95 || Math.abs(z[4]) >= TRIM_MAX_RACK_M - 1e-4;
  const gripLimited = maxUsage >= TRIM_MAX_USAGE || cur.rearTractionSaturated;
  const feasible = norm < 2.0 && !powerLimited && !steerLimited && !gripLimited && ev.solverOk && minLoad > 1;
  return {
    z,
    evalPack: cur,
    residual: norm,
    iterations,
    steerDeg,
    maxUsage,
    minLoad,
    powerLimited,
    steerLimited,
    gripLimited,
    feasible
  };
}

function trimClassifyLimitAxle(sol) {
  if (!sol || !sol.evalPack || !sol.evalPack.ev) return { axle: 'front', reason: 'grip', label: '推头饱和（前轴极限）' };
  if (sol.powerLimited) return { axle: 'rear', reason: 'power', label: '动力上限（后轴推力不足）' };
  if (sol.steerLimited) return { axle: 'front', reason: 'steer', label: '转向满舵（前轴极限）' };
  const corners = sol.evalPack.ev.corners;
  const uFront = 0.5 * ((corners[0].tire ? corners[0].tire.usage : 0) + (corners[1].tire ? corners[1].tire.usage : 0));
  const uRear = 0.5 * ((corners[2].tire ? corners[2].tire.usage : 0) + (corners[3].tire ? corners[3].tire.usage : 0));
  const aFront = 0.5 * (Math.abs(corners[0].tire ? corners[0].tire.alphaDeg : 0) + Math.abs(corners[1].tire ? corners[1].tire.alphaDeg : 0));
  const aRear = 0.5 * (Math.abs(corners[2].tire ? corners[2].tire.alphaDeg : 0) + Math.abs(corners[3].tire ? corners[3].tire.alphaDeg : 0));
  if (sol.evalPack.rearTractionSaturated || uRear > uFront + 0.015 || (uRear >= uFront - 0.01 && aRear > aFront + 0.35)) {
    return { axle: 'rear', reason: 'grip', label: '甩尾饱和（后轴先达抓地极限）' };
  }
  return { axle: 'front', reason: 'grip', label: '推头饱和（前轴先达抓地极限）' };
}

function trimPackResult(regime, reference, speedKph, targetLatG, achievedLatG, maxLatG, feasible, reason, limitAxle, limitLabel, sol) {
  const z = sol.z;
  const ev = sol.evalPack.ev;
  const corners = ev.corners;
  const rhFBase = typeof DESIGN_RIDE_HEIGHT_F === 'number' ? DESIGN_RIDE_HEIGHT_F : 30;
  const rhRBase = typeof DESIGN_RIDE_HEIGHT_R === 'number' ? DESIGN_RIDE_HEIGHT_R : 45;
  const rhF = rhFBase + 0.5 * (corners[0].cornerRelY + corners[1].cornerRelY) * 1000;
  const rhR = rhRBase + 0.5 * (corners[2].cornerRelY + corners[3].cornerRelY) * 1000;
  const bottomed = corners.some((c) => c.remainingGapMm <= 0) || rhF <= 0 || rhR <= 0;
  const v0 = speedKph / 3.6;
  const r0 = Math.abs(achievedLatG) > 1e-6 && v0 > 0.1 ? -(achievedLatG * GRAVITY) / v0 : 0;
  const turnRadiusM = Math.abs(achievedLatG) > 1e-4 && v0 > 0.1 ? (v0 * v0) / Math.abs(achievedLatG * GRAVITY) : 0;
  const steerDeg = Number.isFinite(sol.steerDeg) ? sol.steerDeg : 0;

  return {
    regime,
    feasible: Boolean(feasible),
    reason: feasible ? null : (reason || 'grip'),
    limitAxle: feasible ? null : (limitAxle || null),
    limitLabel: feasible ? '稳态配平正常' : (limitLabel || '超出稳态包线'),
    speedKph,
    targetLatG,
    achievedLatG,
    maxLatG,
    turnRadiusM,
    u0: {
      steerDeg,
      throttle: clamp(z[5], 0, 1),
      brake: 0,
      rackShift: z[4]
    },
    x0: {
      heave: z[0],
      pitch: z[1],
      roll: z[2],
      betaRad: z[3],
      betaDeg: z[3] * RAD,
      yawRate: r0,
      wheelOmega: sol.evalPack.omegas.slice(),
      kappa: sol.evalPack.kappas.slice(),
      sigmaY: sol.evalPack.sigmaYs.slice()
    },
    aero: ev.aero ? {
      downforceN: ev.aero.downforceN,
      dragN: ev.aero.dragN,
      downforceFrontEqN: ev.aero.downforceFrontEqN,
      downforceRearEqN: ev.aero.downforceRearEqN,
      xCoP: ev.aero.xCoP
    } : { downforceN: 0, dragN: 0, downforceFrontEqN: 0, downforceRearEqN: 0, xCoP: 0 },
    rideHeightMm: { front: rhF, rear: rhR },
    bottomed,
    residual: sol.residual,
    iterations: sol.iterations
  };
}

/**
 * Pure steady-state trim solver for static / cruise / corner regimes.
 * Never mutates reference.suspension.design[*].refLength or global state.
 */
function computeTrim(source = state, reference = null, options = {}) {
  const snap = simSetupSnapshot(source);
  const ref = reference || computeStatic(snap);
  const regime = snap.regime || 'static';
  const speedKph = Number.isFinite(snap.speedKph) ? clamp(snap.speedKph, 0, 330) : 0;
  const v0 = speedKph / 3.6;

  if (regime === 'static' || speedKph <= 0.1) {
    const rhF = ref.rideHeightStaticMm ? ref.rideHeightStaticMm.front : 30;
    const rhR = ref.rideHeightStaticMm ? ref.rideHeightStaticMm.rear : 45;
    return {
      regime: 'static',
      feasible: true,
      reason: null,
      limitAxle: null,
      limitLabel: '静止平衡',
      speedKph: 0,
      targetLatG: 0,
      achievedLatG: 0,
      maxLatG: 0,
      turnRadiusM: 0,
      u0: { steerDeg: 0, throttle: 0, brake: 0, rackShift: 0 },
      x0: {
        heave: ref.heave,
        pitch: ref.pitch,
        roll: ref.roll,
        betaRad: 0,
        betaDeg: 0,
        yawRate: 0,
        wheelOmega: [0, 0, 0, 0],
        kappa: [0, 0, 0, 0],
        sigmaY: [0, 0, 0, 0]
      },
      aero: { downforceN: 0, dragN: 0, downforceFrontEqN: 0, downforceRearEqN: 0, xCoP: ref.aero ? ref.aero.xCoP : 0 },
      rideHeightMm: { front: rhF, rear: rhR },
      bottomed: false,
      residual: Math.max(ref.forceError || 0, ref.momentXError || 0, ref.momentZError || 0),
      iterations: 0
    };
  }

  const scratch = trimCreateScratchSim(ref, snap);
  const cruiseSol = trimSolveCruise(scratch, v0, null, options.maxIter || 16);

  // Determine target lateral G for corner regime.
  let targetLatG = 0;
  if (regime === 'corner') {
    if (Number.isFinite(snap.targetLatG) && Math.abs(snap.targetLatG) > 1e-4) {
      targetLatG = clamp(snap.targetLatG, -4.5, 4.5);
    } else if (Number.isFinite(snap.turnRadiusM) && snap.turnRadiusM > 1) {
      targetLatG = clamp((v0 * v0) / (snap.turnRadiusM * GRAVITY), -4.5, 4.5);
    }
  }

  const isStraight = regime === 'cruise' || Math.abs(targetLatG) <= 1e-4;
  const classifyCruiseFailure = (sol) => {
    if (sol.powerLimited) {
      return { reason: 'power', limitAxle: 'rear', label: '超出后轴动力极速上限' };
    }
    if (sol.rearTractionSaturated) {
      return { reason: 'traction', limitAxle: 'rear', label: '超出后轮驱动附着上限' };
    }
    if (sol.solverFailed) {
      const lifted = sol.evalPack && sol.evalPack.ev && sol.evalPack.ev.corners &&
        sol.evalPack.ev.corners.some((c) => c.force <= 1);
      return {
        reason: lifted ? 'lift' : 'residual',
        limitAxle: null,
        label: lifted ? '高速巡航出现车轮卸载离地' : '悬架机构触底或几何未收敛'
      };
    }
    return { reason: 'residual', limitAxle: null, label: '巡航六分量残差未收敛' };
  };

  // Both straight cruise and circular steady-state cornering require a level
  // road plane (slope = 0, bank = 0): on a fixed tilted plane, gravity rotates
  // relative to body heading during yawing motion so no constant-yaw steady
  // state exists. Straight cruise additionally requires cgLateral = 0.
  const unsupported = [];
  if (Number.isFinite(snap.slope) && Math.abs(snap.slope) > 1e-9) unsupported.push(`坡度=${snap.slope.toFixed(3)}°`);
  if (Number.isFinite(snap.bank) && Math.abs(snap.bank) > 1e-9) unsupported.push(`横坡=${snap.bank.toFixed(3)}°`);
  if (isStraight && Number.isFinite(snap.cgLateral) && Math.abs(snap.cgLateral) > 1e-9) {
    unsupported.push(`横向质心偏移=${snap.cgLateral.toFixed(3)} m`);
  }
  if (unsupported.length > 0) {
    const outRegime = isStraight ? 'cruise' : 'corner';
    const msg = isStraight
      ? `直道巡航仅支持零坡度、零横坡且横向质心居中的平路（${unsupported.join('，')}）`
      : `定弯稳态配平仅支持零坡度、零横坡的水平路面（${unsupported.join('，')}）`;
    return trimPackResult(outRegime, ref, speedKph, isStraight ? 0 : targetLatG, 0, 0, false, 'unsupported', null, msg, {
      z: cruiseSol.z,
      evalPack: cruiseSol.evalPack,
      residual: cruiseSol.residual,
      iterations: cruiseSol.iterations,
      steerDeg: 0
    });
  }

  if (isStraight) {
    if (!cruiseSol.converged) {
      const fail = classifyCruiseFailure(cruiseSol);
      // Clamp throttle to [0, 1] and evaluate the physical attitude at achievable throttle.
      const zClamped = cruiseSol.z.slice();
      zClamped[5] = clamp(zClamped[5], 0, 1);
      const evPack = trimEvaluateCandidate(scratch, v0, 0, zClamped, false);
      return trimPackResult('cruise', ref, speedKph, 0, 0, 0, false, fail.reason, fail.limitAxle, fail.label, {
        z: zClamped,
        evalPack: evPack,
        residual: trimResidualNorm(evPack.res6),
        iterations: cruiseSol.iterations,
        steerDeg: 0
      });
    }
    return trimPackResult('cruise', ref, speedKph, 0, 0, 0, true, null, null, '直道巡航配平正常', {
      z: cruiseSol.z,
      evalPack: cruiseSol.evalPack,
      residual: cruiseSol.residual,
      iterations: cruiseSol.iterations,
      steerDeg: 0
    });
  }

  // Steady-state cornering via continuation from 0 G -> targetLatG.
  // A non-zero Fz/My in the four-variable seed is corrected by the full
  // six-variable corner solve; only failure of the seed solve itself is fatal.
  if (!cruiseSol.baseConverged) {
    const fail = classifyCruiseFailure(cruiseSol);
    const zClamped = cruiseSol.z.slice();
    zClamped[5] = clamp(zClamped[5], 0, 1);
    const evPack = (zClamped[5] !== cruiseSol.z[5])
      ? trimEvaluateCandidate(scratch, v0, 0, zClamped, false)
      : cruiseSol.evalPack;
    return trimPackResult('corner', ref, speedKph, targetLatG, 0, 0, false, fail.reason, fail.limitAxle, fail.label, {
      z: zClamped,
      evalPack: evPack,
      residual: trimResidualNorm(evPack.res6),
      iterations: cruiseSol.iterations,
      steerDeg: 0
    });
  }

  const sign = Math.sign(targetLatG);
  const targetAbs = Math.abs(targetLatG);
  const stepG = 0.45;
  let lastOkG = 0;
  let lastOkSol = {
    z: cruiseSol.z.slice(),
    evalPack: cruiseSol.evalPack,
    residual: cruiseSol.residual,
    iterations: cruiseSol.iterations,
    steerDeg: 0,
    powerLimited: false,
    steerLimited: false,
    gripLimited: false,
    feasible: true
  };
  let failG = null;
  let failSol = null;
  let totalIters = cruiseSol.iterations;

  const nSteps = Math.max(1, Math.ceil(targetAbs / stepG));
  for (let s = 1; s <= nSteps; s += 1) {
    const gAbs = s === nSteps ? targetAbs : Math.min(targetAbs, s * stepG);
    const gSigned = sign * gAbs;
    const warm = lastOkSol.z.slice();
    // Linear Ackermann initial steer/rack seed on the first step from 0 G.
    if (s === 1) {
      const ackSteerRad = -(gSigned * GRAVITY * ref.dims.L) / Math.max(v0 * v0, 1);
      warm[4] = clamp(ackSteerRad * 0.10, -TRIM_MAX_RACK_M * 0.8, TRIM_MAX_RACK_M * 0.8);
    }
    const sol = trimSolveCornerPoint(scratch, v0, gSigned, warm, options.maxIter || 16);
    totalIters += sol.iterations;
    if (sol.feasible) {
      lastOkG = gAbs;
      lastOkSol = sol;
    } else {
      failG = gAbs;
      failSol = sol;
      break;
    }
  }

  if (failG === null) {
    lastOkSol.iterations = totalIters;
    return trimPackResult('corner', ref, speedKph, targetLatG, targetLatG, targetAbs, true, null, null, '定弯稳态配平正常', lastOkSol);
  }

  // Bisect [lastOkG, failG] to pinpoint maxLatG within ~0.01 G.
  let lo = lastOkG;
  let hi = failG;
  let bestSol = lastOkSol;
  let limitSol = failSol;
  for (let b = 0; b < 6; b += 1) {
    const mid = 0.5 * (lo + hi);
    const sol = trimSolveCornerPoint(scratch, v0, sign * mid, bestSol.z, 14);
    totalIters += sol.iterations;
    if (sol.feasible) {
      lo = mid;
      bestSol = sol;
    } else {
      hi = mid;
      limitSol = sol;
    }
  }

  const maxLatG = lo;
  const limitInfo = trimClassifyLimitAxle(limitSol && limitSol.evalPack ? limitSol : bestSol);
  // Slightly back off from the absolute razor edge (98%) so playback stays clean.
  const safeAbs = maxLatG > 0.15 ? maxLatG * 0.98 : maxLatG;
  const safeSol = safeAbs > 0.05
    ? trimSolveCornerPoint(scratch, v0, sign * safeAbs, bestSol.z, 14)
    : bestSol;
  const finalSol = safeSol.feasible ? safeSol : bestSol;
  finalSol.iterations = totalIters;
  const achieved = safeSol.feasible ? sign * safeAbs : sign * lo;
  const label = `${limitInfo.label} · 极限 ${maxLatG.toFixed(2)} G`;
  return trimPackResult('corner', ref, speedKph, targetLatG, achieved, maxLatG, false, limitInfo.reason, limitInfo.axle, label, finalSol);
}

/**
 * Apply a solved (or freshly computed) steady-state trim onto a live sim
 * instance without modifying reference spring free-lengths.
 */
function simApplyTrim(sim, trimResult = null) {
  if (!sim || !sim.reference) return null;
  const trim = trimResult || computeTrim(sim.reference.source, sim.reference);
  sim.trim = trim;
  sim.maneuverAlteredSpeed = false;
  const x0 = trim.x0;
  const u0 = trim.u0;
  const isStatic = trim.regime === 'static' || trim.speedKph <= 0.1;
  const q = simQuatFromEuler(0, x0.pitch, x0.roll);
  const c = sim.reference.cgBody;
  const cg = simCgFromBodyPoint([0, x0.heave, 0], q, [c.x, c.y, c.z]);
  const v0 = isStatic ? 0 : trim.speedKph / 3.6;
  const vx = isStatic ? 0 : v0 * Math.cos(x0.betaRad);
  const vz = isStatic ? 0 : v0 * Math.sin(x0.betaRad);
  const omegaBody = isStatic ? [0, 0, 0] : simQuatRotateInverse(q, [0, x0.yawRate, 0]);

  sim.state.x = cg[0];
  sim.state.y = cg[1];
  sim.state.z = cg[2];
  sim.state.vx = vx;
  sim.state.vy = 0;
  sim.state.vz = vz;
  sim.state.qw = q[0];
  sim.state.qx = q[1];
  sim.state.qy = q[2];
  sim.state.qz = q[3];
  sim.state.wx = omegaBody[0];
  sim.state.wy = omegaBody[1];
  sim.state.wz = omegaBody[2];
  for (let i = 0; i < 4; i += 1) {
    sim.state.wheelOmega[i] = isStatic ? 0 : x0.wheelOmega[i];
    sim.state.wheelAngle[i] = 0;
    sim.tireState.kappa[i] = isStatic ? 0 : x0.kappa[i];
    sim.tireState.sigmaY[i] = isStatic ? 0 : x0.sigmaY[i];
  }
  sim.rackShift = isStatic ? 0 : u0.rackShift;
  sim.steerApplied = isStatic ? 0 : u0.steerDeg;
  sim.cornerSeed = [null, null, null, null];
  sim.cornerRatio = [null, null, null, null];
  sim._rackSlope = null;
  if (isStatic) {
    if (typeof simContactState === 'function') {
      sim.contact = simContactState();
    } else {
      sim.contact.mode = 'HOLD';
      sim.contact.branch = 'parking';
      sim.contact.dwell = 0;
      sim.contact.since = 0;
      sim.contact.changes = 0;
      sim.contact.lastChangeStep = 0;
      sim.contact.reason = null;
      sim.contact.slipSpeed = 0;
      sim.contact.usage = 0;
    }
    sim.flags.holding = true;
    sim.flags.sliding = false;
  } else {
    sim.contact.mode = 'SLIP';
    sim.contact.branch = 'tire';
    sim.contact.reason = trim.regime;
    sim.flags.holding = false;
    sim.flags.sliding = true;
  }
  if (typeof simSyncPrevVisual === 'function') simSyncPrevVisual(sim);
  return trim;
}

if (typeof FS !== 'undefined' && FS && FS.trim) {
  Object.assign(FS.trim, {
    computeTrim,
    simApplyTrim,
    trimInvertTireKappa,
    trimOmegaFromKappa,
    trimSolveLinear
  });
}
