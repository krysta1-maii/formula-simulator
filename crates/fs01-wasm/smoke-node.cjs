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
  assert(version === 3, 'FS02 version must be 3');
  assert(frameStride === 174 && telemetryStride === 87, 'FS02 174+87 strides');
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

const extractTrackTelemetryF64 = (bytes, parsed, trackIdx = 0) => {
  const tr = parsed.meta.tracks[trackIdx];
  const start = parsed.payloadOff + tr.telemetryWordOffset * 8;
  const end = start + tr.sampleCount * parsed.telemetryStride * 8;
  const copy = bytes.slice(start, end);
  return new Float64Array(copy.buffer, copy.byteOffset, tr.sampleCount * parsed.telemetryStride);
};

const assertClosedLoopDriverSlotsNonZero = (telF64, sampleCount, label) => {
  assert(telF64.length === sampleCount * 87, `${label}: expected Float64Array(sampleCount * 87)`);
  let maxSteer = 0;
  let maxPedal = 0;
  let maxDrift = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const base = i * 87;
    const steer = telF64[base + 84];
    const pedal = telF64[base + 85];
    const drift = telF64[base + 86];
    assert(
      Number.isFinite(steer) && Number.isFinite(pedal) && Number.isFinite(drift),
      `${label}: non-finite driver telemetry at sample ${i}`,
    );
    maxSteer = Math.max(maxSteer, Math.abs(steer));
    maxPedal = Math.max(maxPedal, Math.abs(pedal));
    maxDrift = Math.max(maxDrift, Math.abs(drift));
  }
  assert(
    maxSteer > 1e-6 && maxPedal > 1e-6 && maxDrift > 1e-6,
    `${label}: expected non-zero slots 84..86, got steer=${maxSteer} pedal=${maxPedal} drift=${maxDrift}`,
  );
};

const unwrapReplayContainer = (bytes) => {
  assert(bytes.length >= 16, 'FS01RPL6 prefix length');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, 16);
  const headerLen = dv.getUint32(8, true);
  const payloadOff = dv.getUint32(12, true);
  const headerJson = Buffer.from(bytes.slice(16, 16 + headerLen)).toString('utf8');
  const bundleBytes = bytes.slice(payloadOff);
  return { headerJson, bundleBytes };
};

const wrapReplayContainer = (headerJson, bundleBytes) => {
  const hdrBuf = Buffer.from(headerJson, 'utf8');
  const payloadOff = Math.ceil((16 + hdrBuf.length) / 8) * 8;
  const out = new Uint8Array(payloadOff + bundleBytes.length);
  out.set(Buffer.from('FS01RPL6', 'ascii'), 0);
  const dv = new DataView(out.buffer, out.byteOffset, 16);
  dv.setUint32(8, hdrBuf.length, true);
  dv.setUint32(12, payloadOff, true);
  out.set(hdrBuf, 16);
  out.set(bundleBytes, payloadOff);
  return out;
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

const plantRanges = [
  { path: 'setup.aeroLevel', min: 0, max: 100 },
  { path: 'setup.torsionRateF', min: 600, max: 3200 },
  { path: 'setup.rodLengthDeltaMmF', min: -12, max: 12 },
];
const plantCornerJson = wasm.evaluate_plant_feasibility(JSON.stringify({
  input: {
    setup: { aeroLevel: 0, brakeBias: 52 },
    boundary: {
      speedKph: 200,
      targetLatG: 1.8,
      slopeDeg: 6,
      bankDeg: -4,
      surfaceGrip: 0.4,
      speedHold: true,
    },
  },
  parameterRanges: plantRanges,
}));
const plantStaticJson = wasm.evaluate_plant_feasibility(JSON.stringify({
  input: {
    setup: { aeroLevel: 0, brakeBias: 52 },
    boundary: {
      speedKph: 0,
      targetLatG: 0,
      slopeDeg: 0,
      bankDeg: 0,
      surfaceGrip: 1.75,
      speedHold: false,
    },
  },
  parameterRanges: plantRanges,
}));
assert(plantCornerJson === plantStaticJson, 'evaluate_plant_feasibility must be boundary-invariant');
const plantCornerReport = JSON.parse(plantCornerJson);
assert(plantCornerReport.feasible === true, 'high-speed low-aero setup must remain plant-feasible');
assert(plantCornerReport.violations.length === 0, 'plant-feasible violations empty');
assert(plantCornerReport.slices.length === 3, '3 plant feasibility slices');
assert(plantCornerReport.slices[0].intervals.length >= 1, 'non-empty plant aeroLevel slice');

const plantBadReport = JSON.parse(wasm.evaluate_plant_feasibility(JSON.stringify({
  input: {
    vehicle: { frontSuspension: { lowerFrontLen: 0.05 } },
  },
  parameterRanges: [
    { path: 'vehicle.frontSuspension.lowerFrontLen', min: 0.05, max: 0.9 },
  ],
})));
assert(plantBadReport.feasible === false, 'malformed lowerFrontLen must be plant-infeasible');
assert(plantBadReport.violations.length >= 1, 'malformed lowerFrontLen plant violations');

const previewCoast = JSON.parse(wasm.evaluate_excitation_preview(JSON.stringify({
  boundary: { speedKph: 200, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.75, speedHold: false },
  excitation: { domain: 'distance_x', span: 500, road: null, grip: null, aero: null, driver: null },
})));
assert(previewCoast.domain === 'distance_x', 'distance_x preview domain');
assert(previewCoast.termination === 'reached_target', '500m coast reaches target');
assert(previewCoast.activeDurationS > 9.0 && previewCoast.endSpeedKph < 200, '500m coast slows down');
assert(Array.isArray(previewCoast.samples) && previewCoast.samples.length >= 2, 'preview samples array');

const previewCruise = JSON.parse(wasm.evaluate_excitation_preview(JSON.stringify({
  input: {
    boundary: { speedKph: 200, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.75, speedHold: true },
    excitation: { domain: 'distance_x', span: 500, road: null, grip: null, aero: null, driver: null },
  },
})));
assert(previewCruise.termination === 'reached_target', '500m cruise reaches target');
assert(Math.abs(previewCruise.activeDurationS - 9.0) < 0.05, '500m cruise at 200kph is ~9.0s');
assert(Math.abs(previewCruise.endSpeedKph - 200) < 0.5, '500m cruise holds 200kph');
expectCode('E_BAD_MESSAGE', () => wasm.evaluate_excitation_preview('not-json'), false);
expectCode('E_BAD_CONFIG', () => wasm.evaluate_excitation_preview(JSON.stringify({ extra: 1 })), false);

const steadyJobId = wasm.create_episode_job(JSON.stringify({
  episodeEpoch: 1,
  tracks: [{ id: 'base', label: 'Base', vehicle: {}, setup: {} }],
  boundary: { speedKph: 160, targetLatG: 0, slopeDeg: 0, bankDeg: 0, surfaceGrip: 1.4, speedHold: true },
  excitation: null,
  stepHz: 500,
  seed: 0,
}));
const steadyFrames = new Float64Array(174);
const steadyTel = new Float64Array(87);
const steadyStep = JSON.parse(wasm.step_episode_job(steadyJobId, 1, steadyFrames, steadyTel));
assert(steadyStep.done === true && steadyStep.solvedSampleCount === 1 && steadyStep.progress === 1, 'steady episode step');
assert(steadyFrames[0] === 1 && steadyFrames[1] === 0, 'steady frame seq=1 t=0');
const steadyFs02 = parseFs02(wasm.finish_episode_job(steadyJobId));
assert(steadyFs02.trackCount === 1 && steadyFs02.flags === 0, 'steady FS02 v3 flags');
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
assert(dynFs02.trackCount === 2 && dynFs02.flags === 1, 'dynamic multi-track FS02 v3');
assert(dynFs02.meta.tracks[0].sampleCount === dynFs02.meta.tracks[1].sampleCount, 'multi-track aligned T=max Tk');
assert(dynFs02.meta.tracks[0].sampleCount > 1, 'dynamic sampleCount > 1');
assert(dynFs02.meta.tracks[0].activeExcitationDurationS > 0, 'activeExcitationDurationS > 0');
assert(typeof dynFs02.meta.appVersion === 'string' && dynFs02.meta.appVersion.length > 0, 'FS02 appVersion');
assert(dynFs02.meta.protocolVersion === 6 && dynFs02.meta.seed === 7, 'FS02 protocolVersion and seed');
assert(dynFs02.meta.frameStride === 174 && dynFs02.meta.telemetryStride === 87, 'FS02 metadata strides');
assert(/^[0-9a-f]{64}$/.test(dynFs02.meta.tracks[0].inputHash), 'FS02 per-track inputHash 0');
assert(/^[0-9a-f]{64}$/.test(dynFs02.meta.tracks[1].inputHash), 'FS02 per-track inputHash 1');
assert(dynFs02.meta.tracks[0].inputHash !== dynFs02.meta.tracks[1].inputHash, 'FS02 per-track distinct inputHashes');
assert(dynFs02.meta.tracks[0].geometrySnapshot.inputSnapshot.setup.torsionRateF === 1100, 'FS02 per-track inputSnapshot 0');
assert(dynFs02.meta.tracks[1].geometrySnapshot.inputSnapshot.setup.torsionRateF === 2000, 'FS02 per-track inputSnapshot 1');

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

const { headerJson: v3ReplayHeaderJson, bundleBytes: v3ReplayBundleBytes } = unwrapReplayContainer(replayBytes);
assert(v3ReplayHeaderJson.includes('"formatMajor":3'), 'FS01RPL6 formatMajor must be 3');
assert(v3ReplayHeaderJson.includes('"formatMinor":0'), 'FS01RPL6 formatMinor must be 0');
assert(v3ReplayHeaderJson.includes('"contract":"fs01.contracts.v0.14"'), 'FS01RPL6 contract must be fs01.contracts.v0.14');

const legacyV2HeaderJson = v3ReplayHeaderJson
  .replace('"formatMajor":3', '"formatMajor":2')
  .replace('"fs01.contracts.v0.14"', '"fs01.contracts.v0.11"');
const legacyV2Fs02Bytes = new Uint8Array(v3ReplayBundleBytes);
const legacyFs02Dv = new DataView(legacyV2Fs02Bytes.buffer, legacyV2Fs02Bytes.byteOffset, 48);
legacyFs02Dv.setUint32(4, 2, true);
legacyFs02Dv.setUint32(16, 84, true);
const legacyV2ReplayBytes = wrapReplayContainer(legacyV2HeaderJson, legacyV2Fs02Bytes);
expectCode(
  'E_PROTOCOL_VERSION',
  () => wasm.decode_replay_to_episode_bundle(legacyV2ReplayBytes, 1, 'legacy-v2.fs01replay'),
  true,
);
const legacyFs02InV3HeaderBytes = wrapReplayContainer(v3ReplayHeaderJson, legacyV2Fs02Bytes);
expectCode(
  'E_PROTOCOL_VERSION',
  () => wasm.decode_replay_to_episode_bundle(legacyFs02InV3HeaderBytes, 1, 'legacy-fs02-v2.fs01replay'),
  true,
);

const closedLoopKerbExcitation = {
  domain: 'distance_x',
  span: 25,
  road: {
    dispatchMode: 'left',
    corners: [
      { keyframes: [{ x: 8, y: 0 }, { x: 11, y: 0 }], segments: [{ kind: 'bump', amplitude: 22 }], clampOutside: false },
      null,
      { keyframes: [{ x: 8, y: 0 }, { x: 11, y: 0 }], segments: [{ kind: 'bump', amplitude: 22 }], clampOutside: false },
      null,
    ],
  },
  grip: null,
  aero: null,
  driver: null,
};
const closedLoopBoundary = {
  speedKph: 200,
  targetLatG: 1.8,
  slopeDeg: 0,
  bankDeg: 0,
  surfaceGrip: 1.75,
  speedHold: true,
};
const defaultDriverParams = {
  previewTimeS: 0.25,
  yawDampingRatio: 0.85,
  actuatorLagS: 0.025,
  maxSteerRateDegS: 800,
  speedTimeConstantS: 0.6,
};
const customDriverParams = {
  previewTimeS: 0.35,
  yawDampingRatio: 1.05,
  actuatorLagS: 0.045,
  maxSteerRateDegS: 650,
  speedTimeConstantS: 0.75,
};

const closedLoopModeTelemetry = [];
for (const [modeIdx, driverSpec] of [
  { mode: 'f1_benchmark', params: defaultDriverParams },
  { mode: 'custom', params: customDriverParams },
].entries()) {
  const clJobId = wasm.create_episode_job(JSON.stringify({
    episodeEpoch: 40 + modeIdx,
    tracks: [{ id: 'main', label: 'Main', vehicle: {}, setup: {} }],
    boundary: closedLoopBoundary,
    excitation: closedLoopKerbExcitation,
    driver: driverSpec,
    stepHz: 500,
    seed: 42,
    chunkSamples: 32,
  }));
  const frameScratch = new Float64Array(32 * 174);
  const telScratch = new Float64Array(32 * 87);
  const streamedChunks = [];
  let clDone = false;
  while (!clDone) {
    const step = JSON.parse(wasm.step_episode_job(clJobId, 32, frameScratch, telScratch));
    if (step.chunkSampleCount > 0) {
      streamedChunks.push(telScratch.slice(0, step.chunkSampleCount * 87));
    }
    clDone = step.done === true;
  }
  const clFs02Raw = wasm.finish_episode_job(clJobId);
  const clFs02 = parseFs02(clFs02Raw);
  const clSampleCount = clFs02.meta.tracks[0].sampleCount;
  const clTelF64 = extractTrackTelemetryF64(clFs02Raw, clFs02, 0);
  const streamedTel = new Float64Array(clSampleCount * 87);
  let writeOff = 0;
  for (const chunk of streamedChunks) {
    streamedTel.set(chunk, writeOff);
    writeOff += chunk.length;
  }
  assert(writeOff === clTelF64.length, `${driverSpec.mode}: streamed telemetry word count mismatch`);
  assert(
    Buffer.from(streamedTel.buffer, streamedTel.byteOffset, streamedTel.byteLength).equals(
      Buffer.from(clTelF64.buffer, clTelF64.byteOffset, clTelF64.byteLength),
    ),
    `${driverSpec.mode}: streamed Float64Array(87) telemetry mismatch vs FS02`,
  );
  assertClosedLoopDriverSlotsNonZero(clTelF64, clSampleCount, `node-wasm:${driverSpec.mode}`);

  const clReplayBytes = wasm.export_episode_replay(JSON.stringify({
    input: {
      vehicle: {},
      setup: {},
      boundary: closedLoopBoundary,
      excitation: closedLoopKerbExcitation,
      driver: driverSpec,
    },
    stepHz: 500,
    seed: 42,
    format: 'fs01replay',
    compression: 'none',
    appVersion: '0.14.0',
    createdAt: '2026-12-14T00:00:00.000Z',
  }));
  const clDecodedRaw = wasm.decode_replay_to_episode_bundle(
    clReplayBytes,
    140 + modeIdx,
    `closed-loop-${driverSpec.mode}.fs01replay`,
  );
  const clDecoded = parseFs02(clDecodedRaw);
  const clDecodedTel = extractTrackTelemetryF64(clDecodedRaw, clDecoded, 0);
  assert(
    Buffer.from(clDecodedTel.buffer, clDecodedTel.byteOffset, clDecodedTel.byteLength).equals(
      Buffer.from(clTelF64.buffer, clTelF64.byteOffset, clTelF64.byteLength),
    ),
    `${driverSpec.mode}: FS01RPL6 roundtrip telemetry mismatch`,
  );
  closedLoopModeTelemetry.push(Buffer.from(clTelF64.buffer, clTelF64.byteOffset, clTelF64.byteLength));
}
assert(
  !closedLoopModeTelemetry[0].equals(closedLoopModeTelemetry[1]),
  'f1_benchmark and custom closed-loop trajectories must differ',
);

const hashOpenClean = wasm.compute_input_hash(JSON.stringify({
  driver: { mode: 'open_loop_hold', params: defaultDriverParams },
}), 500, 0);
const hashOpenDirty = wasm.compute_input_hash(JSON.stringify({
  driver: { mode: 'open_loop_hold', params: customDriverParams },
}), 500, 0);
const hashF1Clean = wasm.compute_input_hash(JSON.stringify({
  driver: { mode: 'f1_benchmark', params: defaultDriverParams },
}), 500, 0);
const hashF1Dirty = wasm.compute_input_hash(JSON.stringify({
  driver: { mode: 'f1_benchmark', params: customDriverParams },
}), 500, 0);
const hashCustomDefault = wasm.compute_input_hash(JSON.stringify({
  driver: { mode: 'custom', params: defaultDriverParams },
}), 500, 0);
const hashCustomMod = wasm.compute_input_hash(JSON.stringify({
  driver: { mode: 'custom', params: customDriverParams },
}), 500, 0);
assert(hashOpenClean === hashOpenDirty, 'open_loop_hold dirty params must normalize to canonical hash');
assert(hashF1Clean === hashF1Dirty, 'f1_benchmark dirty params must normalize to canonical hash');
assert(hashOpenClean !== hashF1Clean, 'open_loop_hold and f1_benchmark hashes must differ');
assert(hashF1Clean !== hashCustomDefault, 'f1_benchmark and custom hashes must differ');
assert(hashCustomDefault !== hashCustomMod, 'custom driver params must discriminate inputHash');

const selfTests = JSON.parse(wasm.run_self_tests('{}', 500, 0));
assert(selfTests.total === 31 && selfTests.passed === 31 && selfTests.allPass === true, '31/31 self-tests');
assert(/^[0-9a-f]{64}$/.test(selfTests.inputHash), 'self-tests inputHash');
assert(typeof wasm.run_preset_comparison === 'undefined', 'retired run_preset_comparison export must be absent');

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
    && canonicalCases.episodeCases.length >= 14,
  'canonical episodeCases count mismatch (expected >= 14)',
);
assert(
  manifestById.has('c13_f1_benchmark_corner_kerb_rescue')
    && manifestById.has('c14_custom_driver_dual_setup_corner'),
  'canonical manifest must include c13_f1_benchmark_corner_kerb_rescue and c14_custom_driver_dual_setup_corner',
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
  const parsedCanonical = parseFs02(fs02Bytes);
  if (entry.request.driver && entry.request.driver.mode !== 'open_loop_hold') {
    for (let t = 0; t < parsedCanonical.trackCount; t += 1) {
      const tel = extractTrackTelemetryF64(fs02Bytes, parsedCanonical, t);
      assertClosedLoopDriverSlotsNonZero(
        tel,
        parsedCanonical.meta.tracks[t].sampleCount,
        `canonical:${entry.id}:${parsedCanonical.meta.tracks[t].id}`,
      );
    }
  }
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
const canonicalDecodedParsed = parseFs02(canonicalDecodedFs02);
const canonicalDecodedTel = extractTrackTelemetryF64(canonicalDecodedFs02, canonicalDecodedParsed, 0);
assertClosedLoopDriverSlotsNonZero(
  canonicalDecodedTel,
  canonicalDecodedParsed.meta.tracks[0].sampleCount,
  'canonical:replayCase',
);

console.log(JSON.stringify({
  protocolVersion: wasm.init(),
  feasibleSlices: feasibleReport.slices.length,
  previewCoastDurationS: previewCoast.activeDurationS,
  steadyTermination: steadyFs02.meta.tracks[0].terminationKind,
  dynamicSamples: dynFs02.meta.tracks[0].sampleCount,
  importedLabel: importedFs02.meta.tracks[0].label,
  selfTestsPassed: selfTests.passed,
  canonicalCasesVerified: canonicalCases.episodeCases.length,
  canonicalReplayVerified: true,
}));
