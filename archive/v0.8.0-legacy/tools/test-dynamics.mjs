import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = (name) => readFileSync(join(root, name), 'utf8');

const threeModule = { exports: {} };
new Function('module', 'exports', 'globalThis', read('vendor/three.min.js') + '\n;')
  .call(threeModule.exports, threeModule, threeModule.exports, globalThis);
const THREE = threeModule.exports;

const factory = new Function('THREE', 'localStorage',
  read('src/js/00-core.js') + '\n' + read('src/js/02-excitation.js') + '\n' + read('src/js/03-suspension.js') + '\n' + read('src/js/04-tire.js') + '\n' + read('src/js/05-body-dynamics.js') + '\n' + read('src/js/06-driveline.js') + '\n' + read('src/js/07-aero.js') + '\n' + read('src/js/08-trim.js') + '\nreturn {' +
  ' computeStatic, computeBodyInertia, runSelfTests, DEFAULTS, NUM_LIMITS, GRAVITY,' +
  ' simCreate, simReset, simStep, simRunFor, simAdvance, simBuildModel, simApplyImpulse,' +
  ' simStartExcitation, simStopExcitation, simSetDriverInput,' +
  ' simEvaluate, runDynamicSelfTests, SIM_DT, simQuatFromEuler, simQuatRotate, simEulerFromQuat,' +
  ' suspSolveCorner, suspensionBuild, suspRackForSteer, suspWheelSteer, simReferencePoint,' +
  ' simRetargetReference, simApplyForceAt, suspRockerPoint, suspEvalReset, suspEvalCount,' +
  ' TRIM_MAX_RACK_M, computeTrim' +
  '};');
const api = factory(THREE, { getItem: () => null, setItem: () => {} });
const {
  computeStatic,
  runSelfTests,
  DEFAULTS,
  NUM_LIMITS,
  GRAVITY,
  simCreate,
  simReset,
  simStep,
  simRunFor,
  simAdvance,
  simBuildModel,
  simApplyImpulse,
  simStartExcitation,
  simStopExcitation,
  simSetDriverInput,
  runDynamicSelfTests,
  SIM_DT,
  suspSolveCorner,
  suspensionBuild,
  suspRackForSteer,
  suspWheelSteer,
  simReferencePoint,
  TRIM_MAX_RACK_M,
  computeTrim,
  simEvaluate,
  simQuatFromEuler,
  simQuatRotate,
  simRetargetReference,
  simApplyForceAt,
  suspRockerPoint,
  suspEvalReset,
  suspEvalCount
} = api;

let failures = 0;
let checks = 0;
function check(name, condition, detail = '') {
  checks += 1;
  if (condition) {
    console.log('  ok   ' + name + (detail ? '  [' + detail + ']' : ''));
    return;
  }
  failures += 1;
  console.error('  FAIL ' + name + (detail ? '  [' + detail + ']' : ''));
}
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function make(patch) {
  return Object.assign({}, DEFAULTS, patch);
}
function maxAbs(values) {
  return Math.max(...values.map((value) => Math.abs(value)));
}
function loadError(model, reference) {
  return Math.max(...model.loads.map((value, index) => Math.abs(value - reference.loads[index])));
}
function mulberry32(seed) {
  return function random() {
    let t = (seed += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function randomBetween(random, lo, hi) {
  return lo + random() * (hi - lo);
}

console.log('FS-01 stage-02 dynamics verification');

console.log('\n[1] derived setup reference');
const reference = computeStatic(DEFAULTS);
check('inertia is finite and positive', finite(reference.inertia.Ixx) && reference.inertia.Ixx > 0 && reference.inertia.Iyy > 0 && reference.inertia.Izz > 0, JSON.stringify(reference.inertia));
check('natural frequencies are finite and positive', finite(reference.frequencies.heave) && reference.frequencies.heave > 0 && reference.frequencies.roll > 0 && reference.frequencies.pitch > 0, Object.values(reference.frequencies).map((value) => value.toFixed(2)).join(' / ') + ' Hz');
check('wheel damping is positive', reference.damperRateWheel.every((value) => finite(value) && value > 0));
check(
  'motion ratios follow the horizontal-spring design',
  reference.motionRatio.front > 1.15 && reference.motionRatio.front < 1.30 &&
    reference.motionRatio.rear > 0.45 && reference.motionRatio.rear < 0.60,
  reference.motionRatio.front.toFixed(4) + ' / ' + reference.motionRatio.rear.toFixed(4)
);
check('coil rate follows wheel rate / i^2', reference.springRateCoil.every((value, index) => Math.abs(value - reference.springRates[index] / Math.pow(reference.suspension.design[index].motionRatio, 2)) < 1e-6));
check(
  'coil rates recompute to the horizontal-spring targets',
  reference.springRateCoil.every((value, index) => Math.abs(value / 1000 - (index < 2 ? 95.69 : 641.14)) < 1),
  reference.springRateCoil.map((value) => (value / 1000).toFixed(2)).join(' / ') + ' N/mm'
);

console.log('\n[1b] mechanism kinematics');
const mechanism = reference.suspension.corners;
const designRows = reference.suspension.design;
const travelSamples = [-25, -15, 0, 15, 25];
let closureMax = 0;
let contactMax = 0;
const solvedRows = travelSamples.map((mm) => {
  const solved = mechanism.map((corner) => suspSolveCorner(
    corner,
    { x: 0, y: -mm / 1000, z: 0 },
    new THREE.Quaternion(),
    0,
    null,
    true
  ));
  closureMax = Math.max(closureMax, ...solved.map((row) => row.error));
  contactMax = Math.max(contactMax, ...solved.map((row) => Math.abs(row.contact.y - mm / 1000)));
  return solved;
});
check('four corner mechanisms close over ±25 mm travel', closureMax < 1e-6, (closureMax * 1000).toExponential(2) + ' mm');
check('tire contact stays on the road plane', contactMax < 1e-6, contactMax.toExponential(2) + ' m');
check(
  'bump shortens every coil and droop extends it',
  designRows.every((row, i) => solvedRows[3][i].coilLength < row.length0 - 1e-4 && solvedRows[1][i].coilLength > row.length0 + 1e-4),
  designRows.map((row, i) => ((solvedRows[3][i].coilLength - row.length0) * 1000).toFixed(2)).join(' / ') + ' mm'
);
check(
  'measured motion ratios stay inside the 0.2-2.5 guard',
  solvedRows.every((row) => row.every((corner) => corner.motionRatio != null && corner.motionRatio > 0.2 && corner.motionRatio < 2.5)),
  reference.motionRatio.front.toFixed(3) + ' / ' + reference.motionRatio.rear.toFixed(3)
);
check(
  'every ±25 mm mechanism solution is healthy above a ratio of 1',
  solvedRows.every((row) => row.every((corner) => corner.ok && corner.frame.converged && corner.rocker.feasible)),
  solvedRows.map((row) => row.map((corner) => corner.motionRatioState).join('/')).join(' · ')
);
// Low bump steer: the steering arm height is chosen so ±25 mm of wheel travel
// changes the wheel angle only marginally.
let frontBumpSteer = 0;
let rearBumpSteer = 0;
const bumpQuat = new THREE.Quaternion();
for (const corner of mechanism) {
  const base = suspSolveCorner(corner, { x: 0, y: 0, z: 0 }, bumpQuat, 0, null, false);
  for (const mm of [-25, 25]) {
    const moved = suspSolveCorner(corner, { x: 0, y: -mm / 1000, z: 0 }, bumpQuat, 0, base.seed, false);
    const delta = Math.abs(suspWheelSteer(moved.wheelQuat) - suspWheelSteer(base.wheelQuat)) * 180 / Math.PI;
    if (corner.front) frontBumpSteer = Math.max(frontBumpSteer, delta);
    else rearBumpSteer = Math.max(rearBumpSteer, delta);
  }
}
check(
  '±25 mm bump steer stays small',
  frontBumpSteer < 0.15 && rearBumpSteer < 0.06,
  '前 ' + frontBumpSteer.toFixed(4) + '° / 后 ' + rearBumpSteer.toFixed(4) + '°'
);

// Rack calibration: ±18° is about 32 mm of travel with this steering geometry.
const rackQuat = new THREE.Quaternion();
const rackOrigin = { x: 0, y: 0, z: 0 };
const rackTargets = [-18, -12, 0, 12, 18];
let rackWorstError = 0;
const rackShifts = [];
for (const deg of rackTargets) {
  const target = deg * Math.PI / 180;
  const shift = suspRackForSteer(mechanism, rackOrigin, rackQuat, target);
  const solved = mechanism.filter((corner) => corner.front).map((corner) =>
    suspSolveCorner(corner, rackOrigin, rackQuat, shift, null, false));
  const mean = solved.reduce((acc, row) => acc + suspWheelSteer(row.wheelQuat), 0) / solved.length;
  rackWorstError = Math.max(rackWorstError, Math.abs(mean - target) * 180 / Math.PI);
  rackShifts.push(shift);
}
check(
  'rack calibration reaches ±18° with a mean error below 1e-4°',
  rackWorstError < 1e-4,
  'worst ' + rackWorstError.toExponential(2) + '° at ' + rackShifts.map((value, index) => rackTargets[index] + '°=' + (value * 1000).toFixed(2) + 'mm').join(' / ')
);
check(
  'rack calibration returns a monotonic shift over the target range',
  rackShifts.every((value, index) => index === 0 || value > rackShifts[index - 1]),
  rackShifts.map((value) => (value * 1000).toFixed(2)).join(' / ') + ' mm'
);
check(
  'rack calibration does not write corner.rackSeed',
  mechanism.every((corner) => corner.rackSeed === undefined),
  mechanism.map((corner) => corner.rackSeed === undefined ? 'clean' : 'seeded').join(' / ')
);
const rackSteer18 = 18 * Math.PI / 180;
const rackShiftA = suspRackForSteer(mechanism, rackOrigin, rackQuat, rackSteer18);
for (const corner of mechanism) corner.rackSeed = { thL: 0.4, thU: -0.3, spin: 0.2 };
const rackShiftB = suspRackForSteer(mechanism, rackOrigin, rackQuat, rackSteer18);
const rackShiftC = suspRackForSteer(mechanism, rackOrigin, rackQuat, -rackSteer18);
for (const corner of mechanism) delete corner.rackSeed;
check(
  'rack calibration is repeatable and independent of stale seeds',
  rackShiftA === rackShiftB && Math.abs(rackShiftC + rackShiftA) < 1e-9,
  (rackShiftA * 1000).toFixed(6) + ' / ' + (rackShiftB * 1000).toFixed(6) + ' mm · -18° ' + (rackShiftC * 1000).toFixed(6) + ' mm'
);
const strokeSim = simCreate(DEFAULTS, { settle: 1.5 });
simApplyImpulse(strokeSim, 'heave');
simRunFor(strokeSim, 0.06);
const strokeModel = simBuildModel(strokeSim);
check(
  'telemetry compression equals the solved coil stroke',
  strokeModel.springCompressionMm.every((value, i) =>
    Math.abs(value - (designRows[i].length0 - strokeModel.solved[i].coilLength) * 1000) < 1e-6),
  strokeModel.springCompressionMm.map((value) => value.toFixed(2)).join(' / ') + ' mm'
);
check(
  'solved wheel poses remain on the plane',
  strokeModel.solved.every((row) => Math.abs(row.contact[1]) < 1e-6),
  strokeModel.solved.map((row) => row.contact[1].toExponential(1)).join(' / ')
);
const strokeEval = simEvaluate(strokeSim);
check(
  'telemetry coil length equals the force-chain length',
  strokeModel.solved.every((row, i) =>
    row && row.coilLength === strokeEval.corners[i].coilLength &&
    row.coilSource === strokeEval.corners[i].coilSource),
  strokeModel.solved.map((row) => row.coilSource).join(' / ')
);
check(
  'healthy telemetry reports the mechanism as the coil source',
  strokeModel.solved.every((row) => row && row.coilSource === 'mechanism'),
  strokeModel.solved.map((row) => row.coilSource).join(' / ')
);
check('static self-tests still pass', runSelfTests(DEFAULTS).every((test) => test.ok));

console.log('\n[1c] torsion-bar spring calibration & twist response');
{
  const radToDeg = 180 / Math.PI;
  const degToRad = Math.PI / 180;
  check(
    'static reference declares torsion-bar spring type',
    reference.springType === 'torsion-bar',
    String(reference.springType)
  );
  check(
    'torsion ratios match design dThetaDy (rad/m)',
    reference.torsionRatio &&
      reference.torsionRatio.front > 9.2 && reference.torsionRatio.front < 10.2 &&
      reference.torsionRatio.rear > 9.3 && reference.torsionRatio.rear < 10.3 &&
      Math.abs(reference.torsionRatio.front - Math.abs(designRows[0].dThetaDy)) < 1e-9 &&
      Math.abs(reference.torsionRatio.rear - Math.abs(designRows[2].dThetaDy)) < 1e-9,
    reference.torsionRatio.front.toFixed(4) + ' / ' + reference.torsionRatio.rear.toFixed(4) + ' rad/m'
  );
  check(
    'torsion-bar stiffness equals curvature-compensated (k + N0 * d2ThetaDy2 / dThetaDy) / dThetaDy^2 (N·m/rad)',
    Array.isArray(reference.torsionBarRate) &&
      reference.torsionBarRate.length === 4 &&
      reference.torsionBarRate.every((rate, i) => {
        const row = designRows[i];
        const kTarget = Math.max(
          reference.springRates[i] * 0.25,
          reference.springRates[i] + reference.baseLoads[i] * (row.d2ThetaDy2 / row.dThetaDy)
        );
        return Math.abs(rate - kTarget / Math.pow(row.dThetaDy, 2)) < 1e-6 &&
          Math.abs(rate - row.torsionRate) < 1e-9 &&
          Math.abs(rate - (i < 2 ? 1453.94 : 1732.25)) < 2;
      }),
    reference.torsionBarRate.map((v) => v.toFixed(2)).join(' / ') + ' N·m/rad'
  );
  check(
    'torsion-bar stiffness per degree equals torsionBarRate * DEG (N·m/deg)',
    Array.isArray(reference.torsionBarRateDeg) &&
      reference.torsionBarRateDeg.length === 4 &&
      reference.torsionBarRateDeg.every((rateDeg, i) =>
        Math.abs(rateDeg - reference.torsionBarRate[i] * degToRad) < 1e-9 &&
        Math.abs(rateDeg - (i < 2 ? 25.38 : 30.23)) < 0.05),
    reference.torsionBarRateDeg.map((v) => v.toFixed(2)).join(' / ') + ' N·m/deg'
  );
  check(
    'torsion-bar preload refAngle matches baseLoads / (K_theta * dThetaDy)',
    designRows.every((row, i) => {
      const expected = row.rockerAngle0 + reference.baseLoads[i] / (row.torsionRate * row.dThetaDy);
      return Math.abs(row.refAngle - expected) < 1e-12;
    }),
    designRows.map((row) => ((row.refAngle - row.rockerAngle0) * radToDeg).toFixed(2) + '°').join(' / ')
  );
  // Analytic dThetaDy vs numeric central difference across +/-25 mm travel.
  let maxDThetaRel = 0;
  const tbQuat = new THREE.Quaternion();
  for (const mm of [-25, -15, 0, 15, 25]) {
    for (const corner of mechanism) {
      const solved = suspSolveCorner(corner, { x: 0, y: -mm / 1000, z: 0 }, tbQuat, 0, null, true);
      const eps = 1e-4;
      const hi = suspSolveCorner(corner, { x: 0, y: -mm / 1000 + eps, z: 0 }, tbQuat, 0, solved.seed, true);
      const lo = suspSolveCorner(corner, { x: 0, y: -mm / 1000 - eps, z: 0 }, tbQuat, 0, solved.seed, true);
      const numeric = (hi.rockerAngle - lo.rockerAngle) / (2 * eps);
      if (Math.abs(numeric) > 1e-9 && solved.dThetaDy != null) {
        maxDThetaRel = Math.max(maxDThetaRel, Math.abs(solved.dThetaDy - numeric) / Math.abs(numeric));
      }
    }
  }
  check(
    'analytic dThetaDy matches numeric derivative across ±25 mm (< 1e-4)',
    maxDThetaRel < 1e-4,
    'max rel ' + maxDThetaRel.toExponential(2)
  );
  check(
    'level static torsion-bar equilibrium has zero residual and zero twist',
    reference.forceError < 1e-6 &&
      reference.momentXError < 1e-6 &&
      reference.momentZError < 1e-6 &&
      Array.isArray(reference.torsionTwistDeg) &&
      reference.torsionTwistDeg.every((deg) => Math.abs(deg) < 1e-9),
    'err=' + Math.max(reference.forceError, reference.momentXError, reference.momentZError).toExponential(2)
  );
  check(
    'dynamic force chain uses pure torsion-bar torque law and reports torsionTwistDeg',
    strokeModel.springType === 'torsion-bar' &&
      Array.isArray(strokeModel.torsionTwistDeg) &&
      strokeEval.corners.every((corner, i) => {
        const row = designRows[i];
        const expectedForce = -row.torsionRate * (corner.solved.rockerAngle - row.refAngle) * corner.solved.dThetaDy;
        const expectedTwist = (strokeModel.solved[i].rockerAngle - row.rockerAngle0) * radToDeg;
        return Math.abs(corner.springForce - expectedForce) < 1e-9 &&
          Math.abs(strokeModel.torsionTwistDeg[i] - expectedTwist) < 1e-9;
      }),
    strokeModel.torsionTwistDeg.map((deg) => deg.toFixed(2) + '°').join(' / ')
  );
  // Heave bump (-15 mm body) vs droop (+15 mm body) twist sign & magnitude.
  const bumpTwist = mechanism.map((corner, i) =>
    (suspSolveCorner(corner, { x: 0, y: -0.015, z: 0 }, tbQuat, 0, null, true).rockerAngle - designRows[i].rockerAngle0) * radToDeg);
  const droopTwist = mechanism.map((corner, i) =>
    (suspSolveCorner(corner, { x: 0, y: 0.015, z: 0 }, tbQuat, 0, null, true).rockerAngle - designRows[i].rockerAngle0) * radToDeg);
  check(
    'heave bump winds torsion bars negative and droop positive with realistic angle',
    bumpTwist.every((deg) => deg < -7 && deg > -10.5) &&
      droopTwist.every((deg) => deg > 7 && deg < 10.5),
    'bump ' + bumpTwist.map((d) => d.toFixed(2) + '°').join('/') + ' · droop ' + droopTwist.map((d) => d.toFixed(2) + '°').join('/')
  );
  // Pitch (uphill slope: nose lifts +, rear squats -) & Roll (right bank: right compresses more - than left).
  const pitchStatic = computeStatic(make({ slope: 8, bank: 0 }));
  const pitchSim = simCreate(make({ slope: 8, bank: 0 }), { settle: 3.0 });
  const pitchDyn = simBuildModel(pitchSim);
  check(
    'uphill pitch twists front torsion bars positive and rear negative symmetrically',
    pitchStatic.forceError < 1e-5 && pitchStatic.momentXError < 1e-5 && pitchStatic.momentZError < 1e-5 &&
      pitchStatic.torsionTwistDeg[0] > 0.05 && pitchStatic.torsionTwistDeg[1] > 0.05 &&
      pitchStatic.torsionTwistDeg[2] < -0.05 && pitchStatic.torsionTwistDeg[3] < -0.05 &&
      Math.abs(pitchStatic.torsionTwistDeg[0] - pitchStatic.torsionTwistDeg[1]) < 1e-6 &&
      Math.abs(pitchStatic.torsionTwistDeg[2] - pitchStatic.torsionTwistDeg[3]) < 1e-6 &&
      pitchDyn.torsionTwistDeg.every((deg, i) => Math.abs(deg - pitchStatic.torsionTwistDeg[i]) < 0.05),
    pitchStatic.torsionTwistDeg.map((d) => d.toFixed(3) + '°').join(' / ')
  );
  const rollStatic = computeStatic(make({ slope: 0, bank: 7 }));
  const rollSim = simCreate(make({ slope: 0, bank: 7 }), { settle: 3.0 });
  const rollDyn = simBuildModel(rollSim);
  check(
    'right bank winds right torsion bars more negative than left with static/dynamic agreement',
    rollStatic.forceError < 1e-5 && rollStatic.momentXError < 1e-5 && rollStatic.momentZError < 1e-5 &&
      rollStatic.torsionTwistDeg[1] < rollStatic.torsionTwistDeg[0] - 0.1 &&
      rollStatic.torsionTwistDeg[3] < rollStatic.torsionTwistDeg[2] - 0.1 &&
      rollDyn.torsionTwistDeg.every((deg, i) => Math.abs(deg - rollStatic.torsionTwistDeg[i]) < 0.05),
    rollStatic.torsionTwistDeg.map((d) => d.toFixed(3) + '°').join(' / ')
  );
}

console.log('\n[2] level dynamic equilibrium');
const levelSim = simCreate(DEFAULTS, { settle: 2.5 });
const levelModel = simBuildModel(levelSim);
const levelError = loadError(levelModel, reference);
// B2-3: the unified contact patch carries the camber/toe offset of the solved
// mechanism, so the level equilibrium shifts by ~0.01 N and ~1e-6 deg.
check('level loads match the static reference', levelError < 0.05, levelError.toExponential(2) + ' N');
check('level attitude is exactly level', Math.abs(levelModel.poseDeg.pitch) < 1e-4 && Math.abs(levelModel.poseDeg.roll) < 1e-4);
check('level corner loads are the design loads', levelModel.loads.every((value, index) => Math.abs(value - reference.baseLoads[index]) < 0.01));
check('level total normal = mg', Math.abs(levelModel.sumLoads - DEFAULTS.mass * GRAVITY) < 0.01, levelModel.sumLoads.toFixed(3) + ' N');
check('level body is held by static friction', levelSim.flags.holding === true && levelModel.sim.holding === true);
check('level contact is maintained', levelModel.contactOk && levelModel.liftedCount === 0);

console.log('\n[3] tilted-plane convergence');
for (const patch of [{ slope: 8, bank: 0 }, { slope: 0, bank: 7 }, { slope: 6, bank: 5 }, { slope: -10, bank: -10 }]) {
  const source = make(patch);
  const target = computeStatic(source);
  const sim = simCreate(source, { settle: 4 });
  const model = simBuildModel(sim);
  const label = 'slope ' + (patch.slope || 0) + ' bank ' + (patch.bank || 0);
  check(label + ': dynamic loads converge to the static solution', loadError(model, target) < 1, loadError(model, target).toFixed(3) + ' N');
  check(label + ': total normal = mg cos(beta)', Math.abs(model.sumLoads - target.totalNormal) < 0.5, model.sumLoads.toFixed(2) + ' / ' + target.totalNormal.toFixed(2) + ' N');
  check(label + ': loads are non-negative and finite', model.loads.every((value) => finite(value) && value >= 0));
  check(label + ': vehicle remains grounded', model.contactOk);
}

console.log('\n[4] anti-roll bar dynamics');
const heaveSim = simCreate(DEFAULTS, { settle: 1.5 });
simApplyImpulse(heaveSim, 'heave');
let maxArbHeave = 0;
for (let i = 0; i < 300; i += 1) {
  simStep(heaveSim);
  const model = simBuildModel(heaveSim);
  maxArbHeave = Math.max(maxArbHeave, maxAbs(model.arbForce));
}
check('symmetric heave produces no anti-roll force', maxArbHeave < 1e-3, maxArbHeave.toExponential(2) + ' N');

const rollSoft = simCreate(make({ arbFront: 0, arbRear: 0 }), { settle: 1.2 });
const rollHard = simCreate(make({ arbFront: 100, arbRear: 100 }), { settle: 1.2 });
simApplyImpulse(rollSoft, 'roll');
simApplyImpulse(rollHard, 'roll');
let softPeak = 0;
let hardPeak = 0;
for (let i = 0; i < 450; i += 1) {
  simStep(rollSoft);
  simStep(rollHard);
  const softQ = [rollSoft.state.qw, rollSoft.state.qx, rollSoft.state.qy, rollSoft.state.qz];
  const hardQ = [rollHard.state.qw, rollHard.state.qx, rollHard.state.qy, rollHard.state.qz];
  softPeak = Math.max(softPeak, Math.abs(api.simEulerFromQuat(softQ).roll));
  hardPeak = Math.max(hardPeak, Math.abs(api.simEulerFromQuat(hardQ).roll));
}
check('higher ARB reduces the roll response', hardPeak < softPeak && softPeak > 1e-4, (softPeak * 180 / Math.PI).toFixed(3) + '° -> ' + (hardPeak * 180 / Math.PI).toFixed(3) + '°');

console.log('\n[5] impulse and damping');
const lowDamp = simCreate(make({ dampingF: 0.1, dampingR: 0.1 }), { settle: 1.5 });
const highDamp = simCreate(make({ dampingF: 0.9, dampingR: 0.9 }), { settle: 1.5 });
simApplyImpulse(lowDamp, 'heave');
simApplyImpulse(highDamp, 'heave');
let lowPeak = 0;
let highPeak = 0;
for (let i = 0; i < 600; i += 1) {
  simStep(lowDamp);
  simStep(highDamp);
  lowPeak = Math.max(lowPeak, Math.abs(simReferencePoint(lowDamp).y - lowDamp.reference.heave));
  highPeak = Math.max(highPeak, Math.abs(simReferencePoint(highDamp).y - highDamp.reference.heave));
}
simRunFor(lowDamp, 2.0);
simRunFor(highDamp, 2.0);
const lowTail = Math.abs(simReferencePoint(lowDamp).y - lowDamp.reference.heave);
const highTail = Math.abs(simReferencePoint(highDamp).y - highDamp.reference.heave);
check('heave impulse produces a visible response', lowPeak > 0.005, (lowPeak * 1000).toFixed(2) + ' mm');
check('higher damping leaves a smaller late amplitude', highTail < lowTail, (highTail * 1e6).toFixed(2) + ' vs ' + (lowTail * 1e6).toFixed(2) + ' um');
check('both damped responses remain finite', lowDamp.flags.finite && highDamp.flags.finite);

console.log('\n[6] determinism and fixed step');
const detA = simCreate(DEFAULTS, { settle: 0.4 });
const detB = simCreate(DEFAULTS, { settle: 0.4 });
simApplyImpulse(detA, 'pitch');
simApplyImpulse(detB, 'pitch');
simRunFor(detA, 1.0);
simRunFor(detB, 1.0);
check('identical runs are bit-identical', simReferencePoint(detA).y === simReferencePoint(detB).y && detA.state.qx === detB.state.qx && detA.state.wz === detB.state.wz);
const fixedA = simCreate(DEFAULTS, { settle: 0.4 });
const fixedB = simCreate(DEFAULTS, { settle: 0.4 });
simApplyImpulse(fixedA, 'roll');
simApplyImpulse(fixedB, 'roll');
for (let i = 0; i < 120; i += 1) simAdvance(fixedA, 1 / 60);
for (let i = 0; i < 288; i += 1) simAdvance(fixedB, 1 / 144);
check('60 Hz and 144 Hz frames produce the same simulation time', Math.abs(fixedA.time - fixedB.time) <= SIM_DT + 1e-12, fixedA.time.toFixed(6) + ' / ' + fixedB.time.toFixed(6));
check('60 Hz and 144 Hz frames produce the same body state', Math.abs(simReferencePoint(fixedA).y - simReferencePoint(fixedB).y) < 1e-9 && Math.abs(fixedA.state.qx - fixedB.state.qx) < 1e-9);
check('frame accumulation stays within one fixed step', Math.abs(fixedA.time - 2.4) <= SIM_DT + 1e-12 && Math.abs(fixedB.time - 2.4) <= SIM_DT + 1e-12);

console.log('\n[7] parking friction and sliding');
const parked = simCreate(make({ slope: 8, bank: 0 }), { settle: 2 });
const parkedReference = simReferencePoint(parked);
check('slope within mu is held', parked.flags.holding === true && Math.hypot(parkedReference.x, parkedReference.z) < 1e-6, Math.hypot(parkedReference.x, parkedReference.z).toExponential(2) + ' m');
const slide = simCreate(make({ slope: 10, bank: 10, friction: 0.2 }), { settle: 2 });
const slideDistance = Math.hypot(slide.state.x, slide.state.z);
check('low grip releases the planar degrees of freedom', slide.flags.sliding === true && slideDistance > 0.1, slideDistance.toFixed(3) + ' m');
check('sliding state stays finite', slide.flags.finite === true && finite(slide.state.x) && finite(slide.state.z));
const grip = simCreate(make({ slope: 10, bank: 10, friction: 1.4 }), { settle: 2 });
const gripReference = simReferencePoint(grip);
check('high grip holds the same geometry', grip.flags.holding === true && Math.hypot(gripReference.x, gripReference.z) < 1e-6);

console.log('\n[8] random envelope');
const random = mulberry32(20261031);
let randomFailures = 0;
let minDynamicLoad = Infinity;
for (let i = 0; i < 120; i += 1) {
  const source = make({
    slope: randomBetween(random, NUM_LIMITS.slope[0], NUM_LIMITS.slope[1]),
    bank: randomBetween(random, NUM_LIMITS.bank[0], NUM_LIMITS.bank[1]),
    friction: randomBetween(random, NUM_LIMITS.friction[0], NUM_LIMITS.friction[1]),
    mass: randomBetween(random, NUM_LIMITS.mass[0], NUM_LIMITS.mass[1]),
    frontWeightPct: randomBetween(random, NUM_LIMITS.frontWeightPct[0], NUM_LIMITS.frontWeightPct[1]),
    cgHeight: randomBetween(random, NUM_LIMITS.cgHeight[0], NUM_LIMITS.cgHeight[1]),
    cgLateral: randomBetween(random, NUM_LIMITS.cgLateral[0], NUM_LIMITS.cgLateral[1]),
    wheelbase: randomBetween(random, NUM_LIMITS.wheelbase[0], NUM_LIMITS.wheelbase[1]),
    trackFront: randomBetween(random, NUM_LIMITS.trackFront[0], NUM_LIMITS.trackFront[1]),
    trackRear: randomBetween(random, NUM_LIMITS.trackRear[0], NUM_LIMITS.trackRear[1]),
    wheelRadius: randomBetween(random, NUM_LIMITS.wheelRadius[0], NUM_LIMITS.wheelRadius[1]),
    wheelRateF: randomBetween(random, NUM_LIMITS.wheelRateF[0], NUM_LIMITS.wheelRateF[1]),
    wheelRateR: randomBetween(random, NUM_LIMITS.wheelRateR[0], NUM_LIMITS.wheelRateR[1]),
    dampingF: randomBetween(random, NUM_LIMITS.dampingF[0], NUM_LIMITS.dampingF[1]),
    dampingR: randomBetween(random, NUM_LIMITS.dampingR[0], NUM_LIMITS.dampingR[1]),
    arbFront: randomBetween(random, NUM_LIMITS.arbFront[0], NUM_LIMITS.arbFront[1]),
    arbRear: randomBetween(random, NUM_LIMITS.arbRear[0], NUM_LIMITS.arbRear[1])
  });
  const sim = simCreate(source, { settle: 0.5 });
  const impulse = ['heave', 'roll', 'pitch'][i % 3];
  simApplyImpulse(sim, impulse);
  simRunFor(sim, 0.6);
  const model = simBuildModel(sim);
  minDynamicLoad = Math.min(minDynamicLoad, model.minLoad);
  if (!model.loads.every((value) => finite(value) && value >= 0) || !sim.flags.finite ||
      !finite(model.heave) || !finite(model.poseDeg.pitch) || !finite(model.poseDeg.roll)) {
    randomFailures += 1;
  }
}
check('120 random setups stay finite and grounded', randomFailures === 0, randomFailures + ' failures');
check('random dynamic loads remain non-negative', minDynamicLoad >= 0, minDynamicLoad.toFixed(2) + ' N');

console.log('\n[9] built-in dynamic self-tests');
const dynamicTests = runDynamicSelfTests(DEFAULTS);
check('dynamic self-test count is 16', dynamicTests.length === 16, String(dynamicTests.length));
check('all dynamic self-tests pass', dynamicTests.every((test) => test.ok), dynamicTests.filter((test) => !test.ok).map((test) => test.name).join(', '));


console.log('\n[10] contact state machine');
function contactMode(sim) {
  return sim.contact && sim.contact.mode ? sim.contact.mode : 'NONE';
}
{
  const sim = simCreate(make({ slope: 0, bank: 0 }));
  const x0 = sim.state.x;
  const z0 = sim.state.z;
  sim.state.vx = 0.0005;
  simStep(sim);
  const vxOne = sim.state.vx;
  for (let i = 0; i < 3; i += 1) simStep(sim);
  const travel = Math.hypot(sim.state.x - x0, sim.state.z - z0);
  check(
    'low speed holds without creeping',
    Math.abs(vxOne) < 1e-12 && contactMode(sim) === 'HOLD' && travel <= 2e-6,
    'vx ' + vxOne.toExponential(1) + ' · ' + contactMode(sim) + ' · ' + (travel * 1e6).toFixed(2) + ' um'
  );
}
{
  const sim = simCreate(make({ slope: 0, bank: 0 }), { settle: 0.5 });
  const model = simBuildModel(sim);
  check(
    'contact state is observable and mirrors the legacy flags',
    typeof sim.contact.mode === 'string' &&
      (sim.contact.mode === 'HOLD') === sim.flags.holding &&
      (sim.contact.mode === 'SLIP') === sim.flags.sliding &&
      model.sim.mode === sim.contact.mode,
    sim.contact.mode + ' · flags ' + String(sim.flags.holding) + '/' + String(sim.flags.sliding)
  );
}
{
  const sim = simCreate(make({ slope: 0, bank: 0 }));
  const x0 = sim.state.x;
  sim.state.vx = 0.01;
  simStep(sim);
  const dx = sim.state.x - x0;
  check(
    'one step cannot reverse the friction velocity',
    sim.state.vx >= 0 && sim.state.vx < 1e-6 && dx >= 0 && dx < 1e-4,
    'vx ' + sim.state.vx.toExponential(2) + ' · dx ' + (dx * 1000).toFixed(4) + ' mm'
  );
}
{
  const sim = simCreate(make({ slope: 8, friction: 1.4 }));
  const x0 = sim.state.x;
  const z0 = sim.state.z;
  sim.state.vx = 0.0005;
  for (let i = 0; i < 4; i += 1) simStep(sim);
  check(
    'slope perturbation re-parks',
    contactMode(sim) === 'HOLD' && Math.abs(sim.state.vx) < 1e-12 &&
      Math.hypot(sim.state.x - x0, sim.state.z - z0) < 1e-4,
    contactMode(sim) + ' · vx ' + sim.state.vx.toExponential(1)
  );
}
{
  const sim = simCreate(make({ slope: 10, bank: 10, friction: 0.2 }));
  sim.state.vx = 0.4;
  simRunFor(sim, 1.0);
  const before = { x: sim.state.x, z: sim.state.z, vx: sim.state.vx, vz: sim.state.vz, mode: contactMode(sim) };
  simRetargetReference(sim, make({ slope: 0, bank: 0, friction: 0.9 }));
  const preserved = sim.state.x === before.x && sim.state.z === before.z &&
    sim.state.vx === before.vx && sim.state.vz === before.vz &&
    contactMode(sim) === before.mode && sim.cornerSeed.every((seed) => seed === null);
  for (let i = 0; i < 50; i += 1) simStep(sim);
  const parkedQ = [sim.state.qw, sim.state.qx, sim.state.qy, sim.state.qz];
  const parkedYawRoad = simQuatRotate(parkedQ, [sim.state.wx, sim.state.wy, sim.state.wz])[1];
  const parked = contactMode(sim) === 'HOLD' &&
    Math.abs(sim.state.vx) < 1e-12 && Math.abs(sim.state.vz) < 1e-12 && Math.abs(parkedYawRoad) < 1e-12;
  const x1 = sim.state.x;
  const z1 = sim.state.z;
  for (let i = 0; i < 500; i += 1) simStep(sim);
  const drift = Math.hypot(sim.state.x - x1, sim.state.z - z1);
  check(
    'retarget to level re-parks and holds',
    preserved && parked && drift < 1e-9,
    'parked ' + String(parked) + ' · drift ' + drift.toExponential(1) + ' m'
  );
}
{
  const mu = 0.3;
  const cases = [0.99, 1.01].map((ratio) => {
    const deg = Math.atan(ratio * mu) * 180 / Math.PI;
    const sim = simCreate(make({ slope: deg, friction: mu }), { settle: 0.2 });
    const ev = simEvaluate(sim);
    for (let i = 0; i < 2500; i += 1) simStep(sim);
    return { ratio, demandRatio: ev.demand / ev.capacity, mode: contactMode(sim), changes: sim.contact.changes };
  });
  check(
    'capacity boundary does not chatter',
    cases[0].changes === 0 && cases[1].changes <= 2,
    cases.map((item) => item.ratio + ':' + item.mode + '/' + item.changes).join(' · ')
  );
}
{
  const target = 0.8;
  const rates = [10, 12, 30, 60, 144];
  const runs = rates.map((hz) => {
    const sim = simCreate(make({ slope: 0, bank: 0 }));
    sim.state.vx = 0.2;
    sim.state.vz = 0.05;
    let guard = 0;
    while (sim.time + 1e-12 < target && guard < 20000) {
      simAdvance(sim, Math.min(1 / hz, target - sim.time));
      guard += 1;
    }
    while (sim.time + 1e-12 < target) simStep(sim);
    return sim;
  });
  const ref = runs[0];
  const same = runs.every((sim) =>
    sim.time === ref.time &&
    sim.state.x === ref.state.x && sim.state.y === ref.state.y && sim.state.z === ref.state.z &&
    sim.state.vx === ref.state.vx && sim.state.vy === ref.state.vy && sim.state.vz === ref.state.vz &&
    sim.state.qw === ref.state.qw && sim.state.qx === ref.state.qx &&
    sim.state.qy === ref.state.qy && sim.state.qz === ref.state.qz &&
    sim.state.wx === ref.state.wx && sim.state.wy === ref.state.wy && sim.state.wz === ref.state.wz &&
    sim.contact.mode === ref.contact.mode && sim.contact.dwell === ref.contact.dwell &&
    sim.contact.changes === ref.contact.changes && sim.contact.lastChangeStep === ref.contact.lastChangeStep);
  check(
    '10/12/30/60/144 Hz reach the same state and contact sequence',
    same,
    't ' + ref.time.toFixed(6) + ' · steps ' + Math.round(ref.time / SIM_DT) + ' · ' + ref.contact.mode
  );
}
{
  const sim = simCreate(make({ slope: 8, bank: 7 }), { settle: 0.5 });
  const before = JSON.stringify(sim.contact);
  const time0 = sim.time;
  for (let i = 0; i < 100; i += 1) simBuildModel(sim);
  check(
    'telemetry does not advance the contact state',
    JSON.stringify(sim.contact) === before && sim.time === time0,
    sim.contact.mode + ' · changes ' + sim.contact.changes
  );
}
{
  const patches = [{ slope: 8, bank: 7, friction: 0.2 }, { slope: 10, bank: 10, friction: 0.2 }];
  const cases = patches.map((patch) => {
    const sim = simCreate(make(patch));
    sim.state.vx = 0.3;
    sim.state.wy = 0.5;
    const ev = simEvaluate(sim);
    const q = [sim.state.qw, sim.state.qx, sim.state.qy, sim.state.qz];
    const axes = [simQuatRotate(q, [1, 0, 0]), simQuatRotate(q, [0, 1, 0]), simQuatRotate(q, [0, 0, 1])];
    const diag = [sim.reference.inertia.Ixx, sim.reference.inertia.Iyy, sim.reference.inertia.Izz];
    const invYY = axes[0][1] * axes[0][1] / diag[0] + axes[1][1] * axes[1][1] / diag[1] + axes[2][1] * axes[2][1] / diag[2];
    const inertiaYRoad = 1 / invYY;
    const expected = inertiaYRoad * ev.omegaRoad[1] +
      (ev.momentParts.normal[1] + ev.momentParts.impulse[1]) * SIM_DT;
    const withFriction = expected + ev.momentParts.friction[1] * SIM_DT;
    return { ev, expected, withFriction };
  });
  const matches = cases.every((item) => Math.abs(item.ev.arrest.yawMoment - item.expected) < 1e-9);
  const excludesFriction = cases.every((item) => Math.abs(item.withFriction - item.expected) > 1e-6);
  check(
    'yaw stopping budget uses only non-friction moments',
    matches && excludesFriction,
    cases.map((item) => item.ev.arrest.yawMoment.toFixed(4) + ' vs ' + item.expected.toFixed(4)).join(' · ')
  );
}
{
  const sim = simCreate(make({ venue: 'provingGround', regime: 'static', speedKph: 0, speedHold: true }));
  simRunFor(sim, 1.0);
  const model = simBuildModel(sim);
  check(
    'stationary provingGround with speedHold=true and speedKph=0 stays in HOLD without sliding',
    sim.contact.mode === 'HOLD' && sim.flags.sliding === false && sim.contact.changes === 0 && model.sim.sliding === false,
    sim.contact.mode + ' · changes ' + sim.contact.changes + ' · sliding ' + String(model.sim.sliding)
  );
}
{
  const sim = simCreate(make({ venue: 'provingGround', regime: 'static', speedKph: 0 }));
  simSetDriverInput(sim, { throttle: 0.4 });
  const model = simBuildModel(sim);
  check(
    'simBuildModel pairs throttle-initiated sliding with tire branch instead of parking',
    model.sim.branch === 'tire' && !(model.sim.sliding && model.sim.branch !== 'tire'),
    'sliding=' + String(model.sim.sliding) + ' · branch=' + String(model.sim.branch)
  );
}

console.log('\n[11] impulse frame');
function cross3(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function rot3(q, v) {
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
const PITCH_FORCE = [0, -6200, 0];
function impulseSample(kind, yawDeg, pitchDeg, rollDeg) {
  const q = simQuatFromEuler(yawDeg * Math.PI / 180, pitchDeg * Math.PI / 180, rollDeg * Math.PI / 180);
  const base = simCreate(make({}));
  base.state.qw = q[0];
  base.state.qx = q[1];
  base.state.qy = q[2];
  base.state.qz = q[3];
  const baseEv = simEvaluate(base);
  const imp = simCreate(make({}));
  imp.state.qw = q[0];
  imp.state.qx = q[1];
  imp.state.qy = q[2];
  imp.state.qz = q[3];
  simApplyImpulse(imp, kind);
  const impEv = simEvaluate(imp);
  const road = impEv.moment.map((value, index) => value - baseEv.moment[index]);
  const body = rot3([q[0], -q[1], -q[2], -q[3]], road);
  return { q, road, body };
}
const EXPECTED_PITCH_MZ = (0.95 - reference.cgBody.x) * PITCH_FORCE[1];
const EXPECTED_ROLL_MZ = (0 - reference.cgBody.x) * (-4200);
{
  const sample = impulseSample('pitch', 0, 0, 0);
  check(
    'pitch impulse moment at yaw 0 is ' + EXPECTED_PITCH_MZ.toFixed(2),
    Math.abs(sample.road[0]) < 1e-6 && Math.abs(sample.road[1]) < 1e-6 && Math.abs(sample.road[2] - EXPECTED_PITCH_MZ) < 1e-6,
    sample.road.map((value) => value.toFixed(2)).join(' / ')
  );
}
{
  const sample = impulseSample('pitch', 90, 0, 0);
  check(
    'yaw 90 keeps the body moment pure pitch',
    Math.abs(sample.body[0]) < 1e-9 && Math.abs(sample.body[1]) < 1e-9 && Math.abs(sample.body[2] - EXPECTED_PITCH_MZ) < 1e-9 &&
      Math.abs(sample.road[0] - EXPECTED_PITCH_MZ) < 1e-9,
    sample.body.map((value) => value.toFixed(3)).join(' / ')
  );
}
{
  let worst = 0;
  for (let deg = 0; deg < 360; deg += 15) {
    const sample = impulseSample('pitch', deg, 0, 0);
    worst = Math.max(worst, Math.abs(sample.body[0]), Math.abs(sample.body[1]), Math.abs(sample.body[2] - EXPECTED_PITCH_MZ));
  }
  check('24 yaw attitudes keep the body moment', worst <= 1e-9, worst.toExponential(2) + ' N m');
}
{
  const sample = impulseSample('pitch', 0, 10, 10);
  const lever = [
    0.95 - reference.cgBody.x,
    0 - reference.cgBody.y,
    0 - reference.cgBody.z
  ];
  const expected = cross3(rot3(sample.q, lever), PITCH_FORCE);
  const error = maxAbs(sample.road.map((value, index) => value - expected[index]));
  check('composite attitude follows (R x lever) x forceRoad', error <= 1e-9, error.toExponential(2) + ' N m');
}
{
  const heave = impulseSample('heave', 0, 0, 0);
  const roll = impulseSample('roll', 0, 0, 0);
  check(
    'heave acts at CG and roll keeps its own lever',
    maxAbs(heave.road) < 1e-9 &&
      Math.abs(roll.road[0] - 3780) < 1e-6 && Math.abs(roll.road[2] - EXPECTED_ROLL_MZ) < 1e-6,
    'heave ' + heave.road.map((value) => value.toFixed(2)).join('/') +
      ' · roll ' + roll.road.map((value) => value.toFixed(2)).join('/')
  );
}
{
  const sample = impulseSample('pitch', 30, 0, 0);
  const lever = [
    0.95 - reference.cgBody.x,
    0 - reference.cgBody.y,
    0 - reference.cgBody.z
  ];
  const expected = cross3(rot3(sample.q, lever), PITCH_FORCE);
  const error = maxAbs(sample.road.map((value, index) => value - expected[index]));
  check('impulse difference only contains the impulse term', error <= 1e-9, error.toExponential(2) + ' N m');
}

console.log('\n[12] contact point and moment decomposition');
function poseAt(pitchDeg, rollDeg, patch) {
  const sim = simCreate(make(patch || {}), { settle: 0.8 });
  const q = simQuatFromEuler(0, pitchDeg * Math.PI / 180, rollDeg * Math.PI / 180);
  sim.state.qw = q[0];
  sim.state.qx = q[1];
  sim.state.qy = q[2];
  sim.state.qz = q[3];
  return sim;
}
{
  let maxGap = 0;
  let maxSolved = 0;
  let maxY = 0;
  for (const pitch of [0, 2, 5, 10]) {
    const sim = poseAt(pitch, 0);
    const ev = simEvaluate(sim);
    const model = simBuildModel(sim);
    for (let index = 0; index < 4; index += 1) {
      const contact = ev.corners[index].contact;
      const solved = model.solved[index].contact;
      const point = model.contactPoints[index];
      maxGap = Math.max(maxGap, Math.abs(contact[0] - point.x), Math.abs(contact[2] - point.z));
      maxSolved = Math.max(maxSolved,
        Math.abs(contact[0] - solved[0]), Math.abs(contact[1] - solved[1]), Math.abs(contact[2] - solved[2]));
      maxY = Math.max(maxY, Math.abs(contact[1]), Math.abs(solved[1]));
    }
  }
  check(
    'pitch attitudes share one contact point',
    maxGap <= 1e-9 && maxSolved <= 1e-9 && maxY <= 1e-6,
    'gap ' + (maxGap * 1000).toExponential(1) + ' mm · y ' + maxY.toExponential(1) + ' m'
  );
}
{
  let maxGap = 0;
  for (const roll of [0, 2, 5, 10]) {
    const sim = poseAt(0, roll);
    const ev = simEvaluate(sim);
    const model = simBuildModel(sim);
    for (let index = 0; index < 4; index += 1) {
      const contact = ev.corners[index].contact;
      const point = model.contactPoints[index];
      maxGap = Math.max(maxGap, Math.abs(contact[0] - point.x), Math.abs(contact[2] - point.z));
    }
  }
  check('roll attitudes share one contact point', maxGap <= 1e-9, (maxGap * 1000).toExponential(1) + ' mm');
}
{
  let maxY = 0;
  for (const patch of [{ slope: 8, bank: 7 }, { slope: 10, bank: 10 }, { slope: -10, bank: -10 }]) {
    const sim = simCreate(make(patch), { settle: 0.8 });
    const ev = simEvaluate(sim);
    for (const corner of ev.corners) maxY = Math.max(maxY, Math.abs(corner.contact[1]));
  }
  check('contacts stay on the tilted road plane', maxY <= 1e-6, maxY.toExponential(1) + ' m');
}
{
  const sim = poseAt(5, 0);
  const ev = simEvaluate(sim);
  const model = simBuildModel(sim);
  let error = 0;
  for (let index = 0; index < 4; index += 1) {
    const corner = sim.reference.suspension.corners[index];
    const quat = new THREE.Quaternion(model.bodyQuat[1], model.bodyQuat[2], model.bodyQuat[3], model.bodyQuat[0]);
    const solved = suspSolveCorner(
      corner,
      { x: model.bodyPos.x, y: model.bodyPos.y, z: model.bodyPos.z },
      quat,
      sim.rackShift || 0,
      sim.cornerSeed[index],
      false
    );
    error = Math.max(error,
      Math.abs(solved.contactRoad.x - ev.corners[index].contact[0]),
      Math.abs(solved.contactRoad.y - ev.corners[index].contact[1]),
      Math.abs(solved.contactRoad.z - ev.corners[index].contact[2]));
  }
  check('an independent solve reproduces the contact point', error <= 1e-9, error.toExponential(1) + ' m');
}
{
  let maxY = 0;
  for (const patch of [{ slope: 8, bank: 7 }, { slope: 10, bank: 10 }]) {
    const sim = simCreate(make(patch), { settle: 0.8 });
    sim.reference.suspension = null;
    const ev = simEvaluate(sim);
    for (const corner of ev.corners) maxY = Math.max(maxY, Math.abs(corner.contact[1]));
  }
  const attitude = poseAt(0, 10, { slope: 0, bank: 0 });
  attitude.reference.suspension = null;
  const attitudeEv = simEvaluate(attitude);
  let attitudeDelta = 0;
  for (const corner of attitudeEv.corners) {
    const yawOnly = [attitudeEv.refPos.x + corner.wheel.x, 0, attitudeEv.refPos.z + corner.wheel.z];
    attitudeDelta = Math.max(attitudeDelta, Math.hypot(
      corner.contact[0] - yawOnly[0], corner.contact[1] - yawOnly[1], corner.contact[2] - yawOnly[2]));
  }
  check(
    'fallback contact uses the full quaternion and the plane normal',
    maxY <= 1e-6 && attitudeDelta > 0.01,
    'y ' + maxY.toExponential(1) + ' m · roll-10 delta ' + (attitudeDelta * 1000).toFixed(2) + ' mm'
  );
}
{
  const sim = simCreate(make({ slope: 8, bank: 7 }), { settle: 1 });
  sim.state.vx = 0.05;
  const ev = simEvaluate(sim);
  const sum = ev.momentParts.normal.map((value, index) =>
    value + ev.momentParts.friction[index] + ev.momentParts.impulse[index] + (ev.momentParts.aero ? ev.momentParts.aero[index] : 0));
  const error = maxAbs(sum.map((value, index) => value - ev.moment[index]));
  check('moment parts sum to the total moment', error <= 1e-9, error.toExponential(1) + ' N m');
}
{
  const sim = simCreate(make({ slope: 8, bank: 7 }), { settle: 1 });
  sim.state.vx = 0.05;
  const ev = simEvaluate(sim);
  const cg = ev.cg;
  const normalSum = [0, 0, 0];
  const frictionSum = [0, 0, 0];
  for (const corner of ev.corners) {
    const arm = [corner.contact[0] - cg[0], corner.contact[1] - cg[1], corner.contact[2] - cg[2]];
    const normal = cross3(arm, [0, corner.force, 0]);
    const friction = cross3(arm, corner.friction);
    for (let index = 0; index < 3; index += 1) {
      normalSum[index] += normal[index];
      frictionSum[index] += friction[index];
    }
  }
  const normalError = maxAbs(normalSum.map((value, index) => value - ev.momentParts.normal[index]));
  const frictionError = maxAbs(frictionSum.map((value, index) => value - ev.momentParts.friction[index]));
  check(
    'normal and friction moments recompute from the contact arm',
    normalError <= 1e-6 && frictionError <= 1e-6,
    normalError.toExponential(1) + ' / ' + frictionError.toExponential(1) + ' N m'
  );
}
{
  const sim = simCreate(make({ slope: 0, bank: 0 }));
  sim.state.vx = 0.1;
  simStep(sim);
  const ev = simEvaluate(sim);
  check(
    'symmetric friction has no yaw moment',
    Math.abs(ev.momentParts.friction[1]) <= 1e-6,
    ev.momentParts.friction[1].toExponential(1) + ' N m'
  );
}
{
  const sim = simCreate(make({ slope: 6, bank: 5 }), { settle: 1 });
  const model = simBuildModel(sim);
  const recomputedX = model.loads.reduce((acc, value, index) => acc + value * model.contactPoints[index].x, 0);
  const recomputedZ = model.loads.reduce((acc, value, index) => acc + value * model.contactPoints[index].z, 0);
  check(
    'normal moment telemetry matches the contact points',
    Math.abs(recomputedX - model.normalMomentX) <= 1e-6 && Math.abs(recomputedZ - model.normalMomentZ) <= 1e-6,
    Math.abs(recomputedX - model.normalMomentX).toExponential(1) + ' / ' + Math.abs(recomputedZ - model.normalMomentZ).toExponential(1)
  );
}
{
  const sim = simCreate(make({}));
  let message = '';
  try {
    simApplyForceAt(sim, [0, 0, 0], [0, 0, 0], 'normal');
  } catch (error) {
    message = String(error && error.message ? error.message : error);
  }
  simEvaluate(sim);
  check(
    'force assembly requires the evaluation accumulator',
    message.indexOf('_evalAccum') >= 0 && sim._evalAccum === undefined,
    message.slice(0, 48)
  );
}
{
  const source = read('src/js/05-body-dynamics.js');
  const start = source.indexOf('function simEvaluate');
  const end = source.indexOf('\n}', start);
  const body = source.slice(start, end < 0 ? source.length : end);
  const count = (body.match(/simCross\(/g) || []).length;
  check('simEvaluate has no bare simCross call', count === 0, String(count));
}

console.log('\n[13] render fallback quaternion');
function matMul3(a, b) {
  const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i += 1) for (let j = 0; j < 3; j += 1) for (let k = 0; k < 3; k += 1) out[i][j] += a[i][k] * b[k][j];
  return out;
}
function matVec3(m, v) {
  return [0, 1, 2].map((i) => m[i][0] * v[0] + m[i][1] * v[1] + m[i][2] * v[2]);
}
function maxDiff3(a, b) {
  return Math.max(...[0, 1, 2].map((i) => Math.abs(a[i] - b[i])));
}
const yaw = 0.7, pitch = 0.3, roll = -0.4;
const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch), cr = Math.cos(roll), sr = Math.sin(roll);
const Ry = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]];
const Rz = [[cp, -sp, 0], [sp, cp, 0], [0, 0, 1]];
const Rx = [[1, 0, 0], [0, cr, -sr], [0, sr, cr]];
const expected = matMul3(matMul3(Ry, Rz), Rx);
const quat = simQuatFromEuler(yaw, pitch, roll);
const actual = simQuatRotate(quat, [1, 0, 0]);
check('quatFromEuler uses Ry*Rz*Rx', maxDiff3(actual, matVec3(expected, [1, 0, 0])) < 1e-12, maxDiff3(actual, matVec3(expected, [1, 0, 0])).toExponential(2));
const oldOrder = matMul3(matMul3(Ry, Rx), Rz);
const oldVec = matVec3(oldOrder, [1, 0, 0]);
check('Ry*Rx*Rz is distinguishable from the documented order', maxDiff3(actual, oldVec) > 1e-6, maxDiff3(actual, oldVec).toExponential(2));

console.log('\n[14] +18° steering with heave/roll/pitch pulses');
const steeredSource = make({ steer: 18 });
const steerCalSim = simCreate(steeredSource, { settle: 1.0 });
const steerCalPos = simReferencePoint(steerCalSim);
const steerCalState = steerCalSim.state;
const steerCalQuat = new THREE.Quaternion(steerCalState.qx, steerCalState.qy, steerCalState.qz, steerCalState.qw);
const steerRackShift = suspRackForSteer(
  steerCalSim.reference.suspension.corners,
  steerCalPos,
  steerCalQuat,
  18 * Math.PI / 180
);
check(
  '+18° rack shift lands at the design travel',
  steerRackShift > 0.030 && steerRackShift < 0.035,
  (steerRackShift * 1000).toFixed(3) + ' mm'
);
for (const kind of ['heave', 'roll', 'pitch']) {
  const sim = simCreate(steeredSource, { settle: 0.8 });
  sim.rackShift = steerRackShift;
  simRunFor(sim, 0.5);
  simApplyImpulse(sim, kind);
  let maxEval = 0;
  let minCoil = Infinity;
  let maxCoil = -Infinity;
  let minLoad = Infinity;
  let maxLoad = -Infinity;
  let maxCoilJump = 0;
  let maxWheelJump = 0;
  let maxLoadJump = 0;
  let badContact = 0;
  let badSolver = 0;
  let badSource = 0;
  let previous = null;
  for (let step = 0; step < 400; step += 1) {
    suspEvalReset();
    simStep(sim);
    maxEval = Math.max(maxEval, suspEvalCount());
    const model = simBuildModel(sim);
    for (let i = 0; i < 4; i += 1) {
      const row = model.solved[i];
      if (!row || !row.ok || row.motionRatioState !== 'ok') badSolver += 1;
      if (!row || row.coilSource !== 'mechanism' || !Number.isFinite(row.coilLength)) badSource += 1;
      if (!row || Math.abs(row.contact[1]) > 1e-6) badContact += 1;
      if (!row) continue;
      minCoil = Math.min(minCoil, row.coilLength);
      maxCoil = Math.max(maxCoil, row.coilLength);
      minLoad = Math.min(minLoad, model.loads[i]);
      maxLoad = Math.max(maxLoad, model.loads[i]);
      if (previous) {
        maxCoilJump = Math.max(maxCoilJump, Math.abs(row.coilLength - previous.coil[i]));
        maxLoadJump = Math.max(maxLoadJump, Math.abs(model.loads[i] - previous.load[i]));
        const wheel = row.wheelPos;
        const oldWheel = previous.wheel[i];
        maxWheelJump = Math.max(maxWheelJump, Math.hypot(
          wheel[0] - oldWheel[0],
          wheel[1] - oldWheel[1],
          wheel[2] - oldWheel[2]
        ));
      }
    }
    previous = {
      coil: model.solved.map((row) => (row ? row.coilLength : NaN)),
      wheel: model.solved.map((row) => (row ? row.wheelPos : [NaN, NaN, NaN])),
      load: model.loads.slice()
    };
  }
  const tail = simBuildModel(sim);
  check(
    '+18° ' + kind + ' pulse keeps coil, contact, wheel path and loads continuous',
    badSolver === 0 && badSource === 0 && badContact === 0 &&
      maxEval <= 30 &&
      Number.isFinite(minCoil) && minCoil > 0.30 && maxCoil < 0.46 &&
      maxCoil - minCoil > 0.002 &&
      maxCoilJump < 1.5e-3 && maxWheelJump < 5e-3 && maxLoadJump < 300 &&
      minLoad > 0 && maxLoad > reference.maxLoad &&
      sim.flags.finite && !sim.solverDegraded && tail.solverOk && !tail.sim.solverDegraded,
    'eval ' + maxEval +
      ' · L ' + (minCoil * 1000).toFixed(1) + '-' + (maxCoil * 1000).toFixed(1) + ' mm' +
      ' · ΔL ' + (maxCoilJump * 1000).toFixed(3) + ' mm' +
      ' · Δwheel ' + (maxWheelJump * 1000).toFixed(3) + ' mm' +
      ' · ΔN ' + maxLoadJump.toFixed(1) +
      ' · N ' + minLoad.toFixed(1) + '-' + maxLoad.toFixed(1)
  );
}

console.log('\n[15] wheelbase boundaries 3.20 / 3.40 / 3.55 / 3.70 / 3.90');
for (const wheelbase of [3.20, 3.40, 3.55, 3.70, 3.90]) {
  const source = make({ wheelbase, steer: 18 });
  const boundary = computeStatic(source);
  const boundaryCorners = boundary.suspension.corners;
  let boundaryClosure = 0;
  let boundaryContact = 0;
  let boundaryOk = true;
  for (const mm of [-25, 0, 25]) {
    for (const corner of boundaryCorners) {
      const solved = suspSolveCorner(corner, { x: 0, y: -mm / 1000, z: 0 }, new THREE.Quaternion(), 0, null, true);
      boundaryClosure = Math.max(boundaryClosure, solved.error);
      boundaryContact = Math.max(boundaryContact, Math.abs(solved.contact.y - mm / 1000));
      if (!solved.ok) boundaryOk = false;
    }
  }
  check(
    'wheelbase ' + wheelbase.toFixed(2) + ' m: ±25 mm closure and plane contact',
    boundaryClosure < 1e-6 && boundaryContact < 1e-6 && boundaryOk,
    'closure ' + (boundaryClosure * 1000).toExponential(2) + ' mm · contact ' + boundaryContact.toExponential(2) + ' m'
  );

  const boundarySim = simCreate(source, { settle: 0.8 });
  const boundaryPos = simReferencePoint(boundarySim);
  const boundaryQuat = new THREE.Quaternion(
    boundarySim.state.qx, boundarySim.state.qy, boundarySim.state.qz, boundarySim.state.qw);
  const boundaryShift = suspRackForSteer(
    boundarySim.reference.suspension.corners, boundaryPos, boundaryQuat, 18 * Math.PI / 180);
  boundarySim.rackShift = boundaryShift;
  simRunFor(boundarySim, 0.4);
  simApplyImpulse(boundarySim, 'pitch');
  let boundaryBad = 0;
  let boundaryMaxCoilJump = 0;
  let boundaryMaxArb = 0;
  let boundaryMaxResidual = 0;
  let previousCoil = null;
  for (let step = 0; step < 240; step += 1) {
    simStep(boundarySim);
    const boundaryModel = simBuildModel(boundarySim);
    for (const row of boundaryModel.solved) {
      if (!row || !row.ok || row.coilSource !== 'mechanism') boundaryBad += 1;
    }
    boundaryMaxArb = Math.max(boundaryMaxArb, ...boundaryModel.arbForce.map((value) => Math.abs(value)));
    boundaryMaxResidual = Math.max(boundaryMaxResidual, ...boundaryModel.rockerResidualMm.map((value) => Math.abs(value)));
    if (boundarySim.solverDegraded) boundaryBad += 1;
    const coil = boundaryModel.solved.map((row) => (row ? row.coilLength : NaN));
    if (previousCoil) {
      for (let i = 0; i < coil.length; i += 1) {
        boundaryMaxCoilJump = Math.max(boundaryMaxCoilJump, Math.abs(coil[i] - previousCoil[i]));
      }
    }
    previousCoil = coil;
  }
  const boundaryTail = simBuildModel(boundarySim);
  check(
    'wheelbase ' + wheelbase.toFixed(2) + ' m: +18° pitch pulse keeps ARB, links and coil healthy',
    boundaryBad === 0 && boundaryTail.solverOk && !boundarySim.solverDegraded &&
      boundarySim.flags.finite && boundaryMaxCoilJump < 2e-3 &&
      boundaryMaxArb > 0 && Number.isFinite(boundaryMaxArb) &&
      boundaryMaxResidual < 1e-4 &&
      Number.isFinite(boundaryShift) && boundaryMaxCoilJump > 0,
    'rack ' + (boundaryShift * 1000).toFixed(2) + ' mm · ΔL ' +
      (boundaryMaxCoilJump * 1000).toFixed(3) + ' mm · ARB ' +
      boundaryMaxArb.toFixed(0) + ' N · residual ' + boundaryMaxResidual.toExponential(1) +
      ' mm · loads ' + boundaryTail.loads.map((value) => value.toFixed(0)).join('/')
  );
}

console.log('\n[16] coil telemetry fallback and degraded state');
{
  const sim = simCreate(DEFAULTS, { settle: 0.2 });
  const q = simQuatFromEuler(0, 20 * Math.PI / 180, 0);
  sim.state.qw = q[0];
  sim.state.qx = q[1];
  sim.state.qy = q[2];
  sim.state.qz = q[3];
  const model = simBuildModel(sim);
  const evaluation = simEvaluate(sim);
  const sameLength = model.solved.every((row, i) =>
    row && row.coilLength === evaluation.corners[i].coilLength &&
    row.coilSource === evaluation.corners[i].coilSource);
  const fallbackRows = model.solved.filter((row) => row && row.coilSource === 'fallback').length;
  const rejectedRows = model.solved.filter((row) => row && !row.ok).length;
  check(
    'fallback telemetry reports the force-chain coil length',
    sameLength && fallbackRows > 0 && rejectedRows > 0,
    fallbackRows + ' fallback · ' + rejectedRows + ' not ok'
  );
  check(
    'no rejected mechanism enters the force path and fallback is bounded',
    model.solved.every((row) => row && (row.ok || row.coilSource === 'fallback')) &&
      model.solved.every((row) => row && (row.coilSource !== 'fallback' || ['frame', 'rocker', 'ratio'].includes(row.fallbackReason))) &&
      evaluation.corners.every((corner) => Math.abs(corner.springForce) <= 20000 && Math.abs(corner.dampingForce) <= 20000),
    model.solved.map((row) => row.coilSource + ':' + (row.fallbackReason || '-')).join(' / ')
  );
  const projected = model.solved.map((row, i) => {
    if (!row || row.coilSource !== 'fallback') return { delta: 0, contactY: 0 };
    const corner = sim.reference.suspension.corners[i];
    const visible = corner.body.damper.distanceTo(suspRockerPoint(corner, corner.rocker.damperArm, row.rockerAngle));
    return { delta: Math.abs(visible - row.coilLength), contactY: Math.abs(row.contact[1]) };
  });
  const maxVisibleDelta = Math.max(...projected.map((row) => row.delta));
  const maxContactY = Math.max(...projected.map((row) => row.contactY));
  check(
    'fallback rendering uses the same projected coil and on-plane contact',
    maxVisibleDelta < 1e-12 && maxContactY < 1e-12,
    'ΔL ' + maxVisibleDelta.toExponential(2) + ' m · contactY ' + maxContactY.toExponential(2) + ' m'
  );
  check(
    'solved.ok=false is reflected as degraded telemetry',
    model.sim.solverDegraded === true && model.solverOk === false,
    'degraded ' + model.sim.solverDegraded + ' · solverOk ' + model.solverOk
  );
  simStep(sim);
  check(
    'integration latches the degraded state',
    sim.solverDegraded === true,
    'solverDegraded ' + sim.solverDegraded + ' · failureSteps ' + sim.solverFailureSteps
  );
}


console.log('\n[17] immutable setup snapshots and continuous retarget');
function referenceVelocity(sim) {
  const st = sim.state;
  const c = sim.reference.cgBody;
  const q = [st.qw, st.qx, st.qy, st.qz];
  const arm = simQuatRotate(q, [c.x, c.y, c.z]);
  const omega = simQuatRotate(q, [st.wx, st.wy, st.wz]);
  const spin = cross3(omega, arm);
  return [st.vx - spin[0], st.vy - spin[1], st.vz - spin[2]];
}
{
  const source = make({ cgHeight: 0.3 });
  const sim = simCreate(source, { settle: 0 });
  source.cgHeight = 0.6;
  source.frontWeightPct = 55;
  check('create owns an immutable settings snapshot', Object.isFrozen(sim.reference.source) &&
    sim.reference.source.cgHeight === 0.3 && sim.reference.source.frontWeightPct === DEFAULTS.frontWeightPct);

  const resetSource = make({ cgHeight: 0.32 });
  simReset(sim, resetSource, { settle: 0 });
  resetSource.cgHeight = 0.6;
  check('reset owns an immutable settings snapshot', Object.isFrozen(sim.reference.source) &&
    sim.reference.source.cgHeight === 0.32);

  const q = simQuatFromEuler(0.21, 0.08, -0.06);
  Object.assign(sim.state, {
    qw: q[0], qx: q[1], qy: q[2], qz: q[3],
    vx: 0.2, vy: -0.08, vz: 0.12,
    wx: 0.3, wy: 0.4, wz: -0.2
  });
  const beforePoint = simReferencePoint(sim);
  const beforeVelocity = referenceVelocity(sim);
  const beforeCgVelocity = [sim.state.vx, sim.state.vy, sim.state.vz];
  const oldCg = sim.reference.cgBody;
  const contact = sim.contact;
  sim.solverDegraded = true;
  sim.solverFailed = true;
  sim.solverFailureSteps = 10;
  const retargetSource = make({ cgHeight: 0.5, cgLateral: 0.08, frontWeightPct: 50, steer: 12 });
  simRetargetReference(sim, retargetSource);
  retargetSource.cgHeight = 0.15;
  const afterPoint = simReferencePoint(sim);
  const afterVelocity = referenceVelocity(sim);
  const pointError = Math.hypot(afterPoint.x - beforePoint.x, afterPoint.y - beforePoint.y, afterPoint.z - beforePoint.z);
  const velocityError = maxAbs(afterVelocity.map((value, i) => value - beforeVelocity[i]));
  const newCg = sim.reference.cgBody;
  const deltaArm = simQuatRotate(q, [newCg.x - oldCg.x, newCg.y - oldCg.y, newCg.z - oldCg.z]);
  const omega = simQuatRotate(q, [sim.state.wx, sim.state.wy, sim.state.wz]);
  const expectedCgVelocity = cross3(omega, deltaArm).map((value, i) => beforeCgVelocity[i] + value);
  const cgVelocityError = maxAbs([sim.state.vx, sim.state.vy, sim.state.vz].map((value, i) => value - expectedCgVelocity[i]));
  check('CG retarget preserves reference-point pose and velocity', pointError < 1e-12 && velocityError < 1e-12 && cgVelocityError < 1e-12,
    'p ' + pointError.toExponential(2) + ' m · vp ' + velocityError.toExponential(2) + ' · vcg ' + cgVelocityError.toExponential(2) + ' m/s');
  check('retarget snapshots source and clears only solver degradation', Object.isFrozen(sim.reference.source) &&
    sim.reference.source.cgHeight === 0.5 && sim.contact === contact &&
    !sim.solverDegraded && !sim.solverFailed && sim.solverFailureSteps === 0);
  const retargetRack = suspRackForSteer(sim.reference.suspension.corners, simReferencePoint(sim),
    new THREE.Quaternion(sim.state.qx, sim.state.qy, sim.state.qz, sim.state.qw), 12 * Math.PI / 180);
  check('combined CG and steer retarget recalibrates at the preserved pose',
    Math.abs(sim.rackShift - retargetRack) < 1e-10 && Math.abs(sim.rackShift) > 0.02,
    (sim.rackShift * 1000).toFixed(6) + ' mm');
}


console.log('\n[18] steered create/reset use final rack and dynamic equilibrium');
function checkSteeredInitial(label, sim) {
  const model = simBuildModel(sim);
  const point = simReferencePoint(sim);
  const st = sim.state;
  const rack = suspRackForSteer(
    sim.reference.suspension.corners,
    point,
    new THREE.Quaternion(st.qx, st.qy, st.qz, st.qw),
    sim.reference.source.steer * Math.PI / 180
  );
  check(label + ': final rack is installed before settle', Math.abs(sim.rackShift - rack) < 1e-10 && Math.abs(sim.rackShift) > 0.03,
    (sim.rackShift * 1000).toFixed(6) + ' mm');
  check(label + ': actual-contact CG residual is below 0.01 N/Nm',
    model.forceError < 0.01 && model.momentXError < 0.01 && model.momentZError < 0.01 && model.solverOk,
    model.forceError.toExponential(2) + ' / ' + model.momentXError.toExponential(2) + ' / ' + model.momentZError.toExponential(2));
  check(label + ': static reference and dynamic loads agree',
    maxAbs(sim.reference.loads.map((value, i) => value - model.loads[i])) < 1e-9 &&
      Math.abs(sim.reference.forceError - model.forceError) < 1e-9 &&
      Math.abs(sim.reference.momentXError - model.momentXError) < 1e-9 &&
      Math.abs(sim.reference.momentZError - model.momentZError) < 1e-9);
  simStep(sim);
  const next = simBuildModel(sim);
  check(label + ': first fixed step has no initialization shock',
    maxAbs(next.loads.map((value, i) => value - model.loads[i])) < 0.01,
    maxAbs(next.loads.map((value, i) => value - model.loads[i])).toExponential(2) + ' N');
}
{
  const sim = simCreate(make({ steer: 18 }), { settle: 0 });
  checkSteeredInitial('create +18deg', sim);
  sim.state.vx = 0.4;
  sim.state.wz = 0.2;
  simReset(sim, make({ steer: 18 }), { settle: 0 });
  checkSteeredInitial('reset +18deg', sim);
}


console.log('\n[19] combined slope/bank joint planar-yaw re-parking');
{
  const sim = simCreate(make({ slope: 10, bank: 10, friction: 0.3 }), { settle: 0.5 });
  const gravity = sim.reference.frame.gravityLocal;
  const tangent = Math.hypot(gravity.x, gravity.z);
  sim.state.vx = 0.3 * gravity.x / tangent;
  sim.state.vz = 0.3 * gravity.z / tangent;
  let holdAt = null;
  for (let i = 0; i < 10000; i += 1) {
    simStep(sim);
    if (holdAt === null && contactMode(sim) === 'HOLD') holdAt = sim.time;
  }
  const q = [sim.state.qw, sim.state.qx, sim.state.qy, sim.state.qz];
  const yawRoad = simQuatRotate(q, [sim.state.wx, sim.state.wy, sim.state.wz])[1];
  const evaluation = simEvaluate(sim);
  check('10deg slope + 10deg bank, mu 0.3 re-parks within 20s',
    contactMode(sim) === 'HOLD' && holdAt !== null && sim.state.vx === 0 && sim.state.vz === 0 &&
      Math.abs(yawRoad) < 1e-12 && evaluation.demand < evaluation.capacity,
    'hold ' + (holdAt === null ? 'never' : holdAt.toFixed(3) + 's') + ' · yawRoad ' + yawRoad.toExponential(2) +
      ' · demand/capacity ' + (evaluation.demand / evaluation.capacity).toFixed(4));
  const point = simReferencePoint(sim);
  simRunFor(sim, 1);
  const held = simReferencePoint(sim);
  check('re-parked compound slope has no subsequent creep', contactMode(sim) === 'HOLD' &&
    Math.hypot(held.x - point.x, held.z - point.z) < 1e-9);
}

console.log('\n[20] joint low-speed saturation never reverses a component');
{
  const random = mulberry32(20261119);
  const sim = simCreate(make({ friction: 0.2 }), { settle: 0 });
  const base = { ...sim.state };
  const yawRoad = (st) => simQuatRotate([st.qw, st.qx, st.qy, st.qz], [st.wx, st.wy, st.wz])[1];
  let lowSpeedCases = 0;
  let jointCases = 0;
  let projectedCases = 0;
  let reversals = 0;
  let first = '';
  for (let i = 0; i < 5000; i += 1) {
    const q = simQuatFromEuler((random() * 2 - 1) * 0.25, (random() * 2 - 1) * 0.2, (random() * 2 - 1) * 0.2);
    Object.assign(sim.state, base, {
      qw: q[0], qx: q[1], qy: q[2], qz: q[3],
      vx: (random() * 2 - 1) * 0.025,
      vz: (random() * 2 - 1) * 0.025,
      wx: (random() * 2 - 1) * 0.08,
      wy: (random() * 2 - 1) * 0.08,
      wz: (random() * 2 - 1) * 0.08
    });
    sim.contact = { mode: 'SLIP', dwell: 0, since: 0, changes: 0, lastChangeStep: 0, reason: 'speed', slipSpeed: 0, usage: 0 };
    const before = { ...sim.state };
    const evaluation = simStep(sim);
    if (!evaluation.arrest.lowSpeed) continue;
    lowSpeedCases += 1;
    if (evaluation.arrest.joint) jointCases += 1;
    if (evaluation.arrest.joint && (evaluation.arrest.planar || evaluation.arrest.yaw)) projectedCases += 1;
    const after = { ...sim.state };
    const pairs = [
      ['vx', before.vx, after.vx],
      ['vz', before.vz, after.vz],
      ['yawRoad', yawRoad(before), yawRoad(after)]
    ];
    for (const [key, start, end] of pairs) {
      if (Math.abs(start) > 1e-7 && Math.abs(end) > 1e-9 && start * end < 0) {
        reversals += 1;
        if (!first) first = 'step ' + i + ' ' + key + ' ' + start + ' -> ' + end;
      }
    }
  }
  check('5000 deterministic low-speed cases never reverse velocity or road yaw',
    lowSpeedCases > 100 && jointCases > 0 && projectedCases > 0 && reversals === 0,
    'low=' + lowSpeedCases + ' joint=' + jointCases + ' projected=' + projectedCases + ' reversals=' + reversals + (first ? ' · ' + first : ''));
}

console.log('\n[18] P2-2 full-vehicle tire, driveline & planar maneuver closed loop');
{
  // 1) Straight-line launch: squat (+pitch), rear load transfer, positive speed & wheel spin.
  const launchSim = simCreate(make({ venue: 'provingGround', regime: 'static', speedKph: 0 }));
  const baseRear = launchSim.reference.rearLoad;
  simStartExcitation(launchSim, 'launch');
  let maxPitchDeg = -Infinity;
  let maxRearLoad = 0;
  for (let i = 0; i < 1000; i += 1) {
    simStep(launchSim);
    if (i % 10 === 0) {
      const m = simBuildModel(launchSim);
      if (m.poseDeg.pitch > maxPitchDeg) maxPitchDeg = m.poseDeg.pitch;
      if (m.rearLoad > maxRearLoad) maxRearLoad = m.rearLoad;
    }
  }
  const launchModel = simBuildModel(launchSim);
  check(
    'launch acceleration produces squat (+pitch), rear load transfer and forward speed',
    launchSim.flags.finite && launchModel.speedKph > 50 && maxPitchDeg > 0.05 && maxRearLoad > baseRear + 300 && launchModel.wheelOmega[2] > 35,
    `v=${launchModel.speedKph.toFixed(1)} km/h · maxPitch=+${maxPitchDeg.toFixed(3)}° · ΔRear=+${(maxRearLoad - baseRear).toFixed(0)} N`
  );

  // 2) Heavy braking: dive (-pitch), brakeBias switches front vs rear first lockup, halts cleanly at 0.
  const runBrake = (bias) => {
    const s = simCreate(make({ venue: 'provingGround', regime: 'cruise', speedKph: 180, brakeBias: bias }));
    simStartExcitation(s, 'heavyBrake', { brakePeak: 0.72, duration: 5.5 });
    let firstLock = null;
    let minPitchDeg = Infinity;
    let minVx = Infinity;
    let minOmega = Infinity;
    for (let i = 0; i < 2800; i += 1) {
      const ev = simStep(s);
      const pitchDeg = ev.euler.pitch * 180 / Math.PI;
      if (pitchDeg < minPitchDeg) minPitchDeg = pitchDeg;
      if (s.state.vx < minVx) minVx = s.state.vx;
      for (let c = 0; c < 4; c += 1) {
        if (s.state.wheelOmega[c] < minOmega) minOmega = s.state.wheelOmega[c];
        if (!firstLock && ev.corners[c].tire && ev.corners[c].tire.status === 'LOCK') {
          firstLock = ev.corners[c].key;
        }
      }
    }
    const endModel = simBuildModel(s);
    return { firstLock, minPitchDeg, minVx, minOmega, endSpeedKph: endModel.speedKph, mode: s.contact.mode, finite: s.flags.finite };
  };
  const frontBiasBrake = runBrake(66);
  const rearBiasBrake = runBrake(48);
  check(
    'heavy brake produces nose dive (-pitch) and halts cleanly without velocity or spin reversal',
    frontBiasBrake.finite && frontBiasBrake.minPitchDeg < -0.1 && frontBiasBrake.endSpeedKph < 0.1 &&
      frontBiasBrake.minVx >= -1e-6 && frontBiasBrake.minOmega >= -1e-6 && frontBiasBrake.mode === 'HOLD',
    `minPitch=${frontBiasBrake.minPitchDeg.toFixed(3)}° · vEnd=${frontBiasBrake.endSpeedKph.toFixed(3)} km/h · mode=${frontBiasBrake.mode}`
  );
  check(
    'brakeBias switches first lockup axle (66% -> Front, 48% -> Rear)',
    (frontBiasBrake.firstLock === 'FL' || frontBiasBrake.firstLock === 'FR') &&
      (rearBiasBrake.firstLock === 'RL' || rearBiasBrake.firstLock === 'RR'),
    `bias 66%: ${frontBiasBrake.firstLock} · bias 48%: ${rearBiasBrake.firstLock}`
  );

  // 3) Step steer understeer/oversteer balance shifted by front vs rear ARB via tire load sensitivity.
  const runCorner = (arbF, arbR) => {
    const s = simCreate(make({
      venue: 'provingGround', regime: 'cruise', speedKph: 145, speedHold: true,
      arbFront: arbF, arbRear: arbR, frontWeightPct: 48
    }));
    simStartExcitation(s, 'stepSteer', { steerDeg: 6.5, duration: 2.6 });
    simRunFor(s, 2.2);
    return simBuildModel(s);
  };
  const mFrontStiff = runCorner(100, 0);
  const mRearStiff = runCorner(0, 100);
  check(
    'stiffer front ARB shifts steady cornering balance toward understeer vs stiffer rear ARB',
    mFrontStiff.sim.finite && mRearStiff.sim.finite &&
      Math.abs(mFrontStiff.accelG.lat) > 0.6 &&
      mFrontStiff.balance.understeerDeg > mRearStiff.balance.understeerDeg + 0.15,
    `F100/R0: Δα=${mFrontStiff.balance.understeerDeg.toFixed(2)}° (ay=${mFrontStiff.accelG.lat.toFixed(2)}G) vs F0/R100: Δα=${mRearStiff.balance.understeerDeg.toFixed(2)}°`
  );

  // 4) Exit power in slow corner induces power oversteer (rear SPIN + higher yaw rate than coasting).
  const runExit = (throttlePeak) => {
    const s = simCreate(make({ venue: 'provingGround', regime: 'cruise', speedKph: 85 }));
    simStartExcitation(s, 'exitPower', { steerDeg: 10, throttlePeak, duration: 2.5 });
    let maxYawRate = 0;
    let rearSpin = false;
    for (let i = 0; i < 1100; i += 1) {
      const ev = simStep(s);
      if (i > 500) {
        const yr = Math.abs(ev.omegaRoad[1] * 180 / Math.PI);
        if (yr > maxYawRate) maxYawRate = yr;
        if (ev.corners[2].tire.status === 'SPIN' || ev.corners[3].tire.status === 'SPIN') rearSpin = true;
      }
    }
    return { maxYawRate, rearSpin, finite: s.flags.finite };
  };
  const exitLow = runExit(0.14);
  const exitFull = runExit(1.0);
  check(
    'full throttle on slow-corner exit triggers rear wheelspin and power oversteer yaw spike',
    exitFull.finite && exitFull.rearSpin && exitFull.maxYawRate > exitLow.maxYawRate + 5,
    `maint=${exitLow.maxYawRate.toFixed(1)}°/s vs full=${exitFull.maxYawRate.toFixed(1)}°/s (spin=${exitFull.rearSpin})`
  );

  // 5) 60 Hz vs 144 Hz frame-rate determinism during combined trailBrake maneuver.
  const runRate = (hz) => {
    const s = simCreate(make({ venue: 'provingGround', regime: 'cruise', speedKph: 160 }));
    simStartExcitation(s, 'trailBrake', { duration: 2.2 });
    const target = 1.6;
    let guard = 0;
    while (s.time + 1e-12 < target && guard < 10000) {
      simAdvance(s, Math.min(1 / hz, target - s.time));
      guard += 1;
    }
    while (s.time + 1e-12 < target) simStep(s);
    return s;
  };
  const r60 = runRate(60);
  const r144 = runRate(144);
  const sameDriving =
    r60.state.x === r144.state.x && r60.state.y === r144.state.y && r60.state.z === r144.state.z &&
    r60.state.vx === r144.state.vx && r60.state.vz === r144.state.vz &&
    r60.state.qw === r144.state.qw && r60.state.qy === r144.state.qy &&
    r60.state.wheelOmega.every((w, idx) => w === r144.state.wheelOmega[idx]) &&
    r60.state.wheelAngle.every((a, idx) => a === r144.state.wheelAngle[idx]);
  check(
    '60 Hz and 144 Hz produce bit-identical state & wheel angles during trail braking',
    sameDriving && r60.flags.finite,
    `x=${r60.state.x.toFixed(3)} m · z=${r60.state.z.toFixed(3)} m · wFL=${r60.state.wheelOmega[0].toFixed(2)} rad/s`
  );

  // 6) P1-1 regression: steering ramp warm-start keeps suspEval budget tight without losing accuracy.
  const rampCheck = (kind, speedKph, startS, rampSteps) => {
    const s = simCreate(make({ venue: 'provingGround', regime: 'cruise', speedKph, speedHold: true }));
    simStartExcitation(s, kind);
    simRunFor(s, startS);
    suspEvalReset();
    let maxSteerErrDeg = 0;
    for (let i = 0; i < rampSteps; i += 1) {
      const prevSteer = s.steerApplied;
      const ev = simStep(s);
      if (Math.abs(s.steerApplied - prevSteer) > 1e-6) {
        const meanDeg = 0.5 * (suspWheelSteer(ev.corners[0].solved.wheelQuat) + suspWheelSteer(ev.corners[1].solved.wheelQuat)) * 180 / Math.PI;
        maxSteerErrDeg = Math.max(maxSteerErrDeg, Math.abs(meanDeg - s.steerApplied));
      }
    }
    return { avgEval: suspEvalCount() / rampSteps, maxSteerErrDeg, finite: s.flags.finite };
  };
  const stepRamp = rampCheck('stepSteer', 140, 0.25, 75);
  const trailRamp = rampCheck('trailBrake', 160, 0.72, 120);
  const chicaneRamp = rampCheck('chicaneFlick', 150, 1.15, 125);
  check(
    'steering ramps keep warm-start suspEval <= 25/substep with < 1e-3 deg steer error',
    stepRamp.finite && trailRamp.finite && chicaneRamp.finite &&
      stepRamp.avgEval <= 25 && trailRamp.avgEval <= 25 && chicaneRamp.avgEval <= 25 &&
      stepRamp.maxSteerErrDeg < 1e-3 && trailRamp.maxSteerErrDeg < 1e-3 && chicaneRamp.maxSteerErrDeg < 1e-3,
    `step=${stepRamp.avgEval.toFixed(1)} (${stepRamp.maxSteerErrDeg.toExponential(1)}°) · trail=${trailRamp.avgEval.toFixed(1)} · chicane=${chicaneRamp.avgEval.toFixed(1)}`
  );

  // 7) P2-3 & P2-5 regressions: suspSolveCorner(withRatio=false) succeeds; maneuver end restores baseline steer.
  const noRatioRef = computeStatic(DEFAULTS);
  const noRatioSolved = suspSolveCorner(noRatioRef.suspension.corners[0], { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 }, 0, null, false, 0);
  const endSteerSim = simCreate(make({ venue: 'provingGround', regime: 'cruise', speedKph: 140, speedHold: true }));
  simStartExcitation(endSteerSim, 'stepSteer', { speedHold: false });
  simRunFor(endSteerSim, 3.6);
  check(
    'suspSolveCorner(withRatio=false) reports ok and completed stepSteer restores baseline steer',
    noRatioSolved.ok === true && noRatioSolved.converged === true &&
      endSteerSim.excitation === null && endSteerSim.steerApplied === 0 && endSteerSim.rackShift === 0,
    `noRatio.ok=${noRatioSolved.ok} · postSteer=${endSteerSim.steerApplied} · rack=${endSteerSim.rackShift}`
  );

  // 8) Default maneuver presets stay stable without unintended lockup, wheelspin or spinouts.
  const defaultManeuvers = [
    ['launch', 0, false],
    ['heavyBrake', 200, false],
    ['trailBrake', 160, false],
    ['stepSteer', 140, true],
    ['chicaneFlick', 150, true],
    ['exitPower', 85, false],
    ['aeroSlowSteer', 90, true],
    ['aeroFastSteer', 240, true]
  ];
  const badDefaults = [];
  for (const [kind, speedKph, speedHold] of defaultManeuvers) {
    const s = simCreate(make({
      venue: 'provingGround',
      regime: speedKph > 0 ? 'cruise' : 'static',
      speedKph,
      speedHold
    }));
    const exc = simStartExcitation(s, kind);
    const totalSteps = Math.round((exc.duration + exc.tailDuration) / SIM_DT);
    let lockSteps = 0;
    let spinSteps = 0;
    let maxBetaDeg = 0;
    for (let i = 0; i < totalSteps; i += 1) {
      const ev = simStep(s, SIM_DT);
      const speedMs = Math.hypot(s.state.vx, s.state.vz);
      if (speedMs > 2) {
        const vLat = s.state.vx * ev.bodyRightX + s.state.vz * ev.bodyRightZ;
        maxBetaDeg = Math.max(maxBetaDeg, Math.abs(Math.atan2(vLat, ev.bodyForwardSpeed) * 180 / Math.PI));
      }
      if (ev.corners.some((c) => c.tire && c.tire.status === 'LOCK')) lockSteps += 1;
      if (ev.corners.some((c) => c.tire && c.tire.status === 'SPIN')) spinSteps += 1;
    }
    if (!s.flags.finite || lockSteps > 0 || spinSteps > 0 || maxBetaDeg > 15) {
      badDefaults.push(`${kind}(L=${lockSteps},S=${spinSteps},b=${maxBetaDeg.toFixed(1)}°)`);
    }
  }
  const aeroBrkSim = simCreate(make({ venue: 'provingGround', regime: 'cruise', speedKph: 300 }));
  const aeroBrkExc = simStartExcitation(aeroBrkSim, 'aeroHeavyBrake');
  const aeroBrkSteps = Math.round((aeroBrkExc.duration + aeroBrkExc.tailDuration) / SIM_DT);
  let aeroEarlyLock = false;
  let aeroLateFrontLock = false;
  let aeroPostSpin = false;
  for (let i = 0; i < aeroBrkSteps; i += 1) {
    const ev = simStep(aeroBrkSim, SIM_DT);
    const vKph = Math.hypot(aeroBrkSim.state.vx, aeroBrkSim.state.vz) * 3.6;
    for (let c = 0; c < 4; c += 1) {
      const st = ev.corners[c].tire && ev.corners[c].tire.status;
      if (st === 'LOCK') {
        if (vKph > 220) aeroEarlyLock = true;
        else if (c < 2) aeroLateFrontLock = true;
      }
      if (st === 'SPIN') aeroPostSpin = true;
    }
  }
  check(
    'default maneuver presets operate stably without unintended lockup, wheelspin or spinouts',
    badDefaults.length === 0 && aeroBrkSim.flags.finite && !aeroEarlyLock && aeroLateFrontLock && !aeroPostSpin,
    badDefaults.length ? badDefaults.join(', ') : `all 8 clean · aeroHeavyBrake lateFrontLock=${aeroLateFrontLock} postSpin=${aeroPostSpin}`
  );
}

console.log('\n[19] excitation & maneuver looping (continuous & reset-replay)');
{
  // 19a. 7-post continuous loop (kerbStrike)
  const rigLoopSim = simCreate(make({ venue: 'rig', regime: 'static', speedKph: 0 }), { settle: 0.2 });
  let rigCycles = 0;
  rigLoopSim.onExcitationCycle = (exc, info) => {
    if (!info.reset) rigCycles = exc.cycleCount;
  };
  const rigExc = simStartExcitation(rigLoopSim, 'kerbStrike', { loop: true });
  const rigPeriod = rigExc.duration + rigExc.tailDuration;
  simRunFor(rigLoopSim, rigPeriod + 0.15);
  const rigModel2 = simBuildModel(rigLoopSim, make({ venue: 'rig', regime: 'static', speedKph: 0 }));
  check(
    '7-post kerbStrike continuous loop enters cycle 2 seamlessly without reset',
    rigCycles === 2 && Boolean(rigModel2.excitation && rigModel2.excitation.loop && rigModel2.excitation.cycleCount === 2 && rigModel2.excitation.active) && rigLoopSim.flags.finite,
    `cycles=${rigCycles} · t=${rigLoopSim.time.toFixed(2)}s · active=${Boolean(rigModel2.excitation && rigModel2.excitation.active)}`
  );
  rigLoopSim.excitation.loop = false;
  simRunFor(rigLoopSim, rigExc.duration + 0.2);
  check(
    'disabling loop flag stops kerbStrike after completing current cycle',
    rigLoopSim.excitation === null,
    `remaining=${rigLoopSim.excitation ? rigLoopSim.excitation.kind : 'null'}`
  );

  // 19b. Proving-ground continuous loop (chicaneFlick) + 20 m tile wrap safety
  const chicaneSrc = make({ venue: 'provingGround', regime: 'cruise', speedKph: 150, speedHold: true });
  const chicaneSim = simCreate(chicaneSrc);
  let chicaneCycles = 0;
  chicaneSim.onExcitationCycle = (exc, info) => {
    if (!info.reset) chicaneCycles = exc.cycleCount;
  };
  const chicaneExc = simStartExcitation(chicaneSim, 'chicaneFlick', { loop: true });
  chicaneSim.state.x = 2605.3;
  if (chicaneSim.prevVisual) chicaneSim.prevVisual.x = 2605.3;
  simRunFor(chicaneSim, chicaneExc.duration + chicaneExc.tailDuration + 0.1);
  const chicaneSpeedKph = Math.hypot(chicaneSim.state.vx, chicaneSim.state.vz) * 3.6;
  const chicaneDist = Math.hypot(chicaneSim.state.x, chicaneSim.state.z);
  check(
    'proving-ground chicaneFlick continuous loop advances to cycle 2, holds cruise speed and wraps planar coords',
    chicaneCycles === 2 && chicaneSpeedKph > 120 && chicaneDist < 1000 && chicaneSim.flags.finite,
    `cycles=${chicaneCycles} · v=${chicaneSpeedKph.toFixed(1)} km/h · dist=${chicaneDist.toFixed(1)} m`
  );

  // 19c. Transient reset-replay loop (aeroHeavyBrake)
  const brakeSrc = make({ venue: 'provingGround', regime: 'cruise', speedKph: 300, speedHold: false });
  const brakeSim = simCreate(brakeSrc);
  let brakeResetCycles = 0;
  brakeSim.onExcitationCycle = (exc, info) => {
    if (info.reset) brakeResetCycles = exc.cycleCount;
  };
  const brakeExc = simStartExcitation(brakeSim, 'aeroHeavyBrake', { loop: true });
  simRunFor(brakeSim, brakeExc.duration + brakeExc.tailDuration + 0.05);
  const restartedSpeedKph = Math.hypot(brakeSim.state.vx, brakeSim.state.vz) * 3.6;
  check(
    'transient aeroHeavyBrake reset-replay loop restores ~300 km/h initial trim and starts cycle 2',
    brakeResetCycles === 2 && restartedSpeedKph > 275 && Math.abs(brakeSim.state.x) < 20 && brakeSim.excitation && brakeSim.excitation.cycleCount === 2,
    `cycles=${brakeResetCycles} · v=${restartedSpeedKph.toFixed(1)} km/h · x=${brakeSim.state.x.toFixed(1)} m`
  );
}

console.log('\n[20] Batch 1 Carbon review: virtual-work ARB torque, Hookean torsion torque & 2026 trim rack headroom');
{
  // 20a. Signed virtual-work ARB shaft torque & arbForceTransferN across +bank, -bank, rest and 0% ARB.
  const bankPosSrc = make({ bank: 10, arbFront: 100, arbRear: 100 });
  const bankNegSrc = make({ bank: -10, arbFront: 100, arbRear: 100 });
  const bankZeroArbSrc = make({ bank: 10, arbFront: 0, arbRear: 0 });
  const bankPosSim = simCreate(bankPosSrc, { settle: 0.2 });
  const bankNegSim = simCreate(bankNegSrc, { settle: 0.2 });
  const bankZeroArbSim = simCreate(bankZeroArbSrc, { settle: 0.2 });
  const mPos = simBuildModel(bankPosSim, bankPosSrc);
  const mNeg = simBuildModel(bankNegSim, bankNegSrc);
  const mZeroArb = simBuildModel(bankZeroArbSim, bankZeroArbSrc);

  const vwExpected = (model, axleIdxL, axleIdxR, leverM) => {
    const fRight = model.arbForce[axleIdxR];
    const arm = model.suspension.corners[axleIdxR].rocker.arbArm;
    const rArb = Math.hypot(arm.x, arm.y);
    const sTh = 0.5 * (Math.abs(model.solved[axleIdxL].dThetaDy) + Math.abs(model.solved[axleIdxR].dThetaDy));
    return (fRight * leverM) / (sTh * rArb);
  };
  const expPosF = vwExpected(mPos, 0, 1, 0.105);
  const expPosR = vwExpected(mPos, 2, 3, 0.135);
  const expNegF = vwExpected(mNeg, 0, 1, 0.105);
  const expNegR = vwExpected(mNeg, 2, 3, 0.135);
  const naivePosF = Math.abs(mPos.arbForce[1]) * 0.105;
  const naivePosR = Math.abs(mPos.arbForce[3]) * 0.135;

  check(
    'signed arbTorqueNm matches exact virtual-work / rocker FBD formula and exposes signed arbForceTransferN',
    mPos.arbTorqueNm.front > 0 && mPos.arbTorqueNm.rear > 0 &&
      mNeg.arbTorqueNm.front < 0 && mNeg.arbTorqueNm.rear < 0 &&
      Math.abs(mPos.arbTorqueNm.front - expPosF) <= 1e-9 &&
      Math.abs(mPos.arbTorqueNm.rear - expPosR) <= 1e-9 &&
      Math.abs(mNeg.arbTorqueNm.front - expNegF) <= 1e-9 &&
      Math.abs(mNeg.arbTorqueNm.rear - expNegR) <= 1e-9 &&
      mPos.arbForceTransferN.front === mPos.arbForce[1] &&
      mPos.arbForceTransferN.rear === mPos.arbForce[3] &&
      mNeg.arbForceTransferN.front === mNeg.arbForce[1] &&
      mNeg.arbForceTransferN.rear === mNeg.arbForce[3] &&
      mPos.arbTorqueNm.front > naivePosF * 2.0 &&
      mPos.arbTorqueNm.rear > naivePosR * 2.5,
    `+10° F=${mPos.arbTorqueNm.front.toFixed(2)} N·m (${(mPos.arbTorqueNm.front / naivePosF).toFixed(2)}x) · R=${mPos.arbTorqueNm.rear.toFixed(2)} N·m (${(mPos.arbTorqueNm.rear / naivePosR).toFixed(2)}x) · -10° F=${mNeg.arbTorqueNm.front.toFixed(2)} R=${mNeg.arbTorqueNm.rear.toFixed(2)}`
  );

  check(
    '0% ARB yields exact +0 arbTorqueNm and +0 arbForceTransferN even under 10° bank roll',
    Object.is(mZeroArb.arbTorqueNm.front, 0) &&
      Object.is(mZeroArb.arbTorqueNm.rear, 0) &&
      Object.is(mZeroArb.arbForceTransferN.front, 0) &&
      Object.is(mZeroArb.arbForceTransferN.rear, 0),
    `T=[${mZeroArb.arbTorqueNm.front}, ${mZeroArb.arbTorqueNm.rear}] F=[${mZeroArb.arbForceTransferN.front}, ${mZeroArb.arbForceTransferN.rear}]`
  );

  // 20b. Exact Hookean torsionTorqueNm & torsionDeltaTorqueNm at rest, high ride height + full steer, and aeroHighSpeedKerb.
  const restSim = simCreate(make(), { settle: 0 });
  const mRest = simBuildModel(restSim, make());
  const hiSteerSrc = make({ rideHeightF: 60, rideHeightR: 80, steer: 18, steerDeg: 18, bank: 8 });
  const hiSteerSim = simCreate(hiSteerSrc, { settle: 0.1 });
  const mHiSteer = simBuildModel(hiSteerSim, hiSteerSrc);

  const kerbSrc = make({
    venue: 'provingGround', regime: 'cruise', speedKph: 260, speedHold: true,
    rideHeightF: 60, rideHeightR: 80, aeroLevel: 100
  });
  const kerbSim = simCreate(kerbSrc, { settle: 0 });
  simStartExcitation(kerbSim, 'aeroHighSpeedKerb');
  simRunFor(kerbSim, 0.35);
  const mKerb = simBuildModel(kerbSim, kerbSrc);

  const maxHookeErr = (model) => {
    let errTotal = 0;
    let errDelta = 0;
    let errSpring = 0;
    const design = model.suspension.design;
    for (let i = 0; i < 4; i += 1) {
      const row = design[i];
      const solved = model.solved[i];
      const expTotal = -row.torsionRate * (solved.rockerAngle - row.refAngle);
      const expDelta = -row.torsionRate * (solved.rockerAngle - row.rockerAngle0);
      errTotal = Math.max(errTotal, Math.abs(model.torsionTorqueNm[i] - expTotal));
      errDelta = Math.max(errDelta, Math.abs(model.torsionDeltaTorqueNm[i] - expDelta));
      if (solved.ok && Number.isFinite(solved.dThetaDy)) {
        errSpring = Math.max(errSpring, Math.abs(model.torsionTorqueNm[i] * solved.dThetaDy - model.springForce[i]));
      }
    }
    return { errTotal, errDelta, errSpring };
  };
  const eRest = maxHookeErr(mRest);
  const eHiSteer = maxHookeErr(mHiSteer);
  const eKerb = maxHookeErr(mKerb);
  const restDeltaMax = Math.max(...mRest.torsionDeltaTorqueNm.map(Math.abs));
  check(
    'torsionTorqueNm and torsionDeltaTorqueNm match exact Hookean law (0.00% error) across rest, high-RH+18° steer and aeroHighSpeedKerb',
    eRest.errTotal <= 1e-9 && eRest.errDelta <= 1e-9 && eRest.errSpring <= 1e-6 &&
      eHiSteer.errTotal <= 1e-9 && eHiSteer.errDelta <= 1e-9 && eHiSteer.errSpring <= 1e-6 &&
      eKerb.errTotal <= 1e-9 && eKerb.errDelta <= 1e-9 && eKerb.errSpring <= 1e-6 &&
      restDeltaMax <= 1e-2 && mRest.torsionTorqueNm[0] > 100 && mRest.torsionTorqueNm[2] > 150,
    `maxErr total=${Math.max(eRest.errTotal, eHiSteer.errTotal, eKerb.errTotal).toExponential(1)} delta=${Math.max(eRest.errDelta, eHiSteer.errDelta, eKerb.errDelta).toExponential(1)} spring=${Math.max(eRest.errSpring, eHiSteer.errSpring, eKerb.errSpring).toExponential(1)} restDelta=${restDeltaMax.toExponential(1)}`
  );

  // 20c. TRIM_MAX_RACK_M provides full ±18.0° steer headroom on 2026 default and extreme geometries.
  const rackFor18 = (overrides) => {
    const src = make(overrides);
    const s = simCreate(src, { settle: 0 });
    const pt = simReferencePoint(s);
    const q = new THREE.Quaternion(s.state.qx, s.state.qy, s.state.qz, s.state.qw);
    return Math.abs(suspRackForSteer(s.reference.suspension.corners, pt, q, 18 * Math.PI / 180));
  };
  const rackDef18 = rackFor18({});
  const rackExt18 = rackFor18({ wheelbase: 3.9, trackFront: 1.45, wheelRadius: 0.39, rideHeightF: 15 });
  const tightTrim = computeTrim(make({ venue: 'provingGround', regime: 'corner', speedKph: 38, targetLatG: 0.9 }));
  check(
    'TRIM_MAX_RACK_M (>= 33.5 mm) clears full ±18.0° steer on 2026 default & extreme geometries without premature steerLimited',
    TRIM_MAX_RACK_M >= 0.0335 - 1e-12 &&
      rackDef18 < TRIM_MAX_RACK_M - 1e-4 &&
      rackExt18 < TRIM_MAX_RACK_M - 1e-4 &&
      tightTrim && tightTrim.feasible === true && tightTrim.reason !== 'steer',
    `maxRack=${(TRIM_MAX_RACK_M * 1000).toFixed(2)}mm · def18=${(rackDef18 * 1000).toFixed(3)}mm · ext18=${(rackExt18 * 1000).toFixed(3)}mm · tightTrimSteer=${tightTrim ? tightTrim.u0.steerDeg.toFixed(2) : 'n/a'}°`
  );
}

console.log('\n[21] Batch 2 Carbon review: extreme-travel kinematics & curvature-compensated tangent wheel rate');
{
  const qLevel = new THREE.Quaternion();
  // 21a. Front damper stays clear of collinear dead-center through comp = 0..65 mm CAD (and 0..55 mm from rhF = 15 mm).
  let frontMinMr = Infinity;
  let frontMaxMr = -Infinity;
  let frontAllOk = true;
  let prevFrontCoil = Infinity;
  let frontMonotonicCoil = true;
  let frontSeed = null;
  for (let compMm = 0; compMm <= 70; compMm += 1) {
    const solved = suspSolveCorner(mechanism[0], { x: 0, y: -compMm / 1000, z: 0 }, qLevel, 0, frontSeed, true);
    if (solved.ok) frontSeed = solved.seed;
    if (!solved.ok || !(solved.dThetaDy > 0)) frontAllOk = false;
    if (solved.motionRatio < frontMinMr) frontMinMr = solved.motionRatio;
    if (solved.motionRatio > frontMaxMr) frontMaxMr = solved.motionRatio;
    if (solved.coilLength >= prevFrontCoil) frontMonotonicCoil = false;
    prevFrontCoil = solved.coilLength;
  }
  check(
    'front damper stays non-over-center with monotonic shortening through 70 mm CAD bump (55 mm past rhF=15 mm)',
    frontAllOk && frontMonotonicCoil && frontMinMr >= 0.85 && frontMaxMr <= 1.55,
    `ok=${frontAllOk} mono=${frontMonotonicCoil} MR=[${frontMinMr.toFixed(3)}, ${frontMaxMr.toFixed(3)}]`
  );

  // 21b. Rear pullrod stays smoothly feasible without toggle lockup through comp = 0..85 mm CAD (60 mm past rhR = 20 mm).
  let rearMinMr = Infinity;
  let rearMaxMr = -Infinity;
  let rearAllOk = true;
  let prevRearCoil = Infinity;
  let rearMonotonicCoil = true;
  let rearSeed = null;
  for (let compMm = 0; compMm <= 85; compMm += 1) {
    const solved = suspSolveCorner(mechanism[2], { x: 0, y: -compMm / 1000, z: 0 }, qLevel, 0, rearSeed, true);
    if (solved.ok) rearSeed = solved.seed;
    if (!solved.ok || !(solved.dThetaDy > 0)) rearAllOk = false;
    if (solved.motionRatio < rearMinMr) rearMinMr = solved.motionRatio;
    if (solved.motionRatio > rearMaxMr) rearMaxMr = solved.motionRatio;
    if (solved.coilLength >= prevRearCoil) rearMonotonicCoil = false;
    prevRearCoil = solved.coilLength;
  }
  check(
    'rear pullrod stays feasible without toggle lockup through 85 mm CAD bump (60 mm past rhR=20 mm)',
    rearAllOk && rearMonotonicCoil && rearMinMr >= 0.45 && rearMaxMr <= 1.40,
    `ok=${rearAllOk} mono=${rearMonotonicCoil} MR=[${rearMinMr.toFixed(3)}, ${rearMaxMr.toFixed(3)}]`
  );

  // 21c. Extreme soft low-ride-height 290 kph kerb & 7-post heave repros stay 0/600 degraded.
  const runExtremeScenario = (overrides, excitationKind, options = {}) => {
    const src = make(overrides);
    const sim = simCreate(src, { settle: options.settle ?? 0 });
    simStartExcitation(sim, excitationKind, options.excOpts || {});
    let degradedSteps = 0;
    for (let step = 0; step < 600; step += 1) {
      simStep(sim);
      if (sim.solverDegraded) degradedSteps += 1;
    }
    return { degradedSteps, solverFailed: sim.solverFailed, finite: sim.flags.finite };
  };
  const kerb1525 = runExtremeScenario(
    { venue: 'provingGround', regime: 'cruise', speedKph: 290, speedHold: true, rideHeightF: 15, rideHeightR: 25, wheelRateF: 70, wheelRateR: 80 },
    'aeroHighSpeedKerb'
  );
  const kerb1520 = runExtremeScenario(
    { venue: 'provingGround', regime: 'cruise', speedKph: 290, speedHold: true, rideHeightF: 15, rideHeightR: 20, wheelRateF: 70, wheelRateR: 80 },
    'aeroHighSpeedKerb'
  );
  const heave1520 = runExtremeScenario(
    { venue: 'rig', regime: 'static', speedKph: 0, rideHeightF: 15, rideHeightR: 20, wheelRateF: 70, wheelRateR: 80 },
    'heave',
    { settle: 0.2, excOpts: { amplitudeScale: 2.0 } }
  );
  check(
    'extreme low-RH soft 290 kph kerb (15/25 & 15/20) and 2x heave stay 0/600 degraded with solverFailed=false',
    kerb1525.degradedSteps === 0 && !kerb1525.solverFailed && kerb1525.finite &&
      kerb1520.degradedSteps === 0 && !kerb1520.solverFailed && kerb1520.finite &&
      heave1520.degradedSteps === 0 && !heave1520.solverFailed && heave1520.finite,
    `kerb15/25=${kerb1525.degradedSteps}/600 · kerb15/20=${kerb1520.degradedSteps}/600 · heave15/20=${heave1520.degradedSteps}/600`
  );

  // 21d. Curvature-compensated tangent wheel rate matches commanded wheelRateF/R within < 0.5% across setup matrix.
  let maxRateErrPct = 0;
  let worstRateCase = '';
  const eps = 1e-4;
  for (const [rhF, rhR] of [[15, 20], [30, 45], [60, 80]]) {
    for (const [kF, kR] of [[50, 50], [140, 160], [220, 220]]) {
      for (const fuelMass of [0, 110]) {
        const ref = computeStatic(make({ rideHeightF: rhF, rideHeightR: rhR, wheelRateF: kF, wheelRateR: kR, fuelMass }));
        const corners = ref.suspension.corners;
        const design = ref.suspension.design;
        const qDesign = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), ref.designPose.pitch);
        for (const i of [0, 2]) {
          const row = design[i];
          const sPlus = suspSolveCorner(corners[i], { x: 0, y: ref.designPose.heave + eps, z: 0 }, qDesign, 0, null, true);
          const sMinus = suspSolveCorner(corners[i], { x: 0, y: ref.designPose.heave - eps, z: 0 }, qDesign, 0, null, true);
          const fPlus = -row.torsionRate * (sPlus.rockerAngle - row.refAngle) * sPlus.dThetaDy;
          const fMinus = -row.torsionRate * (sMinus.rockerAngle - row.refAngle) * sMinus.dThetaDy;
          const kEff = -(fPlus - fMinus) / (2 * eps);
          const errPct = Math.abs(kEff - ref.springRates[i]) / ref.springRates[i] * 100;
          if (errPct > maxRateErrPct) {
            maxRateErrPct = errPct;
            worstRateCase = `rh=${rhF}/${rhR} k=${kF}/${kR} fuel=${fuelMass} c=${i} err=${errPct.toFixed(4)}%`;
          }
        }
      }
    }
  }
  check(
    'curvature-compensated tangent wheel rate matches commanded wheelRateF/R within < 0.5% across full setup matrix',
    maxRateErrPct < 0.5,
    `maxErr=${maxRateErrPct.toFixed(5)}% (${worstRateCase})`
  );
}

console.log('\n' + (failures === 0 ? 'PASS' : 'FAIL') + '  ' + (checks - failures) + '/' + checks + ' checks');
if (failures > 0) process.exitCode = 1;
