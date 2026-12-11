import {
  FRAME_PAIR_WORD_COUNT,
  FS01_APP_VERSION,
  PROTOCOL_ERROR_CODES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asProtocolException,
  assertReplayWithinUncompressedLimit,
  compressDeterministicGzip,
  decodeEpisodeBundle,
  decodeReplayContainer,
  decodeReplayContainerBytes,
  formatTelemetrySeriesCsv,
  hasActiveExcitation,
  readReplayHeaderMeta,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeExportReplayRequest,
  validateEpisodeSolveRequest,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  validatePhysicsInput,
  validateSelfTestReport,
  type EpisodeBundleV2,
  type EpisodeDecodeReplayRequest,
  type EpisodeExportReplayRequest,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type FeasibilityEvalRequest,
  type FeasibilityReportV1,
  type PhysicsInputV1,
  type ProtocolErrorCode,
  type ReplayExportResult,
  type SelfTestReport,
  type StepHz,
} from '@fs01/protocol';
import {
  formatWasmErrorMessage,
  getProductionBindings,
  parseWasmJson,
  type WasmBindings,
} from './wasm/adapter';

export interface EpisodeDecodeReplayClientResult {
  episodeEpoch: number;
  status: 'ready' | 'partial_diverged';
  bundle: EpisodeBundleV2;
  solveDurationMs?: number;
}

function toEpisodeProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode = 'E_INTERNAL',
): ProtocolException {
  if (error instanceof ProtocolException) return error;
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; errorCode?: unknown; message?: unknown; fatal?: unknown };
    const rawCode = typeof candidate.code === 'string'
      ? candidate.code
      : (typeof candidate.errorCode === 'string' ? candidate.errorCode : null);
    const msg = formatWasmErrorMessage(error);
    if (rawCode && (PROTOCOL_ERROR_CODES as readonly string[]).includes(rawCode)) {
      return new ProtocolException(rawCode as ProtocolErrorCode, msg, {
        ...(typeof candidate.fatal === 'boolean' ? { fatal: candidate.fatal } : {}),
        cause: error,
      });
    }
    if (typeof candidate.message === 'string' && candidate.message.length > 0) {
      return new ProtocolException(fallbackCode, msg, {
        ...(typeof candidate.fatal === 'boolean' ? { fatal: candidate.fatal } : {}),
        cause: error,
      });
    }
  }
  return asProtocolException(error, fallbackCode);
}

const EPISODE_SOLVE_SLICE_BUDGET_MS = 8;

function yieldToMessageLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function evaluateFeasibilityWasm(
  request: FeasibilityEvalRequest,
  bindings?: WasmBindings,
): Promise<FeasibilityReportV1> {
  const validated = validateFeasibilityEvalRequest(request);
  const wasm = bindings ?? await getProductionBindings();
  try {
    const rawJson = wasm.evaluate_feasibility_and_slices(JSON.stringify(validated));
    return validateFeasibilityReport(parseWasmJson<FeasibilityReportV1>(rawJson));
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_INTERNAL');
  }
}

export async function runSelfTestsWasm(
  input: PhysicsInputV1,
  bindings?: WasmBindings,
  stepHz: StepHz = 500,
  seed = 0,
): Promise<SelfTestReport> {
  const validated = validatePhysicsInput(input);
  const started = performance.now();
  const wasm = bindings ?? await getProductionBindings();
  try {
    const rawJson = wasm.run_self_tests(JSON.stringify(validated), stepHz, seed);
    const parsed = parseWasmJson<SelfTestReport>(rawJson);
    return validateSelfTestReport({
      ...parsed,
      durationMs: Math.max(0, performance.now() - started),
    });
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_INTERNAL');
  }
}

export async function solveEpisodeBundleWasm(
  request: EpisodeSolveRequest,
  bindings?: WasmBindings,
  onProgress?: (chunk: EpisodeProgressChunk) => void,
  signal?: AbortSignal,
): Promise<EpisodeBundleV2> {
  const validated = validateEpisodeSolveRequest(request);
  if (signal?.aborted) {
    throw new ProtocolException('E_CANCELLED', 'Episode solve cancelled');
  }
  const wasm = bindings ?? await getProductionBindings();
  if (signal?.aborted) {
    throw new ProtocolException('E_CANCELLED', 'Episode solve cancelled');
  }
  const isDynamic = hasActiveExcitation(validated.excitation);
  const chunkSamples = validated.chunkSamples ?? 64;
  let jobId: number;
  try {
    jobId = wasm.create_episode_job(JSON.stringify(validated));
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_INTERNAL');
  }
  let consumed = false;
  try {
    let sliceStartMs = performance.now();
    let done = false;
    while (!done) {
      if (signal?.aborted) {
        throw new ProtocolException('E_CANCELLED', 'Episode solve cancelled');
      }
      if (!isDynamic) {
        const step = parseWasmJson<{ done: boolean }>(wasm.step_episode_job(jobId, 1, null, null));
        done = step.done;
      } else {
        const framesOut = onProgress ? new Float64Array(chunkSamples * FRAME_PAIR_WORD_COUNT) : null;
        const telemetryOut = onProgress
          ? new Float64Array(chunkSamples * TELEMETRY_SAMPLE_V6_WORD_COUNT)
          : null;
        const step = parseWasmJson<{
          episodeEpoch: number;
          trackIndex: number;
          trackId: string;
          startSampleIndex: number;
          chunkSampleCount: number;
          solvedSampleCount: number;
          totalSampleCount: number;
          progress: number;
          done: boolean;
        }>(wasm.step_episode_job(jobId, chunkSamples, framesOut, telemetryOut));
        done = step.done;
        if (onProgress && step.chunkSampleCount > 0 && framesOut && telemetryOut) {
          const full = step.chunkSampleCount === chunkSamples;
          onProgress({
            episodeEpoch: step.episodeEpoch,
            trackIndex: step.trackIndex,
            trackId: step.trackId,
            startSampleIndex: step.startSampleIndex,
            chunkSampleCount: step.chunkSampleCount,
            solvedSampleCount: step.solvedSampleCount,
            totalSampleCount: step.totalSampleCount,
            progress: step.progress,
            framesBuffer: full
              ? framesOut.buffer
              : framesOut.slice(0, step.chunkSampleCount * FRAME_PAIR_WORD_COUNT).buffer,
            telemetryBuffer: full
              ? telemetryOut.buffer
              : telemetryOut.slice(0, step.chunkSampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT).buffer,
          });
        }
        if (!done && performance.now() - sliceStartMs >= EPISODE_SOLVE_SLICE_BUDGET_MS) {
          await yieldToMessageLoop();
          sliceStartMs = performance.now();
        }
      }
    }
    if (signal?.aborted) {
      throw new ProtocolException('E_CANCELLED', 'Episode solve cancelled');
    }
    consumed = true;
    const raw = wasm.finish_episode_job(jobId);
    return decodeEpisodeBundle(raw.slice().buffer);
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_INTERNAL');
  } finally {
    if (!consumed) {
      try {
        wasm.cancel_episode_job(jobId);
      } catch {
      }
    }
  }
}

export async function decodeEpisodeReplayWasm(
  request: EpisodeDecodeReplayRequest,
  bindings?: WasmBindings,
): Promise<EpisodeDecodeReplayClientResult> {
  const validated = validateEpisodeDecodeReplayRequest(request);
  const started = performance.now();
  const rawBytes = await decodeReplayContainerBytes(validated.data);
  const wasm = bindings ?? await getProductionBindings();
  let fs02: Uint8Array;
  try {
    fs02 = wasm.decode_replay_to_episode_bundle(
      rawBytes,
      validated.episodeEpoch,
      validated.fileName ?? null,
    );
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_REPLAY_INCOMPATIBLE');
  }
  const bundle = decodeEpisodeBundle(fs02.slice().buffer);
  const anyDiverged = bundle.tracks.some((t) => t.divergedAtSample !== null);
  return {
    episodeEpoch: bundle.episodeEpoch,
    status: anyDiverged ? 'partial_diverged' : 'ready',
    bundle,
    solveDurationMs: Math.max(0, performance.now() - started),
  };
}

export async function exportEpisodeReplayWasm(
  request: EpisodeExportReplayRequest,
  bindings?: WasmBindings,
): Promise<ReplayExportResult> {
  const validated = validateEpisodeExportReplayRequest(request);
  const wasm = bindings ?? await getProductionBindings();
  let rawBytes: Uint8Array;
  try {
    rawBytes = wasm.export_episode_replay(
      JSON.stringify({
        input: validated.input,
        stepHz: validated.stepHz,
        seed: validated.seed,
        format: 'fs01replay',
        compression: 'none',
        appVersion: validated.appVersion ?? FS01_APP_VERSION,
        createdAt: validated.createdAt ?? new Date().toISOString(),
      }),
    );
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_INTERNAL');
  }
  assertReplayWithinUncompressedLimit(rawBytes);

  if (validated.format === 'csv') {
    const container = decodeReplayContainer(rawBytes.slice().buffer);
    const track = container.bundle.tracks[0]!;
    const data = formatTelemetrySeriesCsv(track.telemetryF64, track.sampleCount);
    return {
      format: 'csv',
      compression: 'none',
      mimeType: 'text/csv;charset=utf-8',
      suggestedFileName: 'fs01-replay.csv',
      byteLength: data.byteLength,
      sampleCount: track.sampleCount,
      inputHash: container.header.inputHash,
      data,
    };
  }

  const header = readReplayHeaderMeta(rawBytes);
  const data = validated.compression === 'gzip'
    ? await compressDeterministicGzip(rawBytes)
    : rawBytes.slice().buffer;
  return {
    format: 'fs01replay',
    compression: validated.compression,
    mimeType: 'application/octet-stream',
    suggestedFileName: 'fs01-replay.fs01replay',
    byteLength: data.byteLength,
    sampleCount: header.sampleCount,
    inputHash: header.inputHash,
    data,
  };
}
