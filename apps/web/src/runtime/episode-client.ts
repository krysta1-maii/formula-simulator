import {
  CORE_FRAME_BYTE_LENGTH,
  FRAME_EXTENSION_BYTE_LENGTH,
  FRAME_PAIR_WORD_COUNT,
  PROTOCOL_ERROR_CODES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  WORKER_PROTOCOL,
  asProtocolException,
  decodeEpisodeBundle,
  hasActiveExcitation,
  validateEpisodeExportReplayRequest,
  validateEpisodeProgressChunk,
  validateEpisodeSolveComplete,
  validateEpisodeSolveRequest,
  validateProtocolError,
  validateReplayExportResult,
  validateSelfTestReport,
  validateWorkerEnvelope,
  type EpisodeBundleV1,
  type EpisodeCancelAck,
  type EpisodeDecodeReplayRequest,
  type EpisodeExportReplayRequest,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type ProtocolErrorCode,
  type ReplayExportResult,
  type RigConfigV3,
  type SelfTestExpected,
  type SelfTestReport,
  type WorkerEndpoint,
  type WorkerInitPayload,
  type WorkerRequest,
  type WorkerRequestType,
  type WorkerResponse,
} from '@fs01/protocol';
import { isTauriDesktopRuntime } from './preset-compare';
import {
  compileProductionWasmModule,
  getProductionBindings,
  type WasmBindings,
} from './wasm/adapter';
import {
  assertReplayWithinUncompressedLimit,
  compressDeterministicGzip,
  readReplayHeaderMeta,
} from './wasm/replay-codec';

const DEFAULT_EPISODE_TIMEOUT_MS = 60_000;

export type EpisodeSolveClientResult =
  | {
      episodeEpoch: number;
      cancelled: true;
    }
  | {
      episodeEpoch: number;
      cancelled: false;
      status: 'ready' | 'partial_diverged';
      bundle: EpisodeBundleV1;
      solveDurationMs?: number;
    };

export interface EpisodeDecodeReplayClientResult {
  episodeEpoch: number;
  status: 'ready' | 'partial_diverged';
  bundle: EpisodeBundleV1;
  solveDurationMs?: number;
}

export interface EpisodeSolveCallOptions {
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
  readonly timeoutMs?: number;
}

export interface EpisodeWorkerClientOptions {
  readonly endpoint?: WorkerEndpoint;
  readonly timeoutMs?: number;
  readonly initConfig?: RigConfigV3;
}

export interface EpisodeWorkerClient {
  solve(
    request: EpisodeSolveRequest,
    options?: EpisodeSolveCallOptions,
  ): Promise<EpisodeSolveClientResult>;
  cancel(episodeEpoch: number): Promise<EpisodeCancelAck>;
  decodeReplay(
    request: EpisodeDecodeReplayRequest,
    timeoutMs?: number,
  ): Promise<EpisodeDecodeReplayClientResult>;
  exportReplay(
    request: EpisodeExportReplayRequest,
    timeoutMs?: number,
  ): Promise<ReplayExportResult>;
  runSelfTests(
    config: Partial<RigConfigV3>,
    expected?: SelfTestExpected,
  ): Promise<SelfTestReport>;
  dispose(): Promise<void>;
}

export interface SolveEpisodeBundleOptions {
  readonly preferBackend?: 'auto' | 'tauri' | 'worker' | 'wasm';
  readonly bindings?: WasmBindings;
  readonly workerClient?: EpisodeWorkerClient;
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
  readonly timeoutMs?: number;
}

export interface ExportEpisodeReplayOptions {
  readonly preferBackend?: 'auto' | 'worker' | 'wasm';
  readonly bindings?: WasmBindings;
  readonly workerClient?: EpisodeWorkerClient;
  readonly timeoutMs?: number;
}

function toEpisodeProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode = 'E_INTERNAL',
): ProtocolException {
  if (error instanceof ProtocolException) return error;
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; errorCode?: unknown; message?: unknown };
    const rawCode = typeof candidate.code === 'string'
      ? candidate.code
      : (typeof candidate.errorCode === 'string' ? candidate.errorCode : null);
    if (rawCode && (PROTOCOL_ERROR_CODES as readonly string[]).includes(rawCode)) {
      const msg = typeof candidate.message === 'string'
        ? candidate.message
        : (error instanceof Error ? error.message : String(error));
      return new ProtocolException(rawCode as ProtocolErrorCode, msg, { cause: error });
    }
  }
  return asProtocolException(error, fallbackCode);
}

interface PendingEpisodeRequest {
  readonly type: WorkerRequestType;
  readonly requestId: string;
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: ProtocolException) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
}

function createBrowserWorkerEndpoint(): WorkerEndpoint {
  if (typeof Worker === 'undefined') {
    throw new ProtocolException('E_UNSUPPORTED', 'Web Worker is unavailable in this environment');
  }
  let target: Worker | null = new Worker(
    new URL('./workers/physics.worker.ts', import.meta.url),
    { type: 'module' },
  );
  let terminated = false;
  let moduleSettled = false;
  let queued: Array<{ message: unknown; transfer?: Transferable[] }> | null = [];
  let onmessageHandler: WorkerEndpoint['onmessage'] = null;

  const dispatch = (message: unknown, transfer?: Transferable[]): void => {
    if (!target || terminated) return;
    if (transfer !== undefined && transfer.length > 0) {
      target.postMessage(message, transfer);
    } else {
      target.postMessage(message);
    }
  };

  target.onmessage = (event: MessageEvent<unknown>) => {
    onmessageHandler?.(event);
  };

  void compileProductionWasmModule().then(
    (module) => {
      moduleSettled = true;
      if (terminated || !target) {
        queued = null;
        return;
      }
      target.postMessage({ __fs01WasmModule: module });
      const pending = queued;
      queued = null;
      if (pending) {
        for (const item of pending) dispatch(item.message, item.transfer);
      }
    },
    () => {
      moduleSettled = true;
      const pending = queued;
      queued = null;
      if (pending && !terminated && target) {
        for (const item of pending) dispatch(item.message, item.transfer);
      }
    },
  );

  return {
    postMessage(message: unknown, transfer?: Transferable[]): void {
      if (terminated || !target) return;
      if (!moduleSettled && queued) {
        queued.push(transfer !== undefined ? { message, transfer } : { message });
        return;
      }
      dispatch(message, transfer);
    },
    terminate(): void {
      if (terminated) return;
      terminated = true;
      queued = null;
      onmessageHandler = null;
      const current = target;
      target = null;
      if (current) {
        current.onmessage = null;
        current.onerror = null;
        current.onmessageerror = null;
        current.terminate();
      }
    },
    set onmessage(handler: WorkerEndpoint['onmessage']) {
      onmessageHandler = handler;
    },
    set onerror(handler: WorkerEndpoint['onerror']) {
      if (target) target.onerror = handler;
    },
    set onmessageerror(handler: WorkerEndpoint['onmessageerror']) {
      if (target) target.onmessageerror = handler;
    },
  };
}

let episodeSessionCounter = 0;

/**
 * Creates a reusable Worker client speaking formal `fs01.worker.v5` episode messages
 * (`episodeSolve`, `episodeCancel`, `episodeDecodeReplay`, lock-free `selfTests`) with
 * `episodeEpoch` preemption and streaming `EpisodeProgressChunk` delivery.
 */
export function createEpisodeWorkerClient(
  options: EpisodeWorkerClientOptions = {},
): EpisodeWorkerClient {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_EPISODE_TIMEOUT_MS;
  const externalEndpoint = options.endpoint ?? null;
  const sessionId = `fs01-episode-${++episodeSessionCounter}`;
  const epoch = 1;

  let endpoint: WorkerEndpoint | null = null;
  let ownsEndpoint = false;
  let seq = 0;
  let requestCounter = 0;
  let initialized = false;
  let initPromise: Promise<void> | null = null;
  let disposed = false;
  const pending = new Map<string, PendingEpisodeRequest>();

  const failAll = (error: ProtocolException): void => {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(error);
    }
  };

  const handleMessage = (raw: unknown): void => {
    if (disposed) return;
    let envelope: ReturnType<typeof validateWorkerEnvelope>;
    try {
      envelope = validateWorkerEnvelope(raw);
    } catch {
      return;
    }
    if (envelope.sessionId !== sessionId || envelope.epoch !== epoch) return;
    const message = raw as WorkerResponse;

    if (message.type === 'frame' || message.type === 'telemetrySamples') {
      return;
    }

    if (message.type === 'episodeProgress') {
      if (!message.requestId) return;
      const entry = pending.get(message.requestId);
      if (!entry?.onProgress) return;
      try {
        entry.onProgress(validateEpisodeProgressChunk(message.payload));
      } catch {
        // Ignore malformed progress chunk rather than crashing active request.
      }
      return;
    }

    if (message.type === 'error') {
      let err: ProtocolException;
      try {
        const parsed = validateProtocolError(message.payload);
        err = asProtocolException(parsed, 'E_INTERNAL');
      } catch (parseErr) {
        err = asProtocolException(parseErr, 'E_BAD_MESSAGE');
      }
      if (message.requestId) {
        const entry = pending.get(message.requestId);
        if (entry) {
          pending.delete(message.requestId);
          if (entry.timer !== null) clearTimeout(entry.timer);
          entry.reject(err);
          return;
        }
      }
      if (err.fatal) {
        failAll(err);
      }
      return;
    }

    if (!message.requestId) return;
    const entry = pending.get(message.requestId);
    if (!entry) return;
    pending.delete(message.requestId);
    if (entry.timer !== null) clearTimeout(entry.timer);

    try {
      switch (message.type) {
        case 'event':
          if (entry.type === 'init') {
            entry.resolve(message.payload);
            return;
          }
          break;
        case 'disposed':
          if (entry.type === 'dispose') {
            entry.resolve(null);
            return;
          }
          break;
        case 'episodeComplete': {
          const complete = validateEpisodeSolveComplete(message.payload);
          const bundle = decodeEpisodeBundle(complete.bundleBuffer);
          if (entry.type === 'episodeDecodeReplay') {
            const out: EpisodeDecodeReplayClientResult = {
              episodeEpoch: complete.episodeEpoch,
              status: complete.status,
              bundle,
              ...(complete.solveDurationMs !== undefined
                ? { solveDurationMs: complete.solveDurationMs }
                : {}),
            };
            entry.resolve(out);
          } else {
            const out: EpisodeSolveClientResult = {
              episodeEpoch: complete.episodeEpoch,
              cancelled: false,
              status: complete.status,
              bundle,
              ...(complete.solveDurationMs !== undefined
                ? { solveDurationMs: complete.solveDurationMs }
                : {}),
            };
            entry.resolve(out);
          }
          return;
        }
        case 'episodeCancelled': {
          const ack = message.payload as EpisodeCancelAck;
          if (entry.type === 'episodeSolve') {
            entry.resolve({
              episodeEpoch: ack.episodeEpoch,
              cancelled: true,
            } satisfies EpisodeSolveClientResult);
          } else {
            entry.resolve(ack);
          }
          return;
        }
        case 'replayExported': {
          entry.resolve(validateReplayExportResult(message.payload));
          return;
        }
        case 'selfTestReport': {
          entry.resolve(validateSelfTestReport(message.payload));
          return;
        }
        default:
          break;
      }
      entry.reject(
        new ProtocolException('E_BAD_MESSAGE', `Unexpected ${message.type} for ${entry.type}`),
      );
    } catch (error) {
      entry.reject(toEpisodeProtocolException(error, 'E_BAD_MESSAGE'));
    }
  };

  const ensureEndpoint = (): WorkerEndpoint => {
    if (endpoint) return endpoint;
    const target = externalEndpoint ?? createBrowserWorkerEndpoint();
    ownsEndpoint = externalEndpoint === null;
    endpoint = target;
    target.onmessage = (event) => handleMessage(event.data);
    target.onerror = (event) => {
      const rawMsg = event?.message || '';
      const isColdLoadError = !initialized && (
        rawMsg.length === 0
        || /\b404\b|not\s+found|failed\s+to\s+fetch|failed\s+to\s+load|importing\s+a\s+module|script\s+error|networkerror/i.test(rawMsg)
      );
      failAll(
        isColdLoadError
          ? new ProtocolException(
              'E_WASM_INIT',
              '检测到新版本已就绪，请先导出保存当前实验后刷新页面',
              {
                fatal: false,
                details: {
                  staleVersionRecovery: true,
                  originalMessage: rawMsg || 'Episode worker failed to load',
                },
                cause: event?.error ?? event,
              },
            )
          : new ProtocolException('E_INTERNAL', rawMsg || 'Episode worker error', {
              cause: event?.error ?? event,
            }),
      );
    };
    target.onmessageerror = () => {
      failAll(new ProtocolException('E_BAD_MESSAGE', 'Episode worker message deserialization failed'));
    };
    return target;
  };

  const postRequest = <T>(
    type: WorkerRequestType,
    payload: unknown,
    opts: {
      transfer?: Transferable[];
      onProgress?: (chunk: EpisodeProgressChunk) => void;
      timeoutMs?: number;
    } = {},
  ): Promise<T> => {
    if (disposed) {
      return Promise.reject(new ProtocolException('E_DISPOSED', 'Episode worker client is disposed'));
    }
    const target = ensureEndpoint();
    const nextSeq = ++seq;
    const requestId = `${sessionId}:${nextSeq}:${++requestCounter}`;
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            if (!pending.delete(requestId)) return;
            reject(
              new ProtocolException('E_IO', `Episode worker request timed out: ${type}`, {
                sessionId,
                requestId,
              }),
            );
          }, timeoutMs)
        : null;
      pending.set(requestId, {
        type,
        requestId,
        ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      const req: WorkerRequest = {
        protocol: WORKER_PROTOCOL,
        sessionId,
        seq: nextSeq,
        requestId,
        epoch,
        type,
        payload,
      };
      try {
        target.postMessage(req, opts.transfer ?? []);
      } catch (error) {
        if (pending.delete(requestId) && timer !== null) clearTimeout(timer);
        reject(toEpisodeProtocolException(error, 'E_BAD_MESSAGE'));
      }
    });
  };

  const ensureInitialized = async (): Promise<void> => {
    if (initialized) return;
    if (!initPromise) {
      const core0 = new ArrayBuffer(CORE_FRAME_BYTE_LENGTH);
      const core1 = new ArrayBuffer(CORE_FRAME_BYTE_LENGTH);
      const ext0 = new ArrayBuffer(FRAME_EXTENSION_BYTE_LENGTH);
      const ext1 = new ArrayBuffer(FRAME_EXTENSION_BYTE_LENGTH);
      const initPayload: WorkerInitPayload = {
        protocolVersion: 5,
        sessionId,
        epoch,
        config: options.initConfig ?? defaultInitConfig(),
        stepHz: 500,
        seed: 0,
        recordReplay: false,
        autoStartClock: false,
        transport: {
          mode: 'transferable',
          core: [core0, core1],
          extension: [ext0, ext1],
        },
      };
      initPromise = postRequest('init', initPayload, {
        transfer: [core0, core1, ext0, ext1],
      }).then(
        () => {
          initialized = true;
        },
        (error) => {
          initPromise = null;
          throw error;
        },
      );
    }
    await initPromise;
  };

  return {
    async solve(
      request: EpisodeSolveRequest,
      callOpts: EpisodeSolveCallOptions = {},
    ): Promise<EpisodeSolveClientResult> {
      const validated = validateEpisodeSolveRequest(request);
      await ensureInitialized();
      return postRequest<EpisodeSolveClientResult>('episodeSolve', validated, {
        ...(callOpts.onProgress ? { onProgress: callOpts.onProgress } : {}),
        ...(callOpts.timeoutMs !== undefined ? { timeoutMs: callOpts.timeoutMs } : {}),
      });
    },

    async cancel(episodeEpoch: number): Promise<EpisodeCancelAck> {
      await ensureInitialized();
      return postRequest<EpisodeCancelAck>('episodeCancel', { episodeEpoch });
    },

    async decodeReplay(
      request: EpisodeDecodeReplayRequest,
      timeoutMs?: number,
    ): Promise<EpisodeDecodeReplayClientResult> {
      await ensureInitialized();
      return postRequest<EpisodeDecodeReplayClientResult>('episodeDecodeReplay', request, {
        transfer: [request.data],
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    },

    async exportReplay(
      request: EpisodeExportReplayRequest,
      timeoutMs?: number,
    ): Promise<ReplayExportResult> {
      const validated = validateEpisodeExportReplayRequest(request);
      await ensureInitialized();
      return postRequest<ReplayExportResult>('episodeExportReplay', validated, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    },

    async runSelfTests(
      config: Partial<RigConfigV3>,
      expected?: SelfTestExpected,
    ): Promise<SelfTestReport> {
      await ensureInitialized();
      return postRequest<SelfTestReport>('selfTests', {
        expected: expected ?? null,
        config,
      });
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      if (initialized && endpoint) {
        try {
          await postRequest('dispose', null, { timeoutMs: 2000 });
        } catch {
          // Ignore dispose timeout/errors during teardown.
        }
      }
      disposed = true;
      initialized = false;
      initPromise = null;
      failAll(new ProtocolException('E_DISPOSED', 'Episode worker client was disposed'));
      const current = endpoint;
      endpoint = null;
      if (current) {
        current.onmessage = null;
        current.onerror = null;
        current.onmessageerror = null;
        if (ownsEndpoint) current.terminate();
      }
      ownsEndpoint = false;
    },
  };
}

let sharedEpisodeWorkerClient: EpisodeWorkerClient | null = null;

/** Disposes the module-level shared browser episode worker client if active. */
export async function disposeEpisodeWorkerClient(): Promise<void> {
  if (sharedEpisodeWorkerClient) {
    const client = sharedEpisodeWorkerClient;
    sharedEpisodeWorkerClient = null;
    await client.dispose();
  }
}

/** Runs parallel native `rayon` episode solving via Tauri `fs01_solve_episode_bundle` (`InvokeResponseBody::Raw`). */
export async function solveEpisodeBundleDesktop(
  request: EpisodeSolveRequest,
): Promise<EpisodeBundleV1> {
  const validated = validateEpisodeSolveRequest(request);
  const internals = (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ as
    | { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> }
    | undefined;
  if (!internals || typeof internals.invoke !== 'function') {
    throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC is unavailable');
  }
  let raw: unknown;
  try {
    raw = await internals.invoke('fs01_solve_episode_bundle', {
      requestJson: JSON.stringify(validated),
    });
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_IO');
  }
  if (raw instanceof ArrayBuffer) {
    return decodeEpisodeBundle(raw);
  }
  if (raw instanceof Uint8Array) {
    const aligned = raw.byteOffset % 8 === 0 ? raw : raw.slice();
    return decodeEpisodeBundle(aligned);
  }
  if (Array.isArray(raw)) {
    return decodeEpisodeBundle(new Uint8Array(raw as number[]).buffer);
  }
  throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected Tauri episode bundle response type');
}

/** Runs chunked episode solving directly against WASM bindings (Node/test fallback). */
export async function solveEpisodeBundleWasm(
  request: EpisodeSolveRequest,
  bindings?: WasmBindings,
  onProgress?: (chunk: EpisodeProgressChunk) => void,
): Promise<EpisodeBundleV1> {
  const validated = validateEpisodeSolveRequest(request);
  const wasm = bindings ?? await getProductionBindings();
  const isDynamic = hasActiveExcitation(validated.program) || Boolean(validated.input?.excitation);
  const chunkSamples = validated.chunkSamples ?? 64;
  const jobId = wasm.create_episode_job(JSON.stringify(validated));
  let consumed = false;
  try {
    let done = false;
    while (!done) {
      if (!isDynamic || !onProgress) {
        const step = JSON.parse(
          wasm.step_episode_job(jobId, isDynamic ? chunkSamples : 1, null, null),
        ) as { done: boolean };
        done = step.done;
      } else {
        const framesOut = new Float64Array(chunkSamples * FRAME_PAIR_WORD_COUNT);
        const telemetryOut = new Float64Array(chunkSamples * TELEMETRY_SAMPLE_V6_WORD_COUNT);
        const step = JSON.parse(
          wasm.step_episode_job(jobId, chunkSamples, framesOut, telemetryOut),
        ) as EpisodeProgressChunk & { done: boolean };
        done = step.done;
        if (step.chunkSampleCount > 0) {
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
      }
    }
    consumed = true;
    const raw = wasm.finish_episode_job(jobId);
    return decodeEpisodeBundle(raw.slice().buffer);
  } finally {
    if (!consumed) {
      try {
        wasm.cancel_episode_job(jobId);
      } catch {
        // Ignore cleanup failure on error unwind.
      }
    }
  }
}

/**
 * Unified dual-host episode solver entrypoint.
 * Routes to Tauri native `rayon` (`fs01_solve_episode_bundle`) on desktop, the off-thread
 * Worker protocol (`episodeSolve`) in browsers, and direct WASM bindings in Node/tests.
 */
export async function solveEpisodeBundle(
  request: EpisodeSolveRequest,
  options: SolveEpisodeBundleOptions = {},
): Promise<EpisodeSolveClientResult> {
  const prefer = options.preferBackend ?? 'auto';
  if (
    prefer === 'tauri'
    || (prefer === 'auto' && !options.bindings && !options.workerClient && isTauriDesktopRuntime())
  ) {
    const started = performance.now();
    const bundle = await solveEpisodeBundleDesktop(request);
    const anyDiverged = bundle.tracks.some((t) => t.divergedAtSample !== null);
    return {
      episodeEpoch: bundle.episodeEpoch,
      cancelled: false,
      status: anyDiverged ? 'partial_diverged' : 'ready',
      bundle,
      solveDurationMs: Math.max(0, performance.now() - started),
    };
  }
  if (
    prefer === 'worker'
    || (prefer === 'auto' && !options.bindings && (options.workerClient !== undefined || typeof Worker !== 'undefined'))
  ) {
    const client = options.workerClient ?? (sharedEpisodeWorkerClient ??= createEpisodeWorkerClient());
    return client.solve(request, {
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  }
  const started = performance.now();
  const bundle = await solveEpisodeBundleWasm(request, options.bindings, options.onProgress);
  const anyDiverged = bundle.tracks.some((t) => t.divergedAtSample !== null);
  return {
    episodeEpoch: bundle.episodeEpoch,
    cancelled: false,
    status: anyDiverged ? 'partial_diverged' : 'ready',
    bundle,
    solveDurationMs: Math.max(0, performance.now() - started),
  };
}

/**
 * Exports a deterministic full-episode `FS01RPL5` v1.1 archive (up to 6,001 samples)
 * directly against WASM bindings (Node/test fallback when no Worker is used).
 */
export async function exportEpisodeReplayWasm(
  request: EpisodeExportReplayRequest,
  bindings?: WasmBindings,
): Promise<ReplayExportResult> {
  const validated = validateEpisodeExportReplayRequest(request);
  const wasm = bindings ?? await getProductionBindings();
  const handle = wasm.create_instance('{}', validated.stepHz, validated.seed, false);
  try {
    const rawBytes = wasm.export_replay(
      handle,
      JSON.stringify({
        source: 'episode',
        appVersion: validated.appVersion ?? '0.10.2',
        createdAt: validated.createdAt ?? new Date().toISOString(),
        config: validated.config,
        stepHz: validated.stepHz,
        seed: validated.seed,
        sampleCount: validated.sampleCount,
      }),
    );
    assertReplayWithinUncompressedLimit(rawBytes);
    const meta = readReplayHeaderMeta(rawBytes);
    const data = validated.compression === 'gzip'
      ? await compressDeterministicGzip(rawBytes)
      : rawBytes.slice().buffer;
    return {
      format: 'fs01replay',
      compression: validated.compression,
      mimeType: 'application/octet-stream',
      suggestedFileName: 'fs01-replay.fs01replay',
      byteLength: data.byteLength,
      sampleCount: meta.sampleCount,
      physicsConfigHash: meta.physicsConfigHash,
      experimentConfigHash: meta.experimentConfigHash,
      data,
    };
  } finally {
    try {
      wasm.dispose(handle);
    } catch {
      // Ignore scratch handle disposal failure.
    }
  }
}

/**
 * Unified off-thread episode replay exporter (IO-01 / IO-02 / IO-06).
 * Runs re-integration, `FS01RPL5` v1.1 CBOR encoding, and optional deterministic `gzip`
 * inside the background Episode Worker (returning final bytes via `Transferable`),
 * falling back to direct WASM bindings only when explicitly injected or in Node tests.
 */
export async function exportEpisodeReplay(
  request: EpisodeExportReplayRequest,
  options: ExportEpisodeReplayOptions = {},
): Promise<ReplayExportResult> {
  const prefer = options.preferBackend ?? 'auto';
  if (
    prefer === 'worker'
    || (prefer === 'auto' && !options.bindings && (options.workerClient !== undefined || typeof Worker !== 'undefined'))
  ) {
    const client = options.workerClient ?? (sharedEpisodeWorkerClient ??= createEpisodeWorkerClient());
    return client.exportReplay(request, options.timeoutMs);
  }
  return exportEpisodeReplayWasm(request, options.bindings);
}

function defaultInitConfig(): RigConfigV3 {
  return {
    spec: {
      chassisPreset: 'modern',
      wheelbase: 3.40,
      trackFront: 1.60,
      trackRear: 1.56,
      wheelRadius: 0.355,
      tireWidthF: 0.280,
      tireWidthR: 0.375,
      dryMass: 798,
      inertiaScale: 1.0,
      maxDriveTorque: 4200,
      maxBrakeTorque: 14000,
      aeroRefClA: 3.2,
      aeroRefCdA: 1.0,
    },
    setup: {
      fuelMass: 0,
      frontWeightPct: 45.5,
      cgHeight: 0.295,
      cgLateral: 0,
      wheelRateF: 160,
      wheelRateR: 185,
      dampingF: 0.34,
      dampingR: 0.36,
      arbFront: 50,
      arbRear: 30,
      rideHeightF: 28,
      rideHeightR: 48,
      bumpStopGapF: 18,
      bumpStopGapR: 22,
      tireCompound: 'C3',
      brakeBias: 56,
      aeroLevel: 65,
      aeroBalance: 44,
    },
    condition: {
      venue: 'rig',
      regime: 'static',
      slope: 0,
      bank: 0,
      surfaceGrip: 1.65,
      speedKph: 0,
      targetLatG: 0,
      turnRadiusM: 120,
      speedHold: false,
    },
    input: {
      steerDeg: 0,
      steerHold: false,
      throttle: 0,
      brake: 0,
      excitationLoop: false,
      excitation: null,
      program: null,
    },
    view: {
      units: 'N',
      xray: false,
      showLoads: true,
      showTireForces: true,
      showAeroCoP: true,
      showCG: true,
      showLabels: false,
      showParts: true,
      showTires: true,
      cameraMode: 'preset',
      playbackRate: 1,
      renderBackend: 'auto',
      qualityPreset: 'balanced',
      showBrakeGlow: true,
      showSparks: true,
      showTireMarks: true,
      showAeroFlow: true,
    },
  };
}
