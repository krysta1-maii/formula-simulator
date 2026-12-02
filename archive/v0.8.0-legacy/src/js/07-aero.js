/* =========================================================================
   07-aero.js — aerodynamic downforce, drag and Centre of Pressure (CoP)
   ========================================================================= */

const AERO_RHO = 1.225; // ISA sea-level air density (kg/m^3)
const AERO_BASE_DRAG_SHARE = 0.55;
const AERO_WING_DRAG_SHARE = 0.45;

function aeroConfigFromSource(source = state, dims = null) {
  const d = dims || computeDims(source);
  const refClA = clamp(
    Number.isFinite(source.aeroRefClA) ? Number(source.aeroRefClA) : DEFAULTS.aeroRefClA,
    NUM_LIMITS.aeroRefClA[0],
    NUM_LIMITS.aeroRefClA[1]
  );
  const refCdA = clamp(
    Number.isFinite(source.aeroRefCdA) ? Number(source.aeroRefCdA) : DEFAULTS.aeroRefCdA,
    NUM_LIMITS.aeroRefCdA[0],
    NUM_LIMITS.aeroRefCdA[1]
  );
  const aeroLevel = clamp(
    Number.isFinite(source.aeroLevel) ? Number(source.aeroLevel) : DEFAULTS.aeroLevel,
    NUM_LIMITS.aeroLevel[0],
    NUM_LIMITS.aeroLevel[1]
  );
  const aeroBalancePct = clamp(
    Number.isFinite(source.aeroBalance) ? Number(source.aeroBalance) : DEFAULTS.aeroBalance,
    NUM_LIMITS.aeroBalance[0],
    NUM_LIMITS.aeroBalance[1]
  );
  const hCG = Number.isFinite(source.cgHeight) ? Number(source.cgHeight) : DEFAULTS.cgHeight;
  const w = aeroLevel / 100;
  const clA = refClA * w;
  const cdA = refCdA * (AERO_BASE_DRAG_SHARE + AERO_WING_DRAG_SHARE * w);
  const frontShare = aeroBalancePct / 100;
  // DESIGN.md §11.2: s_a = L * (1 - p_f) from front axle (+L/2), so x_CoP = (p_f - 0.5) * L.
  const xCoP = (frontShare - 0.5) * d.L;
  const yCoP = hCG;
  const zCoP = 0;
  return {
    enabled: true,
    rho: AERO_RHO,
    refClA,
    refCdA,
    clA,
    cdA,
    aeroLevel,
    aeroBalancePct,
    frontShare,
    xCoP,
    yCoP,
    zCoP,
    copBody: { x: xCoP, y: yCoP, z: zCoP }
  };
}

function aeroCreateResult() {
  return {
    enabled: true,
    speed: 0,
    qBar: 0,
    clA: 0,
    cdA: 0,
    aeroLevel: 0,
    aeroBalancePct: 44,
    xCoP: 0,
    downforceN: 0,
    downforceFrontEqN: 0,
    downforceRearEqN: 0,
    dragN: 0,
    downforceRoad: [0, 0, 0],
    dragRoad: [0, 0, 0],
    copRoad: [0, 0, 0]
  };
}

/**
 * Pure, allocation-free aerodynamic evaluation in the road frame.
 *
 * - Downforce D = 0.5 * rho * ClA * |v_rel|^2, acting along -roadNormal [0, -1, 0]
 *   at the body-frame Centre of Pressure (xCoP, yCoP, 0) transformed to road frame.
 * - Drag Fd = -0.5 * rho * CdA * |v_rel| * v_rel, acting at the CG (zero pitch lever).
 * - Never adds equivalent front/rear downforce directly to wheel loads; forces
 *   always enter the body through simApplyForceAt(..., 'aero').
 */
function aeroEvaluate(aeroCfg, bodyPos, q, cg, velocity, out) {
  const res = out || aeroCreateResult();
  const cfg = aeroCfg || null;
  if (!cfg || cfg.enabled === false) {
    res.enabled = false;
    res.speed = 0;
    res.qBar = 0;
    res.clA = 0;
    res.cdA = 0;
    res.aeroLevel = 0;
    res.aeroBalancePct = 44;
    res.xCoP = 0;
    res.downforceN = 0;
    res.downforceFrontEqN = 0;
    res.downforceRearEqN = 0;
    res.dragN = 0;
    res.downforceRoad[0] = 0; res.downforceRoad[1] = 0; res.downforceRoad[2] = 0;
    res.dragRoad[0] = 0; res.dragRoad[1] = 0; res.dragRoad[2] = 0;
    res.copRoad[0] = cg ? cg[0] : 0;
    res.copRoad[1] = cg ? cg[1] : 0;
    res.copRoad[2] = cg ? cg[2] : 0;
    return res;
  }

  // Transform body-frame CoP (xCoP, yCoP, zCoP) into road frame without allocating.
  const qw = q[0], qx = q[1], qy = q[2], qz = q[3];
  const lx = cfg.xCoP;
  const ly = cfg.yCoP;
  const lz = cfg.zCoP;
  const tx = 2 * (qy * lz - qz * ly);
  const ty = 2 * (qz * lx - qx * lz);
  const tz = 2 * (qx * ly - qy * lx);
  const rx = lx + qw * tx + (qy * tz - qz * ty);
  const ry = ly + qw * ty + (qz * tx - qx * tz);
  const rz = lz + qw * tz + (qx * ty - qy * tx);

  const bx = bodyPos ? (Array.isArray(bodyPos) ? bodyPos[0] : bodyPos.x) : 0;
  const by = bodyPos ? (Array.isArray(bodyPos) ? bodyPos[1] : bodyPos.y) : 0;
  const bz = bodyPos ? (Array.isArray(bodyPos) ? bodyPos[2] : bodyPos.z) : 0;
  res.copRoad[0] = bx + rx;
  res.copRoad[1] = by + ry;
  res.copRoad[2] = bz + rz;

  const vx = velocity ? velocity[0] : 0;
  const vz = velocity ? velocity[2] : 0;
  // Road-tangent relative airspeed drives wing/floor downforce and drag so
  // pure vertical suspension heave on a stationary 7-post rig injects zero
  // spurious downforce or parasitic pitch moment.
  const vSq = vx * vx + vz * vz;
  const speed = Math.sqrt(vSq);
  const rho = Number.isFinite(cfg.rho) ? cfg.rho : AERO_RHO;
  const qBar = 0.5 * rho * vSq;

  const downforceN = qBar * cfg.clA;
  const dragN = qBar * cfg.cdA;
  const dragCoeff = -0.5 * rho * cfg.cdA * speed;

  res.enabled = true;
  res.speed = speed;
  res.qBar = qBar;
  res.clA = cfg.clA;
  res.cdA = cfg.cdA;
  res.aeroLevel = cfg.aeroLevel;
  res.aeroBalancePct = cfg.aeroBalancePct;
  res.xCoP = cfg.xCoP;
  res.downforceN = downforceN;
  res.downforceFrontEqN = cfg.frontShare * downforceN;
  res.downforceRearEqN = (1 - cfg.frontShare) * downforceN;
  res.dragN = dragN;
  res.downforceRoad[0] = 0;
  res.downforceRoad[1] = -downforceN;
  res.downforceRoad[2] = 0;
  res.dragRoad[0] = speed > 1e-12 ? dragCoeff * vx : 0;
  res.dragRoad[1] = 0;
  res.dragRoad[2] = speed > 1e-12 ? dragCoeff * vz : 0;
  return res;
}

if (typeof FS !== 'undefined' && FS && FS.aero) {
  Object.assign(FS.aero, {
    AERO_RHO,
    AERO_BASE_DRAG_SHARE,
    AERO_WING_DRAG_SHARE,
    aeroConfigFromSource,
    aeroCreateResult,
    aeroEvaluate
  });
}
