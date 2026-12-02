#!/usr/bin/env node
/**
 * P3-3 explicit 1-to-1 automated verification of DESIGN.md Section 17
 * ("初版验收标准", all 11 criteria).
 */
import { loadPhysics, makeSetup } from './audit/_harness.mjs';

const api = loadPhysics([
  'computeRoadFrame',
  'simReferencePoint',
  'simAdvance',
  'simSetDriverInput',
  'drivelineComputeTorques'
]);

const {
  GRAVITY,
  SIM_DT,
  computeStatic,
  computeRoadFrame,
  drivelineComputeTorques,
  simCreate,
  simEvaluate,
  simStep,
  simRunFor,
  simAdvance,
  simBuildModel,
  simStartExcitation,
  simApplyImpulse,
  simSetDriverInput
} = api;

let checks = 0;
let failures = 0;
function check(id, name, ok, detail = '') {
  checks += 1;
  if (ok) {
    console.log(`  ok   [${id}] ${name}${detail ? '  [' + detail + ']' : ''}`);
  } else {
    failures += 1;
    console.error(`  FAIL [${id}] ${name}${detail ? '  [' + detail + ']' : ''}`);
  }
}

console.log('FS-01 DESIGN.md §17 初版 11 条验收标准全量核对');

// 1. 车辆在水平路面静止时，总法向力与重力平衡，静态前后轮载符合质心位置。
{
  const sim = simCreate(makeSetup(api, { slope: 0, bank: 0, frontWeightPct: 45.5 }), { settle: 1.5 });
  const m = simBuildModel(sim);
  const sumErr = Math.abs(m.sumLoads - m.totalWeight);
  const shareErr = Math.abs(m.frontShare * 100 - 45.5);
  check('17.01', '水平静止总法向力与重力平衡，静态前后轮载符合质心位置',
    sumErr < 0.05 && shareErr < 0.01,
    `ΣN=${m.sumLoads.toFixed(2)} N vs mg=${m.totalWeight.toFixed(2)} N · 前轴 ${(m.frontShare * 100).toFixed(3)}%`);
}

// 2. 左右对称压缩时，理想防倾杆不产生附加力矩；左右反向压缩时产生恢复作用。
{
  const sHeave = simCreate(makeSetup(api, { slope: 0, bank: 0, arbFront: 100, arbRear: 100 }), { settle: 0.2 });
  simStartExcitation(sHeave, 'heaveSweep', { amplitudeMm: 10, fStartHz: 2, fEndHz: 5, sweepDuration: 0.5, duration: 0.6 });
  let maxHeaveArb = 0;
  for (let i = 0; i < 250; i += 1) {
    const ev = simStep(sHeave);
    for (const c of ev.corners) maxHeaveArb = Math.max(maxHeaveArb, Math.abs(c.arbForce));
  }
  const sWarp = simCreate(makeSetup(api, { slope: 0, bank: 0, arbFront: 100, arbRear: 100 }), { settle: 0.2 });
  simStartExcitation(sWarp, 'rollWarp', { amplitudeMm: 10, fStartHz: 2, fEndHz: 4, sweepDuration: 0.5, duration: 0.6 });
  let maxWarpArb = 0;
  for (let i = 0; i < 250; i += 1) {
    const ev = simStep(sWarp);
    for (const c of ev.corners) maxWarpArb = Math.max(maxWarpArb, Math.abs(c.arbForce));
  }
  check('17.02', '左右对称压缩防倾杆零力矩，左右反向压缩产生恢复作用',
    maxHeaveArb < 1e-4 && maxWarpArb > 500,
    `对称 |ARB|=${maxHeaveArb.toExponential(1)} N · 反向 |ARB|=${maxWarpArb.toFixed(0)} N`);
}

// 3. 车体俯仰和侧倾时，悬架杆件、摇臂与车轮保持合理的几何连接。
{
  const sim = simCreate(makeSetup(api, { slope: 6, bank: 5 }), { settle: 0.5 });
  simApplyImpulse(sim, 'pitch', 1.0);
  simApplyImpulse(sim, 'roll', 0.8);
  let maxResMm = 0;
  let allOk = true;
  for (let i = 0; i < 300; i += 1) {
    simStep(sim);
    const m = simBuildModel(sim);
    if (!m.solverOk) allOk = false;
    for (const r of m.rockerResidualMm) if (r > maxResMm) maxResMm = r;
  }
  check('17.03', '车体俯仰和侧倾时悬架连杆、摇臂与车轮保持闭合几何连接',
    allOk && maxResMm < 1e-3,
    `solverOk=${allOk} · maxRockerResidual=${maxResMm.toExponential(2)} mm`);
}

// 4. 后轴扭矩只直接输入后轮，四轮可以具有不同转速和滑移状态。
{
  const t = drivelineComputeTorques({
    maxDriveTorque: 4200, maxBrakeTorque: 14000, brakeBias: 56,
    throttle: 1.0, brake: 0, speedHold: false, wheelOmega: [20, 20, 20, 20]
  });
  const sim = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'static', speedKph: 0 }), { settle: 0 });
  simStartExcitation(sim, 'launch', { throttlePeak: 1.0, duration: 1.0 });
  simRunFor(sim, 0.35);
  const m = simBuildModel(sim);
  const frontAvg = 0.5 * (m.wheelOmega[0] + m.wheelOmega[1]);
  const rearAvg = 0.5 * (m.wheelOmega[2] + m.wheelOmega[3]);
  check('17.04', '后轴扭矩仅直接输入后轮，四轮可具有不同转速与滑移态',
    t.drive[0] === 0 && t.drive[1] === 0 && t.drive[2] > 1000 && t.drive[3] > 1000 &&
    rearAvg > frontAvg + 2 && m.tires[2].kappa > m.tires[0].kappa + 0.05,
    `drive=[${t.drive.map((v) => v.toFixed(0)).join(',')}] · ωF=${frontAvg.toFixed(1)} vs ωR=${rearAvg.toFixed(1)} rad/s`);
}

// 5. 前轮转角能够产生与轮胎侧偏一致的侧向力。
{
  const sLeft = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 140, speedHold: true }));
  const sRight = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 140, speedHold: true }));
  simStartExcitation(sLeft, 'stepSteer', { steerDeg: 6.0, duration: 1.5 });
  simStartExcitation(sRight, 'stepSteer', { steerDeg: -6.0, duration: 1.5 });
  simRunFor(sLeft, 1.0);
  simRunFor(sRight, 1.0);
  const mL = simBuildModel(sLeft);
  const mR = simBuildModel(sRight);
  check('17.05', '前轮转角产生与轮胎侧偏方向一致的侧向力与侧向加速度',
    mL.accelG.lat < -0.5 && mR.accelG.lat > 0.5 &&
    Math.abs(mL.accelG.lat + mR.accelG.lat) < 0.05 &&
    mL.tires[0].fy < -500 && mR.tires[0].fy > 500,
    `+6°->ay=${mL.accelG.lat.toFixed(2)}G (FyFL=${mL.tires[0].fy.toFixed(0)}N) · -6°->ay=${mR.accelG.lat.toFixed(2)}G (FyFL=${mR.tires[0].fy.toFixed(0)}N)`);
}

// 6. 后轮驱动与转向同时发生时，联合滑移限制能够防止纵横向力无限叠加。
{
  const s = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 95 }));
  simStartExcitation(s, 'exitPower', { steerDeg: 10, throttlePeak: 1.0, duration: 2.0 });
  let maxRatio = 0;
  let combinedSeen = false;
  for (let i = 0; i < 800; i += 1) {
    const ev = simStep(s);
    for (const c of ev.corners) {
      if (!c.tire || c.tire.fMax <= 1) continue;
      const mag = Math.hypot(c.tire.fx, c.tire.fy);
      const ratio = mag / c.tire.fMax;
      if (ratio > maxRatio) maxRatio = ratio;
      if (Math.abs(c.tire.fx) > 400 && Math.abs(c.tire.fy) > 400) combinedSeen = true;
    }
  }
  check('17.06', '后轮驱动与转向同时发生时联合滑移严格受摩擦椭圆限制',
    s.flags.finite && combinedSeen && maxRatio <= 1.0 + 1e-6,
    `combined=${combinedSeen} · max(|F|/Fmax)=${maxRatio.toFixed(6)}`);
}

// 7. 下压力在静止时为零，并随速度平方增长。
{
  const s = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'static', aeroLevel: 75 }));
  const d0 = simBuildModel(s).aero.downforceN;
  s.state.vx = 35;
  const d35 = simBuildModel(s).aero.downforceN;
  s.state.vx = 70;
  const d70 = simBuildModel(s).aero.downforceN;
  check('17.07', '气动下压力在静止时严格为零，并随速度平方精确增长',
    d0 === 0 && d35 > 1000 && Math.abs(d70 / d35 - 4) < 1e-12,
    `D(0)=${d0} · D(35)=${d35.toFixed(1)} N · D(70)/D(35)=${(d70 / d35).toFixed(6)}`);
}

// 8. 调整气动平衡时，总下压力系数保持不变，仅压力中心和相关俯仰力矩改变。
{
  const sA = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'static', aeroLevel: 75, aeroBalance: 40 }));
  const sB = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'static', aeroLevel: 75, aeroBalance: 50 }));
  sA.state.vx = 80;
  sB.state.vx = 80;
  const mA = simBuildModel(sA);
  const mB = simBuildModel(sB);
  check('17.08', '调整气动平衡保持总下压力不变，仅压力中心与俯仰力矩改变',
    Math.abs(mA.aero.clA - mB.aero.clA) < 1e-12 &&
    Math.abs(mA.aero.downforceN - mB.aero.downforceN) < 1e-9 &&
    mB.aero.xCoP > mA.aero.xCoP + 0.3 &&
    mB.momentParts.aero[2] < mA.momentParts.aero[2] - 1000,
    `ClA=${mA.aero.clA.toFixed(3)} · D=${mA.aero.downforceN.toFixed(0)} N · xCoP=${mA.aero.xCoP.toFixed(3)}→${mB.aero.xCoP.toFixed(3)} m`);
}

// 9. 下压力通过车体与悬架影响轮载，不存在重复添加等效前后轴下压力的情况。
{
  const sRaw = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'static', aeroLevel: 80 }));
  sRaw.state.vx = 80;
  const mRaw = simBuildModel(sRaw);
  const sTrim = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 288, aeroLevel: 80 }));
  const mTrim = simBuildModel(sTrim);
  check('17.09', '下压力仅通过车体与悬架压缩进入轮载，无重复添加',
    Math.abs(mRaw.sumLoads - sRaw.reference.totalWeight) < 1 &&
    Math.abs(mTrim.sumLoads - (mTrim.totalWeight + mTrim.aero.downforceN)) < 2 &&
    mTrim.heave < mRaw.heave - 0.01,
    `未压缩ΣN=${mRaw.sumLoads.toFixed(0)} N · 配平ΣN=${mTrim.sumLoads.toFixed(0)} N vs mg+D=${(mTrim.totalWeight + mTrim.aero.downforceN).toFixed(0)} N`);
}

// 10. 路面倾斜后，重力仍沿世界竖直方向，轮胎力位于切平面内，车辆具有合理的坡面受力。
{
  const frame = computeRoadFrame(makeSetup(api, { slope: 8, bank: 7 }));
  const sim = simCreate(makeSetup(api, { slope: 8, bank: 7 }), { settle: 1.5 });
  const ev = simEvaluate(sim);
  const m = simBuildModel(sim);
  const worldGravityOk = frame.gravityWorld.x === 0 && frame.gravityWorld.z === 0 && Math.abs(frame.gravityWorld.y + GRAVITY) < 1e-12;
  const tangentForcesPlanar = ev.frictionForces.every((f) => Math.abs(f[1]) < 1e-12);
  const normalEqOk = Math.abs(m.sumLoads - m.totalWeight * frame.cosBeta) < 1;
  const loadTransferOk = m.rearLoad > m.levelLoads[2] + m.levelLoads[3] && m.rightLoad > m.levelLoads[1] + m.levelLoads[3];
  check('17.10', '路面倾斜后重力保持世界竖直、轮胎切向力位于路面切平面内、坡面受力合理',
    worldGravityOk && tangentForcesPlanar && normalEqOk && loadTransferOk,
    `ΣN=${m.sumLoads.toFixed(1)} vs mg·cosβ=${(m.totalWeight * frame.cosBeta).toFixed(1)} N · β=${frame.betaDeg.toFixed(2)}°`);
}

// 11. 物理结果不依赖渲染帧率，典型工况下无非预期数值发散。
{
  const runAtFps = (fps) => {
    const s = simCreate(makeSetup(api, { venue: 'provingGround', regime: 'cruise', speedKph: 260, aeroLevel: 80 }));
    simStartExcitation(s, 'aeroHeavyBrake', { duration: 1.8 });
    const target = 1.2;
    while (s.time + 1e-12 < target) simAdvance(s, Math.min(1 / fps, target - s.time));
    while (s.time + 1e-12 < target) simStep(s);
    return s;
  };
  const s60 = runAtFps(60);
  const s144 = runAtFps(144);
  const identical = s60.state.x === s144.state.x && s60.state.y === s144.state.y &&
    s60.state.vx === s144.state.vx && s60.state.qw === s144.state.qw &&
    s60.state.wheelOmega.every((w, i) => w === s144.state.wheelOmega[i]);
  check('17.11', '物理结果与渲染帧率（60 vs 144 Hz）完全无关且典型工况无数值发散',
    identical && s60.flags.finite && s144.flags.finite,
    `60Hz/144Hz bit-identical · x=${s60.state.x.toFixed(3)} m · v=${(s60.state.vx * 3.6).toFixed(1)} km/h`);
}

console.log('\n' + (failures === 0 ? 'PASS' : 'FAIL') + '  ' + (checks - failures) + '/' + checks + ' DESIGN.md §17 acceptance criteria verified');
if (failures > 0) process.exitCode = 1;
