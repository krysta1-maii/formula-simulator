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
  validateReplayExportResult,
  validateSelfTestReport,
  type EpisodeSolveRequest,
  type PhysicsInputV1,
  type ReplayExportResult,
} from '@fs01/protocol';
import { makePhysicsInput } from '../../../../packages/protocol/test/fixtures';
import { decodePresetComparisonBinary } from '../../src/runtime/preset-compare';
import {
  getProductionBindings,
  type WasmBindings,
} from '../../src/runtime/wasm/adapter';

type Check = { name: string; ok: boolean; ms: number; detail?: unknown; error?: unknown };

const REQUIRED_WASM_EXPORTS = [
  'init',
  'evaluate_feasibility_and_slices',
  'compute_input_hash',
  'create_episode_job',
  'step_episode_job',
  'finish_episode_job',
  'cancel_episode_job',
  'export_episode_replay',
  'decode_replay_to_episode_bundle',
  'run_self_tests',
  'run_preset_comparison',
] as const;

const FORBIDDEN_SWEEP_EXPORTS = [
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
  onChunk?: (step: {
    solvedSampleCount: number;
    totalSampleCount: number;
    chunkSampleCount: number;
    done: boolean;
  }) => void,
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
        onChunk(step);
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
    assert(steadyBundle.version === 2, 'steady FS02 version must be 2');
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
    assert(dynamicBundle.version === 2, 'dynamic FS02 version must be 2');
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
    assert(selfTestReport.total === 30 && selfTestReport.passed === 30 && selfTestReport.allPass === true, 'all 30 self-tests must pass');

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

  await section('direct-wasm-preset-comparison', async () => {
    const wasm = await getProductionBindings();
    const input = makeShortDynamicInput();
    const softSetup = { ...input.setup, torsionRateF: 1100 };
    const stiffSetup = { ...input.setup, torsionRateF: 2000 };
    const raw = wasm.run_preset_comparison(JSON.stringify({
      presets: [
        { id: 'soft', label: 'Soft', input: { vehicle: input.vehicle, setup: softSetup } },
        { id: 'stiff', label: 'Stiff', input: { vehicle: input.vehicle, setup: stiffSetup } },
      ],
      boundary: input.boundary,
      excitation: input.excitation,
      stepHz: 500,
      seed: 17,
    }));
    const decoded = decodePresetComparisonBinary(raw.slice());
    assert(decoded.version === 2, `preset comparison version must be 2, got ${decoded.version}`);
    assert(decoded.stride === TELEMETRY_SAMPLE_V6_WORD_COUNT, 'preset comparison stride must be 84');
    assert(decoded.sampleHz === 100 && decoded.stepHz === 500, 'preset comparison rates mismatch');
    assert(decoded.items.length === 2, 'preset comparison must return 2 items');
    let anyDiff = false;
    const itemA = decoded.items[0]!;
    const itemB = decoded.items[1]!;
    assert(itemA.sampleCount > 40 && itemB.sampleCount > 40, 'preset comparison items must have > 40 samples');
    for (const item of decoded.items) {
      for (let i = 0; i < item.words.length; i += 1) {
        assert(Number.isFinite(item.words[i]!), `non-finite preset comparison word at ${item.id}[${i}]`);
      }
    }
    const minLen = Math.min(itemA.words.length, itemB.words.length);
    for (let i = 0; i < minLen; i += 1) {
      if (itemA.words[i] !== itemB.words[i]) {
        anyDiff = true;
        break;
      }
    }
    assert(anyDiff, 'soft and stiff preset comparison telemetry must diverge');
    return {
      presetCount: decoded.items.length,
      presetSamples: decoded.items.map((item) => item.sampleCount),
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
    assert(recoveredBundle.version === 2 && recoveredBundle.tracks[0]!.sampleCount > 40, 'post-cancel FS02 invalid');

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

    const validDecoded = wasm.decode_replay_to_episode_bundle(validBytes, 29, 'valid-recovery.fs01replay');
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
  const input = makePhysicsInput();
  let exportedFrames = 0;
  for (let i = 0; i < cycles; i += 1) {
    const fs02Buffer = solveDirectEpisode(wasm, {
      episodeEpoch: i + 1,
      tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: null,
      stepHz: 500,
      seed: 17,
      chunkSamples: 1,
    });
    const bundle = decodeEpisodeBundle(fs02Buffer);
    if (bundle.tracks[0] && bundle.tracks[0].sampleCount >= 1) {
      exportedFrames += 1;
    }
  }
  if (typeof performance.clearResourceTimings === 'function') {
    performance.clearResourceTimings();
  }
  return {
    cycles,
    exportedFrames,
    workers: snapshotWorkers(),
  };
}

async function measureMemory(): Promise<{
  supported: boolean;
  crossOriginIsolated: boolean;
  bytes: number | null;
  jsHeapUsedBytes: number | null;
  jsHeapTotalBytes: number | null;
  skippedReason: string | null;
}> {
  const perf = performance as Performance & {
    measureUserAgentSpecificMemory?: () => Promise<{ bytes: number }>;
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
  if (window.crossOriginIsolated !== true) {
    return {
      supported: false,
      crossOriginIsolated: false,
      bytes: null,
      jsHeapUsedBytes,
      jsHeapTotalBytes,
      skippedReason: 'crossOriginIsolated=false',
    };
  }
  if (typeof perf.measureUserAgentSpecificMemory !== 'function') {
    return {
      supported: false,
      crossOriginIsolated: true,
      bytes: null,
      jsHeapUsedBytes,
      jsHeapTotalBytes,
      skippedReason: 'api-unavailable',
    };
  }
  try {
    const res = await perf.measureUserAgentSpecificMemory();
    return {
      supported: true,
      crossOriginIsolated: true,
      bytes: typeof res?.bytes === 'number' ? res.bytes : null,
      jsHeapUsedBytes,
      jsHeapTotalBytes,
      skippedReason: null,
    };
  } catch {
    return {
      supported: false,
      crossOriginIsolated: true,
      bytes: null,
      jsHeapUsedBytes,
      jsHeapTotalBytes,
      skippedReason: 'security-error',
    };
  }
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
