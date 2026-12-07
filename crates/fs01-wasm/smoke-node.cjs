const path = require('node:path');

const packageDir = path.resolve(process.argv[2] || 'crates/fs01-wasm/pkg-node');
process.chdir(packageDir);
const wasm = require(path.join(packageDir, 'fs01_wasm.js'));
const assert = (condition, message) => {
  if (!condition) throw new Error(message);
};
const expectCode = (code, operation, expectedFatal) => {
  try {
    operation();
  } catch (error) {
    assert(error && error.code === code, 'expected ' + code + ', got ' + JSON.stringify(error));
    if (expectedFatal !== undefined) {
      assert(
        error.fatal === expectedFatal,
        'expected ' + code + ' fatal=' + expectedFatal + ', got ' + JSON.stringify(error),
      );
    }
    return;
  }
  throw new Error('expected WASM error ' + code);
};

assert(wasm.init() === 5, 'protocol version');
for (const seed of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
  expectCode('E_BAD_CONFIG', () => wasm.create_instance('{}', 500, seed));
}
const maxSeed = 2 ** 53 - 1;
const seedHandle = wasm.create_instance('{}', 500, maxSeed);
const seedInfo = JSON.parse(wasm.instance_info(seedHandle));
const seedSnapshot = JSON.parse(wasm.capture_snapshot(seedHandle));
assert(seedInfo.seed === maxSeed && seedSnapshot.replay.seed === maxSeed, '2^53-1 seed');
const largeSeedHandle = wasm.create_instance('{}', 500, 2 ** 32);
assert(JSON.parse(wasm.instance_info(largeSeedHandle)).seed === 2 ** 32, '2^32 seed');
assert(wasm.dispose(seedHandle), 'dispose max-seed instance');
assert(wasm.dispose(largeSeedHandle), 'dispose large-seed instance');

const excitationHandle = wasm.create_instance('{}', 500, 0);
wasm.set_input(excitationHandle, JSON.stringify({
  excitationLoop: true,
  excitation: {
    kind: 'kerbStrike', startTime: 0, duration: 1.2,
    loop: true, loopMode: 'reset', cycleCount: 3,
    params: { amplitudeMm: 31, speedKph: 125 },
  },
}));
const excitation = JSON.parse(wasm.capture_snapshot(excitationHandle)).replay.excitation;
assert(excitation.initParams.duration === 1.2, 'excitation duration');
assert(excitation.initParams.loop === true, 'excitation loop');
assert(excitation.initParams.loopMode === 'reset', 'excitation loopMode');
assert(excitation.initParams.cycleCount === 3, 'excitation cycleCount');
assert(!('impulseKind' in excitation.initParams.params), 'derived impulseKind excluded');
assert(wasm.dispose(excitationHandle), 'dispose excitation instance');

const handle = wasm.create_instance('{}', 500, 0);
const core = new Float64Array(144);
const extension = new Float64Array(30);
assert(wasm.export_frame(handle, core, extension) === 1, 'initial frame');
expectCode('E_BAD_MESSAGE', () => wasm.export_frame(handle, new Float64Array(10), extension), false);
expectCode('E_BAD_MESSAGE', () => wasm.export_frame(handle, core, new Float64Array(10)), false);
assert(core[0] === 1 && core[1] === 0, 'initial telemetry');
assert(wasm.step(handle, 5) === 5, 'step count');
assert(wasm.export_frame(handle, core, extension) === 2, 'stepped frame');
assert(core[1] === 0.01, 'simulation time');
const input = JSON.parse(wasm.set_input(
  handle,
  JSON.stringify({ throttle: 0.4, steerDeg: 2 }),
));
assert(input.ack.inputEventSeq === 1, 'input event');
const trim = JSON.parse(wasm.trim(handle));
assert(trim.result && Array.isArray(trim.result.x0.wheelOmega), 'trim');
const snapshot = JSON.parse(wasm.capture_snapshot(handle));
assert(snapshot.frame.core.length === 144, 'snapshot core');
assert(snapshot.frame.extension.length === 30, 'snapshot extension');
assert(snapshot.frame.coreBytes.length === 1152, 'snapshot core bytes');
assert(snapshot.frame.extensionBytes.length === 240, 'snapshot extension bytes');

const opened = JSON.parse(wasm.open_replay(handle, JSON.stringify({
  source: 'live-ring', sessionId: 'node-session', replaySessionId: 'node-replay',
  initialSampleIndex: null,
})));
assert(opened.sampleCount === 2 && opened.sampleIndex === 1, 'open replay');
assert(JSON.parse(wasm.step_backward(handle, 'node-replay')).sampleIndex === 0, 'replay backward');
assert(JSON.parse(wasm.step_forward(handle, 'node-replay')).sampleIndex === 1, 'replay forward');
assert(JSON.parse(wasm.seek_replay(handle, 'node-replay', 0)).sampleIndex === 0, 'replay seek');
const closed = JSON.parse(wasm.close_replay(handle, 'node-replay'));
assert(closed.bitwiseIdentical === true, 'replay isolation');
const restoredSnapshot = JSON.parse(wasm.capture_snapshot(handle));
assert(JSON.stringify(restoredSnapshot.replay) === JSON.stringify(snapshot.replay), 'live replay restore');
assert(restoredSnapshot.frame.frameSeq > snapshot.frame.frameSeq, 'close frame sequence');
assert(
  JSON.stringify(restoredSnapshot.frame.coreBytes.slice(8)) === JSON.stringify(snapshot.frame.coreBytes.slice(8)),
  'close core byte isolation',
);
assert(
  JSON.stringify(restoredSnapshot.frame.extensionBytes) === JSON.stringify(snapshot.frame.extensionBytes),
  'close extension byte isolation',
);

const info = JSON.parse(wasm.instance_info(handle));
const request = (runId) => JSON.stringify({
  runId,
  base: {
    spec: info.config.spec,
    setup: info.config.setup,
    condition: info.config.condition,
    input: info.config.input,
  },
  baseRevisions: info.ack.revisions,
  baseInputEventSeq: info.ack.inputEventSeq,
  axes: [
    { path: 'setup.wheelRateF', start: 100, end: 101, count: 16 },
    { path: 'setup.dampingR', start: 0.3, end: 0.31, count: 16 },
  ],
  metrics: ['cplvN', 'minGapMm'],
  durationS: 0.02,
  stepHz: 500,
  seed: info.seed,
  tailPolicy: 'preset',
});
const swept = JSON.parse(wasm.run_sweep(handle, request('node-real')));
assert(swept.status === 'completed' && swept.completedCount === 256, 'sweep');
assert(swept.physicsConfigHash === info.ack.physicsConfigHash, 'sweep physics identity');
assert(swept.metricBytes[0].length === 256 * 8, 'metric binary64 bytes');
assert(swept.cellTrimBytes[0].length === 16, 'trim binary64 bytes');

// v5.3 new exports smoke check: staticFeatures, runSelfTests, 100Hz drain, FS01RPL5 export/open/series, decoupled sweepApply
assert(Array.isArray(info.staticFeatures.levelLoads) && info.staticFeatures.levelLoads.length === 4, 'staticFeatures levelLoads');
assert(info.staticFeatures.suspKinematicsSweep.front.length === 13, 'staticFeatures kinematics front');
const selfTests = JSON.parse(wasm.run_self_tests(handle, null));
assert(selfTests.total === 30 && selfTests.passed === 30 && selfTests.allPass === true, '30 self-tests');
const pendingSamples = wasm.pending_telemetry_sample_count(handle);
assert(pendingSamples >= 2, 'pending 100Hz telemetry samples');
const sampleBuf = new Float64Array(pendingSamples * 84);
assert(wasm.drain_telemetry_samples(handle, sampleBuf) === pendingSamples, 'drain 100Hz telemetry samples');
const replayBytes = wasm.export_replay(handle, JSON.stringify({ appVersion: '0.8.0', createdAt: '2026-12-01T00:00:00.000Z' }));
assert(replayBytes.length > 8 && Buffer.from(replayBytes.slice(0, 8)).toString('ascii') === 'FS01RPL5', 'export FS01RPL5');
const fileOpened = JSON.parse(wasm.open_replay_bytes(handle, JSON.stringify({
  source: 'fs01replay', sessionId: 'node-session', replaySessionId: 'node-file-replay', initialSampleIndex: null,
}), replayBytes));
assert(fileOpened.source === 'fs01replay' && fileOpened.sampleCount === wasm.replay_sample_count(handle, 'node-file-replay'), 'open FS01RPL5');
const seriesBuf = new Float64Array(fileOpened.sampleCount * 84);
const seriesMeta = JSON.parse(wasm.read_replay_series(handle, 'node-file-replay', seriesBuf));
assert(seriesMeta.stride === 84 && seriesMeta.sampleCount === fileOpened.sampleCount && seriesMeta.summary !== null, 'read replay series');
const cmpBytes = wasm.run_preset_comparison(JSON.stringify({
  presets: [
    { id: 'soft', label: 'Soft', config: { setup: { wheelRateF: 100 } } },
    { id: 'stiff', label: 'Stiff', config: { setup: { wheelRateF: 220 } } },
  ],
  condition: { venue: 'rig', regime: 'cruise', speedKph: 140, speedHold: true },
  input: {
    program: {
      version: 1, domain: 'time_t', startTime: 0, span: 0.3, tailDurationS: 0.1,
      road: null, grip: null, aero: null, driver: null,
    },
  },
  stepHz: 500,
}));
assert(cmpBytes.length > 32 && Buffer.from(cmpBytes.slice(0, 4)).toString('ascii') === 'FS01', 'run_preset_comparison binary magic');
const cmpView = new DataView(cmpBytes.buffer, cmpBytes.byteOffset, 32);
assert(cmpView.getUint32(8, true) === 2 && cmpView.getUint32(12, true) === 84, 'run_preset_comparison 2 presets x 84 stride');
// v0.10.0 M1 episode chunked job + replay->FS02 + lock-free self-tests smoke checks
const trimJobId = wasm.create_episode_job(JSON.stringify({
  episodeEpoch: 1,
  tracks: [{ id: 'base', label: 'Base', spec: {}, setup: {} }],
  condition: { venue: 'provingGround', regime: 'cruise', speedKph: 160, speedHold: true },
  program: null,
  stepHz: 500,
  seed: 0,
}));
const trimStep = JSON.parse(wasm.step_episode_job(trimJobId, 1, null, null));
assert(trimStep.done === true && trimStep.solvedSampleCount === 1 && trimStep.progress === 1, 'steady trim episode step');
const trimFs02 = wasm.finish_episode_job(trimJobId);
assert(Buffer.from(trimFs02.slice(0, 4)).toString('ascii') === 'FS02', 'steady trim FS02 magic');
const cancelJobId = wasm.create_episode_job(JSON.stringify({
  episodeEpoch: 2,
  tracks: [{ id: 'base', label: 'Base', spec: {}, setup: {} }],
  condition: { venue: 'rig', regime: 'static' },
  program: null,
  stepHz: 500,
  seed: 0,
}));
assert(wasm.cancel_episode_job(cancelJobId) === true && wasm.cancel_episode_job(cancelJobId) === false, 'cancel episode job');
const replayFs02 = wasm.decode_replay_to_episode_bundle(replayBytes, 7, 'smoke.fs01replay');
assert(Buffer.from(replayFs02.slice(0, 4)).toString('ascii') === 'FS02', 'decode_replay_to_episode_bundle FS02 magic');
const lockFreeSelfTests = JSON.parse(wasm.run_self_tests_for_config(JSON.stringify({ spec: { wheelbase: 3.5 }, setup: {} }), null));
assert(lockFreeSelfTests.total === 30 && lockFreeSelfTests.passed === 30 && lockFreeSelfTests.allPass === true, 'lock-free self tests');
assert(JSON.parse(wasm.close_replay(handle, 'node-file-replay')).bitwiseIdentical === true, 'close FS01RPL5 isolation');
// Decoupled sweepApply after stepping live sim
assert(wasm.step(handle, 5) === 5, 'advance live after sweep');
const applied = JSON.parse(wasm.sweep_apply(handle, JSON.stringify({
  runId: 'node-real',
  cellIndex: 0,
  expected: { revisions: info.ack.revisions, physicsConfigHash: info.ack.physicsConfigHash },
})));
assert(applied.command === 'sweepApply' && applied.cellIndex === 0, 'decoupled sweepApply');
assert(
  wasm.live_sample_count(handle) === wasm.pending_telemetry_sample_count(handle),
  'sweepApply aligns live_sample_count with pending_telemetry_sample_count',
);
const infoAfterApply = JSON.parse(wasm.instance_info(handle));
const requestAfterApply = (runId) => JSON.stringify({
  runId,
  base: {
    spec: infoAfterApply.config.spec,
    setup: infoAfterApply.config.setup,
    condition: infoAfterApply.config.condition,
    input: infoAfterApply.config.input,
  },
  baseRevisions: infoAfterApply.ack.revisions,
  baseInputEventSeq: infoAfterApply.ack.inputEventSeq,
  axes: [
    { path: 'setup.wheelRateF', start: 100, end: 101, count: 16 },
    { path: 'setup.dampingR', start: 0.3, end: 0.31, count: 16 },
  ],
  metrics: ['cplvN', 'minGapMm'],
  durationS: 0.02,
  stepHz: 500,
  seed: infoAfterApply.seed,
  tailPolicy: 'preset',
});
const template = JSON.parse(wasm.sweep_template(handle, requestAfterApply('pool-template')));
assert(template.completedCount === 0 && template.cellStatus.length === 256, 'sweep template');
const beforeCell = wasm.capture_snapshot(handle);
const reqJson = requestAfterApply('pool-cell');
const poolCell = JSON.parse(wasm.run_sweep_cell(handle, reqJson, 17));
assert(poolCell.completedCount === 1 && poolCell.cellStatus[17] !== 3, 'single sweep cell');
assert(poolCell.cellStatus[16] === 3 && poolCell.cellStatus[18] === 3, 'other cells pending');
const gridHandle = wasm.prepare_sweep_grid_detached(
  reqJson,
  infoAfterApply.ack.physicsConfigHash,
  infoAfterApply.ack.experimentConfigHash,
);
const fastOut = new Float64Array(16);
const written = wasm.run_sweep_cell_into(gridHandle, 17, fastOut);
assert(written === 6, 'binary sweep cell length');
assert(fastOut[0] === poolCell.cellStatus[17], 'binary sweep cell status');
assert(Object.is(fastOut[1], poolCell.cellTrim[17].achievedLatG), 'binary trim achievedLatG');
assert(Object.is(fastOut[2], poolCell.cellTrim[17].maxLatG), 'binary trim maxLatG');
assert(
  Object.is(fastOut[4], poolCell.metrics[0].values[17])
    && Object.is(fastOut[5], poolCell.metrics[1].values[17]),
  'binary sweep metrics bitwise match',
);
assert(wasm.dispose_sweep_grid(gridHandle) && !wasm.dispose_sweep_grid(gridHandle), 'dispose sweep grid');
expectCode(
  'E_SWEEP_INVALID',
  () => wasm.register_sweep_result(handle, '{}', 'oversized', 0, 0, new Float64Array(48 * 48 * 15 + 1)),
);
assert(wasm.capture_snapshot(handle) === beforeCell, 'single cell live isolation');
assert(wasm.cancel('node-precancel'), 'precancel token');
const cancelled = JSON.parse(wasm.run_sweep(handle, requestAfterApply('node-precancel')));
assert(cancelled.status === 'cancelled' && cancelled.completedCount === 0, 'cancelled sweep');
assert(wasm.dispose(handle) && !wasm.dispose(handle), 'dispose');
expectCode('E_DISPOSED', () => wasm.step(handle, 1), false);
assert(!wasm.cancel('unknown-after-dispose'), 'no tombstone after dispose');

console.log(JSON.stringify({
  handle,
  frameSeq: core[0],
  simTime: core[1],
  core: core.length,
  extension: extension.length,
  snapshotCoreBytes: snapshot.frame.coreBytes.length,
  maxSeed,
  excitationCycle: excitation.initParams.cycleCount,
  replayBitwise: closed.bitwiseIdentical,
  sweepCells: swept.completedCount,
  poolCompleted: poolCell.completedCount,
  sweepSteps: swept.totalSteps,
  cancelled: cancelled.status,
  disposed: true,
}));
