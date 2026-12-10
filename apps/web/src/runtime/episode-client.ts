import {
  FRAME_PAIR_WORD_COUNT,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_VERSION,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  WORKER_PROTOCOL,
  asProtocolException,
  assertReplayWithinUncompressedLimit,
  compressDeterministicGzip,
  decodeEpisodeBundle,
  decodeReplayContainer,
  decodeReplayContainerBytes,
  formatTelemetrySeriesCsv,
  hasActiveExcitation,
  readReplayHeaderMeta,
  validateEpisodeCancelAck,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeExportReplayRequest,
  validateEpisodeProgressChunk,
  validateEpisodeSolveComplete,
  validateEpisodeSolveRequest,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  validatePhysicsInput,
  validateProtocolError,
  validateReplayExportResult,
  validateSelfTestReport,
  validateWorkerEnvelope,
  type EpisodeBundleV2,
  type EpisodeCancelAck,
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
  type WorkerEndpoint,
  type WorkerInitPayload,
  type WorkerRequest,
  type WorkerRequestType,
  type WorkerResponse,
} from '@fs01/protocol';
import {
  getRuntimeDesktopHostBridge,
  isRuntimeDesktopHost,
} from './desktop-host-bridge';
import {
  compileProductionWasmModule,
  formatWasmErrorMessage,
  getProductionBindings,
  type WasmBindings,
} from './wasm/adapter';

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
      bundle: EpisodeBundleV2;
      solveDurationMs?: number;
    };

export interface EpisodeDecodeReplayClientResult {
  episodeEpoch: number;
  status: 'ready' | 'partial_diverged';
  bundle: EpisodeBundleV2;
  solveDurationMs?: number;
}

export interface EpisodeSolveCallOptions {
  readonly onProgress?: (chunk: EpisodeProgressChunk) => void;
  readonly timeoutMs?: number;
}

export interface EpisodeWorkerClientOptions {
  readonly endpoint?: WorkerEndpoint;
  readonly endpointFactory?: () => WorkerEndpoint;
  readonly timeoutMs?: number;
}

export interface EpisodeWorkerClient {
  evaluateFeasibility(
    request: FeasibilityEvalRequest,
    timeoutMs?: number,
  ): Promise<FeasibilityReportV1>;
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
    input: PhysicsInputV1,
    timeoutMs?: number,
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

export interface EvaluateFeasibilityOptions {
  readonly preferBackend?: 'auto' | 'tauri' | 'worker' | 'wasm';
  readonly bindings?: WasmBindings;
  readonly workerClient?: EpisodeWorkerClient;
  readonly timeoutMs?: number;
}

export interface ExportEpisodeReplayOptions {
  readonly preferBackend?: 'auto' | 'tauri' | 'worker' | 'wasm';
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
      try {
        target.postMessage({ __fs01WasmModule: module });
      } catch {
      }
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
    get onmessage() {
      return onmessageHandler;
    },
    set onmessage(handler: WorkerEndpoint['onmessage']) {
      onmessageHandler = handler;
    },
    get onerror() {
      return target?.onerror ?? null;
    },
    set onerror(handler: WorkerEndpoint['onerror']) {
      if (target) target.onerror = handler;
    },
    get onmessageerror() {
      return target?.onmessageerror ?? null;
    },
    set onmessageerror(handler: WorkerEndpoint['onmessageerror']) {
      if (target) target.onmessageerror = handler;
    },
  };
}

type EpisodeWorkerClientState = 'idle' | 'initializing' | 'ready' | 'disposing' | 'disposed';

let episodeSessionCounter = 0;

export function createEpisodeWorkerClient(
  options: EpisodeWorkerClientOptions = {},
): EpisodeWorkerClient {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_EPISODE_TIMEOUT_MS;
  const externalEndpoint = options.endpoint ?? null;
  const endpointFactory = options.endpointFactory ?? null;
  let endpoint: WorkerEndpoint | null = null;
  let ownsEndpoint = false;
  let state: EpisodeWorkerClientState = 'idle';
  let initPromise: Promise<void> | null = null;
  let disposePromise: Promise<void> | null = null;
  let sessionId = `episode:${++episodeSessionCounter}`;
  const epoch = 1;
  let seq = 0;
  let requestCounter = 0;
  const pending = new Map<string, PendingEpisodeRequest>();

  const failPending = (error: ProtocolException): void => {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(error);
    }
  };

  const recycleOwnedEndpoint = (): void => {
    if (!ownsEndpoint || endpoint === null) return;
    const current = endpoint;
    endpoint = null;
    ownsEndpoint = false;
    current.onmessage = null;
    current.onerror = null;
    current.onmessageerror = null;
    try {
      current.terminate();
    } catch {
    }
    seq = 0;
    sessionId = `episode:${++episodeSessionCounter}`;
  };

  const resetOnFatal = (error: ProtocolException): void => {
    failPending(error);
    initPromise = null;
    if (state !== 'disposing' && state !== 'disposed') {
      state = 'idle';
    }
    recycleOwnedEndpoint();
  };

  const handleErrorResponse = (message: WorkerResponse): void => {
    let resolvedRequestId: string | null = message.requestId;
    let err: ProtocolException;
    try {
      const errData = validateProtocolError(message.payload);
      resolvedRequestId = errData.requestId ?? message.requestId;
      err = asProtocolException(errData, 'E_INTERNAL', {
        sessionId,
        requestId: resolvedRequestId,
      });
    } catch (validationError) {
      const base = asProtocolException(validationError, 'E_BAD_MESSAGE', {
        sessionId,
        requestId: resolvedRequestId,
      });
      err = resolvedRequestId === null
        ? new ProtocolException(base.code, base.message, {
            sessionId,
            requestId: null,
            fatal: true,
            details: base.details,
            cause: validationError,
          })
        : base;
    }
    if (resolvedRequestId) {
      const entry = pending.get(resolvedRequestId);
      if (entry) {
        pending.delete(resolvedRequestId);
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.reject(err);
      }
    }
    if (err.fatal) {
      resetOnFatal(err);
    }
  };

  const handleMessage = (raw: unknown): void => {
    if (state === 'disposed') return;
    let message: WorkerResponse;
    try {
      const envelope = validateWorkerEnvelope(raw);
      if (envelope.sessionId !== sessionId || envelope.epoch !== epoch) return;
      message = raw as WorkerResponse;
    } catch {
      return;
    }

    if (state === 'disposing') {
      if (message.type === 'error') {
        handleErrorResponse(message);
        return;
      }
      if (message.type === 'disposed' && message.requestId) {
        const entry = pending.get(message.requestId);
        if (entry && entry.type === 'dispose') {
          pending.delete(message.requestId);
          if (entry.timer !== null) clearTimeout(entry.timer);
          entry.resolve(null);
        }
      }
      return;
    }

    if (message.type === 'episodeProgress') {
      try {
        const chunk = validateEpisodeProgressChunk(message.payload);
        if (message.requestId) {
          pending.get(message.requestId)?.onProgress?.(chunk);
        }
      } catch {
      }
      return;
    }

    if (message.type === 'error') {
      handleErrorResponse(message);
      return;
    }

    if (!message.requestId) return;
    const entry = pending.get(message.requestId);
    if (!entry) return;
    pending.delete(message.requestId);
    if (entry.timer !== null) clearTimeout(entry.timer);

    try {
      switch (message.type) {
        case 'ready':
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
        case 'feasibilityResult':
          if (entry.type === 'evaluateFeasibility') {
            entry.resolve(validateFeasibilityReport(message.payload));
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
          const ack = validateEpisodeCancelAck(message.payload);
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
        case 'replayExported':
          entry.resolve(validateReplayExportResult(message.payload));
          return;
        case 'selfTestReport':
          entry.resolve(validateSelfTestReport(message.payload));
          return;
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
    const target = externalEndpoint ?? (endpointFactory ? endpointFactory() : createBrowserWorkerEndpoint());
    ownsEndpoint = externalEndpoint === null;
    endpoint = target;
    target.onmessage = (event) => {
      if (endpoint !== target) return;
      handleMessage(event.data);
    };
    target.onerror = (event) => {
      if (endpoint !== target) return;
      const rawMsg = event?.message || '';
      const isColdLoadError = (state === 'idle' || state === 'initializing') && (
        rawMsg.length === 0
        || /\b404\b|not\s+found|failed\s+to\s+fetch|failed\s+to\s+load|importing\s+a\s+module|script\s+error|networkerror/i.test(rawMsg)
      );
      resetOnFatal(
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
      if (endpoint !== target) return;
      resetOnFatal(new ProtocolException('E_BAD_MESSAGE', 'Episode worker message deserialization failed', {
        fatal: true,
      }));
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
      allowDisposing?: boolean;
    } = {},
  ): Promise<T> => {
    if (state === 'disposed' || (state === 'disposing' && !opts.allowDisposing)) {
      return Promise.reject(new ProtocolException('E_DISPOSED', 'Episode worker client is disposed'));
    }
    let target: WorkerEndpoint;
    try {
      target = ensureEndpoint();
    } catch (error) {
      return Promise.reject(toEpisodeProtocolException(error, 'E_INTERNAL'));
    }
    const activeSessionId = sessionId;
    const nextSeq = ++seq;
    const requestId = `${activeSessionId}:${nextSeq}:${++requestCounter}`;
    const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            if (!pending.delete(requestId)) return;
            reject(
              new ProtocolException('E_IO', `Episode worker request timed out: ${type}`, {
                sessionId: activeSessionId,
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
        sessionId: activeSessionId,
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

  const isDisposingOrDisposed = (): boolean => state === 'disposing' || state === 'disposed';

  const ensureInitialized = async (): Promise<void> => {
    if (isDisposingOrDisposed()) {
      throw new ProtocolException('E_DISPOSED', 'Episode worker client is disposed');
    }
    if (state === 'ready') return;
    if (!initPromise) {
      state = 'initializing';
      const initPayload: WorkerInitPayload = {
        protocolVersion: PROTOCOL_VERSION,
        sessionId,
        epoch,
        stepHz: 500,
        seed: 0,
      };
      const promise = postRequest<unknown>('init', initPayload)
        .then(() => {
          if (initPromise === promise && state === 'initializing') {
            state = 'ready';
          }
        })
        .catch((error) => {
          if (initPromise === promise) {
            initPromise = null;
          }
          if (state === 'initializing') {
            state = 'idle';
            recycleOwnedEndpoint();
          }
          throw error;
        });
      initPromise = promise;
    }
    await initPromise;
    if (isDisposingOrDisposed()) {
      throw new ProtocolException('E_DISPOSED', 'Episode worker client is disposed');
    }
    if ((state as EpisodeWorkerClientState) !== 'ready') {
      throw new ProtocolException('E_NOT_READY', 'Episode worker client failed to reach ready state');
    }
  };

  return {
    async evaluateFeasibility(
      request: FeasibilityEvalRequest,
      timeoutMs?: number,
    ): Promise<FeasibilityReportV1> {
      const validated = validateFeasibilityEvalRequest(request);
      await ensureInitialized();
      return postRequest<FeasibilityReportV1>('evaluateFeasibility', validated, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    },

    async solve(
      request: EpisodeSolveRequest,
      callOpts?: EpisodeSolveCallOptions,
    ): Promise<EpisodeSolveClientResult> {
      const validated = validateEpisodeSolveRequest(request);
      await ensureInitialized();
      return postRequest<EpisodeSolveClientResult>('episodeSolve', validated, {
        ...(callOpts?.onProgress ? { onProgress: callOpts.onProgress } : {}),
        ...(callOpts?.timeoutMs !== undefined ? { timeoutMs: callOpts.timeoutMs } : {}),
      });
    },

    async cancel(episodeEpoch: number): Promise<EpisodeCancelAck> {
      if (state === 'disposing' || state === 'disposed') {
        throw new ProtocolException('E_DISPOSED', 'Episode worker client is disposed');
      }
      if (!Number.isSafeInteger(episodeEpoch) || episodeEpoch < 0) {
        throw new ProtocolException('E_BAD_MESSAGE', 'episodeEpoch must be a non-negative safe integer');
      }
      if (state === 'idle') {
        return { episodeEpoch, cancelled: false };
      }
      await ensureInitialized();
      return postRequest<EpisodeCancelAck>('episodeCancel', { episodeEpoch });
    },

    async decodeReplay(
      request: EpisodeDecodeReplayRequest,
      timeoutMs?: number,
    ): Promise<EpisodeDecodeReplayClientResult> {
      const validated = validateEpisodeDecodeReplayRequest(request);
      await ensureInitialized();
      return postRequest<EpisodeDecodeReplayClientResult>('episodeDecodeReplay', validated, {
        transfer: [validated.data],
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
      input: PhysicsInputV1,
      timeoutMs?: number,
    ): Promise<SelfTestReport> {
      const validated = validatePhysicsInput(input);
      await ensureInitialized();
      return postRequest<SelfTestReport>('selfTests', { input: validated }, {
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    },

    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      if (state === 'disposed') return Promise.resolve();
      const hadSession = (state === 'ready' || state === 'initializing') && endpoint !== null;
      const finalize = (): void => {
        failPending(new ProtocolException('E_DISPOSED', 'Episode worker client disposed'));
        initPromise = null;
        state = 'disposed';
        const current = endpoint;
        endpoint = null;
        if (current) {
          current.onmessage = null;
          current.onerror = null;
          current.onmessageerror = null;
          if (ownsEndpoint) {
            try {
              current.terminate();
            } catch {
            }
          }
        }
        ownsEndpoint = false;
      };
      if (!hadSession) {
        finalize();
        disposePromise = Promise.resolve();
        return disposePromise;
      }
      state = 'disposing';
      failPending(new ProtocolException('E_DISPOSED', 'Episode worker client disposed'));
      initPromise = null;
      const task = postRequest<null>('dispose', null, {
        timeoutMs: 3_000,
        allowDisposing: true,
      })
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          finalize();
        });
      disposePromise = task;
      return task;
    },
  };
}

let sharedEpisodeWorkerClient: EpisodeWorkerClient | null = null;

export async function disposeSharedEpisodeWorker(): Promise<void> {
  const client = sharedEpisodeWorkerClient;
  sharedEpisodeWorkerClient = null;
  if (client) {
    await client.dispose();
  }
}

export async function evaluateFeasibilityWasm(
  request: FeasibilityEvalRequest,
  bindings?: WasmBindings,
): Promise<FeasibilityReportV1> {
  const validated = validateFeasibilityEvalRequest(request);
  const wasm = bindings ?? await getProductionBindings();
  try {
    const rawJson = wasm.evaluate_feasibility_and_slices(JSON.stringify(validated));
    return validateFeasibilityReport(JSON.parse(rawJson));
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_INTERNAL');
  }
}

export async function evaluateFeasibilityDesktop(
  request: FeasibilityEvalRequest,
  timeoutMs?: number,
): Promise<FeasibilityReportV1> {
  const validated = validateFeasibilityEvalRequest(request);
  const bridge = getRuntimeDesktopHostBridge();
  if (!bridge || !bridge.isDesktopHost()) {
    throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC is unavailable');
  }
  try {
    const raw = await bridge.invoke(
      'fs01_evaluate_feasibility_and_slices',
      { requestJson: JSON.stringify(validated) },
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
    return validateFeasibilityReport(raw);
  } catch (error) {
    throw toEpisodeProtocolException(error, 'E_IO');
  }
}

export async function evaluateFeasibility(
  request: FeasibilityEvalRequest,
  options: EvaluateFeasibilityOptions = {},
): Promise<FeasibilityReportV1> {
  const prefer = options.preferBackend ?? 'auto';
  if (
    prefer === 'tauri'
    || (prefer === 'auto' && !options.bindings && !options.workerClient && isRuntimeDesktopHost())
  ) {
    return evaluateFeasibilityDesktop(request, options.timeoutMs);
  }
  if (
    prefer === 'worker'
    || (prefer === 'auto' && !options.bindings && (options.workerClient !== undefined || typeof Worker !== 'undefined'))
  ) {
    const client = options.workerClient ?? (sharedEpisodeWorkerClient ??= createEpisodeWorkerClient());
    return client.evaluateFeasibility(request, options.timeoutMs);
  }
  return evaluateFeasibilityWasm(request, options.bindings);
}

export async function solveEpisodeBundleDesktop(
  request: EpisodeSolveRequest,
  timeoutMs?: number,
): Promise<EpisodeBundleV2> {
  const validated = validateEpisodeSolveRequest(request);
  const bridge = getRuntimeDesktopHostBridge();
  if (!bridge || !bridge.isDesktopHost()) {
    throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC is unavailable');
  }
  let raw: unknown;
  try {
    raw = await bridge.invoke(
      'fs01_solve_episode_bundle',
      { requestJson: JSON.stringify(validated) },
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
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

export async function solveEpisodeBundleWasm(
  request: EpisodeSolveRequest,
  bindings?: WasmBindings,
  onProgress?: (chunk: EpisodeProgressChunk) => void,
): Promise<EpisodeBundleV2> {
  const validated = validateEpisodeSolveRequest(request);
  const wasm = bindings ?? await getProductionBindings();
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
    let done = false;
    while (!done) {
      if (!isDynamic) {
        const step = JSON.parse(wasm.step_episode_job(jobId, 1, null, null)) as { done: boolean };
        done = step.done;
      } else {
        const framesOut = onProgress ? new Float64Array(chunkSamples * FRAME_PAIR_WORD_COUNT) : null;
        const telemetryOut = onProgress
          ? new Float64Array(chunkSamples * TELEMETRY_SAMPLE_V6_WORD_COUNT)
          : null;
        const step = JSON.parse(
          wasm.step_episode_job(jobId, chunkSamples, framesOut, telemetryOut),
        ) as {
          episodeEpoch: number;
          trackIndex: number;
          trackId: string;
          startSampleIndex: number;
          chunkSampleCount: number;
          solvedSampleCount: number;
          totalSampleCount: number;
          progress: number;
          done: boolean;
        };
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
      }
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

export async function solveEpisodeBundle(
  request: EpisodeSolveRequest,
  options: SolveEpisodeBundleOptions = {},
): Promise<EpisodeSolveClientResult> {
  const prefer = options.preferBackend ?? 'auto';
  if (
    prefer === 'tauri'
    || (prefer === 'auto' && !options.bindings && !options.workerClient && isRuntimeDesktopHost())
  ) {
    const started = performance.now();
    const bundle = await solveEpisodeBundleDesktop(request, options.timeoutMs);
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
        appVersion: validated.appVersion ?? '0.12.0',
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
