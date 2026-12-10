const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '../..');
const packageDir = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(repoRoot, 'target/fs01-wasm-node');
process.chdir(packageDir);
const wasm = require(path.join(packageDir, 'fs01_wasm.js'));

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');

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

const parseFs02 = (bytes) => {
  assert(bytes.length >= 48, 'FS02 header length');
  assert(Buffer.from(bytes.slice(0, 4)).toString('ascii') === 'FS02', 'FS02 magic');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, 48);
  const version = dv.getUint32(4, true);
  const trackCount = dv.getUint32(8, true);
  const frameStride = dv.getUint32(12, true);
  const telemetryStride = dv.getUint32(16, true);
  const sampleHz = dv.getUint32(20, true);
  const stepHz = dv.getUint32(24, true);
  const flags = dv.getUint32(28, true);
  const metaLen = dv.getUint32(32, true);
  const payloadOff = dv.getUint32(36, true);
  const totalFrameWords = dv.getUint32(40, true);
  const totalTelemetryWords = dv.getUint32(44, true);
  assert(version === 2, 'FS02 version must be 2');
  assert(frameStride === 174 && telemetryStride === 84, 'FS02 174+84 strides');
  assert(sampleHz === 100, 'FS02 sampleHz 100');
  assert(payloadOff % 8 === 0, 'FS02 8-byte aligned payloadOff');
  const meta = JSON.parse(Buffer.from(bytes.slice(48, 48 + metaLen)).toString('utf8'));
  return {
    version,
    trackCount,
    frameStride,
    telemetryStride,
    sampleHz,
    stepHz,
    flags,
    payloadOff,
    totalFrameWords,
    totalTelemetryWords,
    meta,
  };
};

assert(wasm.init() === 6, 'v0.11.0 protocol version 6');

for (const seed of [-1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
  expectCode('E_BAD_CONFIG', () => wasm.compute_input_hash('{}', 500, seed), false);
}
const maxSeed = 2 ** 53 - 1;
const hashMaxSeed = wasm.compute_input_hash('{}', 500, maxSeed);
assert(/^[0-9a-f]{64}$/.test(hashMaxSeed), '64-hex inputHash at 2^53-1 seed');

const feasibleReport = JSON.parse(wasm.evaluate_feasibility_and_slices(JSON.stringify({
  input: {},
  parameterRanges: [
    { path: 'setup.torsionRateF', min: 600, max: 3200 },
    { path: 'boundary.speedKph', min: 0, max: 320 },
  ],
})));
assert(feasibleReport.feasible === true, 'default input feasible');
assert(feasibleReport.violations.length === 0, 'default violations empty');
assert(feasibleReport.slices.length === 2, '2 feasibility slices');
assert(feasibleReport.slices[0].intervals.length >= 1, 'non-empty torsionRateF slice');

const infeasibleReport = JSON.parse(wasm.evaluate_feasibility_and_slices(JSON.stringify({
  input: {
    vehicle: { frontSuspension: { lowerFrontLen: 0.05 } },
  },
  parameterRanges: [
    { path: 'vehicle.frontSuspension.lowerFrontLen', min: 0.05, max: 0.9 },
  ],
})));
assert(infeasibleReport.feasible === false, 'malformed lowerFrontLen infeasible');
assert(infeasibleReport.violations.length >= 1, 'malformed lowerFrontLen violations');

const steadyJobId = wasm.create_episode_job(JSON.stringify({
  episodeEpoch: 1,
  tracks: [{ id: 'base', label: 'Base', vehicle: {}, setup: {} }],
  boundary: { speedKph: 160, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.4, speedHold: true },
  excitation: null,
  stepHz: 500,
  seed: 0,
}));
const steadyFrames = new Float64Array(174);
const steadyTel = new Float64Array(84);
const steadyStep = JSON.parse(wasm.step_episode_job(steadyJobId, 1, steadyFrames, steadyTel));
assert(steadyStep.done === true && steadyStep.solvedSampleCount === 1 && steadyStep.progress === 1, 'steady episode step');
assert(steadyFrames[0] === 1 && steadyFrames[1] === 0, 'steady frame seq=1 t=0');
const steadyFs02 = parseFs02(wasm.finish_episode_job(steadyJobId));
assert(steadyFs02.trackCount === 1 && steadyFs02.flags === 0, 'steady FS02 v2 flags');
assert(steadyFs02.meta.tracks[0].terminationKind === 'steady_point', 'steady terminationKind');
assert(steadyFs02.meta.tracks[0].settlingTimeS === null, 'steady settlingTimeS null');
assert(steadyFs02.meta.tracks[0].geometrySnapshot.corners.length === 4, 'compiled 4 corners');
assert(steadyFs02.meta.tracks[0].geometrySnapshot.cartridges.length === 2, 'compiled 2 cartridges');

const cancelJobId = wasm.create_episode_job(JSON.stringify({
  episodeEpoch: 2,
  tracks: [{ id: 'base', label: 'Base', vehicle: {}, setup: {} }],
  boundary: { speedKph: 0, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.4, speedHold: false },
  excitation: null,
  stepHz: 500,
  seed: 0,
}));
expectCode('E_BAD_MESSAGE', () => wasm.step_episode_job(cancelJobId, 1, new Float64Array(10), null), false);
expectCode('E_BAD_MESSAGE', () => wasm.step_episode_job(cancelJobId, 1, null, new Float64Array(10)), false);
assert(wasm.cancel_episode_job(cancelJobId) === true && wasm.cancel_episode_job(cancelJobId) === false, 'cancel episode job');
expectCode('E_NOT_READY', () => wasm.finish_episode_job(cancelJobId), false);

const kerbExcitation = {
  domain: 'time_t',
  span: 0.3,
  road: {
    dispatchMode: 'all',
    corners: [
      { keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }], segments: [{ kind: 'bump', amplitude: 18 }], clampOutside: false },
      { keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }], segments: [{ kind: 'bump', amplitude: 18 }], clampOutside: false },
      { keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }], segments: [{ kind: 'bump', amplitude: 18 }], clampOutside: false },
      { keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }], segments: [{ kind: 'bump', amplitude: 18 }], clampOutside: false },
    ],
  },
  grip: null,
  aero: null,
  driver: null,
};
const dynJobId = wasm.create_episode_job(JSON.stringify({
  episodeEpoch: 3,
  tracks: [
    { id: 'soft', label: 'Soft', vehicle: {}, setup: { torsionRateF: 1100 } },
    { id: 'stiff', label: 'Stiff', vehicle: {}, setup: { torsionRateF: 2000 } },
  ],
  boundary: { speedKph: 150, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.4, speedHold: true },
  excitation: kerbExcitation,
  stepHz: 500,
  seed: 7,
  chunkSamples: 32,
}));
let dynDone = false;
while (!dynDone) {
  const s = JSON.parse(wasm.step_episode_job(dynJobId, 32, null, null));
  dynDone = s.done === true;
}
const dynFs02 = parseFs02(wasm.finish_episode_job(dynJobId));
assert(dynFs02.trackCount === 2 && dynFs02.flags === 1, 'dynamic multi-track FS02 v2');
assert(dynFs02.meta.tracks[0].sampleCount === dynFs02.meta.tracks[1].sampleCount, 'multi-track aligned T=max Tk');
assert(dynFs02.meta.tracks[0].sampleCount > 1, 'dynamic sampleCount > 1');
assert(dynFs02.meta.tracks[0].activeExcitationDurationS > 0, 'activeExcitationDurationS > 0');

const replayBytes = wasm.export_episode_replay(JSON.stringify({
  input: {
    vehicle: {},
    setup: { torsionRateF: 1650 },
    boundary: { speedKph: 150, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.4, speedHold: true },
    excitation: kerbExcitation,
  },
  stepHz: 500,
  seed: 7,
  format: 'fs01replay',
  compression: 'none',
  appVersion: '0.12.0',
  createdAt: '2026-12-09T00:00:00.000Z',
}));
assert(replayBytes.length > 16 && Buffer.from(replayBytes.slice(0, 8)).toString('ascii') === 'FS01RPL6', 'FS01RPL6 magic');
const importedRaw = wasm.decode_replay_to_episode_bundle(replayBytes, 77, 'smoke-v11.fs01replay');
const importedFs02 = parseFs02(importedRaw);
assert(importedFs02.flags === 3, 'imported dynamic flags === 3');
assert(importedFs02.meta.episodeEpoch === 77, 'imported episodeEpoch');
assert(importedFs02.meta.sourceKind === 'imported-file', 'imported sourceKind');
assert(importedFs02.meta.tracks[0].label === 'smoke-v11.fs01replay', 'imported fileName label');
assert(importedFs02.meta.tracks[0].geometrySnapshot.inputSnapshot.setup.torsionRateF === 1650, 'imported inputSnapshot');
expectCode('E_REPLAY_INCOMPATIBLE', () => wasm.decode_replay_to_episode_bundle(new Uint8Array(16), 1, null), false);

const selfTests = JSON.parse(wasm.run_self_tests('{}', 500, 0));
assert(selfTests.total === 30 && selfTests.passed === 30 && selfTests.allPass === true, '30/30 self-tests');
assert(/^[0-9a-f]{64}$/.test(selfTests.inputHash), 'self-tests inputHash');

const sweepBase = {
  vehicle: {},
  setup: {},
  boundary: { speedKph: 160, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.4, speedHold: true },
  excitation: null,
};
const sweepBaseHash = wasm.compute_input_hash(JSON.stringify(sweepBase), 500, 0);
const makeSweepReq = (runId) => JSON.stringify({
  runId,
  base: sweepBase,
  axes: [
    { path: 'setup.torsionRateF', start: 1200, end: 1600, count: 4 },
    { path: 'setup.damperRateR', start: 15000, end: 20000, count: 4 },
  ],
  metrics: ['cplvN', 'minGapMm', 'settlingTimeS'],
  stepHz: 500,
  seed: 0,
});
const tpl = JSON.parse(wasm.sweep_template(makeSweepReq('smoke-tpl'), sweepBaseHash));
assert(tpl.status === 'cancelled' && tpl.completedCount === 0 && tpl.cellStatus.length === 16, 'sweep template');
assert(tpl.inputHash === sweepBaseHash, 'sweep template inputHash');

const swept = JSON.parse(wasm.run_sweep(makeSweepReq('smoke-run')));
assert(swept.status === 'completed' && swept.completedCount === 16, 'sweep completed');
assert(swept.inputHash === sweepBaseHash, 'sweep inputHash');
assert(swept.metrics.length === 3, 'sweep 3 metrics incl settlingTimeS');

const gridHandle = wasm.prepare_sweep_grid(makeSweepReq('smoke-grid'), sweepBaseHash);
const fastOut = new Float64Array(16);
const written = wasm.run_sweep_cell_into(gridHandle, 5, fastOut);
assert(written === 7, 'binary sweep cell length 4 + 3');
assert(fastOut[0] === swept.cellStatus[5], 'binary sweep cell status');
assert(Object.is(fastOut[4], swept.metrics[0].values[5]), 'binary sweep metric 0 match');
assert(Object.is(fastOut[5], swept.metrics[1].values[5]), 'binary sweep metric 1 match');
assert(wasm.dispose_sweep_grid(gridHandle) && !wasm.dispose_sweep_grid(gridHandle), 'dispose sweep grid');
expectCode('E_NOT_READY', () => wasm.run_sweep_cell_into(gridHandle, 0, fastOut), false);
expectCode('E_SWEEP_INVALID', () => wasm.prepare_sweep_grid(makeSweepReq('bad-hash'), '0'.repeat(64)), false);

assert(wasm.cancel_sweep('smoke-precancel') === true, 'precancel sweep');
const cancelled = JSON.parse(wasm.run_sweep(makeSweepReq('smoke-precancel')));
assert(cancelled.status === 'cancelled' && cancelled.completedCount === 0, 'precancelled sweep');

const cmpBytes = wasm.run_preset_comparison(JSON.stringify({
  presets: [
    { id: 'soft', label: 'Soft', input: { setup: { torsionRateF: 1100 } } },
    { id: 'stiff', label: 'Stiff', input: { setup: { torsionRateF: 2000 } } },
  ],
  boundary: { speedKph: 140, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.4, speedHold: true },
  excitation: kerbExcitation,
  stepHz: 500,
  seed: 0,
}));
assert(cmpBytes.length > 32 && Buffer.from(cmpBytes.slice(0, 4)).toString('ascii') === 'FS01', 'FS01 preset comparison');
const cmpDv = new DataView(cmpBytes.buffer, cmpBytes.byteOffset, 32);
assert(cmpDv.getUint32(4, true) === 2 && cmpDv.getUint32(8, true) === 2 && cmpDv.getUint32(12, true) === 84, 'FS01 v2 2 presets x 84');

const canonicalDir = path.join(repoRoot, 'crates/fs01-parity-cli/golden/canonical-v1');
const canonicalCasesBytes = fs.readFileSync(path.join(canonicalDir, 'cases.json'));
const canonicalCases = JSON.parse(canonicalCasesBytes.toString('utf8'));
const canonicalManifest = JSON.parse(fs.readFileSync(path.join(canonicalDir, 'manifest.json'), 'utf8'));
assert(
  sha256Hex(canonicalCasesBytes) === canonicalManifest.casesSha256,
  'canonical cases.json SHA-256 mismatch against manifest.json',
);
const manifestById = new Map(canonicalManifest.episodeCases.map((entry) => [entry.id, entry]));
assert(
  canonicalCases.episodeCases.length === canonicalManifest.episodeCases.length
    && canonicalCases.episodeCases.length >= 8,
  'canonical episodeCases count mismatch',
);

for (const entry of canonicalCases.episodeCases) {
  const expected = manifestById.get(entry.id);
  assert(expected, `missing canonical manifest entry for ${entry.id}`);
  const jobId = wasm.create_episode_job(JSON.stringify(entry.request));
  const chunkSamples = entry.request.chunkSamples || 64;
  let done = false;
  while (!done) {
    const step = JSON.parse(wasm.step_episode_job(jobId, chunkSamples, null, null));
    done = step.done === true;
  }
  const fs02Bytes = wasm.finish_episode_job(jobId);
  const actualSha = sha256Hex(fs02Bytes);
  assert(
    fs02Bytes.length === expected.fs02ByteLength,
    `canonical ${entry.id} FS02 length mismatch: node-wasm=${fs02Bytes.length} native=${expected.fs02ByteLength}`,
  );
  assert(
    actualSha === expected.fs02Sha256,
    `canonical ${entry.id} FS02 SHA-256 mismatch: node-wasm=${actualSha} native=${expected.fs02Sha256}`,
  );
}

const canonicalReplayBytes = wasm.export_episode_replay(JSON.stringify({
  input: canonicalCases.replayCase.input,
  stepHz: canonicalCases.replayCase.stepHz,
  seed: canonicalCases.replayCase.seed,
  format: 'fs01replay',
  compression: 'none',
  appVersion: canonicalManifest.replaySummary.appVersion,
  createdAt: canonicalCases.replayCase.createdAt,
}));
assert(
  canonicalReplayBytes.length === canonicalManifest.replaySummary.replayByteLength,
  `canonical replay byte length mismatch: node-wasm=${canonicalReplayBytes.length} native=${canonicalManifest.replaySummary.replayByteLength}`,
);
assert(
  sha256Hex(canonicalReplayBytes) === canonicalManifest.replaySummary.replaySha256,
  `canonical replay SHA-256 mismatch: node-wasm=${sha256Hex(canonicalReplayBytes)} native=${canonicalManifest.replaySummary.replaySha256}`,
);
const canonicalDecodedFs02 = wasm.decode_replay_to_episode_bundle(canonicalReplayBytes, 99, null);
assert(
  canonicalDecodedFs02.length === canonicalManifest.replaySummary.decodedFs02ByteLength,
  `canonical decoded FS02 length mismatch: node-wasm=${canonicalDecodedFs02.length} native=${canonicalManifest.replaySummary.decodedFs02ByteLength}`,
);
assert(
  sha256Hex(canonicalDecodedFs02) === canonicalManifest.replaySummary.decodedFs02Sha256,
  `canonical decoded FS02 SHA-256 mismatch: node-wasm=${sha256Hex(canonicalDecodedFs02)} native=${canonicalManifest.replaySummary.decodedFs02Sha256}`,
);

console.log(JSON.stringify({
  protocolVersion: wasm.init(),
  feasibleSlices: feasibleReport.slices.length,
  steadyTermination: steadyFs02.meta.tracks[0].terminationKind,
  dynamicSamples: dynFs02.meta.tracks[0].sampleCount,
  importedLabel: importedFs02.meta.tracks[0].label,
  selfTestsPassed: selfTests.passed,
  sweepCells: swept.completedCount,
  cancelledSweep: cancelled.status,
  canonicalCasesVerified: canonicalCases.episodeCases.length,
  canonicalReplayVerified: true,
}));
