import {
  FRAME_PAIR_WORD_COUNT,
  PROTOCOL_VERSION,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  compressDeterministicGzip,
  createEmptyExcitationFunctions,
  decodeEpisodeBundle,
  decodeReplayContainerBytes,
  readReplayHeaderMeta,
  validateFeasibilityReport,
  validateSelfTestReport,
  type EpisodeSolveRequest,
  type PhysicsInputV1,
  type ReplayExportResult,
} from '@fs01/protocol';
import { validateReplayExportResult } from '../../../../packages/protocol/src/validation';
import { makePhysicsInput } from '../../../../packages/protocol/test/fixtures';
import {
  getProductionBindings,
  type WasmBindings,
} from '../../src/runtime/wasm/adapter';

type Check = { name: string; ok: boolean; ms: number; detail?: unknown; error?: unknown };

const REQUIRED_WASM_EXPORTS = [
  'init',
  'evaluate_feasibility_and_slices',
  'evaluate_plant_feasibility',
  'evaluate_excitation_preview',
  'compute_input_hash',
  'create_episode_job',
  'step_episode_job',
  'finish_episode_job',
  'cancel_episode_job',
  'export_episode_replay',
  'decode_replay_to_episode_bundle',
  'run_self_tests',
] as const;

const FORBIDDEN_SWEEP_EXPORTS = [
  'run_preset_comparison',
  'run_sweep',
  'sweep_template',
  'prepare_sweep_grid',
  'run_sweep_cell_into',
  'dispose_sweep_grid',
  'cancel_sweep',
] as const;

const windowErrors: unknown[] = [];
const workerStats = { created: 0, terminated: 0, active: 0, errors: [] as unknown[] };

const NativeWorker = window.Worker;
window.Worker = class ObservedWorker extends NativeWorker {
  private counted = true;
  private readonly recordError = (event: ErrorEvent): void => {
    workerStats.errors.push({ message: event.message, filename: event.filename, lineno: event.lineno });
  };

  constructor(scriptURL: string | URL, options?: WorkerOptions) {
    if (options !== undefined) {
      super(scriptURL, options);
    } else {
      super(scriptURL);
    }
    workerStats.created += 1;
    workerStats.active += 1;
    this.addEventListener('error', this.recordError);
  }

  override terminate(): void {
    this.removeEventListener('error', this.recordError);
    if (this.counted) {
      this.counted = false;
      workerStats.terminated += 1;
      workerStats.active -= 1;
    }
    super.terminate();
  }
};

window.addEventListener('error', (event) => {
  windowErrors.push({ message: event.message, filename: event.filename, lineno: event.lineno });
});
window.addEventListener('unhandledrejection', (event) => {
  windowErrors.push({ unhandledRejection: errorInfo(event.reason) });
});

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function errorInfo(error: unknown): unknown {
  if (typeof error === 'object' && error !== null) {
    const value = error as { name?: unknown; message?: unknown; code?: unknown; details?: unknown; stack?: unknown };
    return {
      name: typeof value.name === 'string' ? value.name : undefined,
      message: typeof value.message === 'string' ? value.message : String(error),
      code: typeof value.code === 'string' ? value.code : undefined,
      details: value.details ?? undefined,
      stack: typeof value.stack === 'string' ? value.stack.split('\n').slice(0, 5).join('\n') : undefined,
    };
  }
  return { message: String(error) };
}

function extractErrorCodeAndFatal(caught: unknown): { code: string; fatal: boolean } {
  if (caught instanceof ProtocolException) {
    return { code: caught.code, fatal: caught.fatal };
  }
  if (typeof caught === 'object' && caught !== null) {
    const value = caught as { code?: unknown; fatal?: unknown };
    return {
      code: typeof value.code === 'string' ? value.code : '',
      fatal: typeof value.fatal === 'boolean' ? value.fatal : true,
    };
  }
  return { code: '', fatal: true };
}

function expectNonFatalCode(expectedCode: string, label: string, operation: () => void): void {
  let caught: unknown = null;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  assert(caught !== null, `${label} must throw ${expectedCode}`);
  const { code, fatal } = extractErrorCodeAndFatal(caught);
  assert(
    code === expectedCode,
    `${label} expected ${expectedCode}, got ${JSON.stringify(errorInfo(caught))}`,
  );
  assert(
    fatal === false,
    `${label} must be non-fatal (no WASM Trap), got ${JSON.stringify(errorInfo(caught))}`,
  );
}

function snapshotWorkers(): { created: number; terminated: number; active: number; errors: unknown[] } {
  return {
    created: workerStats.created,
    terminated: workerStats.terminated,
    active: workerStats.active,
    errors: [...workerStats.errors],
  };
}

function makeShortDynamicInput(): PhysicsInputV1 {
  const input = makePhysicsInput();
  input.boundary.speedKph = 160;
  input.boundary.speedHold = true;
  const exc = createEmptyExcitationFunctions('time_t', 0.5);
  const bump = {
    keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 20 }],
    clampOutside: false,
  };
  exc.road = { dispatchMode: 'left', corners: [bump, null, bump, null] };
  input.excitation = exc;
  return input;
}

function makeLongDynamicInput(): PhysicsInputV1 {
  const input = makePhysicsInput();
  input.boundary.speedKph = 160;
  input.boundary.speedHold = true;
  const exc = createEmptyExcitationFunctions('time_t', 4.0);
  const chirp = {
    keyframes: [{ x: 0.05, y: 0 }, { x: 3.95, y: 0 }],
    segments: [{ kind: 'chirp' as const, amplitude: 14, freqStart: 1.5, freqEnd: 4.5 }],
    clampOutside: false,
  };
  exc.road = { dispatchMode: 'left', corners: [chirp, null, chirp, null] };
  input.excitation = exc;
  return input;
}

function solveDirectEpisode(
  wasm: WasmBindings,
  request: EpisodeSolveRequest,
  onChunk?: (
    step: {
      solvedSampleCount: number;
      totalSampleCount: number;
      chunkSampleCount: number;
      done: boolean;
    },
    telemetryBuf: Float64Array | null,
  ) => void,
): ArrayBuffer {
  const chunkSamples = request.chunkSamples ?? 64;
  const jobId = wasm.create_episode_job(JSON.stringify(request));
  let consumed = false;
  try {
    const framesBuf = onChunk ? new Float64Array(chunkSamples * FRAME_PAIR_WORD_COUNT) : null;
    const telBuf = onChunk ? new Float64Array(chunkSamples * TELEMETRY_SAMPLE_V6_WORD_COUNT) : null;
    let done = false;
    while (!done) {
      const step = JSON.parse(wasm.step_episode_job(jobId, chunkSamples, framesBuf, telBuf)) as {
        solvedSampleCount: number;
        totalSampleCount: number;
        chunkSampleCount: number;
        done: boolean;
      };
      if (onChunk) {
        onChunk(step, telBuf);
      }
      done = step.done === true;
    }
    consumed = true;
    const fs02 = wasm.finish_episode_job(jobId);
    return fs02.slice().buffer;
  } finally {
    if (!consumed) {
      try {
        wasm.cancel_episode_job(jobId);
      } catch {
      }
    }
  }
}

function assertClosedLoopSlotsNonZero(
  telemetryF64: Float64Array,
  sampleCount: number,
  label: string,
): void {
  assert(
    telemetryF64.length === sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT,
    `${label}: expected Float64Array(${sampleCount} * 87), got ${telemetryF64.length}`,
  );
  let maxSteer = 0;
  let maxPedal = 0;
  let maxDrift = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    const steer = telemetryF64[base + 84]!;
    const pedal = telemetryF64[base + 85]!;
    const drift = telemetryF64[base + 86]!;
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
}

function unwrapFs01Rpl6(bytes: Uint8Array): { headerJson: string; bundleBytes: Uint8Array } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, 16);
  const headerLen = dv.getUint32(8, true);
  const payloadOff = dv.getUint32(12, true);
  const headerJson = new TextDecoder().decode(bytes.subarray(16, 16 + headerLen));
  return { headerJson, bundleBytes: bytes.slice(payloadOff) };
}

function rebuildFs01Rpl6(headerJson: string, bundleBytes: Uint8Array): Uint8Array {
  const hdrBytes = new TextEncoder().encode(headerJson);
  const payloadOff = Math.ceil((16 + hdrBytes.byteLength) / 8) * 8;
  const out = new Uint8Array(payloadOff + bundleBytes.byteLength);
  out.set(new TextEncoder().encode('FS01RPL6'), 0);
  const dv = new DataView(out.buffer, out.byteOffset, 16);
  dv.setUint32(8, hdrBytes.byteLength, true);
  dv.setUint32(12, payloadOff, true);
  out.set(hdrBytes, 16);
  out.set(bundleBytes, payloadOff);
  return out;
}

function expectProtocolVersion(
  wasm: WasmBindings,
  episodeEpoch: number,
  rawBytes: Uint8Array,
  fileName: string,
): void {
  let caught: unknown = null;
  try {
    wasm.decode_replay_to_episode_bundle(rawBytes, episodeEpoch, fileName);
  } catch (error) {
    caught = error;
  }
  assert(caught !== null, `${fileName} must reject with E_PROTOCOL_VERSION`);
  const { code, fatal } = extractErrorCodeAndFatal(caught);
  assert(
    code === 'E_PROTOCOL_VERSION',
    `${fileName} expected E_PROTOCOL_VERSION, got ${JSON.stringify(errorInfo(caught))}`,
  );
  assert(
    fatal === true,
    `${fileName} E_PROTOCOL_VERSION must carry fatal=true, got ${JSON.stringify(errorInfo(caught))}`,
  );
}

async function expectReplayIncompatible(
  wasm: WasmBindings,
  episodeEpoch: number,
  data: ArrayBuffer,
  fileName: string,
): Promise<string> {
  let caught: unknown = null;
  try {
    const rawBytes = await decodeReplayContainerBytes(data);
    wasm.decode_replay_to_episode_bundle(rawBytes, episodeEpoch, fileName);
  } catch (error) {
    caught = error;
  }
  assert(caught !== null, `${fileName} must reject with E_REPLAY_INCOMPATIBLE`);
  const { code, fatal } = extractErrorCodeAndFatal(caught);
  assert(
    code === 'E_REPLAY_INCOMPATIBLE',
    `${fileName} expected E_REPLAY_INCOMPATIBLE, got ${JSON.stringify(errorInfo(caught))}`,
  );
  assert(
    fatal === false,
    `${fileName} must be non-fatal (no WASM Trap), got ${JSON.stringify(errorInfo(caught))}`,
  );
  return code;
}

async function runSuite(): Promise<unknown> {
  const checks: Check[] = [];
  const section = async (name: string, body: () => Promise<unknown>): Promise<unknown> => {
    const started = performance.now();
    try {
      const detail = await body();
      checks.push({ name, ok: true, ms: performance.now() - started, detail });
      return detail;
    } catch (error) {
      checks.push({ name, ok: false, ms: performance.now() - started, error: errorInfo(error) });
      return null;
    }
  };

  await section('direct-wasm-exports-and-input-hash', async () => {
    const wasm = await getProductionBindings();
    assert(wasm.memory instanceof WebAssembly.Memory, 'WASM bindings must expose WebAssembly.Memory');
    assert(wasm.init() === PROTOCOL_VERSION, `WASM init() must return protocolVersion ${PROTOCOL_VERSION}`);

    const record = wasm as unknown as Record<string, unknown>;
    for (const exportName of REQUIRED_WASM_EXPORTS) {
      assert(typeof record[exportName] === 'function', `missing required WASM export: ${exportName}`);
    }
    for (const forbiddenName of FORBIDDEN_SWEEP_EXPORTS) {
      assert(record[forbiddenName] === undefined, `retired sweep WASM export must be absent: ${forbiddenName}`);
    }

    const input = makePhysicsInput();
    const inputHash = wasm.compute_input_hash(JSON.stringify(input), 500, 17);
    assert(/^[0-9a-f]{64}$/.test(inputHash), `expected 64-hex inputHash, got ${inputHash}`);
    expectNonFatalCode('E_BAD_CONFIG', 'negative seed', () => {
      wasm.compute_input_hash(JSON.stringify(input), 500, -1);
    });

    return {
      requiredExports: REQUIRED_WASM_EXPORTS.length,
      forbiddenAbsent: FORBIDDEN_SWEEP_EXPORTS.length,
      inputHash,
    };
  });

  await section('direct-wasm-feasibility-episode-replay-selftest', async () => {
    const wasm = await getProductionBindings();
    const input = makeShortDynamicInput();

    const feas = validateFeasibilityReport(JSON.parse(wasm.evaluate_feasibility_and_slices(JSON.stringify({
      input,
      parameterRanges: [
        { path: 'setup.torsionRateF', min: 600, max: 3200 },
        { path: 'boundary.speedKph', min: 0, max: 320 },
      ],
    }))));
    assert(feas.feasible === true, 'baseline input must be feasible');
    assert(feas.slices.length === 2, 'expected 2 feasibility slices');

    const infeasibleInput = makePhysicsInput();
    infeasibleInput.vehicle.frontSuspension.lowerFrontLen = 0.05;
    const infeas = validateFeasibilityReport(JSON.parse(wasm.evaluate_feasibility_and_slices(JSON.stringify({
      input: infeasibleInput,
      parameterRanges: [{ path: 'vehicle.frontSuspension.lowerFrontLen', min: 0.05, max: 0.9 }],
    }))));
    assert(infeas.feasible === false && infeas.violations.length >= 1, 'malformed geometry must be infeasible');

    let steadyChunks = 0;
    const steadyBuffer = solveDirectEpisode(
      wasm,
      {
        episodeEpoch: 1,
        tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: null,
        stepHz: 500,
        seed: 17,
        chunkSamples: 1,
      },
      () => {
        steadyChunks += 1;
      },
    );
    const steadyBundle = decodeEpisodeBundle(steadyBuffer);
    assert(steadyBundle.version === 3, 'steady FS02 version must be 3');
    assert(steadyBundle.telemetryStride === TELEMETRY_SAMPLE_V6_WORD_COUNT, 'steady telemetryStride must be 87');
    assert(steadyBundle.tracks[0]!.sampleCount === 1, 'steady episode must have 1 sample');
    assert(steadyBundle.tracks[0]!.terminationKind === 'steady_point', 'steady terminationKind mismatch');
    assert(steadyChunks === 1, 'steady episode must finish in 1 step');

    let dynamicChunks = 0;
    const dynamicBuffer = solveDirectEpisode(
      wasm,
      {
        episodeEpoch: 2,
        tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: input.excitation,
        stepHz: 500,
        seed: 17,
        chunkSamples: 32,
      },
      () => {
        dynamicChunks += 1;
      },
    );
    const dynamicBundle = decodeEpisodeBundle(dynamicBuffer);
    assert(dynamicBundle.version === 3, 'dynamic FS02 version must be 3');
    assert(dynamicBundle.telemetryStride === TELEMETRY_SAMPLE_V6_WORD_COUNT, 'dynamic telemetryStride must be 87');
    assert(dynamicBundle.tracks[0]!.sampleCount > 40, 'dynamic episode must have > 40 samples');
    assert(dynamicChunks >= 2, 'dynamic episode must emit multiple chunks');

    const rawReplayBytes = wasm.export_episode_replay(JSON.stringify({
      input,
      stepHz: 500,
      seed: 17,
      format: 'fs01replay',
      compression: 'none',
      appVersion: null,
      createdAt: '2026-12-10T00:00:00.000Z',
    }));
    const replayHeader = readReplayHeaderMeta(rawReplayBytes);
    const gzipReplayBuffer = await compressDeterministicGzip(rawReplayBytes);
    const exported: ReplayExportResult = {
      format: 'fs01replay',
      compression: 'gzip',
      mimeType: 'application/octet-stream',
      suggestedFileName: 'browser.fs01replay',
      byteLength: gzipReplayBuffer.byteLength,
      sampleCount: replayHeader.sampleCount,
      inputHash: replayHeader.inputHash,
      data: gzipReplayBuffer,
    };
    validateReplayExportResult(exported);

    const gunzippedBytes = await decodeReplayContainerBytes(exported.data.slice(0));
    const decodedGzipFs02 = wasm.decode_replay_to_episode_bundle(gunzippedBytes, 3, 'browser.fs01replay');
    const decodedBundle = decodeEpisodeBundle(decodedGzipFs02.slice().buffer);
    assert(decodedBundle.tracks[0]!.sampleCount === exported.sampleCount, 'decoded sampleCount mismatch');
    assert(decodedBundle.tracks[0]!.label === 'browser.fs01replay', 'decoded label mismatch');

    const decodedRawFs02 = wasm.decode_replay_to_episode_bundle(rawReplayBytes, 4, 'raw.fs01replay');
    const decodedRawBundle = decodeEpisodeBundle(decodedRawFs02.slice().buffer);
    assert(decodedRawBundle.tracks[0]!.sampleCount === exported.sampleCount, 'raw decoded sampleCount mismatch');

    const selfTestReport = validateSelfTestReport(JSON.parse(wasm.run_self_tests(JSON.stringify(input), 500, 17)));
    assert(selfTestReport.total === 31 && selfTestReport.passed === 31 && selfTestReport.allPass === true, 'all 31 self-tests must pass');

    return {
      steadySamples: steadyBundle.tracks[0]!.sampleCount,
      episodeSamples: dynamicBundle.tracks[0]!.sampleCount,
      dynamicChunks,
      terminationKind: dynamicBundle.tracks[0]!.terminationKind,
      settlingTimeS: dynamicBundle.tracks[0]!.settlingTimeS,
      replayBytes: rawReplayBytes.byteLength,
      gzipReplayBytes: exported.byteLength,
      selfTestsPassed: selfTestReport.passed,
    };
  });

  await section('direct-wasm-episode-cancel-and-recovery', async () => {
    const wasm = await getProductionBindings();
    const longInput = makeLongDynamicInput();
    const shortInput = makeShortDynamicInput();

    const jobId = wasm.create_episode_job(JSON.stringify({
      episodeEpoch: 10,
      tracks: [{ id: 'base', label: 'Base', vehicle: longInput.vehicle, setup: longInput.setup }],
      boundary: longInput.boundary,
      excitation: longInput.excitation,
      stepHz: 500,
      seed: 17,
      chunkSamples: 16,
    }));
    expectNonFatalCode('E_BAD_MESSAGE', 'undersized frames buffer', () => {
      wasm.step_episode_job(jobId, 16, new Float64Array(10), null);
    });
    expectNonFatalCode('E_BAD_MESSAGE', 'undersized telemetry buffer', () => {
      wasm.step_episode_job(jobId, 16, null, new Float64Array(10));
    });
    const firstStep = JSON.parse(wasm.step_episode_job(jobId, 16, null, null)) as {
      chunkSampleCount: number;
      done: boolean;
    };
    assert(firstStep.chunkSampleCount > 0 && firstStep.done === false, 'long episode first chunk must be partial');
    assert(wasm.cancel_episode_job(jobId) === true, 'first cancel_episode_job must return true');
    assert(wasm.cancel_episode_job(jobId) === false, 'second cancel_episode_job must return false');
    expectNonFatalCode('E_NOT_READY', 'finish cancelled episode job', () => {
      wasm.finish_episode_job(jobId);
    });

    const recoveredBuffer = solveDirectEpisode(wasm, {
      episodeEpoch: 11,
      tracks: [{ id: 'base', label: 'Base', vehicle: shortInput.vehicle, setup: shortInput.setup }],
      boundary: shortInput.boundary,
      excitation: shortInput.excitation,
      stepHz: 500,
      seed: 17,
      chunkSamples: 32,
    });
    const recoveredBundle = decodeEpisodeBundle(recoveredBuffer);
    assert(recoveredBundle.version === 3 && recoveredBundle.tracks[0]!.sampleCount > 40, 'post-cancel FS02 invalid');

    const feasAfter = validateFeasibilityReport(JSON.parse(wasm.evaluate_feasibility_and_slices(JSON.stringify({
      input: shortInput,
      parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
    }))));
    assert(feasAfter.feasible === true, 'direct WASM must remain healthy after cancellations');

    return {
      midCancelled: true,
      midChunks: 1,
      recoveredSamples: recoveredBundle.tracks[0]!.sampleCount,
    };
  });

  await section('direct-wasm-excitation-preview-500m-parity', async () => {
    const wasm = await getProductionBindings();
    const input = makePhysicsInput();
    input.boundary.speedKph = 200;
    input.boundary.speedHold = false;
    const exc = createEmptyExcitationFunctions('distance_x', 500);
    const gentleBump = {
      keyframes: [
        { x: 0, y: 0 },
        { x: 20, y: 0 },
        { x: 30, y: 0 },
        { x: 500, y: 0 },
      ],
      segments: [
        { kind: 'linear' as const },
        { kind: 'bump' as const, amplitude: 10 },
        { kind: 'linear' as const },
      ],
      clampOutside: true,
    };
    exc.road = { dispatchMode: 'all', corners: [gentleBump, gentleBump, gentleBump, gentleBump] };
    input.excitation = exc;

    const preview = JSON.parse(wasm.evaluate_excitation_preview(JSON.stringify(input))) as {
      domain: string;
      span: number;
      activeDurationS: number;
      endSpeedKph: number;
      reachedDistanceM: number;
      termination: string;
      samples: Array<{ t: number; x: number; speedKph: number }>;
    };
    assert(preview.domain === 'distance_x', 'preview domain must be distance_x');
    assert(preview.span === 500, 'preview span must be 500');
    assert(preview.samples.length >= 2, 'preview must emit samples');
    assert(preview.activeDurationS > 5 && preview.activeDurationS < 20, `unexpected preview duration: ${preview.activeDurationS}`);

    const solvedBuffer = solveDirectEpisode(wasm, {
      episodeEpoch: 40,
      tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: input.excitation,
      ...(input.driver ? { driver: input.driver } : {}),
      stepHz: 500,
      seed: 17,
      chunkSamples: 64,
    });
    const solvedBundle = decodeEpisodeBundle(solvedBuffer);
    assert(solvedBundle.telemetryStride === TELEMETRY_SAMPLE_V6_WORD_COUNT, '500m bundle telemetryStride must be 87');
    const solvedTrack = solvedBundle.tracks[0]!;
    const durationDiffS = Math.abs(preview.activeDurationS - solvedTrack.activeExcitationDurationS);
    assert(
      durationDiffS < 0.05,
      `500m distance-domain preview duration mismatch: preview=${preview.activeDurationS.toFixed(4)}s, solved=${solvedTrack.activeExcitationDurationS.toFixed(4)}s, diff=${durationDiffS.toFixed(4)}s`,
    );
    return {
      previewActiveDurationS: preview.activeDurationS,
      solvedActiveDurationS: solvedTrack.activeExcitationDurationS,
      durationDiffS,
      previewEndSpeedKph: preview.endSpeedKph,
      termination: preview.termination,
    };
  });

  await section('direct-wasm-closed-loop-driver-parity', async () => {
    const wasm = await getProductionBindings();
    const baseInput = makePhysicsInput();
    baseInput.boundary.speedKph = 200;
    baseInput.boundary.targetLatG = 1.8;
    baseInput.boundary.speedHold = true;
    const kerbExc = createEmptyExcitationFunctions('distance_x', 25);
    const kerbBump = {
      keyframes: [{ x: 8, y: 0 }, { x: 11, y: 0 }],
      segments: [{ kind: 'bump' as const, amplitude: 22 }],
      clampOutside: false,
    };
    kerbExc.road = { dispatchMode: 'left', corners: [kerbBump, null, kerbBump, null] };
    baseInput.excitation = kerbExc;

    const defaultParams = {
      previewTimeS: 0.25,
      yawDampingRatio: 0.85,
      actuatorLagS: 0.025,
      maxSteerRateDegS: 800,
      speedTimeConstantS: 0.6,
    };
    const customParams = {
      previewTimeS: 0.35,
      yawDampingRatio: 1.05,
      actuatorLagS: 0.045,
      maxSteerRateDegS: 650,
      speedTimeConstantS: 0.75,
    };

    const modeTels: Float64Array[] = [];
    for (const [idx, driverSpec] of [
      { mode: 'f1_benchmark' as const, params: defaultParams },
      { mode: 'custom' as const, params: customParams },
    ].entries()) {
      const streamedChunks: Float64Array[] = [];
      const buf = solveDirectEpisode(
        wasm,
        {
          episodeEpoch: 60 + idx,
          tracks: [{ id: 'base', label: 'Base', vehicle: baseInput.vehicle, setup: baseInput.setup }],
          boundary: baseInput.boundary,
          excitation: baseInput.excitation,
          driver: driverSpec,
          stepHz: 500,
          seed: 42,
          chunkSamples: 32,
        },
        (step, telBuf) => {
          if (step.chunkSampleCount > 0 && telBuf) {
            streamedChunks.push(telBuf.slice(0, step.chunkSampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT));
          }
        },
      );
      const bundle = decodeEpisodeBundle(buf);
      assert(bundle.version === 3, `${driverSpec.mode}: expected FS02 v3`);
      assert(bundle.telemetryStride === TELEMETRY_SAMPLE_V6_WORD_COUNT, `${driverSpec.mode}: stride 87`);
      const tr = bundle.tracks[0]!;
      const streamed = new Float64Array(tr.sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
      let off = 0;
      for (const ch of streamedChunks) {
        streamed.set(ch, off);
        off += ch.length;
      }
      assert(off === tr.telemetryF64.length, `${driverSpec.mode}: streamed length mismatch`);
      for (let i = 0; i < tr.telemetryF64.length; i += 1) {
        assert(Object.is(streamed[i], tr.telemetryF64[i]), `${driverSpec.mode}: streamed mismatch at ${i}`);
      }
      assertClosedLoopSlotsNonZero(tr.telemetryF64, tr.sampleCount, `chrome-wasm:${driverSpec.mode}`);

      const replayBytes = wasm.export_episode_replay(JSON.stringify({
        input: {
          ...baseInput,
          driver: driverSpec,
        },
        stepHz: 500,
        seed: 42,
        format: 'fs01replay',
        compression: 'none',
        appVersion: null,
        createdAt: '2026-12-14T00:00:00.000Z',
      }));
      const decodedRaw = wasm.decode_replay_to_episode_bundle(
        replayBytes,
        160 + idx,
        `browser-${driverSpec.mode}.fs01replay`,
      );
      const decodedBundle = decodeEpisodeBundle(decodedRaw.slice().buffer);
      assert(decodedBundle.version === 3, `${driverSpec.mode}: decoded FS02 v3`);
      const decodedTel = decodedBundle.tracks[0]!.telemetryF64;
      assert(decodedTel.length === tr.telemetryF64.length, `${driverSpec.mode}: roundtrip length mismatch`);
      for (let i = 0; i < decodedTel.length; i += 1) {
        assert(Object.is(decodedTel[i], tr.telemetryF64[i]), `${driverSpec.mode}: roundtrip mismatch at ${i}`);
      }
      modeTels.push(tr.telemetryF64);
    }
    let differs = modeTels[0]!.length !== modeTels[1]!.length;
    if (!differs) {
      for (let i = 0; i < modeTels[0]!.length; i += 1) {
        if (!Object.is(modeTels[0]![i], modeTels[1]![i])) {
          differs = true;
          break;
        }
      }
    }
    assert(differs, 'f1_benchmark and custom closed-loop telemetry must differ');

    const hOpenClean = wasm.compute_input_hash(JSON.stringify({
      ...baseInput,
      driver: { mode: 'open_loop_hold', params: defaultParams },
    }), 500, 42);
    const hOpenDirty = wasm.compute_input_hash(JSON.stringify({
      ...baseInput,
      driver: { mode: 'open_loop_hold', params: customParams },
    }), 500, 42);
    const hF1Clean = wasm.compute_input_hash(JSON.stringify({
      ...baseInput,
      driver: { mode: 'f1_benchmark', params: defaultParams },
    }), 500, 42);
    const hF1Dirty = wasm.compute_input_hash(JSON.stringify({
      ...baseInput,
      driver: { mode: 'f1_benchmark', params: customParams },
    }), 500, 42);
    const hCustomDefault = wasm.compute_input_hash(JSON.stringify({
      ...baseInput,
      driver: { mode: 'custom', params: defaultParams },
    }), 500, 42);
    const hCustomMod = wasm.compute_input_hash(JSON.stringify({
      ...baseInput,
      driver: { mode: 'custom', params: customParams },
    }), 500, 42);
    assert(hOpenClean === hOpenDirty, 'open_loop_hold dirty params must normalize to canonical hash');
    assert(hF1Clean === hF1Dirty, 'f1_benchmark dirty params must normalize to canonical hash');
    assert(hOpenClean !== hF1Clean && hF1Clean !== hCustomDefault && hCustomDefault !== hCustomMod, 'driver modes and custom params must discriminate hash');

    return {
      f1Samples: modeTels[0]!.length / TELEMETRY_SAMPLE_V6_WORD_COUNT,
      customSamples: modeTels[1]!.length / TELEMETRY_SAMPLE_V6_WORD_COUNT,
      hashNormalizationVerified: true,
    };
  });

  await section('direct-wasm-replay-malformed-fs01rpl6-negative-cases', async () => {
    const wasm = await getProductionBindings();
    const input = makeShortDynamicInput();
    const rawReplay = wasm.export_episode_replay(JSON.stringify({
      input,
      stepHz: 500,
      seed: 17,
      format: 'fs01replay',
      compression: 'none',
      appVersion: null,
      createdAt: '2026-12-10T00:00:00.000Z',
    }));
    const validBytes = rawReplay.slice();
    assert(validBytes.byteLength > 64, 'exported raw FS01RPL6 must be > 64 bytes');
    const headerView = new DataView(validBytes.buffer);
    const payloadOff = headerView.getUint32(12, true);
    assert(payloadOff >= 16 && payloadOff + 48 < validBytes.byteLength, 'valid FS01RPL6 payloadOff out of range');
    const expectedSamples = readReplayHeaderMeta(validBytes).sampleCount;

    let rejectedCases = 0;

    const badMagicV5 = validBytes.slice();
    badMagicV5[7] = 0x35;
    await expectReplayIncompatible(wasm, 20, badMagicV5.buffer, 'legacy-rpl5-magic.fs01replay');
    rejectedCases += 1;

    const randomGarbage = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03]);
    await expectReplayIncompatible(wasm, 21, randomGarbage.buffer, 'bad-magic.fs01replay');
    rejectedCases += 1;

    await expectReplayIncompatible(wasm, 22, validBytes.slice(0, 12).buffer, 'truncated-prefix.fs01replay');
    rejectedCases += 1;

    await expectReplayIncompatible(
      wasm,
      23,
      validBytes.slice(0, payloadOff + 24).buffer,
      'truncated-fs02-header.fs01replay',
    );
    rejectedCases += 1;

    const craftedMetaLens = [0xffff_ffc9, 0xffff_ffd0, 0xffff_ffff];
    for (let i = 0; i < craftedMetaLens.length; i += 1) {
      const crafted = validBytes.slice();
      new DataView(crafted.buffer).setUint32(payloadOff + 32, craftedMetaLens[i]!, true);
      await expectReplayIncompatible(
        wasm,
        24 + i,
        crafted.buffer,
        `crafted-meta-len-${i}.fs01replay`,
      );
      rejectedCases += 1;
    }

    const bundlePayloadOff = headerView.getUint32(payloadOff + 36, true);
    const nanPayload = validBytes.slice();
    new DataView(nanPayload.buffer).setFloat64(payloadOff + bundlePayloadOff, Number.NaN, true);
    await expectReplayIncompatible(wasm, 28, nanPayload.buffer, 'nan-frame-payload.fs01replay');
    rejectedCases += 1;

    const { headerJson: validHdrJson, bundleBytes: validFs02Bytes } = unwrapFs01Rpl6(validBytes);
    const legacyV2HdrJson = validHdrJson
      .replace('"formatMajor":3', '"formatMajor":2')
      .replace('"fs01.contracts.v0.14"', '"fs01.contracts.v0.11"');
    const legacyV2Fs02 = validFs02Bytes.slice();
    const legacyDv = new DataView(legacyV2Fs02.buffer, legacyV2Fs02.byteOffset, 48);
    legacyDv.setUint32(4, 2, true);
    legacyDv.setUint32(16, 84, true);
    expectProtocolVersion(
      wasm,
      29,
      rebuildFs01Rpl6(legacyV2HdrJson, legacyV2Fs02),
      'legacy-v2-84stride.fs01replay',
    );
    rejectedCases += 1;
    expectProtocolVersion(
      wasm,
      30,
      rebuildFs01Rpl6(validHdrJson, legacyV2Fs02),
      'legacy-embedded-fs02-v2.fs01replay',
    );
    rejectedCases += 1;

    const validDecoded = wasm.decode_replay_to_episode_bundle(validBytes, 31, 'valid-recovery.fs01replay');
    const recoveredBundle = decodeEpisodeBundle(validDecoded.slice().buffer);
    assert(
      recoveredBundle.tracks[0]!.sampleCount === expectedSamples,
      'direct WASM must decode intact FS01RPL6 cleanly after malformed cases (no WASM Trap)',
    );

    const feas = validateFeasibilityReport(JSON.parse(wasm.evaluate_feasibility_and_slices(JSON.stringify({
      input,
      parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
    }))));
    assert(feas.feasible === true, 'feasibility must remain operational after malformed replay cases');

    return {
      rejectedCases,
      recoveredAfterMalformed: true,
      episodeSamples: recoveredBundle.tracks[0]!.sampleCount,
    };
  });

  const ok = checks.every((c) => c.ok)
    && windowErrors.length === 0
    && workerStats.created === 0
    && workerStats.errors.length === 0;
  return {
    ok,
    checks,
    windowErrors,
    workers: snapshotWorkers(),
  };
}

async function runLifecycle(cycles: number): Promise<unknown> {
  const wasm = await getProductionBindings();
  const dynInput = makeShortDynamicInput();
  const cancelInput = makeLongDynamicInput();
  const chunkSamples = 32;
  const framesScratch = new Float64Array(chunkSamples * FRAME_PAIR_WORD_COUNT);
  const telScratch = new Float64Array(chunkSamples * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  const wasmLinearMemoryBytesBefore = wasm.memory.buffer.byteLength;

  let exportedFrames = 0;
  let dynamicEpisodesSolved = 0;
  let cancelledJobs = 0;
  let replaysDecoded = 0;

  for (let i = 0; i < cycles; i += 1) {
    const epochBase = (i + 1) * 10;
    const fs02Buffer = solveDirectEpisode(
      wasm,
      {
        episodeEpoch: epochBase + 1,
        tracks: [{ id: 'base', label: 'Base', vehicle: dynInput.vehicle, setup: dynInput.setup }],
        boundary: dynInput.boundary,
        excitation: dynInput.excitation,
        stepHz: 500,
        seed: 17,
        chunkSamples: 16,
      },
      () => {},
    );
    const bundle = decodeEpisodeBundle(fs02Buffer);
    const sampleCount = bundle.tracks[0]?.sampleCount ?? 0;
    assert(sampleCount >= 20, `lifecycle cycle ${i} expected multi-sample dynamic bundle, got ${sampleCount}`);
    exportedFrames += 1;
    dynamicEpisodesSolved += 1;

    const cancelJobId = wasm.create_episode_job(
      JSON.stringify({
        episodeEpoch: epochBase + 2,
        tracks: [{ id: 'cancel-track', label: 'Cancel', vehicle: cancelInput.vehicle, setup: cancelInput.setup }],
        boundary: cancelInput.boundary,
        excitation: cancelInput.excitation,
        stepHz: 500,
        seed: 17,
        chunkSamples,
      }),
    );
    const step1 = JSON.parse(
      wasm.step_episode_job(cancelJobId, chunkSamples, framesScratch, telScratch),
    ) as { done: boolean; solvedSampleCount: number };
    const step2 = JSON.parse(
      wasm.step_episode_job(cancelJobId, chunkSamples, framesScratch, telScratch),
    ) as { done: boolean; solvedSampleCount: number };
    assert(
      step1.done === false && step2.done === false && step2.solvedSampleCount >= chunkSamples,
      `lifecycle cycle ${i} expected in-flight cancellable job`,
    );
    const cancelled = wasm.cancel_episode_job(cancelJobId);
    assert(cancelled === true, `lifecycle cycle ${i} cancel_episode_job must return true`);
    cancelledJobs += 1;

    const replayBytes = wasm.export_episode_replay(
      JSON.stringify({
        input: dynInput,
        stepHz: 500,
        seed: 17,
        format: 'fs01replay',
        compression: 'none',
        createdAt: '2026-12-11T00:00:00.000Z',
      }),
    );
    const decodedFs02 = wasm.decode_replay_to_episode_bundle(
      replayBytes,
      epochBase + 3,
      `cycle-${i}.fs01replay`,
    );
    const replayBundle = decodeEpisodeBundle(decodedFs02.slice().buffer);
    assert(
      (replayBundle.tracks[0]?.sampleCount ?? 0) === sampleCount,
      `lifecycle cycle ${i} FS01RPL6 roundtrip sample count mismatch`,
    );
    replaysDecoded += 1;
  }

  const wasmLinearMemoryBytesAfter = wasm.memory.buffer.byteLength;
  if (typeof performance.clearResourceTimings === 'function') {
    performance.clearResourceTimings();
  }
  return {
    cycles,
    exportedFrames,
    dynamicEpisodesSolved,
    cancelledJobs,
    replaysDecoded,
    wasmLinearMemoryBytesBefore,
    wasmLinearMemoryBytesAfter,
    wasmLinearMemoryGrowthBytes: wasmLinearMemoryBytesAfter - wasmLinearMemoryBytesBefore,
    workers: snapshotWorkers(),
  };
}

async function measureMemory(): Promise<{
  crossOriginIsolated: boolean;
  wasmLinearMemoryBytes: number;
  wasmLinearMemoryPages: number;
  jsHeapUsedBytes: number | null;
  jsHeapTotalBytes: number | null;
}> {
  const wasm = await getProductionBindings();
  const wasmLinearMemoryBytes = wasm.memory.buffer.byteLength;
  const wasmLinearMemoryPages = Math.floor(wasmLinearMemoryBytes / 65536);
  const perf = performance as Performance & {
    memory?: { usedJSHeapSize?: number; totalJSHeapSize?: number };
  };
  const jsHeapUsedBytes = typeof perf.memory?.usedJSHeapSize === 'number'
    && Number.isFinite(perf.memory.usedJSHeapSize)
    ? perf.memory.usedJSHeapSize
    : null;
  const jsHeapTotalBytes = typeof perf.memory?.totalJSHeapSize === 'number'
    && Number.isFinite(perf.memory.totalJSHeapSize)
    ? perf.memory.totalJSHeapSize
    : null;
  return {
    crossOriginIsolated: window.crossOriginIsolated === true,
    wasmLinearMemoryBytes,
    wasmLinearMemoryPages,
    jsHeapUsedBytes,
    jsHeapTotalBytes,
  };
}

type CanonicalEpisodeCase = {
  id: string;
  request: EpisodeSolveRequest;
  expectedSha256: string;
  expectedByteLength: number;
};

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  let out = '';
  for (let i = 0; i < digest.length; i += 1) {
    out += digest[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

async function runCanonical(cases: CanonicalEpisodeCase[]): Promise<unknown> {
  const wasm = await getProductionBindings();
  const results: Array<{
    id: string;
    ok: boolean;
    byteLength: number;
    expectedByteLength: number;
    sha256: string;
    expectedSha256: string;
    ms: number;
    error?: unknown;
  }> = [];
  for (const item of cases) {
    const started = performance.now();
    try {
      const bundleBuffer = solveDirectEpisode(wasm, item.request);
      const actualSha256 = await sha256Hex(bundleBuffer);
      const actualByteLength = bundleBuffer.byteLength;
      const decodedBundle = decodeEpisodeBundle(bundleBuffer);
      assert(decodedBundle.version === 3, `${item.id}: canonical FS02 version must be 3`);
      if (item.request.driver && item.request.driver.mode !== 'open_loop_hold') {
        for (const tr of decodedBundle.tracks) {
          assertClosedLoopSlotsNonZero(tr.telemetryF64, tr.sampleCount, `canonical:${item.id}:${tr.id}`);
        }
      }
      const ok = actualByteLength === item.expectedByteLength && actualSha256 === item.expectedSha256;
      results.push({
        id: item.id,
        ok,
        byteLength: actualByteLength,
        expectedByteLength: item.expectedByteLength,
        sha256: actualSha256,
        expectedSha256: item.expectedSha256,
        ms: performance.now() - started,
      });
    } catch (error) {
      results.push({
        id: item.id,
        ok: false,
        byteLength: 0,
        expectedByteLength: item.expectedByteLength,
        sha256: '',
        expectedSha256: item.expectedSha256,
        ms: performance.now() - started,
        error: errorInfo(error),
      });
    }
  }
  return {
    ok: results.length > 0 && results.every((r) => r.ok) && workerStats.created === 0,
    count: results.length,
    results,
    workers: snapshotWorkers(),
  };
}

(window as unknown as { __wasmBrowserTest: unknown }).__wasmBrowserTest = {
  ready: true,
  run: runSuite,
  canonical: runCanonical,
  lifecycle: runLifecycle,
  measureMemory,
};
