#!/usr/bin/env node
import { runAudit, loadPhysics, makeSetup } from './_harness.mjs';

const api = loadPhysics();
const SETUP = makeSetup(api, {});
const YAW_DEGREES = [];
for (let deg = 0; deg < 360; deg += 15) YAW_DEGREES.push(deg);

const PITCH_FORCE = [0, -6200, 0];
const PITCH_OFFSET = [0.95, 0, 0];

// Anchor expected CG and pitch moment independently from RIG_DEFAULTS mass/geometry
// rather than circularly reading back simulation outputs.
function independentCgFromDefaults() {
  const spec = api.RIG_DEFAULTS.spec;
  const setup = api.RIG_DEFAULTS.setup;
  return [
    (setup.frontWeightPct / 100 - 0.5) * spec.wheelbase,
    setup.cgHeight,
    setup.cgLateral
  ];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

const INDEPENDENT_CG = independentCgFromDefaults();
const INDEPENDENT_LEVER = [
  PITCH_OFFSET[0] - INDEPENDENT_CG[0],
  PITCH_OFFSET[1] - INDEPENDENT_CG[1],
  PITCH_OFFSET[2] - INDEPENDENT_CG[2]
];
const INDEPENDENT_EXPECTED = cross3(INDEPENDENT_LEVER, PITCH_FORCE);
const INDEPENDENT_MZ = INDEPENDENT_EXPECTED[2]; // -6838.60 N·m at L=3.40, frontWeightPct=45.5%
const INDEPENDENT_MAG = Math.hypot(INDEPENDENT_EXPECTED[0], INDEPENDENT_EXPECTED[1], INDEPENDENT_EXPECTED[2]);

function evaluateAt(yawDeg) {
  const yaw = yawDeg * Math.PI / 180;
  const q = api.simQuatFromEuler(yaw, 0, 0);
  const base = api.simCreate(SETUP);
  base.state.qw = q[0];
  base.state.qx = q[1];
  base.state.qy = q[2];
  base.state.qz = q[3];
  const baseEval = api.simEvaluate(base);

  const impulse = api.simCreate(SETUP);
  impulse.state.qw = q[0];
  impulse.state.qx = q[1];
  impulse.state.qy = q[2];
  impulse.state.qz = q[3];
  api.simApplyImpulse(impulse, 'pitch');
  const impulseEval = api.simEvaluate(impulse);

  const cg = base.reference.cgBody;
  const cgError = Math.max(
    Math.abs(cg.x - INDEPENDENT_CG[0]),
    Math.abs(cg.y - INDEPENDENT_CG[1]),
    Math.abs(cg.z - INDEPENDENT_CG[2])
  );
  const road = impulseEval.moment.map((value, index) => value - baseEval.moment[index]);
  const body = api.simQuatRotateInverse(q, road);
  const bodyError = Math.max.apply(null, body.map((value, index) => Math.abs(value - INDEPENDENT_EXPECTED[index])));
  const magnitudeError = Math.abs(Math.hypot(road[0], road[1], road[2]) - INDEPENDENT_MAG);
  return { yawDeg, road, body, expected: INDEPENDENT_EXPECTED, cgError, bodyError, magnitudeError };
}

await runAudit({ audit: 'impulse-frame', group: 'contact', title: 'B4.4 脉冲作用点坐标系' }, (audit) => {
  const samples = YAW_DEGREES.map(evaluateAt);
  const maxBodyError = Math.max.apply(null, samples.map((sample) => sample.bodyError));
  const maxCgError = Math.max.apply(null, samples.map((sample) => sample.cgError));
  const maxMagnitudeError = Math.max.apply(null, samples.map((sample) => sample.magnitudeError));
  const yaw90 = samples.find((sample) => sample.yawDeg === 90);

  audit.check(
    'B4.4/body-moment',
    maxBodyError <= 1e-9 && maxCgError <= 1e-12,
    {
      maxBodyError,
      maxCgError,
      expected: INDEPENDENT_EXPECTED,
      yaw0Body: samples[0] ? samples[0].body : null,
      yaw90Body: yaw90 ? yaw90.body : null
    },
    'maxBodyError <= 1e-9 N m over 24 yaw attitudes',
    'body-frame impulse moment after R(q) anchored to independent RIG_DEFAULTS CG'
  );
  audit.check(
    'B4.4/road-magnitude',
    maxMagnitudeError <= 1e-9 && maxCgError <= 1e-12,
    { maxMagnitudeError, maxCgError, expectedMagnitude: INDEPENDENT_MAG },
    'abs(|M| - ' + INDEPENDENT_MAG.toFixed(2) + ') <= 1e-9',
    'moment magnitude is invariant under rotation against independent RIG_DEFAULTS lever'
  );
  audit.check(
    'B4.4/yaw90-axis',
    Boolean(yaw90) && Math.abs(yaw90.body[0]) <= 1e-9 && Math.abs(yaw90.body[2] - INDEPENDENT_MZ) <= 1e-9,
    { yaw90Body: yaw90 ? yaw90.body : null, expectedMz: INDEPENDENT_MZ },
    'yaw 90 body moment = (0, 0, ' + INDEPENDENT_MZ.toFixed(2) + ')',
    'the pitch lever must not become a roll moment'
  );
});
