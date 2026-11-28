/* =========================================================================
   05-body-dynamics.js — six-degree-of-freedom body, spring-damper corners,
   anti-roll bar dynamics and fixed-step integration
   ========================================================================= */

/**
 * Stage-02 rigid-body model.
 *
 * The body has three translations (x forward, y normal, z right in the road
 * frame) and three rotations. The wheel centres stay on the road plane; the
 * four corner springs, dampers and anti-roll bars therefore see the body pose
 * relative to the plane. This is the "equivalent wheel-centre" model described
 * in DESIGN.md: the unsprung masses and the individual linkage constraints are
 * not integrated, but every force the suspension applies to the body is
 * reacted at the contact patch, so heave, pitch and roll are coupled correctly.
 *
 * Orientation is stored as a quaternion mapping body axes to road axes. The
 * Euler sequence used for display is R = Ry(yaw) * Rz(pitch) * Rx(roll), which
 * matches the stage-01 sign convention: positive pitch lifts the nose, positive
 * roll lowers the right side, positive yaw turns the nose to the left.
 */

const SIM_DT = 1 / 500;
const SIM_MAX_SUBSTEPS = 128;
const SIM_MAX_FRAME_DT = 0.5;
const SIM_MAX_BACKLOG = 0.5;
const SIM_REST_SPEED = 1e-4;
const SIM_ANGULAR_LIMIT = 40;
const SIM_LINEAR_LIMIT = 120;
const SIM_BOUND_X = 4.2;
const SIM_BOUND_Z = 2.6;
const SIM_PROVING_BOUND = 5000;
const SIM_IMPULSE_SECONDS = 0.12;
// B2-1: latched contact state machine.
const SIM_ARREST_SPEED = 2e-3;
const SIM_ARREST_RATE = 2e-3;
const SIM_ARREST_DWELL = 3;
const SIM_HOLD_HYSTERESIS = 0.02;
// P1-2: progressive non-negative bump-stop rubber parameters (C1 smooth).
const SIM_BUMP_STIFFNESS = 420000;
const SIM_BUMP_REF = 0.012;
const SIM_BUMP_DAMPING = 4500;
const SIM_SAMPLE_STRIDE = 5; // 500 Hz / 5 = 100 Hz oscilloscope sampling
const _evalQuat = { x: 0, y: 0, z: 0, w: 1 };
const _tireHeadingScratch = { fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1 };
const _tireTorquesScratch = { throttleEff: 0, brakeEff: 0, drive: [0, 0, 0, 0], brakeCap: [0, 0, 0, 0] };
const _tireCornerScratch = [
  { vLong: 0, vLat: 0, vWheel: 0, vDenX: 0.8, kappaSS: 0, sigmaYSS: 0, nextKappa: 0, nextSigmaY: 0, alphaRad: 0, alphaDeg: 0, muEff: 1.4, fMax: 0, fx: 0, fy: 0, forceRoadX: 0, forceRoadZ: 0, usage: 0, dFxDomega: 0, status: 'GRIP' },
  { vLong: 0, vLat: 0, vWheel: 0, vDenX: 0.8, kappaSS: 0, sigmaYSS: 0, nextKappa: 0, nextSigmaY: 0, alphaRad: 0, alphaDeg: 0, muEff: 1.4, fMax: 0, fx: 0, fy: 0, forceRoadX: 0, forceRoadZ: 0, usage: 0, dFxDomega: 0, status: 'GRIP' },
  { vLong: 0, vLat: 0, vWheel: 0, vDenX: 0.8, kappaSS: 0, sigmaYSS: 0, nextKappa: 0, nextSigmaY: 0, alphaRad: 0, alphaDeg: 0, muEff: 1.4, fMax: 0, fx: 0, fy: 0, forceRoadX: 0, forceRoadZ: 0, usage: 0, dFxDomega: 0, status: 'GRIP' },
  { vLong: 0, vLat: 0, vWheel: 0, vDenX: 0.8, kappaSS: 0, sigmaYSS: 0, nextKappa: 0, nextSigmaY: 0, alphaRad: 0, alphaDeg: 0, muEff: 1.4, fMax: 0, fx: 0, fy: 0, forceRoadX: 0, forceRoadZ: 0, usage: 0, dFxDomega: 0, status: 'GRIP' }
];
const _tireParamScratch = {
  normalN: 0, surfaceGrip: 1.4, compound: 'C3',
  vPatchX: 0, vPatchZ: 0, fwdX: 1, fwdZ: 0, rightX: 0, rightZ: 1,
  wheelOmega: 0, wheelRadius: 0.355, prevKappa: 0, prevSigmaY: 0,
  dt: SIM_DT, braking: false, driving: false
};
const _drivelineParamScratch = {
  maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 56,
  throttle: 0, brake: 0, speedHold: false, targetSpeedMs: 0,
  trimThrottle: null, bodyForwardSpeed: 0, wheelOmega: null
};
const _aeroEvalScratch = {
  enabled: true, speed: 0, qBar: 0, clA: 0, cdA: 0, aeroLevel: 0, aeroBalancePct: 44, xCoP: 0,
  downforceN: 0, downforceFrontEqN: 0, downforceRearEqN: 0, dragN: 0,
  downforceRoad: [0, 0, 0], dragRoad: [0, 0, 0], copRoad: [0, 0, 0]
};
const _wheelStepScratch = { omega: 0, appliedBrake: 0 };

let SIM = null;

function simContactState() {
  return {
    mode: 'HOLD',
    branch: 'parking',
    dwell: 0,
    since: 0,
    changes: 0,
    lastChangeStep: 0,
    reason: null,
    slipSpeed: 0,
    usage: 0
  };
}

/* ------------------------------ quaternion helpers ------------------------------ */

function simQuatMul(a, b) {
  const aw = a[0], ax = a[1], ay = a[2], az = a[3];
  const bw = b[0], bx = b[1], by = b[2], bz = b[3];
  return [
    aw * bw - ax * bx - ay * by - az * bz,
    aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx,
    aw * bz + ax * by - ay * bx + az * bw
  ];
}

function simQuatNormalize(q) {
  const length = Math.hypot(q[0], q[1], q[2], q[3]);
  if (length < 1e-12) return [1, 0, 0, 0];
  return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

function simQuatRotate(q, v) {
  const w = q[0], x = q[1], y = q[2], z = q[3];
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx)
  ];
}

function simQuatRotateInverse(q, v) {
  return simQuatRotate([q[0], -q[1], -q[2], -q[3]], v);
}

function simQuatFromEuler(yaw, pitch, roll) {
  const cy = Math.cos(yaw * 0.5), sy = Math.sin(yaw * 0.5);
  const cp = Math.cos(pitch * 0.5), sp = Math.sin(pitch * 0.5);
  const cr = Math.cos(roll * 0.5), sr = Math.sin(roll * 0.5);
  const qy = [cy, 0, sy, 0];
  const qp = [cp, 0, 0, sp];
  const qr = [cr, sr, 0, 0];
  return simQuatNormalize(simQuatMul(simQuatMul(qy, qp), qr));
}

function simEulerFromQuat(q) {
  const w = q[0], x = q[1], y = q[2], z = q[3];
  const r00 = 1 - 2 * (y * y + z * z);
  const r10 = 2 * (x * y + w * z);
  const r11 = 1 - 2 * (x * x + z * z);
  const r12 = 2 * (y * z - w * x);
  const r20 = 2 * (x * z - w * y);
  const pitch = Math.asin(clamp(r10, -1, 1));
  const yaw = Math.atan2(-r20, r00);
  const roll = Math.atan2(-r12, r11);
  return { yaw, pitch, roll };
}

function simQuatDerivative(q, omegaBody) {
  const dq = simQuatMul(q, [0, omegaBody[0], omegaBody[1], omegaBody[2]]);
  return [0.5 * dq[0], 0.5 * dq[1], 0.5 * dq[2], 0.5 * dq[3]];
}

function simCross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

/* ------------------------------ simulation state ------------------------------ */

function simBodyPointFromCg(cg, q, cgBody) {
  const arm = simQuatRotate(q, cgBody);
  return [cg[0] - arm[0], cg[1] - arm[1], cg[2] - arm[2]];
}

function simCgFromBodyPoint(bodyPoint, q, cgBody) {
  const arm = simQuatRotate(q, cgBody);
  return [bodyPoint[0] + arm[0], bodyPoint[1] + arm[1], bodyPoint[2] + arm[2]];
}

function simReferencePoint(sim) {
  const state = sim.state;
  const reference = sim.reference;
  if (!state) return { x: 0, y: 0, z: 0 };
  const cgBody = reference && reference.cgBody ? reference.cgBody : { x: 0, y: 0, z: 0 };
  const point = simBodyPointFromCg(
    [state.x, state.y, state.z],
    [state.qw, state.qx, state.qy, state.qz],
    [cgBody.x, cgBody.y, cgBody.z]
  );
  return { x: point[0], y: point[1], z: point[2] };
}

function simRatioState(sim, index, row, instantRatio) {
  const design = Math.abs(row && row.dLdDelta) > 1e-6 ? Math.abs(row.dLdDelta) : 0.5;
  const previous = sim.cornerRatio[index];
  const finite = Number.isFinite(instantRatio);
  const inRange = finite && instantRatio > SUSP_INSTANT_RATIO_MIN && instantRatio < SUSP_RATIO_MAX;
  const nearDesign = inRange && instantRatio / design > 0.3 && instantRatio / design < 3.0;
  const continuous = previous == null ||
    (finite && Math.abs(instantRatio - previous) / Math.max(Math.abs(previous), 1e-6) < 0.2);
  if (finite && nearDesign && continuous) {
    sim.cornerRatio[index] = instantRatio;
    return { ok: true, ratio: instantRatio };
  }
  if (previous != null) return { ok: false, ratio: previous };
  return { ok: false, ratio: design };
}

function simEquilibriumState(reference) {
  const q = simQuatFromEuler(0, reference.pitch, reference.roll);
  const cgBody = [reference.cgBody.x, reference.cgBody.y, reference.cgBody.z];
  const cg = simCgFromBodyPoint([0, reference.heave, 0], q, cgBody);
  return {
    x: cg[0],
    y: cg[1],
    z: cg[2],
    vx: 0,
    vy: 0,
    vz: 0,
    qw: q[0],
    qx: q[1],
    qy: q[2],
    qz: q[3],
    wx: 0,
    wy: 0,
    wz: 0,
    wheelOmega: [0, 0, 0, 0],
    wheelAngle: [0, 0, 0, 0]
  };
}

function simSetupSnapshot(source) {
  // Simulation references never borrow the live UI settings object.
  return Object.freeze(cloneState(source));
}

function simCalibrateRack(sim) {
  if (!sim.reference.suspension) {
    sim.rackShift = 0;
    sim.steerApplied = 0;
    return 0;
  }
  const baseSteer = (sim.trim && sim.trim.u0 && Number.isFinite(sim.trim.u0.steerDeg)) ? sim.trim.u0.steerDeg : 0;
  const deltaSteer = Number.isFinite(sim.reference.source.steer) ? sim.reference.source.steer : 0;
  const steer = clamp(baseSteer + deltaSteer, -18, 18);
  sim.steerApplied = steer;
  if (Math.abs(steer) < 1e-12) {
    sim.rackShift = 0;
    return 0;
  }
  const point = simReferencePoint(sim);
  const st = sim.state;
  sim.rackShift = suspRackForSteer(
    sim.reference.suspension.corners,
    point,
    new THREE.Quaternion(st.qx, st.qy, st.qz, st.qw),
    steer * DEG
  );
  return sim.rackShift;
}

function simSetInitialPose(sim, heave, pitch, roll) {
  const q = simQuatFromEuler(0, pitch, roll);
  const c = sim.reference.cgBody;
  const cg = simCgFromBodyPoint([0, heave, 0], q, [c.x, c.y, c.z]);
  Object.assign(sim.state, {
    x: cg[0], y: cg[1], z: cg[2],
    vx: 0, vy: 0, vz: 0,
    qw: q[0], qx: q[1], qy: q[2], qz: q[3],
    wx: 0, wy: 0, wz: 0
  });
  sim.cornerSeed = [null, null, null, null];
  sim.cornerRatio = [null, null, null, null];
  sim._rackSlope = null;
  return simEvaluate(sim);
}

function simInitialResidual(evaluation) {
  return [evaluation.force[1], evaluation.moment[0], evaluation.moment[2]];
}

function simSyncInitialReference(sim, evaluation) {
  const reference = sim.reference;
  const corners = evaluation.corners;
  const loads = corners.map((corner) => corner.force);
  const rawLoads = corners.map((corner) => corner.rawForce);
  const sumLoads = loads.reduce((sum, value) => sum + value, 0);
  const frontLoad = loads[0] + loads[1];
  const leftLoad = loads[0] + loads[2];
  const denom = sumLoads > 1e-9 ? sumLoads : 1;
  reference.heave = evaluation.refPos.y;
  reference.pitch = evaluation.euler.pitch;
  reference.roll = evaluation.euler.roll;
  reference.referencePoint = { x: evaluation.refPos.x, y: evaluation.refPos.y, z: evaluation.refPos.z };
  reference.poseDeg = { pitch: reference.pitch * RAD, roll: reference.roll * RAD };
  reference.cornerY = corners.map((corner) => corner.cornerY);
  reference.travelMm = reference.cornerY.map((value) => -value * 1000);
  reference.rawLoads = rawLoads;
  reference.loads = loads;
  reference.sumLoads = sumLoads;
  reference.frontLoad = frontLoad;
  reference.rearLoad = sumLoads - frontLoad;
  reference.leftLoad = leftLoad;
  reference.rightLoad = sumLoads - leftLoad;
  reference.maxLoad = Math.max(...loads);
  reference.minLoad = Math.min(...loads);
  reference.minRawLoad = Math.min(...rawLoads);
  reference.liftedCount = rawLoads.filter((value) => value < -1e-6).length;
  reference.frontShare = frontLoad / denom;
  reference.rearShare = 1 - reference.frontShare;
  reference.leftShare = leftLoad / denom;
  reference.rightShare = 1 - reference.leftShare;
  reference.normalMomentX = corners.reduce((sum, corner) => sum + corner.force * corner.contact[0], 0);
  reference.normalMomentZ = corners.reduce((sum, corner) => sum + corner.force * corner.contact[2], 0);
  reference.forceError = Math.abs(evaluation.force[1]);
  reference.momentXError = Math.abs(evaluation.moment[0]);
  reference.momentZError = Math.abs(evaluation.moment[2]);
  reference.equilibriumOk = reference.forceError < 0.05 && reference.momentXError < 0.05 && reference.momentZError < 0.05;
  reference.contactOk = reference.liftedCount === 0 && reference.minLoad > 0.01;
  reference.contactPoints = corners.map((corner) => ({ x: corner.contact[0], y: 0, z: corner.contact[2] }));
  reference.wheelCenters = corners.map((corner) => ({ x: corner.wheelPos[0], y: corner.wheelPos[1], z: corner.wheelPos[2] }));
  reference.arbForce = corners.map((corner) => corner.arbForce);
  if (reference.suspension && reference.suspension.design) {
    reference.torsionTwistDeg = corners.map((corner, i) => {
      const row = reference.suspension.design[i];
      return (corner.solved && Number.isFinite(corner.solved.rockerAngle))
        ? (corner.solved.rockerAngle - row.rockerAngle0) * RAD
        : 0;
    });
  }
  reference.cgWorld = { x: evaluation.cg[0], y: evaluation.cg[1], z: evaluation.cg[2] };
  reference.rackShift = sim.rackShift;
  sim.initialResidual = {
    force: reference.forceError,
    momentX: reference.momentXError,
    momentZ: reference.momentZError,
    rackShift: sim.rackShift
  };
}

function simInitializeReference(sim) {
  // The rack is final before any optional settling. Solve h/pitch/roll against
  // the integrator's own contacts, CG levers and HOLD/SLIP friction residual.
  simCalibrateRack(sim);
  for (let outer = 0; outer < 2; outer += 1) {
    let h = sim.reference.heave;
    let p = sim.reference.pitch;
    let r = sim.reference.roll;
    let evaluation = simSetInitialPose(sim, h, p, r);
    for (let iter = 0; iter < 10; iter += 1) {
      const residual = simInitialResidual(evaluation);
      if (Math.max(...residual.map(Math.abs)) < 1e-6) break;
      const dh = 1e-5;
      const da = 1e-6;
      const eh = simInitialResidual(simSetInitialPose(sim, h + dh, p, r));
      const ep = simInitialResidual(simSetInitialPose(sim, h, p + da, r));
      const er = simInitialResidual(simSetInitialPose(sim, h, p, r + da));
      const J = residual.map((value, i) => [
        (eh[i] - value) / dh,
        (ep[i] - value) / da,
        (er[i] - value) / da
      ]);
      const delta = solve3(J, residual.map((value) => -value));
      if (!delta) break;
      h += clamp(delta[0], -0.02, 0.02);
      p += clamp(delta[1], -0.02, 0.02);
      r += clamp(delta[2], -0.02, 0.02);
      evaluation = simSetInitialPose(sim, h, p, r);
    }
    simSyncInitialReference(sim, evaluation);
    const previousRack = sim.rackShift;
    simCalibrateRack(sim);
    if (Math.abs(sim.rackShift - previousRack) < 1e-10 && outer === 0) {
      simSyncInitialReference(sim, simSetInitialPose(sim, h, p, r));
      break;
    }
  }
  const finalEvaluation = simEvaluate(sim);
  simSyncInitialReference(sim, finalEvaluation);
  sim.solverDegraded = finalEvaluation.degraded;
  sim.solverFailed = false;
  sim.solverFailureSteps = 0;
  return sim;
}

function simApplyCruiseInitialCondition(sim) {
  const src = sim.reference && sim.reference.source ? sim.reference.source : null;
  if (!src) return;
  sim.trim = null;
  if (typeof simApplyTrim === 'function' && (src.regime === 'cruise' || src.regime === 'corner')) {
    if (Number.isFinite(src.speedKph) && src.speedKph > 0.1) {
      simApplyTrim(sim);
      return;
    }
  }
  if ((src.regime === 'cruise' || src.regime === 'corner') && Number.isFinite(src.speedKph) && src.speedKph > 0.1) {
    const v0 = src.speedKph / 3.6;
    const R = sim.reference.dims && sim.reference.dims.R > 0.05 ? sim.reference.dims.R : 0.355;
    const w0 = v0 / R;
    sim.state.vx = v0;
    sim.state.vy = 0;
    sim.state.vz = 0;
    sim.state.wheelOmega[0] = w0;
    sim.state.wheelOmega[1] = w0;
    sim.state.wheelOmega[2] = w0;
    sim.state.wheelOmega[3] = w0;
    sim.tireState.kappa[0] = 0; sim.tireState.kappa[1] = 0; sim.tireState.kappa[2] = 0; sim.tireState.kappa[3] = 0;
    sim.tireState.sigmaY[0] = 0; sim.tireState.sigmaY[1] = 0; sim.tireState.sigmaY[2] = 0; sim.tireState.sigmaY[3] = 0;
    sim.contact.mode = 'SLIP';
    sim.contact.branch = 'tire';
    sim.contact.reason = src.regime;
    sim.flags.holding = false;
    sim.flags.sliding = true;
  }
}

function simSyncPrevVisual(sim) {
  if (!sim || !sim.state) return;
  const st = sim.state;
  if (!sim.prevVisual) {
    sim.prevVisual = {
      x: st.x, y: st.y, z: st.z,
      qw: st.qw, qx: st.qx, qy: st.qy, qz: st.qz,
      wheelAngle: st.wheelAngle ? st.wheelAngle.slice() : [0, 0, 0, 0],
      time: sim.time || 0
    };
    return;
  }
  const pv = sim.prevVisual;
  pv.x = st.x; pv.y = st.y; pv.z = st.z;
  pv.qw = st.qw; pv.qx = st.qx; pv.qy = st.qy; pv.qz = st.qz;
  const wa = st.wheelAngle;
  if (wa) {
    pv.wheelAngle[0] = wa[0];
    pv.wheelAngle[1] = wa[1];
    pv.wheelAngle[2] = wa[2];
    pv.wheelAngle[3] = wa[3];
  } else {
    pv.wheelAngle[0] = 0; pv.wheelAngle[1] = 0; pv.wheelAngle[2] = 0; pv.wheelAngle[3] = 0;
  }
  pv.time = sim.time || 0;
}

function simCreate(source = state, options = {}) {
  const settle = options.settle || 0;
  const snapshot = simSetupSnapshot(source);
  const sim = {
    reference: computeStatic(snapshot),
    state: null,
    tireState: { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] },
    driverInput: {
      throttle: clamp(Number(snapshot.throttle) || 0, 0, 1),
      brake: clamp(Number(snapshot.brake) || 0, 0, 1)
    },
    time: 0,
    stepCount: 0,
    impulse: null,
    excitation: null,
    maneuverAlteredSpeed: false,
    onSample: null,
    onExcitationCycle: null,
    contact: simContactState(),
    running: true,
    accumulator: 0,
    lastSubsteps: 0,
    cornerSeed: [null, null, null, null],
    cornerRatio: [null, null, null, null],
    solverDegraded: false,
    solverFailed: false,
    solverFailureSteps: 0,
    rackShift: 0,
    flags: {
      holding: true,
      sliding: false,
      finite: true,
      boundary: false,
      recovered: false
    },
    resetCount: 0
  };
  sim.state = simEquilibriumState(sim.reference);
  setActiveGeometry(sim.reference.source);
  sim.geometryRevision = sim.reference.geometryRevision;
  sim.steerApplied = sim.reference.source.steer;
  sim.droppedTime = 0;
  sim.lastFrameDt = 0;
  sim.lastAdvance = 0;
  sim.timeScale = 1;
  simInitializeReference(sim);
  simApplyCruiseInitialCondition(sim);
  if (settle > 0) simRunFor(sim, settle);
  simSyncPrevVisual(sim);
  return sim;
}

function simReset(sim, source = state, options = {}) {
  const settle = options.settle || 0;
  const snapshot = simSetupSnapshot(source);
  // Discard the previous operating point before rack calibration. Otherwise a
  // corner trim can leak its steer angle into a static or maneuver reset.
  sim.trim = null;
  sim.reference = computeStatic(snapshot);
  sim.state = simEquilibriumState(sim.reference);
  sim.tireState = { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] };
  sim.driverInput = {
    throttle: clamp(Number(snapshot.throttle) || 0, 0, 1),
    brake: clamp(Number(snapshot.brake) || 0, 0, 1)
  };
  setActiveGeometry(sim.reference.source);
  sim.geometryRevision = sim.reference.geometryRevision;
  sim.steerApplied = sim.reference.source.steer;
  sim.droppedTime = 0;
  sim.lastFrameDt = 0;
  sim.lastAdvance = 0;
  sim.timeScale = 1;
  sim.time = 0;
  sim.stepCount = 0;
  sim.impulse = null;
  sim.excitation = null;
  sim.maneuverAlteredSpeed = false;
  sim.contact = simContactState();
  sim.accumulator = 0;
  sim.lastSubsteps = 0;
  sim.cornerSeed = [null, null, null, null];
  sim.cornerRatio = [null, null, null, null];
  sim._rackSlope = null;
  sim.solverDegraded = false;
  sim.solverFailed = false;
  sim.solverFailureSteps = 0;
  sim.flags = {
    holding: true,
    sliding: false,
    finite: true,
    boundary: false,
    recovered: false
  };
  sim.resetCount += 1;
  simInitializeReference(sim);
  simApplyCruiseInitialCondition(sim);
  if (settle > 0) simRunFor(sim, settle);
  simSyncPrevVisual(sim);
  return sim;
}

function simSetDriverInput(sim, patch = {}) {
  if (!sim) return;
  if (!sim.driverInput) sim.driverInput = { throttle: 0, brake: 0 };
  if (Number.isFinite(Number(patch.throttle))) sim.driverInput.throttle = clamp(Number(patch.throttle), 0, 1);
  if (Number.isFinite(Number(patch.brake))) sim.driverInput.brake = clamp(Number(patch.brake), 0, 1);
}

/**
 * Swap the reference model of a running simulation without resetting the body
 * state or the contact latch (B2-1 / A-06). Seeds belong to the old geometry
 * and are cleared; the body state and sim.contact are preserved.
 */
function simRetargetReference(sim, source = state) {
  const previous = sim.reference;
  const bodyState = sim.state;
  const q = [bodyState.qw, bodyState.qx, bodyState.qy, bodyState.qz];
  const referencePoint = simReferencePoint(sim);
  const next = computeStatic(simSetupSnapshot(source));
  const previousRevision = previous ? previous.geometryRevision : undefined;
  const nextRevision = next.geometryRevision;
  if (previousRevision !== undefined && nextRevision !== undefined && previousRevision !== nextRevision) {
    throw new Error('simRetargetReference: geometryRevision mismatch (' + previousRevision + ' -> ' + nextRevision + ')');
  }

  // Preserve reference-point position, orientation and translational velocity.
  const oldCg = previous.cgBody;
  const newCg = next.cgBody;
  const deltaArm = simQuatRotate(q, [newCg.x - oldCg.x, newCg.y - oldCg.y, newCg.z - oldCg.z]);
  const newArm = simQuatRotate(q, [newCg.x, newCg.y, newCg.z]);
  const omegaRoad = simQuatRotate(q, [bodyState.wx, bodyState.wy, bodyState.wz]);
  const deltaVelocity = simCross(omegaRoad, deltaArm);
  bodyState.x = referencePoint.x + newArm[0];
  bodyState.y = referencePoint.y + newArm[1];
  bodyState.z = referencePoint.z + newArm[2];
  bodyState.vx += deltaVelocity[0];
  bodyState.vy += deltaVelocity[1];
  bodyState.vz += deltaVelocity[2];

  sim.reference = next;
  if (!sim.driverInput) sim.driverInput = { throttle: 0, brake: 0 };
  sim.driverInput.throttle = clamp(Number(next.source.throttle) || 0, 0, 1);
  sim.driverInput.brake = clamp(Number(next.source.brake) || 0, 0, 1);
  // Invalidate stale operating-point trim when returning to static/zero-speed
  // or when any trim-defining condition/aero/mass/tire parameter changed.
  const nextRegime = next.source.regime || 'static';
  const nextSpeed = Number.isFinite(next.source.speedKph) ? next.source.speedKph : 0;
  if (nextRegime === 'static' || nextSpeed <= 0.1) {
    sim.trim = null;
  } else if (sim.trim && previous && previous.source) {
    const prevSrc = previous.source;
    const nextSrc = next.source;
    const numEq = (a, b, fallback = 0) => nearly(
      Number.isFinite(a) ? a : fallback,
      Number.isFinite(b) ? b : fallback,
      1e-6
    );
    const trimStale = (prevSrc.regime || 'static') !== nextRegime ||
      !numEq(prevSrc.speedKph, nextSpeed, 0) ||
      !numEq(prevSrc.targetLatG, nextSrc.targetLatG, 0) ||
      !numEq(prevSrc.turnRadiusM, nextSrc.turnRadiusM, 0) ||
      !numEq(prevSrc.aeroLevel, nextSrc.aeroLevel, DEFAULTS.aeroLevel) ||
      !numEq(prevSrc.aeroBalance, nextSrc.aeroBalance, DEFAULTS.aeroBalance) ||
      !numEq(prevSrc.aeroRefClA, nextSrc.aeroRefClA, DEFAULTS.aeroRefClA) ||
      !numEq(prevSrc.aeroRefCdA, nextSrc.aeroRefCdA, DEFAULTS.aeroRefCdA) ||
      !numEq(prevSrc.mass, nextSrc.mass, DEFAULTS.mass) ||
      !numEq(prevSrc.frontWeightPct, nextSrc.frontWeightPct, DEFAULTS.frontWeightPct) ||
      !numEq(prevSrc.cgHeight, nextSrc.cgHeight, DEFAULTS.cgHeight) ||
      !numEq(prevSrc.cgLateral, nextSrc.cgLateral, DEFAULTS.cgLateral) ||
      !numEq(prevSrc.slope, nextSrc.slope, 0) ||
      !numEq(prevSrc.bank, nextSrc.bank, 0) ||
      !numEq(prevSrc.friction, nextSrc.friction, DEFAULTS.friction) ||
      !numEq(prevSrc.maxDriveTorque, nextSrc.maxDriveTorque, DEFAULTS.maxDriveTorque) ||
      (prevSrc.tireCompound || DEFAULTS.tireCompound) !== (nextSrc.tireCompound || DEFAULTS.tireCompound);
    if (trimStale) sim.trim = null;
  }
  setActiveGeometry(next.source);
  sim.geometryRevision = next.geometryRevision;
  sim.cornerSeed = [null, null, null, null];
  sim.cornerRatio = [null, null, null, null];
  sim._rackSlope = null;
  sim.solverDegraded = false;
  sim.solverFailed = false;
  sim.solverFailureSteps = 0;
  simCalibrateRack(sim);
  simSyncPrevVisual(sim);
  return sim;
}

function simActiveImpulse(sim) {
  return sim.impulse && sim.time < sim.impulse.until ? sim.impulse : null;
}

function simActiveExcitation(sim) {
  if (!sim || !sim.excitation) return null;
  const elapsed = sim.time - sim.excitation.startTime;
  return elapsed >= 0 && elapsed < sim.excitation.duration ? sim.excitation : null;
}

function simApplyImpulse(sim, kind = 'heave', scale = 1) {
  // B2-2: offset is a body-frame point relative to the reference point;
  // forceRoad is the road-frame impulse force, applied unchanged.
  const specs = {
    heave: { label: '垂向脉冲', forceRoad: [0, -6800, 0], atCg: true, offset: [0, 0, 0] },
    roll: { label: '侧倾脉冲', forceRoad: [0, -4200, 0], offset: [0, 0, 0.90] },
    pitch: { label: '俯仰脉冲', forceRoad: [0, -6200, 0], offset: [0.95, 0, 0] }
  };
  const spec = specs[kind];
  if (!spec) return false;
  const factor = Number.isFinite(Number(scale)) ? clamp(Number(scale), 0.2, 2.5) : 1;
  const cgBody = sim.reference && sim.reference.cgBody ? sim.reference.cgBody : { x: 0, y: 0, z: 0 };
  sim.impulse = {
    kind,
    label: spec.label,
    forceRoad: [spec.forceRoad[0] * factor, spec.forceRoad[1] * factor, spec.forceRoad[2] * factor],
    atCg: spec.atCg === true,
    // Heave acts at the CG; offset remains relative to the body reference.
    offset: spec.atCg ? [cgBody.x, cgBody.y, cgBody.z] : spec.offset.slice(),
    until: sim.time + SIM_IMPULSE_SECONDS
  };
  sim.running = true;
  return true;
}

function simStartExcitation(sim, kind, params = {}) {
  if (!sim || typeof excitationCreate !== 'function') return null;
  const exc = excitationCreate(kind, sim.time, params);
  if (!exc) return null;
  exc._tailEntered = false;
  if (exc.category === 'impulse' && exc.params.impulseKind) {
    sim.excitation = exc;
    simApplyImpulse(sim, exc.params.impulseKind, exc.params.scale);
  } else {
    sim.impulse = null;
    sim.excitation = exc;
    sim.running = true;
  }
  return exc;
}

function simStopExcitation(sim) {
  if (!sim) return;
  sim.excitation = null;
  sim.impulse = null;
}

function simAdvanceExcitationLoop(sim) {
  if (!sim || !sim.excitation || !sim.excitation.loop) return false;
  const exc = sim.excitation;
  const tail = Number.isFinite(exc.tailDuration) ? exc.tailDuration : 0;
  const cycleEnd = exc.startTime + exc.duration + tail;
  if (sim.time + 1e-9 < cycleEnd) return false;

  const nextCycle = (exc.cycleCount || 1) + 1;
  if (exc.loopMode === 'reset') {
    const savedSource = sim.reference && sim.reference.source ? Object.assign({}, sim.reference.source) : null;
    const savedOnSample = sim.onSample;
    const savedOnCycle = sim.onExcitationCycle;
    const savedRunning = sim.running;
    const savedKind = exc.kind;
    const savedParams = Object.assign({}, exc.initParams || {}, { loop: true, cycleCount: nextCycle });
    simReset(sim, savedSource || state, { settle: 0 });
    sim.running = savedRunning;
    sim.onSample = savedOnSample;
    sim.onExcitationCycle = savedOnCycle;
    const nextExc = simStartExcitation(sim, savedKind, savedParams);
    if (nextExc && typeof sim.onExcitationCycle === 'function') {
      sim.onExcitationCycle(nextExc, { reset: true });
    }
    return Boolean(nextExc);
  }

  // Continuous seamless loop: keep live vehicle state and wrap planar coords
  // on the 20 m tile grid if far from the origin so the proving-ground bound
  // is never hit during extended sessions.
  if (sim.reference && sim.reference.source && sim.reference.source.venue === 'provingGround') {
    const dist = Math.hypot(sim.state.x, sim.state.z);
    if (dist > 2000) {
      const shiftX = Math.trunc(sim.state.x / 20) * 20;
      const shiftZ = Math.trunc(sim.state.z / 20) * 20;
      sim.state.x -= shiftX;
      sim.state.z -= shiftZ;
      if (sim.prevVisual) {
        sim.prevVisual.x -= shiftX;
        sim.prevVisual.z -= shiftZ;
      }
    }
  }
  exc.startTime = sim.time;
  exc.cycleCount = nextCycle;
  exc._tailEntered = false;
  if (exc.category === 'impulse' && exc.params && exc.params.impulseKind) {
    simApplyImpulse(sim, exc.params.impulseKind, exc.params.scale);
  }
  if (typeof sim.onExcitationCycle === 'function') {
    sim.onExcitationCycle(exc, { reset: false });
  }
  return true;
}

function simRoadInverseInertia(q, inertia) {
  const columns = [
    simQuatRotate(q, [1, 0, 0]),
    simQuatRotate(q, [0, 1, 0]),
    simQuatRotate(q, [0, 0, 1])
  ];
  const diagonal = [inertia.Ixx, inertia.Iyy, inertia.Izz];
  const inverse = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      for (let axis = 0; axis < 3; axis += 1) {
        inverse[row][col] += columns[axis][row] * columns[axis][col] / diagonal[axis];
      }
    }
  }
  return inverse;
}

function simSetRoadYawRate(bodyState, q, target) {
  const omegaRoad = simQuatRotate(q, [bodyState.wx, bodyState.wy, bodyState.wz]);
  const correction = simQuatRotateInverse(q, [0, target - omegaRoad[1], 0]);
  bodyState.wx += correction[0];
  bodyState.wy += correction[1];
  bodyState.wz += correction[2];
}

/**
 * Low-speed static-friction feasibility solve for [vx, vz, yawRoad]. The three
 * equations are exact translational/angular impulse balances; per-contact
 * Coulomb circles remain hard bounds. No bodyState.wy yaw approximation is used.
 */
function simJointArrestImpulses(sim, corners, cg, externalTangent, externalMoment, dt, omegaRoad) {
  const bodyState = sim.state;
  const reference = sim.reference;
  const mass = reference.mass;
  const q = [bodyState.qw, bodyState.qx, bodyState.qy, bodyState.qz];
  const inverseInertia = simRoadInverseInertia(q, reference.inertia);
  const inverseYY = inverseInertia[1][1];
  if (!(inverseYY > 0) || !Number.isFinite(inverseYY)) return null;
  const inertiaMoment = [
    reference.inertia.Ixx * bodyState.wx,
    reference.inertia.Iyy * bodyState.wy,
    reference.inertia.Izz * bodyState.wz
  ];
  const gyroBody = simCross([bodyState.wx, bodyState.wy, bodyState.wz], inertiaMoment);
  const gyroRoad = simQuatRotate(q, [
    gyroBody[0] / reference.inertia.Ixx,
    gyroBody[1] / reference.inertia.Iyy,
    gyroBody[2] / reference.inertia.Izz
  ]);
  const externalYawAcceleration = inverseInertia[1][0] * externalMoment[0] +
    inverseInertia[1][1] * externalMoment[1] + inverseInertia[1][2] * externalMoment[2] - gyroRoad[1];
  const target = [
    -(bodyState.vx + externalTangent[0] * dt / mass),
    -(bodyState.vz + externalTangent[2] * dt / mass),
    -(omegaRoad[1] + externalYawAcceleration * dt)
  ];
  const A = [[], [], []];
  const limits = [];
  const mu = Number.isFinite(reference.source.friction) ? reference.source.friction : DEFAULTS.friction;
  for (const corner of corners) {
    const rx = corner.contact[0] - cg[0];
    const ry = corner.contact[1] - cg[1];
    const rz = corner.contact[2] - cg[2];
    A[0].push(1 / mass, 0);
    A[1].push(0, 1 / mass);
    // Full road-frame inverse inertia: planar forces also create Mx/Mz
    // through ry, and those moments contribute to road-y acceleration.
    A[2].push(
      inverseYY * rz - inverseInertia[1][2] * ry,
      inverseInertia[1][0] * ry - inverseYY * rx
    );
    limits.push(Math.max(0, mu * corner.force * dt));
  }
  const AAT = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let row = 0; row < 3; row += 1) {
    for (let col = 0; col < 3; col += 1) {
      for (let k = 0; k < 8; k += 1) AAT[row][col] += A[row][k] * A[col][k];
    }
  }
  const apply = (vector) => A.map((row) => row.reduce((sum, value, k) => sum + value * vector[k], 0));
  const lambda = solve3(AAT, target);
  if (!lambda) return null;
  const impulses = new Array(8).fill(0);
  for (let k = 0; k < 8; k += 1) {
    impulses[k] = A[0][k] * lambda[0] + A[1][k] * lambda[1] + A[2][k] * lambda[2];
  }
  const withinLimits = () => corners.every((corner, i) =>
    Math.hypot(impulses[2 * i], impulses[2 * i + 1]) <= limits[i] + 1e-9);
  let scale = 1;
  if (!withinLimits()) {
    // Exact arrest is not feasible within this step. Maximize dissipation of
    // the joint generalized momentum instead of scaling an inefficient force
    // loop below the downhill gravity force.
    const direction = new Array(8).fill(0);
    for (let k = 0; k < 8; k += 1) {
      direction[k] = A[0][k] * target[0] + A[1][k] * target[1] + A[2][k] * target[2];
    }
    for (let i = 0; i < corners.length; i += 1) {
      const length = Math.hypot(direction[2 * i], direction[2 * i + 1]);
      const gain = length > 1e-15 ? limits[i] / length : 0;
      impulses[2 * i] = direction[2 * i] * gain;
      impulses[2 * i + 1] = direction[2 * i + 1] * gain;
    }
    const applied = apply(impulses);
    const dissipation = target.reduce((sum, value, i) => sum + value * applied[i], 0);
    const magnitude = applied.reduce((sum, value) => sum + value * value, 0);
    if (dissipation <= 0 || magnitude <= 1e-30) return null;
    // A common scale prevents any component from overshooting the target.
    scale = Math.min(1, dissipation / magnitude);
    for (let k = 0; k < impulses.length; k += 1) impulses[k] *= scale;
  }
  // The dissipation scale preserves the joint arrest direction, but it does
  // not by itself prove that every component avoids a sign reversal. Keep the
  // force allocation intact and report any residual overshoot to the integrator.
  const applied = apply(impulses);
  const error = target.map((value, i) => value - applied[i]);
  // post = -error and pre = -target. Mark overshoot for the integrator's
  // static-arrest projection instead of silently accepting a sign reversal.
  const reversePlanar = error[0] * target[0] < -1e-18 || error[1] * target[1] < -1e-18;
  const reverseYaw = error[2] * target[2] < -1e-18;
  if (!withinLimits()) return null;
  const projectedError = error.slice();
  if (reversePlanar) { projectedError[0] = 0; projectedError[1] = 0; }
  if (reverseYaw) projectedError[2] = 0;
  return { impulses, error: projectedError, rawError: error, inverseYY, scale, reversePlanar, reverseYaw };
}

/* ------------------------------ force evaluation ------------------------------ */

/**
 * B2-4: single force-assembly entry. It reads and writes the transient
 * sim._evalAccum created by simEvaluate; bucket selects the moment part.
 * roadPoint and forceRoad are road-frame; the arm is measured from the CG.
 */
function simApplyForceAt(sim, roadPoint, forceRoad, bucket) {
  const accum = sim._evalAccum;
  if (!accum) {
    throw new Error('simApplyForceAt: sim._evalAccum is missing (call inside simEvaluate)');
  }
  const part = accum.momentParts[bucket];
  if (!part) {
    throw new Error('simApplyForceAt: unknown bucket ' + bucket);
  }
  const armX = roadPoint[0] - accum.cg[0];
  const armY = roadPoint[1] - accum.cg[1];
  const armZ = roadPoint[2] - accum.cg[2];
  const fx = forceRoad[0];
  const fy = forceRoad[1];
  const fz = forceRoad[2];
  accum.force[0] += fx;
  accum.force[1] += fy;
  accum.force[2] += fz;
  part[0] += armY * fz - armZ * fy;
  part[1] += armZ * fx - armX * fz;
  part[2] += armX * fy - armY * fx;
}

function simEvaluate(sim, dt = SIM_DT) {
  const bodyState = sim.state;
  const reference = sim.reference;
  if (!reference || !reference.source) {
    throw new Error('simEvaluate: reference.source is required');
  }
  const source = reference.source;
  const mass = reference.mass;
  const q = [bodyState.qw, bodyState.qx, bodyState.qy, bodyState.qz];
  const euler = simEulerFromQuat(q);
  const cgBody = [reference.cgBody.x, reference.cgBody.y, reference.cgBody.z];
  const cg = [bodyState.x, bodyState.y, bodyState.z];
  const bodyPoint = simBodyPointFromCg(cg, q, cgBody);
  const refPos = { x: bodyPoint[0], y: bodyPoint[1], z: bodyPoint[2] };
  const omegaBody = [bodyState.wx, bodyState.wy, bodyState.wz];
  const omegaRoad = simQuatRotate(q, omegaBody);
  const velocity = [bodyState.vx, bodyState.vy, bodyState.vz];
  const gravity = [
    reference.frame.gravityLocal.x,
    reference.frame.gravityLocal.y,
    reference.frame.gravityLocal.z
  ];
  // Transient accumulator for simApplyForceAt; created and deleted by this
  // function, never part of the model snapshot.
  const accum = {
    cg: [cg[0], cg[1], cg[2]],
    force: [mass * gravity[0], mass * gravity[1], mass * gravity[2]],
    momentParts: {
      normal: [0, 0, 0],
      friction: [0, 0, 0],
      impulse: [0, 0, 0],
      aero: [0, 0, 0]
    }
  };
  sim._evalAccum = accum;
  const force = accum.force;
  const corners = [];

  const geometry = reference.suspension ? reference.suspension.corners : null;
  const design = reference.suspension ? reference.suspension.design : null;
  const bodyPos = refPos;
  _evalQuat.x = bodyState.qx;
  _evalQuat.y = bodyState.qy;
  _evalQuat.z = bodyState.qz;
  _evalQuat.w = bodyState.qw;
  const bodyQuat = _evalQuat;
  const rackShift = sim.rackShift || 0;
  let degraded = false;

  // Evaluate 7-post road elevation u_road(t) or open-loop driving maneuver controls.
  const activeExc = simActiveExcitation(sim);
  let roadY = [0, 0, 0, 0];
  let roadVelY = [0, 0, 0, 0];
  let maneuverControls = null;
  if (activeExc && typeof excitationEvaluate === 'function') {
    const excRes = excitationEvaluate(activeExc, sim.time, {
      wheelbase: reference.dims.L,
      cgBody: reference.cgBody,
      mass
    });
    if (excRes.hasRoad || activeExc.category === 'road') {
      roadY = [excRes.roadY[0], excRes.roadY[1], excRes.roadY[2], excRes.roadY[3]];
      roadVelY = [excRes.roadVelY[0], excRes.roadVelY[1], excRes.roadVelY[2], excRes.roadVelY[3]];
    }
    if (activeExc.category === 'maneuver' && excRes.controls) {
      maneuverControls = excRes.controls;
    }
  }

  for (let i = 0; i < reference.wheels.length; i += 1) {
    const wheel = reference.wheels[i];
    const arm = [wheel.x - cgBody[0], -cgBody[1], wheel.z - cgBody[2]];
    const armRoad = simQuatRotate(q, arm);
    const cornerY = cg[1] + armRoad[1];
    const cornerVelocityY = velocity[1] + (omegaRoad[2] * armRoad[0] - omegaRoad[0] * armRoad[2]);
    const rY = roadY[i];
    const rVelY = roadVelY[i];
    const cornerRelY = cornerY - rY;
    const cornerRelVelY = cornerVelocityY - rVelY;
    let solved = null;
    let springForce = 0;
    let dampingForce = 0;
    let bumpStopForce = 0;
    let remainingGapMm = 50;
    let coilLength = NaN;
    let lengthDot = 0;
    let ratio = 1;
    let coilSource = 'none';
    let fallbackReason = null;
    if (geometry && design) {
      const row = design[i];
      solved = suspSolveCorner(geometry[i], bodyPos, bodyQuat, rackShift, sim.cornerSeed[i], true, rY);
      sim.cornerSeed[i] = solved.seed;
      const ratioCheck = simRatioState(sim, i, row, solved.motionRatio);
      if (!ratioCheck.ok || !solved.ok) degraded = true;
      const deltaDot = -cornerRelVelY;
      if (solved.ok && ratioCheck.ok) {
        const dLdDelta = -ratioCheck.ratio;
        lengthDot = dLdDelta * deltaDot;
        coilLength = solved.coilLength;
        coilSource = 'mechanism';
        const sTh = (solved.dThetaDy != null && Number.isFinite(solved.dThetaDy))
          ? solved.dThetaDy
          : row.dThetaDy;
        springForce = -row.torsionRate * (solved.rockerAngle - row.refAngle) * sTh;
        dampingForce = row.coilDamping * lengthDot * dLdDelta;
      } else {
        // Diverged solve: suspSolveCorner has projected the same upright to
        // the road and re-closed its rocker/coil at that pose. Only the damper
        // velocity uses the design slope. Force, telemetry and rendering all
        // consume this projected length; no unrelated linear length is mixed in.
        const dLdDelta = row.dLdDelta;
        // Invalid frame/rocker/ratio closure never enters the force path.
        const fallbackTravel = clamp(cornerRelY - (row.designCornerY || 0), -0.08, 0.08);
        const fallbackSpeed = clamp(cornerRelVelY, -2, 2);
        lengthDot = -dLdDelta * fallbackSpeed;
        fallbackReason = !solved.frame.converged ? 'frame' : !solved.rocker.feasible ? 'rocker' : 'ratio';
        solved.ok = false;
        const fallbackCoil = suspRockerAngleForCoil(geometry[i], row.length0 - dLdDelta * fallbackTravel, solved.rocker.angle);
        coilLength = fallbackCoil.length;
        // The renderer consumes this same equivalent rocker/coil, while the
        // original linkage remains visibly and observably not closed.
        solved.rockerAngle = fallbackCoil.angle;
        solved.seed.rockerAngle = fallbackCoil.angle;
        solved.rocker = {
          angle: fallbackCoil.angle,
          residual: suspRockerResidual(geometry[i], solved.pushPoint, fallbackCoil.angle),
          feasible: false,
          branch: 0
        };
        coilSource = 'fallback';
        springForce = clamp(-row.torsionRate * (fallbackCoil.angle - row.refAngle) * row.dThetaDy, -20000, 20000);
        dampingForce = clamp(row.coilDamping * lengthDot * dLdDelta, -20000, 20000);
      }
      // Progressive C1 non-negative bump-stop rubber + contact damping.
      const designY = row.designCornerY || 0;
      const gap = Number.isFinite(row.bumpStopGap) ? row.bumpStopGap : 0.05;
      const compTravel = Math.max(0, designY - cornerRelY);
      const remGap = gap - compTravel;
      remainingGapMm = remGap * 1000;
      if (remGap < 0) {
        const pen = -remGap;
        const penRatio = pen / (pen + SIM_BUMP_REF);
        const compVel = -cornerRelVelY;
        const elastic = SIM_BUMP_STIFFNESS * pen * penRatio;
        const viscous = SIM_BUMP_DAMPING * penRatio * compVel;
        bumpStopForce = Math.max(0, elastic + viscous);
      }
      ratio = ratioCheck.ratio;
    } else {
      springForce = reference.baseLoads[i] - reference.springRates[i] * cornerRelY;
      dampingForce = -reference.damperRateWheel[i] * cornerRelVelY;
    }
    // B2-3: one road-frame contact point per corner. The solved mechanism
    // provides it; the fallback (no suspension model) projects the design
    // wheel centre onto the road plane with the full quaternion and the road
    // normal [0,1,0], never the gravity direction.
    let contactRoad;
    let wheelPosRoad;
    if (solved && solved.contactRoad) {
      contactRoad = [solved.contactRoad.x, solved.contactRoad.y, solved.contactRoad.z];
      wheelPosRoad = [solved.wheelPosRoad.x, solved.wheelPosRoad.y, solved.wheelPosRoad.z];
    } else {
      const rest = simQuatRotate(q, [wheel.x, 0, wheel.z]);
      const px = refPos.x + rest[0];
      const pz = refPos.z + rest[2];
      contactRoad = [px, rY, pz];
      wheelPosRoad = [px, rY + reference.dims.R, pz];
    }
    const contactArm = [contactRoad[0] - cg[0], contactRoad[1] - cg[1], contactRoad[2] - cg[2]];
    const contactVelocity = [
      velocity[0] + (omegaRoad[1] * contactArm[2] - omegaRoad[2] * contactArm[1]),
      velocity[1] + (omegaRoad[2] * contactArm[0] - omegaRoad[0] * contactArm[2]),
      velocity[2] + (omegaRoad[0] * contactArm[1] - omegaRoad[1] * contactArm[0])
    ];
    // Parking friction only sees the planar degrees of freedom (translation +
    // yaw); roll/pitch rates are absorbed by the suspension in this model, so
    // they must not inject tangential slip at the contact patch.
    const slipVelocity = [
      velocity[0] + omegaRoad[1] * contactArm[2],
      velocity[2] - omegaRoad[1] * contactArm[0]
    ];
    corners.push({
      key: wheel.key,
      index: i,
      wheel,
      cornerY,
      cornerRelY,
      cornerVelocityY,
      cornerRelVelY,
      roadY: rY,
      roadVelY: rVelY,
      springForce,
      dampingForce,
      bumpStopForce,
      remainingGapMm,
      arbForce: 0,
      rawForce: springForce + dampingForce + bumpStopForce,
      force: 0,
      contact: contactRoad,
      contactVelocity,
      slipVelocity,
      wheelPos: wheelPosRoad,
      solved,
      coilLength,
      coilSource,
      fallbackReason,
      lengthDot,
      motionRatio: ratio
    });
  }

  // Anti-roll bars act on the relative wheel travel difference across each axle.
  // In-phase road heave produces zero differential travel (no ARB force),
  // whereas opposite-phase roll/warp directly twists the bar.
  for (const pair of [[0, 1], [2, 3]]) {
    const left = corners[pair[0]];
    const right = corners[pair[1]];
    const axle = left.wheel.axle;
    const rate = reference.arbRate[axle] || 0;
    const travelDelta = left.cornerRelY - right.cornerRelY;
    left.arbForce = -rate * travelDelta;
    right.arbForce = rate * travelDelta;
    left.rawForce += left.arbForce;
    right.rawForce += right.arbForce;
  }

  let sumNormal = 0;
  for (const corner of corners) {
    corner.force = Math.max(0, corner.rawForce);
    corner.normal = corner.force;
    sumNormal += corner.force;
    simApplyForceAt(sim, corner.contact, [0, corner.force, 0], 'normal');
  }
  const sumNormalMomentY = accum.momentParts.normal[1];
  const normalMomentY = sumNormalMomentY;

  // P3-1: Aerodynamic downforce (at CoP along -roadNormal) & drag (at CG),
  // strictly injected via simApplyForceAt(..., 'aero') and skipped for
  // neutralized vacuum rigid-body fixtures.
  const vacuumBody = reference.suspension === null && Math.abs(gravity[1]) < 1e-12;
  let aero = null;
  if (!vacuumBody && typeof aeroEvaluate === 'function' && reference.aero && reference.aero.enabled !== false) {
    aero = aeroEvaluate(reference.aero, bodyPoint, q, cg, velocity, _aeroEvalScratch);
    if (aero.downforceN > 0) {
      simApplyForceAt(sim, aero.copRoad, aero.downforceRoad, 'aero');
    }
    if (aero.dragN > 0) {
      simApplyForceAt(sim, cg, aero.dragRoad, 'aero');
    }
  } else {
    _aeroEvalScratch.enabled = false;
    _aeroEvalScratch.speed = 0;
    _aeroEvalScratch.qBar = 0;
    _aeroEvalScratch.clA = reference.aero ? reference.aero.clA : 0;
    _aeroEvalScratch.cdA = reference.aero ? reference.aero.cdA : 0;
    _aeroEvalScratch.aeroLevel = reference.aero ? reference.aero.aeroLevel : 0;
    _aeroEvalScratch.aeroBalancePct = reference.aero ? reference.aero.aeroBalancePct : 44;
    _aeroEvalScratch.xCoP = reference.aero ? reference.aero.xCoP : 0;
    _aeroEvalScratch.downforceN = 0;
    _aeroEvalScratch.downforceFrontEqN = 0;
    _aeroEvalScratch.downforceRearEqN = 0;
    _aeroEvalScratch.dragN = 0;
    _aeroEvalScratch.downforceRoad[0] = 0; _aeroEvalScratch.downforceRoad[1] = 0; _aeroEvalScratch.downforceRoad[2] = 0;
    _aeroEvalScratch.dragRoad[0] = 0; _aeroEvalScratch.dragRoad[1] = 0; _aeroEvalScratch.dragRoad[2] = 0;
    _aeroEvalScratch.copRoad[0] = cg[0]; _aeroEvalScratch.copRoad[1] = cg[1]; _aeroEvalScratch.copRoad[2] = cg[2];
    aero = _aeroEvalScratch;
  }

  const impulse = simActiveImpulse(sim);
  const impulseOffset = impulse && impulse.atCg ? cgBody : impulse ? impulse.offset : null;
  const impulseLeverRoad = impulse
    ? simQuatRotate(q, [
      impulseOffset[0] - cgBody[0],
      impulseOffset[1] - cgBody[1],
      impulseOffset[2] - cgBody[2]
    ])
    : null;
  const externalTangent = [
    mass * gravity[0] + (impulse ? impulse.forceRoad[0] : 0) + aero.dragRoad[0],
    0,
    mass * gravity[2] + (impulse ? impulse.forceRoad[2] : 0) + aero.dragRoad[2]
  ];
  const demand = Math.hypot(externalTangent[0], externalTangent[2]);
  const frictionCoefficient = Number.isFinite(source.friction) ? source.friction : DEFAULTS.friction;
  const capacity = frictionCoefficient * sumNormal;
  const atRest = Math.abs(bodyState.vx) < SIM_REST_SPEED &&
    Math.abs(bodyState.vz) < SIM_REST_SPEED &&
    Math.abs(omegaRoad[1]) < SIM_REST_SPEED;

  // Determine whether dynamic tire + 4-wheel spin branch is active.
  // Static tilt rig with zero pedal input stays on the validated 0.4.1/0.5.0
  // HOLD/SLIP parking state machine for zero regression.
  const trimThrottle = (sim.trim && sim.trim.u0 && Number.isFinite(sim.trim.u0.throttle))
    ? sim.trim.u0.throttle
    : 0;
  const driverBrake = maneuverControls
    ? maneuverControls.brake
    : (sim.driverInput ? sim.driverInput.brake : (Number(source.brake) || 0));
  const manualThrottle = sim.driverInput ? sim.driverInput.throttle : (Number(source.throttle) || 0);
  const useTrimThrottle = !maneuverControls && !sim.maneuverAlteredSpeed && trimThrottle > 0 && driverBrake <= 1e-3 &&
    (!sim.contact || sim.contact.mode === 'SLIP');
  const driverThrottle = maneuverControls
    ? maneuverControls.throttle
    : clamp((useTrimThrottle ? trimThrottle : 0) + manualThrottle, 0, 1);
  const speedHoldActive = maneuverControls
    ? Boolean(maneuverControls.speedHold)
    : Boolean(source.speedHold);
  const targetSpeedMs = (Number.isFinite(source.speedKph) ? source.speedKph : 0) / 3.6;
  const speedHoldEngaged = speedHoldActive && driverBrake <= 1e-3 && targetSpeedMs > 1;
  const wheelOmega = bodyState.wheelOmega || [0, 0, 0, 0];
  const wheelRadius = reference.dims && reference.dims.R > 0.05 ? reference.dims.R : 0.355;
  const wF = reference.dims && reference.dims.wF > 0.1 ? reference.dims.wF : 0.280;
  const wR = reference.dims && reference.dims.wR > 0.1 ? reference.dims.wR : 0.375;
  const wheelMaxSpeed = Math.max(
    Math.abs(wheelOmega[0]), Math.abs(wheelOmega[1]),
    Math.abs(wheelOmega[2]), Math.abs(wheelOmega[3])
  ) * wheelRadius;
  const isProvingGround = source.venue === 'provingGround';
  const isCruise = source.regime === 'cruise' || source.regime === 'corner';
  const hasManeuver = Boolean(maneuverControls);
  const hasPedal = driverThrottle > 1e-6 || driverBrake > 1e-6;
  const useTireBranch = Boolean(
    typeof tireEvaluateCorner === 'function' &&
    typeof drivelineComputeTorques === 'function' &&
    (isProvingGround || isCruise || hasManeuver || hasPedal || wheelMaxSpeed > 0.05)
  );

  const compound = source.tireCompound || 'C3';
  const tireState = sim.tireState || { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] };
  let holdCapacity = capacity;
  if (useTireBranch && typeof tirePeakForce === 'function') {
    let tirePeakSum = 0;
    for (let i = 0; i < corners.length; i += 1) {
      tirePeakSum += tirePeakForce(corners[i].force, frictionCoefficient, compound, i < 2 ? wF : wR);
    }
    holdCapacity = tirePeakSum;
  }

  // Body planar heading unit vectors in road XZ plane.
  let bodyFwdX = 1 - 2 * (q[2] * q[2] + q[3] * q[3]);
  let bodyFwdZ = 2 * (q[1] * q[3] - q[0] * q[2]);
  const bodyFwdLen = Math.hypot(bodyFwdX, bodyFwdZ);
  if (bodyFwdLen > 1e-9) { bodyFwdX /= bodyFwdLen; bodyFwdZ /= bodyFwdLen; }
  else { bodyFwdX = 1; bodyFwdZ = 0; }
  const bodyRightX = -bodyFwdZ;
  const bodyRightZ = bodyFwdX;
  const bodyForwardSpeed = bodyState.vx * bodyFwdX + bodyState.vz * bodyFwdZ;

  // B2-1: latched HOLD/SLIP contact state. simEvaluate only proposes
  // contactNext; simStep commits it after the integration step.
  const previousContact = sim.contact || simContactState();
  let maxSlipSpeed = 0;
  for (const corner of corners) {
    maxSlipSpeed = Math.max(maxSlipSpeed, Math.hypot(corner.slipVelocity[0], corner.slipVelocity[1]));
  }
  const planarSpeed = Math.hypot(bodyState.vx, bodyState.vz);
  const lifted = corners.some((corner) => corner.force <= 1e-6);
  let mode = previousContact.mode === 'SLIP' ? 'SLIP' : 'HOLD';
  let reason = previousContact.reason;
  let modeChanged = false;
  if (mode === 'HOLD') {
    if (planarSpeed > SIM_ARREST_SPEED) { mode = 'SLIP'; reason = 'speed'; }
    else if (Math.abs(omegaRoad[1]) > SIM_ARREST_RATE) { mode = 'SLIP'; reason = 'yaw'; }
    else if (maxSlipSpeed > SIM_ARREST_SPEED) { mode = 'SLIP'; reason = 'slip'; }
    else if (useTireBranch && (driverThrottle > 1e-6 || speedHoldEngaged || hasManeuver || wheelMaxSpeed > SIM_ARREST_SPEED)) {
      mode = 'SLIP';
      reason = driverThrottle > 1e-6 || hasManeuver ? 'drive' : 'wheel';
    }
    else if (sumNormal <= 1e-6 || lifted) { mode = 'SLIP'; reason = 'lift'; }
    else if (demand > holdCapacity) { mode = 'SLIP'; reason = 'demand'; }
    modeChanged = mode === 'SLIP';
  }

  const frictionForces = [];
  let usage = 0;
  const arrest = { planar: false, yaw: false };
  const recordFriction = (corner, friction, cornerUsage) => {
    frictionForces.push(friction);
    corner.friction = friction;
    simApplyForceAt(sim, corner.contact, friction, 'friction');
    if (Number.isFinite(cornerUsage)) {
      usage = Math.max(usage, cornerUsage);
    } else if (frictionCoefficient > 1e-9 && corner.force > 1e-9) {
      usage = Math.max(usage, Math.hypot(friction[0], friction[2]) / (frictionCoefficient * corner.force));
    }
  };

  let throttleEff = 0;
  let brakeEff = 0;
  let torques = null;

  if (useTireBranch && mode === 'SLIP') {
    _drivelineParamScratch.maxDriveTorque = Number.isFinite(source.maxDriveTorque) ? source.maxDriveTorque : 4200;
    _drivelineParamScratch.maxBrakeTorque = Number.isFinite(source.maxBrakeTorque) ? source.maxBrakeTorque : 14000;
    _drivelineParamScratch.brakeBias = Number.isFinite(source.brakeBias) ? source.brakeBias : 56;
    _drivelineParamScratch.throttle = driverThrottle;
    _drivelineParamScratch.brake = driverBrake;
    _drivelineParamScratch.speedHold = speedHoldActive;
    _drivelineParamScratch.targetSpeedMs = targetSpeedMs;
    _drivelineParamScratch.trimThrottle = trimThrottle > 0 ? trimThrottle : null;
    _drivelineParamScratch.bodyForwardSpeed = bodyForwardSpeed;
    _drivelineParamScratch.planarSpeed = planarSpeed;
    _drivelineParamScratch.wheelRadius = wheelRadius;
    _drivelineParamScratch.rearLateralSlip = Math.max(Math.abs(tireState.sigmaY[2]), Math.abs(tireState.sigmaY[3]));
    _drivelineParamScratch.wheelOmega = wheelOmega;
    torques = drivelineComputeTorques(_drivelineParamScratch, _tireTorquesScratch);
    throttleEff = torques.throttleEff;
    brakeEff = torques.brakeEff;

    for (let i = 0; i < corners.length; i += 1) {
      const corner = corners[i];
      const heading = tireWheelHeading(q, corner.solved ? corner.solved.wheelQuat : null, _tireHeadingScratch);
      _tireParamScratch.normalN = corner.force;
      _tireParamScratch.surfaceGrip = frictionCoefficient;
      _tireParamScratch.compound = compound;
      _tireParamScratch.tireWidth = i < 2 ? wF : wR;
      _tireParamScratch.vPatchX = corner.slipVelocity[0];
      _tireParamScratch.vPatchZ = corner.slipVelocity[1];
      _tireParamScratch.fwdX = heading.fwdX;
      _tireParamScratch.fwdZ = heading.fwdZ;
      _tireParamScratch.rightX = heading.rightX;
      _tireParamScratch.rightZ = heading.rightZ;
      _tireParamScratch.wheelOmega = wheelOmega[i];
      _tireParamScratch.wheelRadius = wheelRadius;
      _tireParamScratch.prevKappa = tireState.kappa[i];
      _tireParamScratch.prevSigmaY = tireState.sigmaY[i];
      _tireParamScratch.dt = dt;
      _tireParamScratch.braking = brakeEff > 0.05;
      _tireParamScratch.driving = throttleEff > 0.05 && i >= 2;

      const tRes = tireEvaluateCorner(_tireParamScratch, _tireCornerScratch[i]);
      corner.tire = {
        fx: tRes.fx,
        fy: tRes.fy,
        fMax: tRes.fMax,
        muEff: tRes.muEff,
        usage: tRes.usage,
        kappa: tRes.nextKappa,
        alphaDeg: tRes.alphaDeg,
        status: tRes.status,
        vLong: tRes.vLong,
        vLat: tRes.vLat,
        vWheel: tRes.vWheel,
        dFxDomega: tRes.dFxDomega,
        nextKappa: tRes.nextKappa,
        nextSigmaY: tRes.nextSigmaY
      };
      recordFriction(corner, [tRes.forceRoadX, 0, tRes.forceRoadZ], tRes.usage);
    }
  } else if (sumNormal > 1e-6) {
    if (mode === 'HOLD') {
      for (const corner of corners) {
        const share = corner.force / sumNormal;
        recordFriction(corner, [-externalTangent[0] * share, 0, -externalTangent[2] * share]);
      }
    } else {
      const impulseMoment = impulse ? [
        impulseLeverRoad[1] * impulse.forceRoad[2] - impulseLeverRoad[2] * impulse.forceRoad[1],
        impulseLeverRoad[2] * impulse.forceRoad[0] - impulseLeverRoad[0] * impulse.forceRoad[2],
        impulseLeverRoad[0] * impulse.forceRoad[1] - impulseLeverRoad[1] * impulse.forceRoad[0]
      ] : [0, 0, 0];
      const externalMoment = [
        accum.momentParts.normal[0] + impulseMoment[0] + accum.momentParts.aero[0],
        accum.momentParts.normal[1] + impulseMoment[1] + accum.momentParts.aero[1],
        accum.momentParts.normal[2] + impulseMoment[2] + accum.momentParts.aero[2]
      ];
      const lowSpeedKinematics = planarSpeed < 0.08 && Math.abs(omegaRoad[1]) < 0.12 && maxSlipSpeed < 0.2;
      arrest.lowSpeed = lowSpeedKinematics;
      const lowSpeed = !lifted && lowSpeedKinematics;
      const joint = lowSpeed
        ? simJointArrestImpulses(sim, corners, cg, externalTangent, externalMoment, dt, omegaRoad)
        : null;
      if (joint) {
        for (let i = 0; i < corners.length; i += 1) {
          recordFriction(corners[i], [joint.impulses[2 * i] / dt, 0, joint.impulses[2 * i + 1] / dt]);
        }
        arrest.joint = true;
        arrest.planar = joint.reversePlanar === true;
        arrest.yaw = joint.reverseYaw === true;
        arrest.jointError = joint.error.slice();
        arrest.jointScale = joint.scale;
      } else {
      // Near the arrest threshold the per-corner contact velocities are
      // dominated by the yaw term and point in different directions; using
      // them would let the friction impulse accelerate the body again. Below
      // SIM_ARREST_SPEED every corner uses the body-level slip direction so
      // the stopping-impulse budget is well defined.
      let globalDirection = [0, 0, 0];
      if (planarSpeed > 1e-9) {
        globalDirection = [-bodyState.vx / planarSpeed, 0, -bodyState.vz / planarSpeed];
      } else if (demand > 1e-9) {
        globalDirection = [-externalTangent[0] / demand, 0, -externalTangent[2] / demand];
      }
      const raw = [];
      const roadInvInertia = simRoadInverseInertia(q, reference.inertia);
      const inertiaY = roadInvInertia[1][1] > 1e-12 && Number.isFinite(roadInvInertia[1][1])
        ? (1 / roadInvInertia[1][1])
        : reference.inertia.Iyy;
      const yawRateRoad = omegaRoad[1];
      const clampToStop = planarSpeed > 1e-9 || Math.abs(yawRateRoad) > SIM_ARREST_RATE;
      for (const corner of corners) {
        const slipVelocity = corner.slipVelocity;
        const contactSpeed = Math.hypot(slipVelocity[0], slipVelocity[1]);
        const direction = contactSpeed > SIM_ARREST_SPEED
          ? [-slipVelocity[0] / contactSpeed, 0, -slipVelocity[1] / contactSpeed]
          : globalDirection;
        let magnitude = frictionCoefficient * corner.force;
        if (clampToStop && contactSpeed > 1e-12) {
          // Impulse needed to stop this contact patch; the effective mass
          // includes the yaw coupling (r x t)_y^2 / Iyy_road.
          const rxT = (corner.contact[2] - cg[2]) * direction[0] - (corner.contact[0] - cg[0]) * direction[2];
          const effectiveMass = 1 / (1 / mass + (rxT * rxT) / inertiaY);
          magnitude = Math.min(magnitude, contactSpeed * effectiveMass / dt);
        }
        raw.push([magnitude * direction[0], 0, magnitude * direction[2]]);
      }
      // Stopping-impulse budget: the friction impulse may not exceed the
      // momentum it has to remove, otherwise one 2 ms step reverses the
      // velocity. L_ext only contains non-friction moments (normal + impulse).
      let jX = 0;
      let jZ = 0;
      let jY = 0;
      for (let index = 0; index < corners.length; index += 1) {
        const corner = corners[index];
        const armX = corner.contact[0] - cg[0];
        const armZ = corner.contact[2] - cg[2];
        jX += raw[index][0] * dt;
        jZ += raw[index][2] * dt;
        jY += (armZ * raw[index][0] - armX * raw[index][2]) * dt;
      }
      const pNowX = mass * bodyState.vx + externalTangent[0] * dt;
      const pNowZ = mass * bodyState.vz + externalTangent[2] * dt;
      const needPlanar = Math.hypot(pNowX, pNowZ);
      const havePlanar = Math.hypot(jX, jZ);
      const extYawMoment = normalMomentY + (impulseLeverRoad
        ? impulseLeverRoad[2] * impulse.forceRoad[0] - impulseLeverRoad[0] * impulse.forceRoad[2]
        : 0);
      const yawNow = inertiaY * yawRateRoad + extYawMoment * dt;
      // Only clamp when the friction impulse opposes the momentum it would
      // remove; otherwise it would scale a pure spin or a pure translation to
      // zero and stop the contact entirely.
      let kPlanar = 1;
      if (jX * pNowX + jZ * pNowZ < -1e-12 && havePlanar > 1e-12 && needPlanar < havePlanar) {
        kPlanar = needPlanar / havePlanar;
      }
      let kYaw = 1;
      // Only a real spin can reverse its sign within one step; a yaw impulse
      // acting on a body that is not spinning must not scale the friction to
      // zero (that would cancel the linear slide arrest).
      if (Math.abs(yawRateRoad) > SIM_ARREST_RATE && jY * yawNow < -1e-12 &&
          Math.abs(jY) > 1e-12 && Math.abs(yawNow) < Math.abs(jY)) {
        kYaw = Math.abs(yawNow) / Math.abs(jY);
      }
      const k = Math.min(kPlanar, kYaw);
      arrest.planar = kPlanar < 1;
      arrest.yaw = kYaw < 1;
      arrest.kPlanar = kPlanar;
      arrest.kYaw = kYaw;
      arrest.k = k;
      arrest.planarMoment = [pNowX, pNowZ];
      arrest.planarImpulse = [jX, jZ];
      arrest.yawMoment = yawNow;
      arrest.yawImpulse = jY;
      for (let index = 0; index < corners.length; index += 1) {
        recordFriction(corners[index], [raw[index][0] * k, 0, raw[index][2] * k]);
      }
      }
    }
  }

  // Populate lightweight tire summary for corners when in parking/HOLD mode so
  // breathing friction circles always reflect live corner normal load & capacity.
  for (let i = 0; i < corners.length; i += 1) {
    const corner = corners[i];
    if (corner.tire) continue;
    const f = corner.friction || [0, 0, 0];
    const muEff = typeof tireEffectiveMu === 'function'
      ? tireEffectiveMu(corner.force, frictionCoefficient, compound, i < 2 ? wF : wR)
      : frictionCoefficient;
    const fMax = corner.force > 1e-6 ? muEff * corner.force : 0;
    const fx = f[0] * bodyFwdX + f[2] * bodyFwdZ;
    const fy = f[0] * bodyRightX + f[2] * bodyRightZ;
    const u = fMax > 1e-6 ? Math.hypot(fx, fy) / fMax : 0;
    corner.tire = {
      fx,
      fy,
      fMax,
      muEff,
      usage: u,
      kappa: 0,
      alphaDeg: 0,
      status: corner.force <= 1 ? 'LIFT' : (u >= 0.90 ? 'SLIDE' : 'GRIP'),
      vLong: 0,
      vLat: 0,
      vWheel: wheelOmega[i] * wheelRadius,
      dFxDomega: 0,
      nextKappa: 0,
      nextSigmaY: 0
    };
  }

  if (impulse) {
    const impulsePoint = [cg[0] + impulseLeverRoad[0], cg[1] + impulseLeverRoad[1], cg[2] + impulseLeverRoad[2]];
    simApplyForceAt(sim, impulsePoint, impulse.forceRoad, 'impulse');
  }
  const moment = [
    accum.momentParts.normal[0] + accum.momentParts.friction[0] + accum.momentParts.impulse[0] + accum.momentParts.aero[0],
    accum.momentParts.normal[1] + accum.momentParts.friction[1] + accum.momentParts.impulse[1] + accum.momentParts.aero[1],
    accum.momentParts.normal[2] + accum.momentParts.friction[2] + accum.momentParts.impulse[2] + accum.momentParts.aero[2]
  ];
  const momentParts = accum.momentParts;
  delete sim._evalAccum;

  const stepIndex = Math.round(sim.time / dt);
  const branchName = useTireBranch && mode === 'SLIP' ? 'tire' : 'parking';
  const contactNext = {
    mode,
    branch: branchName,
    dwell: modeChanged ? 0 : previousContact.dwell,
    since: modeChanged ? sim.time : previousContact.since,
    changes: modeChanged ? previousContact.changes + 1 : previousContact.changes,
    lastChangeStep: modeChanged ? stepIndex : previousContact.lastChangeStep,
    reason: mode === 'SLIP' ? reason : null,
    slipSpeed: maxSlipSpeed,
    usage
  };

  // Planar body-frame G-forces (excluding road-normal vertical reaction).
  const accelRoadX = mode === 'HOLD' ? 0 : (force[0] / mass);
  const accelRoadZ = mode === 'HOLD' ? 0 : (force[2] / mass);
  const accelLongG = (accelRoadX * bodyFwdX + accelRoadZ * bodyFwdZ) / GRAVITY;
  const accelLatG = (accelRoadX * bodyRightX + accelRoadZ * bodyRightZ) / GRAVITY;

  return {
    force,
    moment,
    momentParts,
    aero,
    corners,
    frictionForces,
    cg,
    bodyPoint: bodyPoint.slice(),
    refPos,
    euler,
    omegaRoad,
    velocity,
    bodyFwdX,
    bodyFwdZ,
    bodyRightX,
    bodyRightZ,
    bodyForwardSpeed,
    accelLongG,
    accelLatG,
    sumNormal,
    normalMomentY,
    externalTangent,
    demand,
    capacity: holdCapacity,
    holding: mode === 'HOLD',
    sliding: mode === 'SLIP',
    tireBranch: branchName === 'tire',
    throttleEff,
    brakeEff,
    torques,
    maneuverControls,
    contactNext,
    arrest,
    impulse,
    atRest,
    degraded,
    solverOk: corners.every((corner) => !corner.solved || corner.solved.ok)
  };
}

/* ------------------------------ integration ------------------------------ */

function simIntegrate(sim, dt) {
  const bodyState = sim.state;
  const reference = sim.reference;

  // Apply scripted maneuver steering to the real rack linkage before evaluating forces.
  const activeExc = simActiveExcitation(sim);
  if (activeExc && activeExc.category === 'maneuver' && typeof excitationEvaluate === 'function') {
    if (!(activeExc.params && activeExc.params.speedHold)) {
      sim.maneuverAlteredSpeed = true;
    }
    const preExc = excitationEvaluate(activeExc, sim.time, { wheelbase: reference.dims.L });
    if (preExc.controls && Number.isFinite(preExc.controls.steerDeg)) {
      const baseSteer = (sim.trim && sim.trim.u0 && Number.isFinite(sim.trim.u0.steerDeg)) ? sim.trim.u0.steerDeg : 0;
      const targetSteer = clamp(baseSteer + preExc.controls.steerDeg, -18, 18);
      const prevSteer = Number.isFinite(sim.steerApplied) ? sim.steerApplied : 0;
      if (Math.abs(targetSteer - prevSteer) > 1e-6) {
        if (reference.suspension) {
          if (Math.abs(targetSteer) < 1e-9) {
            sim.rackShift = 0;
          } else {
            const point = simReferencePoint(sim);
            _evalQuat.x = bodyState.qx;
            _evalQuat.y = bodyState.qy;
            _evalQuat.z = bodyState.qz;
            _evalQuat.w = bodyState.qw;
            const prevRack = Number.isFinite(sim.rackShift) ? sim.rackShift : 0;
            const slope = Number.isFinite(sim._rackSlope) ? sim._rackSlope : 0.1035;
            const hintShift = clamp(prevRack + (targetSteer - prevSteer) * DEG * slope, -0.06, 0.06);
            const nextRack = suspRackForSteer(
              reference.suspension.corners,
              point,
              _evalQuat,
              targetSteer * DEG,
              hintShift,
              sim.cornerSeed
            );
            const dSteerRad = (targetSteer - prevSteer) * DEG;
            if (Math.abs(dSteerRad) > 1e-6) {
              const estSlope = (nextRack - prevRack) / dSteerRad;
              if (Number.isFinite(estSlope) && estSlope > 0.03 && estSlope < 0.35) {
                sim._rackSlope = estSlope;
              }
            }
            sim.rackShift = nextRack;
          }
        }
        sim.steerApplied = targetSteer;
      }
    }
  }

  const evaluation = simEvaluate(sim, dt);
  const mass = reference.mass;
  const inertia = reference.inertia;
  const q = [bodyState.qw, bodyState.qx, bodyState.qy, bodyState.qz];

  // B1-1: bodyState.x/y/z is the centre of mass, so F/m is already the CG
  // acceleration and the moment about the CG drives the rotation directly.
  const accel = [evaluation.force[0] / mass, evaluation.force[1] / mass, evaluation.force[2] / mass];
  const momentBody = simQuatRotateInverse(q, evaluation.moment);
  const omega = [bodyState.wx, bodyState.wy, bodyState.wz];
  const inertiaMoment = [inertia.Ixx * omega[0], inertia.Iyy * omega[1], inertia.Izz * omega[2]];
  const gyroscopic = simCross(omega, inertiaMoment);
  const alpha = [
    (momentBody[0] - gyroscopic[0]) / inertia.Ixx,
    (momentBody[1] - gyroscopic[1]) / inertia.Iyy,
    (momentBody[2] - gyroscopic[2]) / inertia.Izz
  ];

  if (evaluation.holding) {
    accel[0] = 0;
    accel[2] = 0;
  }

  const vxBefore = bodyState.vx;
  const vzBefore = bodyState.vz;
  bodyState.vx += accel[0] * dt;
  bodyState.vy += accel[1] * dt;
  bodyState.vz += accel[2] * dt;
  bodyState.wx += alpha[0] * dt;
  bodyState.wy += alpha[1] * dt;
  bodyState.wz += alpha[2] * dt;

  // Integrate four-wheel spin & commit relaxation-length slip states when in tire branch.
  if (evaluation.tireBranch && evaluation.torques && typeof drivelineStepWheel === 'function') {
    const wheelR = reference.dims && reference.dims.R > 0.05 ? reference.dims.R : 0.355;
    const inertias = typeof WHEEL_INERTIA !== 'undefined' ? WHEEL_INERTIA : [1.15, 1.15, 1.45, 1.45];
    if (!bodyState.wheelOmega) bodyState.wheelOmega = [0, 0, 0, 0];
    if (!bodyState.wheelAngle) bodyState.wheelAngle = [0, 0, 0, 0];
    if (!sim.tireState) sim.tireState = { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] };
    for (let i = 0; i < 4; i += 1) {
      const corner = evaluation.corners[i];
      const t = corner.tire;
      const wStep = drivelineStepWheel(
        bodyState.wheelOmega[i],
        evaluation.torques.drive[i],
        evaluation.torques.brakeCap[i],
        t.fx,
        corner.force,
        wheelR,
        inertias[i],
        t.dFxDomega,
        t.vLong,
        dt,
        _wheelStepScratch
      );
      bodyState.wheelOmega[i] = wStep.omega;
      bodyState.wheelAngle[i] += wStep.omega * dt;
      sim.tireState.kappa[i] = t.nextKappa;
      sim.tireState.sigmaY[i] = t.nextSigmaY;
    }
    // Braking zero-crossing clamp for vehicle planar velocity so braking to rest never reverses.
    // Never freeze a vehicle on an over-capacity slope/bank where external tangential demand
    // exceeds total available tire peak friction.
    if (evaluation.brakeEff > 0.05 && evaluation.throttleEff <= 1e-6) {
      let tirePeakSum = 0;
      for (let i = 0; i < evaluation.corners.length; i += 1) {
        const ct = evaluation.corners[i].tire;
        if (ct && Number.isFinite(ct.fMax)) tirePeakSum += ct.fMax;
      }
      const canHoldDemand = tirePeakSum > 1e-6 && evaluation.demand <= tirePeakSum;
      const preSpd = Math.hypot(vxBefore, vzBefore);
      const dot = vxBefore * bodyState.vx + vzBefore * bodyState.vz;
      const trueZeroCross = preSpd > 1e-6 && dot < 0;
      if (preSpd < 0.8 && (trueZeroCross || (canHoldDemand && (dot <= 0 || Math.hypot(bodyState.vx, bodyState.vz) < 0.02)))) {
        bodyState.vx = 0;
        bodyState.vz = 0;
        if (canHoldDemand && Math.abs(evaluation.omegaRoad[1]) < 0.25) simSetRoadYawRate(bodyState, q, 0);
      }
    }
  } else if (evaluation.holding) {
    if (bodyState.wheelOmega) {
      bodyState.wheelOmega[0] = 0; bodyState.wheelOmega[1] = 0; bodyState.wheelOmega[2] = 0; bodyState.wheelOmega[3] = 0;
    }
    if (sim.tireState) {
      sim.tireState.kappa[0] = 0; sim.tireState.kappa[1] = 0; sim.tireState.kappa[2] = 0; sim.tireState.kappa[3] = 0;
      sim.tireState.sigmaY[0] = 0; sim.tireState.sigmaY[1] = 0; sim.tireState.sigmaY[2] = 0; sim.tireState.sigmaY[3] = 0;
    }
  }

  if (evaluation.holding) {
    bodyState.vx = 0;
    bodyState.vz = 0;
    simSetRoadYawRate(bodyState, q, evaluation.omegaRoad[1]);
  } else if (evaluation.arrest) {
    // B2-1: the clamped friction impulse is enough to stop the planar or yaw
    // motion this step; project the component to zero instead of overshooting.
    if (evaluation.arrest.planar) {
      bodyState.vx = 0;
      bodyState.vz = 0;
    }
    if (evaluation.arrest.yaw) simSetRoadYawRate(bodyState, q, 0);
  }

  // Coulomb friction must not integrate through zero within one low-speed
  // substep. Check each component independently, including the legacy
  // per-corner fallback and road-frame yaw rather than bodyState.wy.
  if (evaluation.sliding && evaluation.arrest && evaluation.arrest.lowSpeed) {
    if (Math.abs(evaluation.velocity[0]) > 1e-12 && evaluation.velocity[0] * bodyState.vx < 0) bodyState.vx = 0;
    if (Math.abs(evaluation.velocity[2]) > 1e-12 && evaluation.velocity[2] * bodyState.vz < 0) bodyState.vz = 0;
    const omegaAfter = simQuatRotate(q, [bodyState.wx, bodyState.wy, bodyState.wz]);
    if (Math.abs(evaluation.omegaRoad[1]) > 1e-12 && evaluation.omegaRoad[1] * omegaAfter[1] < 0) {
      simSetRoadYawRate(bodyState, q, 0);
    }
  }

  const linearSpeed = Math.hypot(bodyState.vx, bodyState.vy, bodyState.vz);
  if (linearSpeed > SIM_LINEAR_LIMIT) {
    const scale = SIM_LINEAR_LIMIT / linearSpeed;
    bodyState.vx *= scale;
    bodyState.vy *= scale;
    bodyState.vz *= scale;
  }
  const angularSpeed = Math.hypot(bodyState.wx, bodyState.wy, bodyState.wz);
  if (angularSpeed > SIM_ANGULAR_LIMIT) {
    const scale = SIM_ANGULAR_LIMIT / angularSpeed;
    bodyState.wx *= scale;
    bodyState.wy *= scale;
    bodyState.wz *= scale;
  }

  bodyState.x += bodyState.vx * dt;
  bodyState.y += bodyState.vy * dt;
  bodyState.z += bodyState.vz * dt;

  const derivative = simQuatDerivative(q, [bodyState.wx, bodyState.wy, bodyState.wz]);
  let nextQ = simQuatNormalize([
    q[0] + derivative[0] * dt,
    q[1] + derivative[1] * dt,
    q[2] + derivative[2] * dt,
    q[3] + derivative[3] * dt
  ]);
  if (evaluation.holding) {
    const nextEuler = simEulerFromQuat(nextQ);
    nextQ = simQuatFromEuler(evaluation.euler.yaw, nextEuler.pitch, nextEuler.roll);
  }
  bodyState.qw = nextQ[0];
  bodyState.qx = nextQ[1];
  bodyState.qy = nextQ[2];
  bodyState.qz = nextQ[3];

  // Centre-of-mass bounds: tight rig deck in 'rig' mode, wide proving ground in 'provingGround'.
  const boundX = reference.source && reference.source.venue === 'provingGround' ? SIM_PROVING_BOUND : SIM_BOUND_X;
  const boundZ = reference.source && reference.source.venue === 'provingGround' ? SIM_PROVING_BOUND : SIM_BOUND_Z;
  let hitBoundary = false;
  if (Math.abs(bodyState.x) > boundX) {
    bodyState.x = Math.sign(bodyState.x) * boundX;
    bodyState.vx = 0;
    bodyState.vz = 0;
    hitBoundary = true;
    sim.flags.boundary = true;
  }
  if (Math.abs(bodyState.z) > boundZ) {
    bodyState.z = Math.sign(bodyState.z) * boundZ;
    bodyState.vx = 0;
    bodyState.vz = 0;
    hitBoundary = true;
    sim.flags.boundary = true;
  }
  if (hitBoundary) {
    simSetRoadYawRate(bodyState, [bodyState.qw, bodyState.qx, bodyState.qy, bodyState.qz], 0);
    if (bodyState.wheelOmega) {
      bodyState.wheelOmega[0] = 0;
      bodyState.wheelOmega[1] = 0;
      bodyState.wheelOmega[2] = 0;
      bodyState.wheelOmega[3] = 0;
    }
  }

  const finite = [
    bodyState.x, bodyState.y, bodyState.z,
    bodyState.vx, bodyState.vy, bodyState.vz,
    bodyState.qw, bodyState.qx, bodyState.qy, bodyState.qz,
    bodyState.wx, bodyState.wy, bodyState.wz
  ].every(Number.isFinite) && (!bodyState.wheelOmega || bodyState.wheelOmega.every(Number.isFinite));
  if (!finite) {
    sim.flags.finite = false;
    sim.flags.recovered = true;
    sim.state = simEquilibriumState(reference);
    sim.tireState = { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] };
    sim.cornerSeed = [null, null, null, null];
    sim.cornerRatio = [null, null, null, null];
    sim.contact = simContactState();
    sim.solverDegraded = false;
    sim.solverFailed = false;
    sim.solverFailureSteps = 0;
    sim.impulse = null;
    simSyncPrevVisual(sim);
    // simAdvance owns the accumulator. Keep its non-negative backlog intact so
    // the outer fixed-step loop accounts for every accepted or dropped second.
  }

  if (evaluation.degraded) {
    sim.solverDegraded = true;
    sim.solverFailureSteps += 1;
    if (sim.solverFailureSteps >= 10) sim.solverFailed = true;
  } else {
    sim.solverDegraded = false;
    sim.solverFailureSteps = 0;
  }

  // B2-1: SLIP -> HOLD after SIM_ARREST_DWELL consecutive arrested substeps.
  const contactNext = evaluation.contactNext;
  if (contactNext.mode === 'SLIP') {
    const speed = Math.hypot(bodyState.vx, bodyState.vz);
    const qPost = [bodyState.qw, bodyState.qx, bodyState.qy, bodyState.qz];
    const omegaPost = simQuatRotate(qPost, [bodyState.wx, bodyState.wy, bodyState.wz]);
    let slip = 0;
    for (const corner of evaluation.corners) {
      const arm = [corner.contact[0] - bodyState.x, corner.contact[1] - bodyState.y, corner.contact[2] - bodyState.z];
      const vx = bodyState.vx + omegaPost[1] * arm[2];
      const vz = bodyState.vz - omegaPost[1] * arm[0];
      slip = Math.max(slip, Math.hypot(vx, vz));
    }
    contactNext.slipSpeed = slip;
    let effectiveCapacity = evaluation.capacity;
    if (evaluation.tireBranch) {
      let tirePeakSum = 0;
      for (let i = 0; i < evaluation.corners.length; i += 1) {
        const ct = evaluation.corners[i].tire;
        if (ct && Number.isFinite(ct.fMax)) tirePeakSum += ct.fMax;
      }
      effectiveCapacity = tirePeakSum;
    }
    const canPark = evaluation.demand <= effectiveCapacity * (1 - SIM_HOLD_HYSTERESIS);
    const wheelRPost = reference.dims && reference.dims.R > 0.05 ? reference.dims.R : 0.355;
    const wheelPostSpeed = bodyState.wheelOmega
      ? Math.max(
        Math.abs(bodyState.wheelOmega[0]), Math.abs(bodyState.wheelOmega[1]),
        Math.abs(bodyState.wheelOmega[2]), Math.abs(bodyState.wheelOmega[3])
      ) * wheelRPost
      : 0;
    const unpowered = evaluation.throttleEff <= 1e-6 && !evaluation.maneuverControls;
    const tireBrakedArrest = evaluation.tireBranch && evaluation.brakeEff > 0.05 && evaluation.throttleEff <= 1e-6 &&
      speed <= 0.03 && Math.abs(omegaPost[1]) <= 0.03 && wheelPostSpeed <= 0.03 && canPark;
    if ((speed <= SIM_ARREST_SPEED && Math.abs(omegaPost[1]) <= SIM_ARREST_RATE &&
        slip <= SIM_ARREST_SPEED && wheelPostSpeed <= SIM_ARREST_SPEED && canPark && unpowered) || tireBrakedArrest) {
      contactNext.dwell += 1;
    } else {
      contactNext.dwell = 0;
    }
    if (contactNext.dwell >= SIM_ARREST_DWELL) {
      contactNext.mode = 'HOLD';
      contactNext.branch = 'parking';
      contactNext.since = sim.time + dt;
      contactNext.changes += 1;
      contactNext.lastChangeStep = Math.round((sim.time + dt) / dt);
      contactNext.reason = null;
      bodyState.vx = 0;
      bodyState.vz = 0;
      simSetRoadYawRate(bodyState, qPost, 0);
      if (bodyState.wheelOmega) {
        bodyState.wheelOmega[0] = 0; bodyState.wheelOmega[1] = 0; bodyState.wheelOmega[2] = 0; bodyState.wheelOmega[3] = 0;
      }
      if (sim.tireState) {
        sim.tireState.kappa[0] = 0; sim.tireState.kappa[1] = 0; sim.tireState.kappa[2] = 0; sim.tireState.kappa[3] = 0;
        sim.tireState.sigmaY[0] = 0; sim.tireState.sigmaY[1] = 0; sim.tireState.sigmaY[2] = 0; sim.tireState.sigmaY[3] = 0;
      }
    }
  }
  sim.flags.holding = contactNext.mode === 'HOLD';
  sim.flags.sliding = contactNext.mode === 'SLIP';
  sim.time += dt;
  sim.stepCount = (sim.stepCount || 0) + 1;
  if (sim.impulse && sim.time >= sim.impulse.until) sim.impulse = null;
  if (sim.excitation && sim.time >= sim.excitation.startTime + sim.excitation.duration) {
    if (sim.excitation.loop) {
      if (!sim.excitation._tailEntered) {
        sim.excitation._tailEntered = true;
        if (sim.excitation.category === 'maneuver') {
          sim._rackSlope = null;
          simCalibrateRack(sim);
        }
      }
    } else {
      const endedCategory = sim.excitation.category;
      sim.excitation = null;
      if (endedCategory === 'maneuver') {
        sim._rackSlope = null;
        simCalibrateRack(sim);
      }
    }
  }
  return evaluation;
}

function simCloneTrim(trim) {
  if (!trim || typeof trim !== 'object') return null;
  return Object.assign({}, trim, {
    u0: trim.u0 ? Object.assign({}, trim.u0) : null,
    x0: trim.x0 ? Object.assign({}, trim.x0, {
      wheelOmega: Array.isArray(trim.x0.wheelOmega) ? trim.x0.wheelOmega.slice() : trim.x0.wheelOmega,
      kappa: Array.isArray(trim.x0.kappa) ? trim.x0.kappa.slice() : trim.x0.kappa,
      sigmaY: Array.isArray(trim.x0.sigmaY) ? trim.x0.sigmaY.slice() : trim.x0.sigmaY
    }) : null,
    aero: trim.aero ? Object.assign({}, trim.aero) : null,
    rideHeightMm: trim.rideHeightMm ? Object.assign({}, trim.rideHeightMm) : null
  });
}

function simCaptureReplaySnapshot(sim, evaluation) {
  if (!sim || !sim.state) return null;
  const st = sim.state;
  const corners = evaluation && Array.isArray(evaluation.corners) ? evaluation.corners : null;
  const tire = sim.tireState || { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] };
  const exc = sim.excitation ? Object.assign({}, sim.excitation, {
    params: sim.excitation.params ? Object.assign({}, sim.excitation.params) : null
  }) : null;
  const imp = sim.impulse ? Object.assign({}, sim.impulse, {
    forceRoad: Array.isArray(sim.impulse.forceRoad) ? sim.impulse.forceRoad.slice() : [0, 0, 0],
    offset: Array.isArray(sim.impulse.offset) ? sim.impulse.offset.slice() : null
  }) : null;
  const cornerSeed = Array.isArray(sim.cornerSeed)
    ? sim.cornerSeed.map((s) => (s ? { thL: s.thL, thU: s.thU, spin: s.spin, rockerAngle: s.rockerAngle } : null))
    : [null, null, null, null];
  const cornerRatio = Array.isArray(sim.cornerRatio) ? sim.cornerRatio.slice() : [null, null, null, null];
  return {
    t: sim.time,
    stepCount: sim.stepCount || 0,
    geometryRevision: sim.geometryRevision,
    physicsSignature: sim.reference && sim.reference.physicsSignature ? sim.reference.physicsSignature : '',
    state: {
      x: st.x, y: st.y, z: st.z,
      vx: st.vx, vy: st.vy, vz: st.vz,
      qw: st.qw, qx: st.qx, qy: st.qy, qz: st.qz,
      wx: st.wx, wy: st.wy, wz: st.wz,
      wheelOmega: st.wheelOmega ? st.wheelOmega.slice() : [0, 0, 0, 0],
      wheelAngle: st.wheelAngle ? st.wheelAngle.slice() : [0, 0, 0, 0]
    },
    tireState: {
      kappa: tire.kappa ? tire.kappa.slice() : [0, 0, 0, 0],
      sigmaY: tire.sigmaY ? tire.sigmaY.slice() : [0, 0, 0, 0]
    },
    driverInput: sim.driverInput
      ? { throttle: sim.driverInput.throttle, brake: sim.driverInput.brake }
      : { throttle: 0, brake: 0 },
    rackShift: sim.rackShift || 0,
    steerApplied: sim.steerApplied || 0,
    contact: sim.contact ? Object.assign({}, sim.contact) : simContactState(),
    maneuverAlteredSpeed: Boolean(sim.maneuverAlteredSpeed),
    trim: simCloneTrim(sim.trim),
    excitation: exc,
    impulse: imp,
    roadHeight: corners ? [corners[0].roadY, corners[1].roadY, corners[2].roadY, corners[3].roadY] : [0, 0, 0, 0],
    roadVel: corners ? [corners[0].roadVelY, corners[1].roadVelY, corners[2].roadVelY, corners[3].roadVelY] : [0, 0, 0, 0],
    flags: sim.flags ? Object.assign({}, sim.flags) : { holding: true, sliding: false, finite: true, boundary: false, recovered: false },
    solverDegraded: Boolean(sim.solverDegraded),
    solverFailed: Boolean(sim.solverFailed),
    cornerSeed,
    cornerRatio
  };
}

function simStep(sim, dt = SIM_DT) {
  if (!sim || !sim.state) return null;
  simSyncPrevVisual(sim);
  const evaluation = simIntegrate(sim, dt);
  if (evaluation && evaluation.contactNext) sim.contact = evaluation.contactNext;
  if (sim.excitation && sim.excitation.loop) {
    simAdvanceExcitationLoop(sim);
  }
  if (typeof sim.onSample === 'function' && evaluation && (sim.stepCount % SIM_SAMPLE_STRIDE === 0)) {
    // Evaluate post-integration state & time non-destructively (strictly
    // restoring cornerSeed & cornerRatio for O1) so Oscilloscope scalar traces
    // and Replay Freeze-Frame snapshots correspond to the exact same instant.
    const hasSeed = Array.isArray(sim.cornerSeed);
    const seed0 = hasSeed ? sim.cornerSeed[0] : null;
    const seed1 = hasSeed ? sim.cornerSeed[1] : null;
    const seed2 = hasSeed ? sim.cornerSeed[2] : null;
    const seed3 = hasSeed ? sim.cornerSeed[3] : null;
    const hasRatio = Array.isArray(sim.cornerRatio);
    const ratio0 = hasRatio ? sim.cornerRatio[0] : null;
    const ratio1 = hasRatio ? sim.cornerRatio[1] : null;
    const ratio2 = hasRatio ? sim.cornerRatio[2] : null;
    const ratio3 = hasRatio ? sim.cornerRatio[3] : null;
    let sampleEval = evaluation;
    let replaySnap = null;
    try {
      replaySnap = simCaptureReplaySnapshot(sim, null);
      sampleEval = simEvaluate(sim, dt);
      if (replaySnap && sampleEval && Array.isArray(sampleEval.corners)) {
        const sc = sampleEval.corners;
        replaySnap.roadHeight = [sc[0].roadY, sc[1].roadY, sc[2].roadY, sc[3].roadY];
        replaySnap.roadVel = [sc[0].roadVelY, sc[1].roadVelY, sc[2].roadVelY, sc[3].roadVelY];
      }
    } finally {
      if (hasSeed) {
        sim.cornerSeed[0] = seed0;
        sim.cornerSeed[1] = seed1;
        sim.cornerSeed[2] = seed2;
        sim.cornerSeed[3] = seed3;
      }
      if (hasRatio) {
        sim.cornerRatio[0] = ratio0;
        sim.cornerRatio[1] = ratio1;
        sim.cornerRatio[2] = ratio2;
        sim.cornerRatio[3] = ratio3;
      }
    }
    const corners = sampleEval.corners;
    const rhFBase = typeof DESIGN_RIDE_HEIGHT_F === 'number' ? DESIGN_RIDE_HEIGHT_F : 30;
    const rhRBase = typeof DESIGN_RIDE_HEIGHT_R === 'number' ? DESIGN_RIDE_HEIGHT_R : 45;
    const rhF = rhFBase + 0.5 * (corners[0].cornerRelY + corners[1].cornerRelY) * 1000;
    const rhR = rhRBase + 0.5 * (corners[2].cornerRelY + corners[3].cornerRelY) * 1000;
    const wheelR = sim.reference && sim.reference.dims && sim.reference.dims.R > 0.05 ? sim.reference.dims.R : 0.355;
    const wOm = sim.state.wheelOmega || [0, 0, 0, 0];
    const speedKph = Math.hypot(sim.state.vx, sim.state.vz) * 3.6;
    const alphaF = 0.5 * ((corners[0].tire ? corners[0].tire.alphaDeg : 0) + (corners[1].tire ? corners[1].tire.alphaDeg : 0));
    const alphaR = 0.5 * ((corners[2].tire ? corners[2].tire.alphaDeg : 0) + (corners[3].tire ? corners[3].tire.alphaDeg : 0));
    const understeerDeg = (speedKph > 10 && Math.max(Math.abs(alphaF), Math.abs(alphaR)) > 0.4)
      ? (Math.abs(alphaF) - Math.abs(alphaR))
      : 0;
    let lockWheel = null;
    for (let i = 0; i < 4; i += 1) {
      if (corners[i].tire && corners[i].tire.status === 'LOCK') {
        lockWheel = corners[i].key;
        break;
      }
    }
    sim.onSample({
      t: sim.time,
      heaveMm: sampleEval.refPos.y * 1000,
      pitchDeg: sampleEval.euler.pitch * RAD,
      rollDeg: sampleEval.euler.roll * RAD,
      rhF,
      rhR,
      loads: [corners[0].force, corners[1].force, corners[2].force, corners[3].force],
      roadMm: [corners[0].roadY * 1000, corners[1].roadY * 1000, corners[2].roadY * 1000, corners[3].roadY * 1000],
      travelMm: [-corners[0].cornerRelY * 1000, -corners[1].cornerRelY * 1000, -corners[2].cornerRelY * 1000, -corners[3].cornerRelY * 1000],
      remGapMm: [corners[0].remainingGapMm, corners[1].remainingGapMm, corners[2].remainingGapMm, corners[3].remainingGapMm],
      springF: [corners[0].springForce, corners[1].springForce, corners[2].springForce, corners[3].springForce],
      damperF: [corners[0].dampingForce, corners[1].dampingForce, corners[2].dampingForce, corners[3].dampingForce],
      arbF: [corners[0].arbForce, corners[1].arbForce, corners[2].arbForce, corners[3].arbForce],
      bumpF: [corners[0].bumpStopForce, corners[1].bumpStopForce, corners[2].bumpStopForce, corners[3].bumpStopForce],
      speedKph,
      wheelKph: [wOm[0] * wheelR * 3.6, wOm[1] * wheelR * 3.6, wOm[2] * wheelR * 3.6, wOm[3] * wheelR * 3.6],
      accelLongG: sampleEval.accelLongG || 0,
      accelLatG: sampleEval.accelLatG || 0,
      yawRateDeg: sampleEval.omegaRoad[1] * RAD,
      understeerDeg,
      lockWheel,
      steerDeg: sim.steerApplied || 0,
      downforceN: sampleEval.aero ? sampleEval.aero.downforceN : 0,
      dragN: sampleEval.aero ? sampleEval.aero.dragN : 0,
      posX: sim.state.x,
      posZ: sim.state.z,
      lifted: corners[0].force <= 1 || corners[1].force <= 1 || corners[2].force <= 1 || corners[3].force <= 1,
      bottomed: rhF <= 0 || rhR <= 0 ||
        corners[0].remainingGapMm <= 0 || corners[1].remainingGapMm <= 0 ||
        corners[2].remainingGapMm <= 0 || corners[3].remainingGapMm <= 0,
      excitationActive: Boolean(sim.excitation || sim.impulse),
      replay: replaySnap
    });
  }
  return evaluation;
}

function simRunFor(sim, seconds, dt = SIM_DT) {
  const steps = Math.max(0, Math.round(seconds / dt));
  for (let i = 0; i < steps; i += 1) simStep(sim, dt);
  return sim;
}

function simAdvance(sim, frameDt) {
  if (!sim || !sim.running || !sim.state) return 0;
  const wallDt = Number.isFinite(frameDt) && frameDt > 0 ? frameDt : 0;
  const accepted = Math.min(wallDt, SIM_MAX_FRAME_DT);
  const prevAcc = sim.accumulator;
  sim.accumulator += accepted;
  let dropped = wallDt - accepted;
  if (sim.accumulator > SIM_MAX_BACKLOG) {
    dropped += sim.accumulator - SIM_MAX_BACKLOG;
    sim.accumulator = SIM_MAX_BACKLOG;
  }
  let steps = 0;
  while (sim.accumulator >= SIM_DT && steps < SIM_MAX_SUBSTEPS) {
    simStep(sim, SIM_DT);
    sim.accumulator -= SIM_DT;
    steps += 1;
  }
  sim.lastSubsteps = steps;
  sim.lastFrameDt = wallDt;
  sim.lastAdvance = steps * SIM_DT;
  sim.droppedTime = (sim.droppedTime || 0) + dropped;
  if (wallDt > 0) {
    if (wallDt < SIM_DT && steps <= 1) {
      const progressed = sim.lastAdvance + (sim.accumulator - prevAcc);
      sim.timeScale = Math.max(0, progressed / wallDt);
    } else {
      sim.timeScale = sim.lastAdvance / wallDt;
    }
  } else {
    sim.timeScale = 1;
  }
  return steps;
}

/* ------------------------------ live model ------------------------------ */

function simBuildModel(sim, source = state, options = null) {
  const reference = sim.reference || computeStatic(source);
  const st = sim.state;
  const origTime = sim.time;
  const useInterp = Boolean(
    options &&
    Number.isFinite(options.alpha) &&
    options.alpha < 1 - 1e-6 &&
    sim.prevVisual &&
    st
  );
  let savedX = 0, savedY = 0, savedZ = 0;
  let savedQw = 1, savedQx = 0, savedQy = 0, savedQz = 0;
  let savedWa0 = 0, savedWa1 = 0, savedWa2 = 0, savedWa3 = 0;
  if (useInterp) {
    const a = clamp(options.alpha, 0, 1);
    const pv = sim.prevVisual;
    savedX = st.x; savedY = st.y; savedZ = st.z;
    savedQw = st.qw; savedQx = st.qx; savedQy = st.qy; savedQz = st.qz;
    st.x = pv.x + (savedX - pv.x) * a;
    st.y = pv.y + (savedY - pv.y) * a;
    st.z = pv.z + (savedZ - pv.z) * a;
    const dot = pv.qw * savedQw + pv.qx * savedQx + pv.qy * savedQy + pv.qz * savedQz;
    const sign = dot < 0 ? -1 : 1;
    let qw = pv.qw + (sign * savedQw - pv.qw) * a;
    let qx = pv.qx + (sign * savedQx - pv.qx) * a;
    let qy = pv.qy + (sign * savedQy - pv.qy) * a;
    let qz = pv.qz + (sign * savedQz - pv.qz) * a;
    const qLen = Math.hypot(qw, qx, qy, qz) || 1;
    st.qw = qw / qLen; st.qx = qx / qLen; st.qy = qy / qLen; st.qz = qz / qLen;
    if (st.wheelAngle && pv.wheelAngle) {
      savedWa0 = st.wheelAngle[0]; savedWa1 = st.wheelAngle[1];
      savedWa2 = st.wheelAngle[2]; savedWa3 = st.wheelAngle[3];
      st.wheelAngle[0] = pv.wheelAngle[0] + (savedWa0 - pv.wheelAngle[0]) * a;
      st.wheelAngle[1] = pv.wheelAngle[1] + (savedWa1 - pv.wheelAngle[1]) * a;
      st.wheelAngle[2] = pv.wheelAngle[2] + (savedWa2 - pv.wheelAngle[2]) * a;
      st.wheelAngle[3] = pv.wheelAngle[3] + (savedWa3 - pv.wheelAngle[3]) * a;
    }
    sim.time = pv.time + (origTime - pv.time) * a;
  }
  // Telemetry/model reads must not perturb the solver seed bus (O1).  Keep a
  // scalar snapshot and restore it in place; a slice() per corner per frame
  // is pure allocation on the hot path.
  const hasSeed = Array.isArray(sim.cornerSeed);
  const seed0 = hasSeed ? sim.cornerSeed[0] : null;
  const seed1 = hasSeed ? sim.cornerSeed[1] : null;
  const seed2 = hasSeed ? sim.cornerSeed[2] : null;
  const seed3 = hasSeed ? sim.cornerSeed[3] : null;
  const hasRatio = Array.isArray(sim.cornerRatio);
  const ratio0 = hasRatio ? sim.cornerRatio[0] : null;
  const ratio1 = hasRatio ? sim.cornerRatio[1] : null;
  const ratio2 = hasRatio ? sim.cornerRatio[2] : null;
  const ratio3 = hasRatio ? sim.cornerRatio[3] : null;
  let evaluation;
  let state;
  let wheelAngleSnapshot;
  try {
    evaluation = simEvaluate(sim);
    state = {
      x: st.x, y: st.y, z: st.z,
      vx: st.vx, vy: st.vy, vz: st.vz,
      qw: st.qw, qx: st.qx, qy: st.qy, qz: st.qz,
      wx: st.wx, wy: st.wy, wz: st.wz,
      wheelOmega: st.wheelOmega,
      wheelAngle: st.wheelAngle ? st.wheelAngle.slice() : [0, 0, 0, 0]
    };
    wheelAngleSnapshot = state.wheelAngle;
  } finally {
    if (useInterp) {
      st.x = savedX; st.y = savedY; st.z = savedZ;
      st.qw = savedQw; st.qx = savedQx; st.qy = savedQy; st.qz = savedQz;
      if (st.wheelAngle) {
        st.wheelAngle[0] = savedWa0; st.wheelAngle[1] = savedWa1;
        st.wheelAngle[2] = savedWa2; st.wheelAngle[3] = savedWa3;
      }
      sim.time = origTime;
    }
    if (hasSeed) {
      sim.cornerSeed[0] = seed0;
      sim.cornerSeed[1] = seed1;
      sim.cornerSeed[2] = seed2;
      sim.cornerSeed[3] = seed3;
    }
    if (hasRatio) {
      sim.cornerRatio[0] = ratio0;
      sim.cornerRatio[1] = ratio1;
      sim.cornerRatio[2] = ratio2;
      sim.cornerRatio[3] = ratio3;
    }
  }
  const euler = evaluation.euler;
  const q = [state.qw, state.qx, state.qy, state.qz];
  const corners = evaluation.corners;
  const cornerCount = corners.length;
  const loads = new Array(cornerCount);
  const rawLoads = new Array(cornerCount);
  const contactPoints = new Array(cornerCount);
  const wheelCenters = new Array(cornerCount);
  let sumLoads = 0;
  let frontLoad = 0;
  let rearLoad = 0;
  let leftLoad = 0;
  let rightLoad = 0;
  let liftedCount = 0;
  let normalMomentX = 0;
  let normalMomentZ = 0;
  for (let i = 0; i < cornerCount; i += 1) {
    const corner = corners[i];
    const load = corner.force;
    const rawLoad = corner.rawForce;
    loads[i] = load;
    rawLoads[i] = rawLoad;
    sumLoads += load;
    if (i < 2) frontLoad += load;
    else rearLoad += load;
    if (i % 2 === 0) leftLoad += load;
    else rightLoad += load;
    if (rawLoad < -1e-6) liftedCount += 1;
    const contactPoint = {
      x: corner.contact[0],
      y: corner.contact[1],
      z: corner.contact[2]
    };
    contactPoints[i] = contactPoint;
    wheelCenters[i] = {
      x: corner.wheelPos[0],
      y: corner.wheelPos[1],
      z: corner.wheelPos[2]
    };
    normalMomentX += load * contactPoint.x;
    normalMomentZ += load * contactPoint.z;
  }
  const maxLoad = Math.max(...loads);
  const minLoad = Math.min(...loads);
  const denom = sumLoads > 1e-9 ? sumLoads : 1;
  const frontShare = frontLoad / denom;
  const leftShare = leftLoad / denom;
  const vertical = [
    reference.frame.gravityLocal.x,
    reference.frame.gravityLocal.y,
    reference.frame.gravityLocal.z
  ];
  const verticalLength = Math.hypot(vertical[0], vertical[1], vertical[2]) || 1;
  const down = [vertical[0] / verticalLength, vertical[1] / verticalLength, vertical[2] / verticalLength];
  const cg = evaluation.cg;
  const projectionT = Math.abs(down[1]) > 1e-9 ? -cg[1] / down[1] : 0;
  const px = cg[0] + projectionT * down[0];
  const pz = cg[2] + projectionT * down[2];
  const motionRatio = reference.motionRatio;
  const designRow = reference.suspension ? reference.suspension.design : null;
  const refPos = evaluation.refPos;
  const qax = state.qx;
  const qay = state.qy;
  const qaz = state.qz;
  const qaw = state.qw;
  const solved = new Array(cornerCount);
  for (let i = 0; i < cornerCount; i += 1) {
    const corner = corners[i];
    if (!corner.solved) {
      solved[i] = null;
      continue;
    }
    const solvedCorner = corner.solved;
    const qbx = solvedCorner.wheelQuat.x;
    const qby = solvedCorner.wheelQuat.y;
    const qbz = solvedCorner.wheelQuat.z;
    const qbw = solvedCorner.wheelQuat.w;
    solved[i] = {
      key: corner.key,
      wheelPos: [corner.wheelPos[0], corner.wheelPos[1], corner.wheelPos[2]],
      wheelQuat: [
        qax * qbw + qaw * qbx + qay * qbz - qaz * qby,
        qay * qbw + qaw * qby + qaz * qbx - qax * qbz,
        qaz * qbw + qaw * qbz + qax * qby - qay * qbx,
        qaw * qbw - qax * qbx - qay * qby - qaz * qbz
      ],
      contact: [corner.contact[0], corner.contact[1], corner.contact[2]],
      rockerAngle: solvedCorner.rockerAngle,
      rocker: {
        angle: solvedCorner.rocker.angle,
        residual: solvedCorner.rocker.residual,
        feasible: solvedCorner.rocker.feasible,
        branch: solvedCorner.rocker.branch
      },
      // Telemetry must report the length the force chain actually used. A
      // converged mechanism solve uses its own closure; a diverged solve falls
      // back to the design linkage slope in simEvaluate, and coilSource records
      // which path supplied this value.
      coilLength: corner.coilLength,
      coilSource: corner.coilSource,
      fallbackReason: corner.fallbackReason,
      motionRatio: solvedCorner.motionRatio,
      dThetaDy: solvedCorner.dThetaDy,
      motionRatioState: solvedCorner.motionRatioState,
      converged: solvedCorner.frame.converged,
      ok: solvedCorner.ok
    };
  }
  const springCompressionMm = new Array(cornerCount);
  const damperCompressionRate = new Array(cornerCount);
  const torsionTwistDeg = new Array(cornerCount);
  const torsionTorqueNm = new Array(cornerCount);
  const torsionDeltaTorqueNm = new Array(cornerCount);
  for (let i = 0; i < cornerCount; i += 1) {
    const corner = corners[i];
    if (designRow && Number.isFinite(corner.coilLength)) {
      springCompressionMm[i] = (designRow[i].length0 - corner.coilLength) * 1000;
    } else {
      const ratio = corner.wheel.axle === 'front' ? motionRatio.front : motionRatio.rear;
      springCompressionMm[i] = -corner.cornerY * ratio * 1000;
    }
    if (designRow && corner.solved && Number.isFinite(corner.solved.rockerAngle)) {
      torsionTwistDeg[i] = (corner.solved.rockerAngle - designRow[i].rockerAngle0) * RAD;
    } else if (designRow && Number.isFinite(designRow[i].dThetaDy)) {
      torsionTwistDeg[i] = corner.cornerRelY * designRow[i].dThetaDy * RAD;
    } else {
      torsionTwistDeg[i] = 0;
    }
    const row = designRow && designRow[i] ? designRow[i] : null;
    if (row && Number.isFinite(row.torsionRate) && corner.solved && Number.isFinite(corner.solved.rockerAngle)) {
      const tTotal = -row.torsionRate * (corner.solved.rockerAngle - row.refAngle);
      const tDelta = -row.torsionRate * (corner.solved.rockerAngle - row.rockerAngle0);
      torsionTorqueNm[i] = Math.abs(tTotal) < 1e-12 ? 0 : tTotal;
      torsionDeltaTorqueNm[i] = Math.abs(tDelta) < 1e-12 ? 0 : tDelta;
    } else {
      const dThetaDy = (reference.torsionRatio && Number.isFinite(i < 2 ? reference.torsionRatio.front : reference.torsionRatio.rear))
        ? (i < 2 ? reference.torsionRatio.front : reference.torsionRatio.rear)
        : (i < 2 ? 12.0337 : 9.1791);
      const tTotal = Math.max(0, corner.springForce) / Math.max(dThetaDy, 1e-3);
      const tDelta = (corner.springForce - (reference.baseLoads ? reference.baseLoads[i] : 0)) / Math.max(dThetaDy, 1e-3);
      torsionTorqueNm[i] = Math.abs(tTotal) < 1e-12 ? 0 : tTotal;
      torsionDeltaTorqueNm[i] = Math.abs(tDelta) < 1e-12 ? 0 : tDelta;
    }
    if (Number.isFinite(corner.lengthDot)) {
      damperCompressionRate[i] = -corner.lengthDot;
    } else {
      const ratio = corner.wheel.axle === 'front' ? motionRatio.front : motionRatio.rear;
      damperCompressionRate[i] = -corner.cornerVelocityY * ratio;
    }
  }
  const computeArbTorque = (axle, leftIdx, rightIdx, leverM, defaultRArm, defaultSTh) => {
    const rightCorner = corners[rightIdx];
    const fRight = rightCorner && Number.isFinite(rightCorner.arbForce) ? rightCorner.arbForce : 0;
    const rate = reference.arbRate && Number.isFinite(reference.arbRate[axle]) ? reference.arbRate[axle] : 0;
    if (!(rate > 0) || Math.abs(fRight) < 1e-6) return 0;
    const leftCorner = corners[leftIdx];
    const geomCorner = reference.suspension && reference.suspension.corners ? reference.suspension.corners[rightIdx] : null;
    const arm = geomCorner && geomCorner.rocker && geomCorner.rocker.arbArm ? geomCorner.rocker.arbArm : null;
    const rArb = arm ? Math.hypot(arm.x, arm.y) : defaultRArm;
    const sThFor = (corner, idx) => {
      if (corner && corner.solved && corner.solved.ok && Number.isFinite(corner.solved.dThetaDy) && Math.abs(corner.solved.dThetaDy) > 1e-3) {
        return Math.abs(corner.solved.dThetaDy);
      }
      if (designRow && designRow[idx] && Number.isFinite(designRow[idx].dThetaDy) && Math.abs(designRow[idx].dThetaDy) > 1e-3) {
        return Math.abs(designRow[idx].dThetaDy);
      }
      return defaultSTh;
    };
    const sThAxle = 0.5 * (sThFor(leftCorner, leftIdx) + sThFor(rightCorner, rightIdx));
    const linkRatio = Math.max(sThAxle * rArb, 1e-4);
    const torque = (fRight * leverM) / linkRatio;
    return Math.abs(torque) < 1e-12 ? 0 : torque;
  };
  const arbForceTransferN = {
    front: corners[1] && Number.isFinite(corners[1].arbForce) && Math.abs(corners[1].arbForce) >= 1e-12 ? corners[1].arbForce : 0,
    rear: corners[3] && Number.isFinite(corners[3].arbForce) && Math.abs(corners[3].arbForce) >= 1e-12 ? corners[3].arbForce : 0
  };
  const arbTorqueNm = {
    front: computeArbTorque('front', 0, 1, 0.105, 0.039446, 12.0337),
    rear: computeArbTorque('rear', 2, 3, 0.135, 0.040249, 9.1791)
  };
  const aeroDownforceN = evaluation.aero ? evaluation.aero.downforceN : 0;
  const forceError = Math.abs(sumLoads + reference.mass * vertical[1] - aeroDownforceN);
  const momentXError = Math.abs(evaluation.moment[0]);
  const momentZError = Math.abs(evaluation.moment[2]);
  const contactBranch = evaluation.contactNext && evaluation.contactNext.branch
    ? evaluation.contactNext.branch
    : (sim.contact && sim.contact.branch ? sim.contact.branch : 'parking');
  const contactReason = evaluation.contactNext
    ? evaluation.contactNext.reason
    : (sim.contact ? sim.contact.reason : null);
  const simInfo = {
    time: sim.time,
    running: sim.running,
    holding: evaluation.holding,
    sliding: evaluation.sliding,
    atRest: evaluation.atRest,
    finite: sim.flags.finite,
    boundary: sim.flags.boundary,
    recovered: sim.flags.recovered,
    substeps: sim.lastSubsteps,
    accumulator: sim.accumulator,
    backlog: sim.accumulator,
    droppedTime: sim.droppedTime || 0,
    timeScale: sim.timeScale == null ? 1 : sim.timeScale,
    lastFrameDt: sim.lastFrameDt || 0,
    lastAdvance: sim.lastAdvance || 0,
    maxFrameDt: SIM_MAX_FRAME_DT,
    maxSubsteps: SIM_MAX_SUBSTEPS,
    stepHz: Math.round(1 / SIM_DT),
    demand: evaluation.demand,
    capacity: evaluation.capacity,
    impulse: evaluation.impulse ? evaluation.impulse.label : null,
    resetCount: sim.resetCount,
    // A telemetry build is a read-only probe; report a degraded current state
    // even if no integration step has committed the latch yet.
    solverDegraded: Boolean(sim.solverDegraded || evaluation.degraded),
    solverFailed: Boolean(sim.solverFailed),
    mode: sim.contact ? sim.contact.mode : 'HOLD',
    branch: contactBranch,
    dwell: sim.contact ? sim.contact.dwell : 0,
    since: sim.contact ? sim.contact.since : 0,
    changes: sim.contact ? sim.contact.changes : 0,
    lastChangeStep: sim.contact ? sim.contact.lastChangeStep : 0,
    reason: contactReason,
    slipSpeed: sim.contact ? sim.contact.slipSpeed : 0,
    usage: sim.contact ? sim.contact.usage : 0,
    throttleEff: evaluation.throttleEff || 0,
    brakeEff: evaluation.brakeEff || 0,
    steerApplied: sim.steerApplied || 0
  };

  const wheelR = reference.dims && reference.dims.R > 0.05 ? reference.dims.R : 0.355;
  const wheelOmega = state.wheelOmega ? state.wheelOmega.slice() : [0, 0, 0, 0];
  const wheelAngle = state.wheelAngle ? state.wheelAngle.slice() : [0, 0, 0, 0];
  const wheelSpeedKph = wheelOmega.map((w) => w * wheelR * 3.6);
  const speedMs = Math.hypot(state.vx, state.vz);
  const speedKph = speedMs * 3.6;
  const tires = corners.map((corner, idx) => {
    const t = corner.tire || { fx: 0, fy: 0, fMax: 0, muEff: 0, usage: 0, kappa: 0, alphaDeg: 0, status: 'GRIP' };
    return {
      key: corner.key,
      fx: t.fx,
      fy: t.fy,
      fMax: t.fMax,
      muEff: t.muEff,
      usage: t.usage,
      kappa: t.kappa,
      alphaDeg: t.alphaDeg,
      status: t.status,
      wheelSpeedKph: wheelSpeedKph[idx]
    };
  });
  const alphaFrontDeg = 0.5 * (tires[0].alphaDeg + tires[1].alphaDeg);
  const alphaRearDeg = 0.5 * (tires[2].alphaDeg + tires[3].alphaDeg);
  const turningActive = speedKph > 10 && Math.max(Math.abs(alphaFrontDeg), Math.abs(alphaRearDeg)) > 0.4;
  const understeerDeg = turningActive ? (Math.abs(alphaFrontDeg) - Math.abs(alphaRearDeg)) : 0;
  const balanceLabel = !turningActive
    ? '直行 Straight'
    : understeerDeg > 0.6
      ? '推头 Understeer'
      : understeerDeg < -0.6
        ? '甩尾 Oversteer'
        : '中性 Neutral';

  return Object.assign({}, reference, {
    dynamic: true,
    geometryRevision: reference.geometryRevision,
    physicsRevision: reference.geometryRevision,
    sim: simInfo,
    venue: reference.source ? (reference.source.venue || 'rig') : 'rig',
    speedMs,
    speedKph,
    wheelOmega,
    wheelAngle,
    wheelSpeedKph,
    accelG: {
      long: evaluation.accelLongG || 0,
      lat: evaluation.accelLatG || 0
    },
    tires,
    balance: {
      alphaFrontDeg,
      alphaRearDeg,
      understeerDeg,
      turningActive,
      label: balanceLabel
    },
    bodyPos: { x: refPos.x, y: refPos.y, z: refPos.z },
    bodyQuat: q,
    bodyYaw: euler.yaw,
    bodyPitch: euler.pitch,
    bodyRoll: euler.roll,
    heave: refPos.y,
    pitch: euler.pitch,
    roll: euler.roll,
    yaw: euler.yaw,
    poseDeg: {
      pitch: euler.pitch * RAD,
      roll: euler.roll * RAD,
      yaw: euler.yaw * RAD
    },
    bodyRatesDeg: {
      roll: state.wx * RAD,
      yaw: state.wy * RAD,
      pitch: state.wz * RAD
    },
    bodyVelocity: { x: state.vx, y: state.vy, z: state.vz },
    cornerY: corners.map((corner) => corner.cornerY),
    cornerRelY: corners.map((corner) => corner.cornerRelY),
    cornerVelocityY: corners.map((corner) => corner.cornerVelocityY),
    roadY: corners.map((corner) => corner.roadY),
    roadVelY: corners.map((corner) => corner.roadVelY),
    travelMm: corners.map((corner) => -corner.cornerRelY * 1000),
    remainingGapMm: corners.map((corner) => corner.remainingGapMm),
    bumpStopForce: corners.map((corner) => corner.bumpStopForce),
    bumpStopActive: corners.some((corner) => corner.bumpStopForce > 1e-6),
    rideHeightDynamicMm: {
      front: (typeof DESIGN_RIDE_HEIGHT_F === 'number' ? DESIGN_RIDE_HEIGHT_F : 30) + 0.5 * (corners[0].cornerRelY + corners[1].cornerRelY) * 1000,
      rear: (typeof DESIGN_RIDE_HEIGHT_R === 'number' ? DESIGN_RIDE_HEIGHT_R : 45) + 0.5 * (corners[2].cornerRelY + corners[3].cornerRelY) * 1000
    },
    bottomed: corners.some((corner) => corner.remainingGapMm <= 0) ||
      ((typeof DESIGN_RIDE_HEIGHT_F === 'number' ? DESIGN_RIDE_HEIGHT_F : 30) + 0.5 * (corners[0].cornerRelY + corners[1].cornerRelY) * 1000 <= 0) ||
      ((typeof DESIGN_RIDE_HEIGHT_R === 'number' ? DESIGN_RIDE_HEIGHT_R : 45) + 0.5 * (corners[2].cornerRelY + corners[3].cornerRelY) * 1000 <= 0),
    excitation: sim.excitation ? {
      kind: sim.excitation.kind,
      label: sim.excitation.label,
      category: sim.excitation.category,
      loop: Boolean(sim.excitation.loop),
      loopMode: sim.excitation.loopMode || 'continuous',
      cycleCount: sim.excitation.cycleCount || 1,
      active: sim.time >= sim.excitation.startTime && sim.time < sim.excitation.startTime + sim.excitation.duration,
      inTail: Boolean(sim.excitation.loop) && sim.time >= sim.excitation.startTime + sim.excitation.duration,
      elapsed: Math.max(0, sim.time - sim.excitation.startTime),
      duration: sim.excitation.duration,
      tailDuration: Number.isFinite(sim.excitation.tailDuration) ? sim.excitation.tailDuration : 0,
      progress: clamp((sim.time - sim.excitation.startTime) / Math.max(sim.excitation.duration, 1e-6), 0, 1)
    } : null,
    solved,
    rackShift: sim.rackShift || 0,
    motionRatioInstant: corners.map((corner) => corner.motionRatio),
    motionRatioState: solved.map((row) => (row ? row.motionRatioState : 'unavailable')),
    rockerResidualMm: solved.map((row) => (row ? row.rocker.residual * 1000 : NaN)),
    rockerFeasible: solved.map((row) => (row ? row.rocker.feasible : false)),
    solverOk: corners.every((corner) => !corner.solved || corner.solved.ok),
    springCompressionMm,
    damperCompressionRate,
    torsionTwistDeg,
    torsionTorqueNm,
    torsionDeltaTorqueNm,
    arbTorqueNm,
    arbForceTransferN,
    springForce: corners.map((corner) => corner.springForce),
    dampingForce: corners.map((corner) => corner.dampingForce),
    arbForce: corners.map((corner) => corner.arbForce),
    frictionForce: evaluation.frictionForces.map((friction) => ({ x: friction[0], z: friction[2] })),
    momentParts: {
      normal: evaluation.momentParts.normal.slice(),
      friction: evaluation.momentParts.friction.slice(),
      impulse: evaluation.momentParts.impulse.slice(),
      aero: evaluation.momentParts.aero ? evaluation.momentParts.aero.slice() : [0, 0, 0]
    },
    aero: evaluation.aero ? Object.assign({}, evaluation.aero, {
      copRoad: evaluation.aero.copRoad.slice(),
      downforceRoad: evaluation.aero.downforceRoad.slice(),
      dragRoad: evaluation.aero.dragRoad.slice()
    }) : null,
    trim: sim.trim ? Object.assign({}, sim.trim, {
      u0: sim.trim.u0 ? Object.assign({}, sim.trim.u0) : null,
      rideHeightMm: sim.trim.rideHeightMm ? Object.assign({}, sim.trim.rideHeightMm) : null
    }) : null,
    loads,
    rawLoads,
    liftedCount,
    minLoad,
    maxLoad,
    sumLoads,
    totalNormal: sumLoads,
    frontLoad,
    rearLoad,
    leftLoad,
    rightLoad,
    frontShare,
    rearShare: 1 - frontShare,
    leftShare,
    rightShare: 1 - leftShare,
    normalMomentX,
    normalMomentZ,
    forceError,
    momentXError,
    momentZError,
    equilibriumOk: forceError < 0.5 && momentXError < 0.5 && momentZError < 0.5,
    contactOk: liftedCount === 0 && minLoad > 0.01 && sim.flags.finite,
    cgWorld: { x: cg[0], y: cg[1], z: cg[2] },
    projection: { x: px, z: pz, dx: px - reference.xCG, dz: pz - reference.zCG },
    px,
    pz,
    contactPoints,
    wheelCenters
  });
}

/**
 * Evaluate a historical 100 Hz replay snapshot non-destructively against the
 * live simulation reference. Strictly restores every live solver field,
 * contact state, cornerSeed and cornerRatio inside try/finally so seed
 * writeback (O1) is impossible.
 */
function simBuildReplayModel(sim, snap, source = state, meta = null) {
  if (!sim || !snap || !snap.state) return sim ? simBuildModel(sim, source) : computeStatic(source);
  const savedState = sim.state;
  const savedTime = sim.time;
  const savedTireState = sim.tireState;
  const savedDriverInput = sim.driverInput;
  const savedRackShift = sim.rackShift;
  const savedSteerApplied = sim.steerApplied;
  const savedContact = sim.contact;
  const savedExcitation = sim.excitation;
  const savedImpulse = sim.impulse;
  const savedManeuverAlteredSpeed = sim.maneuverAlteredSpeed;
  const savedTrim = sim.trim;
  const savedFlags = sim.flags;
  const savedSolverDegraded = sim.solverDegraded;
  const savedSolverFailed = sim.solverFailed;
  const hasSeed = Array.isArray(sim.cornerSeed);
  const seed0 = hasSeed ? sim.cornerSeed[0] : null;
  const seed1 = hasSeed ? sim.cornerSeed[1] : null;
  const seed2 = hasSeed ? sim.cornerSeed[2] : null;
  const seed3 = hasSeed ? sim.cornerSeed[3] : null;
  const hasRatio = Array.isArray(sim.cornerRatio);
  const ratio0 = hasRatio ? sim.cornerRatio[0] : null;
  const ratio1 = hasRatio ? sim.cornerRatio[1] : null;
  const ratio2 = hasRatio ? sim.cornerRatio[2] : null;
  const ratio3 = hasRatio ? sim.cornerRatio[3] : null;
  const st = snap.state;
  try {
    sim.state = {
      x: st.x, y: st.y, z: st.z,
      vx: st.vx, vy: st.vy, vz: st.vz,
      qw: st.qw, qx: st.qx, qy: st.qy, qz: st.qz,
      wx: st.wx, wy: st.wy, wz: st.wz,
      wheelOmega: st.wheelOmega ? st.wheelOmega.slice() : [0, 0, 0, 0],
      wheelAngle: st.wheelAngle ? st.wheelAngle.slice() : [0, 0, 0, 0]
    };
    sim.time = snap.t;
    sim.tireState = snap.tireState
      ? { kappa: snap.tireState.kappa.slice(), sigmaY: snap.tireState.sigmaY.slice() }
      : { kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0] };
    sim.driverInput = snap.driverInput
      ? { throttle: snap.driverInput.throttle, brake: snap.driverInput.brake }
      : { throttle: 0, brake: 0 };
    sim.rackShift = Number.isFinite(snap.rackShift) ? snap.rackShift : 0;
    sim.steerApplied = Number.isFinite(snap.steerApplied) ? snap.steerApplied : 0;
    sim.contact = snap.contact ? Object.assign({}, snap.contact) : simContactState();
    sim.excitation = snap.excitation ? Object.assign({}, snap.excitation) : null;
    sim.impulse = snap.impulse ? Object.assign({}, snap.impulse) : null;
    sim.maneuverAlteredSpeed = Boolean(snap.maneuverAlteredSpeed);
    if (Object.prototype.hasOwnProperty.call(snap, 'trim')) {
      sim.trim = simCloneTrim(snap.trim);
    }
    sim.flags = snap.flags ? Object.assign({}, snap.flags) : savedFlags;
    sim.solverDegraded = Boolean(snap.solverDegraded);
    sim.solverFailed = Boolean(snap.solverFailed);
    if (hasSeed && Array.isArray(snap.cornerSeed)) {
      for (let i = 0; i < 4; i += 1) {
        const s = snap.cornerSeed[i];
        sim.cornerSeed[i] = s ? { thL: s.thL, thU: s.thU, spin: s.spin, rockerAngle: s.rockerAngle } : null;
      }
    }
    if (hasRatio && Array.isArray(snap.cornerRatio)) {
      for (let i = 0; i < 4; i += 1) {
        sim.cornerRatio[i] = snap.cornerRatio[i];
      }
    }
    const model = simBuildModel(sim, source);
    if (model && model.sim) {
      model.sim.running = false;
      model.sim.replay = true;
      model.sim.time = snap.t;
      model.sim.liveTime = savedTime;
    }
    if (model) {
      model.replay = Object.assign({
        active: true,
        time: snap.t,
        liveTime: savedTime,
        stepCount: snap.stepCount || 0
      }, meta || {});
    }
    return model;
  } finally {
    sim.state = savedState;
    sim.time = savedTime;
    sim.tireState = savedTireState;
    sim.driverInput = savedDriverInput;
    sim.rackShift = savedRackShift;
    sim.steerApplied = savedSteerApplied;
    sim.contact = savedContact;
    sim.excitation = savedExcitation;
    sim.impulse = savedImpulse;
    sim.maneuverAlteredSpeed = savedManeuverAlteredSpeed;
    sim.trim = savedTrim;
    sim.flags = savedFlags;
    sim.solverDegraded = savedSolverDegraded;
    sim.solverFailed = savedSolverFailed;
    if (hasSeed) {
      sim.cornerSeed[0] = seed0;
      sim.cornerSeed[1] = seed1;
      sim.cornerSeed[2] = seed2;
      sim.cornerSeed[3] = seed3;
    }
    if (hasRatio) {
      sim.cornerRatio[0] = ratio0;
      sim.cornerRatio[1] = ratio1;
      sim.cornerRatio[2] = ratio2;
      sim.cornerRatio[3] = ratio3;
    }
  }
}

/* ------------------------------ stage-02 self-tests ------------------------------ */

function simLoadError(sim) {
  const model = simBuildModel(sim);
  const target = sim.reference.loads;
  return Math.max(...model.loads.map((value, index) => Math.abs(value - target[index])));
}

function* simDynamicSelfTestSteps(source = state) {
  const tests = [];
  const record = (name, ok, detail) => {
    const test = { name, ok, detail };
    tests.push(test);
    return test;
  };

  const levelSim = simCreate(Object.assign({}, source, { slope: 0, bank: 0 }), { settle: 2.5 });
  const levelModel = simBuildModel(levelSim);
  const levelError = simLoadError(levelSim);
  const levelPose = Math.abs(levelModel.poseDeg.pitch) + Math.abs(levelModel.poseDeg.roll);
  yield record(
    '动态水平稳态',
    levelError < 1 && levelPose < 0.02 && levelModel.sim.finite,
    'ΔN ' + levelError.toFixed(3) + ' · 姿态 ' + levelPose.toFixed(3) + '°'
  );

  const tiltedSource = Object.assign({}, source, { slope: 8, bank: 7 });
  const tiltedSim = simCreate(tiltedSource, { settle: 4 });
  const tiltedTarget = computeStatic(tiltedSource);
  const tiltedModel = simBuildModel(tiltedSim);
  const tiltedError = Math.max(...tiltedModel.loads.map((value, index) => Math.abs(value - tiltedTarget.loads[index])));
  yield record(
    '倾斜路面动态收敛',
    tiltedError < 3 && tiltedModel.sim.finite,
    'ΔN ' + tiltedError.toFixed(3)
  );

  const heaveSim = simCreate(source, { settle: 1.5 });
  simApplyImpulse(heaveSim, 'heave');
  let heavePeak = 0;
  for (let i = 0; i < 600; i += 1) {
    simStep(heaveSim);
    heavePeak = Math.max(heavePeak, Math.abs(simReferencePoint(heaveSim).y - heaveSim.reference.heave));
  }
  simRunFor(heaveSim, 2.0);
  const heaveTail = Math.abs(simBuildModel(heaveSim).heave - heaveSim.reference.heave);
  yield record(
    '垂向脉冲衰减',
    heavePeak > 0.005 && heaveTail < heavePeak * 0.2 && heaveSim.flags.finite,
    (heavePeak * 1000).toFixed(2) + ' → ' + (heaveTail * 1000).toFixed(2) + ' mm'
  );

  const rollSoft = simCreate(Object.assign({}, source, { arbFront: 0, arbRear: 0 }), { settle: 1.2 });
  const rollHard = simCreate(Object.assign({}, source, { arbFront: 100, arbRear: 100 }), { settle: 1.2 });
  simApplyImpulse(rollSoft, 'roll');
  simApplyImpulse(rollHard, 'roll');
  let softRoll = 0;
  let hardRoll = 0;
  for (let i = 0; i < 450; i += 1) {
    simStep(rollSoft);
    simStep(rollHard);
    const softQ = [rollSoft.state.qw, rollSoft.state.qx, rollSoft.state.qy, rollSoft.state.qz];
    const hardQ = [rollHard.state.qw, rollHard.state.qx, rollHard.state.qy, rollHard.state.qz];
    softRoll = Math.max(softRoll, Math.abs(simEulerFromQuat(softQ).roll));
    hardRoll = Math.max(hardRoll, Math.abs(simEulerFromQuat(hardQ).roll));
  }
  yield record(
    '防倾杆抑制侧倾',
    hardRoll < softRoll && softRoll > 1e-5,
    (softRoll * RAD).toFixed(3) + '° → ' + (hardRoll * RAD).toFixed(3) + '°'
  );

  const detA = simCreate(source, { settle: 0.4 });
  const detB = simCreate(source, { settle: 0.4 });
  simApplyImpulse(detA, 'pitch');
  simApplyImpulse(detB, 'pitch');
  simRunFor(detA, 0.5);
  simRunFor(detB, 0.5);
  const detAReference = simReferencePoint(detA);
  const detBReference = simReferencePoint(detB);
  const detDelta = Math.abs(detAReference.y - detBReference.y) +
    Math.abs(detA.state.qx - detB.state.qx) +
    Math.abs(detA.state.qz - detB.state.qz);
  yield record('固定步长可重复', detDelta < 1e-12, 'Δ ' + detDelta.toExponential(1));

  const frameSim = simCreate(source, { settle: 0.4 });
  simApplyImpulse(frameSim, 'roll');
  let frameSteps = 0;
  for (let i = 0; i < 90; i += 1) frameSteps += simAdvance(frameSim, 1 / 60);
  const fixedSim = simCreate(source, { settle: 0.4 });
  simApplyImpulse(fixedSim, 'roll');
  simRunFor(fixedSim, frameSteps * SIM_DT);
  const frameReference = simReferencePoint(frameSim);
  const fixedReference = simReferencePoint(fixedSim);
  const frameDelta = Math.abs(frameReference.y - fixedReference.y) +
    Math.abs(frameSim.state.qx - fixedSim.state.qx) +
    Math.abs(frameSim.state.wx - fixedSim.state.wx);
  yield record(
    '渲染帧率不影响物理',
    frameDelta < 1e-9 && frameSim.lastSubsteps > 0,
    frameSteps + ' 步 · Δ ' + frameDelta.toExponential(1)
  );

  const slideSource = Object.assign({}, source, { slope: 10, bank: 10, friction: 0.2 });
  const slideSim = simCreate(slideSource, { settle: 2.0 });
  const slideDistance = Math.hypot(slideSim.state.x, slideSim.state.z);
  yield record(
    '低附着六自由度滑移',
    slideDistance > 0.05 && slideSim.flags.finite,
    slideDistance.toFixed(2) + ' m · ' + (slideSim.flags.sliding ? '滑移' : '静止')
  );

  const contactModel = simBuildModel(levelSim);
  yield record(
    '动态法向载荷非负',
    contactModel.loads.every((value) => value >= 0) && contactModel.loads.every(Number.isFinite),
    'min ' + contactModel.minLoad.toFixed(1) + ' N'
  );

  const holdSim = simCreate(Object.assign({}, source, { slope: 0, bank: 0 }), { settle: 0.5 });
  holdSim.state.vx = 0.0005;
  for (let i = 0; i < 4; i += 1) simStep(holdSim);
  yield record(
    '低速驻车',
    Math.abs(holdSim.state.vx) < 1e-12 && holdSim.contact.mode === 'HOLD',
    'vx ' + holdSim.state.vx.toExponential(1) + ' · ' + holdSim.contact.mode
  );

  const stopSim = simCreate(Object.assign({}, source, { slope: 0, bank: 0 }), { settle: 0.5 });
  const stopX = stopSim.state.x;
  stopSim.state.vx = 0.01;
  simStep(stopSim);
  const stopDx = stopSim.state.x - stopX;
  yield record(
    '滑移不反向',
    stopSim.state.vx >= 0 && stopSim.state.vx < 1e-6 && stopDx >= 0 && stopDx < 1e-4,
    'vx ' + stopSim.state.vx.toExponential(2) + ' · dx ' + (stopDx * 1000).toFixed(3) + ' mm'
  );

  // P1-4: 7-post in-phase sweep produces zero ARB force and bounded heave response.
  const sweepSim = simCreate(Object.assign({}, source, { slope: 0, bank: 0, arbFront: 100, arbRear: 100 }), { settle: 0.2 });
  let sweepHeavePeak = 0;
  let sweepMaxArb = 0;
  if (typeof simStartExcitation === 'function' && typeof excitationCreate === 'function') {
    simStartExcitation(sweepSim, 'heaveSweep', { amplitudeMm: 10, fStartHz: 2, fEndHz: 5, sweepDuration: 0.6, duration: 0.7 });
    const h0 = sweepSim.reference.heave;
    for (let i = 0; i < 300; i += 1) {
      const ev = simStep(sweepSim);
      sweepHeavePeak = Math.max(sweepHeavePeak, Math.abs(ev.refPos.y - h0) * 1000);
      for (let c = 0; c < ev.corners.length; c += 1) {
        sweepMaxArb = Math.max(sweepMaxArb, Math.abs(ev.corners[c].arbForce));
      }
    }
  }
  yield record(
    '七柱同相扫频零防倾杆力',
    sweepSim.flags.finite && sweepHeavePeak > 1 && sweepMaxArb < 1e-4,
    '峰 ' + sweepHeavePeak.toFixed(2) + ' mm · |ARB| ' + sweepMaxArb.toExponential(1) + ' N'
  );

  // P1-4: progressive bump stop is non-negative and dissipates energy cleanly.
  const bumpSim = simCreate(Object.assign({}, source, {
    slope: 0, bank: 0, wheelRateF: 80, wheelRateR: 90, dampingF: 0.25, dampingR: 0.25,
    bumpStopGapF: 15, bumpStopGapR: 15
  }), { settle: 0.2 });
  simApplyImpulse(bumpSim, 'heave', 2.0);
  let maxBumpN = 0;
  let minBumpN = Infinity;
  for (let i = 0; i < 200; i += 1) {
    const ev = simStep(bumpSim);
    for (let c = 0; c < ev.corners.length; c += 1) {
      if (ev.corners[c].bumpStopForce > maxBumpN) maxBumpN = ev.corners[c].bumpStopForce;
      if (ev.corners[c].bumpStopForce < minBumpN) minBumpN = ev.corners[c].bumpStopForce;
    }
  }
  yield record(
    '触底限位非负耗散',
    bumpSim.flags.finite && maxBumpN > 500 && minBumpN >= 0,
    '峰 ' + maxBumpN.toFixed(0) + ' N · min ' + minBumpN.toFixed(0) + ' N'
  );

  // P2-4: Brake bias switches front vs rear first lockup with zero spin reversal.
  const firstLockAtBias = (bias) => {
    const bSim = simCreate(Object.assign({}, DEFAULTS, {
      venue: 'provingGround', regime: 'cruise', speedKph: 160, brakeBias: bias
    }), { settle: 0 });
    simStartExcitation(bSim, 'heavyBrake', { brakePeak: 0.72, duration: 2.0 });
    let first = null;
    let minW = Infinity;
    for (let i = 0; i < 450; i += 1) {
      const ev = simStep(bSim);
      for (let c = 0; c < 4; c += 1) {
        if (bSim.state.wheelOmega[c] < minW) minW = bSim.state.wheelOmega[c];
        if (!first && ev.corners[c].tire && ev.corners[c].tire.status === 'LOCK') first = ev.corners[c].key;
      }
    }
    return { first, minW, finite: bSim.flags.finite };
  };
  const lockF = firstLockAtBias(66);
  const lockR = firstLockAtBias(48);
  yield record(
    '制动分配切换前后先抱死',
    lockF.finite && lockR.finite && lockF.minW >= 0 && lockR.minW >= 0 &&
      (lockF.first === 'FL' || lockF.first === 'FR') && (lockR.first === 'RL' || lockR.first === 'RR'),
    '66%→' + (lockF.first || '无') + ' · 48%→' + (lockR.first || '无')
  );

  // P2-4: Load sensitivity + friction ellipse strictly bounded.
  const fEven = typeof tirePeakForce === 'function' ? tirePeakForce(2000, 1.4, 'C3') * 2 : 0;
  const fXfer = typeof tirePeakForce === 'function' ? (tirePeakForce(3200, 1.4, 'C3') + tirePeakForce(800, 1.4, 'C3')) : 0;
  const cSim = simCreate(Object.assign({}, DEFAULTS, {
    venue: 'provingGround', regime: 'cruise', speedKph: 140, speedHold: true
  }), { settle: 0 });
  simStartExcitation(cSim, 'stepSteer', { steerDeg: 6, duration: 1.2 });
  let maxUsage = 0;
  for (let i = 0; i < 400; i += 1) {
    const ev = simStep(cSim);
    for (let c = 0; c < 4; c += 1) {
      if (ev.corners[c].tire && ev.corners[c].tire.usage > maxUsage) maxUsage = ev.corners[c].tire.usage;
    }
  }
  const cMod = simBuildModel(cSim);
  yield record(
    '轮胎载荷敏感与摩擦椭圆有界',
    cSim.flags.finite && fEven > fXfer + 50 && maxUsage <= 1.0 + 1e-6 && Math.abs(cMod.accelG.lat) > 0.5,
    'Δ抓地 -' + (fEven - fXfer).toFixed(0) + ' N · ay ' + cMod.accelG.lat.toFixed(2) + 'G · maxU ' + (maxUsage * 100).toFixed(0) + '%'
  );

  // P3-3: Aerodynamic v^2 law, CoP balance isolation & no double-counting.
  let aeroLawOk = false;
  let aeroDetail = '未加载';
  if (typeof aeroEvaluate === 'function') {
    const aSim40 = simCreate(Object.assign({}, DEFAULTS, { venue: 'provingGround', regime: 'static', aeroLevel: 80, aeroBalance: 40 }), { settle: 0 });
    const aSim50 = simCreate(Object.assign({}, DEFAULTS, { venue: 'provingGround', regime: 'static', aeroLevel: 80, aeroBalance: 50 }), { settle: 0 });
    const d0 = simBuildModel(aSim40).aero.downforceN;
    aSim40.state.vx = 40;
    const d40 = simBuildModel(aSim40).aero.downforceN;
    aSim40.state.vx = 80;
    const m80_40 = simBuildModel(aSim40);
    aSim50.state.vx = 80;
    const m80_50 = simBuildModel(aSim50);
    const ratioSq = d40 > 1 ? m80_40.aero.downforceN / d40 : 0;
    aeroLawOk = d0 === 0 && Math.abs(ratioSq - 4) < 1e-9 &&
      Math.abs(m80_40.aero.downforceN - m80_50.aero.downforceN) < 1e-6 &&
      m80_50.momentParts.aero[2] < m80_40.momentParts.aero[2] - 1000 &&
      Math.abs(m80_40.sumLoads - aSim40.reference.totalWeight) < 1;
    aeroDetail = 'D(0)=0 · D(80)/D(40)=' + ratioSq.toFixed(3) + ' · ΔMz ' + (m80_50.momentParts.aero[2] - m80_40.momentParts.aero[2]).toFixed(0) + ' N·m';
  }
  yield record('气动下压力平方律与平衡隔离', aeroLawOk, aeroDetail);

  // P3-3: Steady-state cruise & corner trim zero-disturbance stability + over-envelope detection.
  let trimOk = false;
  let trimDetail = '未加载';
  if (typeof computeTrim === 'function') {
    const tCruise = simCreate(Object.assign({}, DEFAULTS, { venue: 'provingGround', regime: 'cruise', speedKph: 260, aeroLevel: 65, aeroBalance: 44 }), { settle: 0 });
    const vc0 = Math.hypot(tCruise.state.vx, tCruise.state.vz);
    const hc0 = simReferencePoint(tCruise).y;
    simRunFor(tCruise, 0.5);
    const dvc = Math.abs(Math.hypot(tCruise.state.vx, tCruise.state.vz) - vc0) / Math.max(vc0, 1);
    const dhc = Math.abs(simReferencePoint(tCruise).y - hc0);
    const tCorner = simCreate(Object.assign({}, DEFAULTS, { venue: 'provingGround', regime: 'corner', speedKph: 220, targetLatG: 2.0, aeroLevel: 65, aeroBalance: 44 }), { settle: 0 });
    const vk0 = Math.hypot(tCorner.state.vx, tCorner.state.vz);
    simRunFor(tCorner, 0.5);
    const dvk = Math.abs(Math.hypot(tCorner.state.vx, tCorner.state.vz) - vk0) / Math.max(vk0, 1);
    const tOver = computeTrim(Object.assign({}, DEFAULTS, { venue: 'provingGround', regime: 'corner', speedKph: 140, targetLatG: 4.2, tireCompound: 'C1' }));
    trimOk = tCruise.flags.finite && tCorner.flags.finite &&
      tCruise.trim && tCruise.trim.feasible && tCorner.trim && tCorner.trim.feasible &&
      dvc < 1e-3 && dhc < 1e-3 && dvk < 1e-3 &&
      tOver && tOver.feasible === false && (tOver.limitAxle === 'front' || tOver.limitAxle === 'rear');
    trimDetail = '巡航Δv ' + dvc.toExponential(1) + ' · 定弯Δv ' + dvk.toExponential(1) + ' · 超限→' + (tOver ? tOver.limitAxle : '无');
  }
  yield record('高速稳态巡航与定弯配平', trimOk, trimDetail);

  return tests;
}

function runDynamicSelfTests(source = state) {
  const iterator = simDynamicSelfTestSteps(source);
  let step = iterator.next();
  while (!step.done) step = iterator.next();
  return step.value;
}

function runDynamicSelfTestsChunked(source = state, options = {}) {
  const onTest = typeof options.onTest === 'function' ? options.onTest : null;
  const onDone = typeof options.onDone === 'function' ? options.onDone : null;
  const sliceMs = Number.isFinite(options.sliceMs) ? options.sliceMs : 50;
  const clock = typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();
  const tests = [];
  const iterator = simDynamicSelfTestSteps(source);
  const pump = () => {
    const start = clock();
    while (true) {
      const step = iterator.next();
      if (step.done) {
        if (onDone) onDone(step.value || tests);
        return;
      }
      tests.push(step.value);
      if (onTest) onTest(step.value, tests.length);
      if (clock() - start >= sliceMs) {
        setTimeout(pump, 0);
        return;
      }
    }
  };
  pump();
  return tests;
}

if (typeof FS !== 'undefined' && FS && FS.dynamics) {
  Object.assign(FS.dynamics, {
    SIM_DT,
    simCreate,
    simReset,
    simRetargetReference,
    simSetDriverInput,
    simApplyImpulse,
    simStartExcitation,
    simStopExcitation,
    simActiveExcitation,
    simEvaluate,
    simIntegrate,
    simStep,
    simCaptureReplaySnapshot,
    simRunFor,
    simAdvance,
    simBuildModel,
    simBuildReplayModel,
    runDynamicSelfTests,
    runDynamicSelfTestsChunked
  });
}
