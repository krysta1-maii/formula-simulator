import type {
  BackendReady,
  EpisodeEventSink,
  PhysicsBackend,
  PhysicsInit,
  ReplayExportResult,
  SelfTestReport,
  Sha256Hex,
  SweepCancelAck,
  SweepEventSink,
  SweepRequest,
  SweepResult,
} from './backend';
import type {
  EpisodeCancelAck,
  EpisodeDecodeReplayRequest,
  EpisodeExportReplayRequest,
  EpisodeSolveComplete,
  EpisodeSolveRequest,
} from './episode-bundle';
import { ProtocolException, asProtocolException } from './errors';
import type { FeasibilityEvalRequest, FeasibilityReportV1 } from './feasibility';
import { F64_BYTES } from './frame-layout';
import {
  CACHE_BYPASS_REQUEST_TYPES,
  WORKER_PROTOCOL,
  type SweepCellFastResult,
  type SweepGridPreparedResult,
  type WorkerInitPayload,
  type WorkerRequest,
  type WorkerRequestType,
  type WorkerResponse,
  type WorkerResponseType,
} from './messages';
import type { PhysicsInputV1 } from './schema';
import {
  validateBackendReady,
  validateEpisodeCancelAck,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeExportReplayRequest,
  validateEpisodeProgressChunk,
  validateEpisodeSolveComplete,
  validateEpisodeSolveRequest,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  validatePhysicsInit,
  validatePhysicsInput,
  validateProtocolError,
  validateReplayExportResult,
  validateSelfTestReport,
  validateSweepCancelAck,
  validateSweepCell,
  validateSweepProgress,
  validateSweepRequest,
  validateSweepResult,
  validateWorkerEnvelope,
} from './validation';

export interface WorkerEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null;
  onerror: ((event: ErrorEvent) => unknown) | null;
  onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null;
}

export interface PhysicsWorkerClientOptions {
  requestTimeoutMs?: number;
  disposeTimeoutMs?: number;
  onCallbackError?: (error: unknown) => void;
}

interface PendingRequest {
  type: WorkerRequestType;
  requestId: string;
  runId?: string;
  episodeEpoch?: number;
  sweepSink?: SweepEventSink;
  episodeSink?: EpisodeEventSink;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: ProtocolException) => void;
  timeout: ReturnType<typeof setTimeout> | null;
}

interface CachedSuccess { ok: true; value: unknown }
interface CachedFailure { ok: false; error: ProtocolException }
type CachedResponse = CachedSuccess | CachedFailure;

type ClientRequestType = Exclude<WorkerRequestType, 'init' | 'dispose'>;

export interface ClientRequestOptions {
  requestId?: string;
  transfer?: Transferable[];
  timeoutMs?: number;
}

const RESPONSE_TYPES = new Set<WorkerResponseType>([
  'ready',
  'feasibilityResult',
  'episodeProgress',
  'episodeComplete',
  'episodeCancelled',
  'replayExported',
  'selfTestReport',
  'sweepProgress',
  'sweepCell',
  'sweepResult',
  'sweepCancelled',
  'sweepGridPrepared',
  'sweepCellFastResult',
  'sweepGridDisposed',
  'disposed',
  'error',
]);

function nonEmpty(value: string, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtocolException('E_BAD_MESSAGE', `${path} must not be empty`);
  }
  return value;
}

export const MAX_CACHED_RESPONSES = 128;
export const MAX_TIMED_OUT_REQUEST_IDS = 256;

export class PhysicsWorkerClient implements PhysicsBackend {
  private readonly worker: WorkerEndpoint;
  private readonly options: PhysicsWorkerClientOptions;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly responseCache = new Map<string, CachedResponse>();
  private readonly timedOutRequestIds = new Set<string>();
  private readonly sweepRequests = new Map<string, string>();
  private readonly episodeRequests = new Map<number, string>();
  private sessionId: string | null = null;
  private epoch = 0;
  private seq = 0;
  private workerSeq = 0;
  private requestCounter = 0;
  private ready = false;
  private initializing = false;
  private disposed = false;
  private disposing = false;
  private disposePromise: Promise<void> | null = null;
  private activeSweepRunId: string | null = null;

  constructor(worker: WorkerEndpoint, options: PhysicsWorkerClientOptions = {}) {
    this.worker = worker;
    this.options = options;
    this.worker.onmessage = (event) => this.onMessage(event.data);
    this.worker.onerror = (event) => {
      this.fault(new ProtocolException('E_INTERNAL', 'Physics Worker error', {
        details: { message: event.message },
        cause: event.error,
      }));
    };
    this.worker.onmessageerror = () => {
      this.fault(new ProtocolException('E_BAD_MESSAGE', 'Physics Worker message deserialization failed', {
        fatal: true,
      }));
    };
  }

  get isReady(): boolean {
    return this.ready && !this.disposed && !this.disposing;
  }

  async init(options: PhysicsInit): Promise<BackendReady> {
    if (this.disposed || this.disposing) {
      throw new ProtocolException('E_DISPOSED', 'Physics backend is disposed');
    }
    if (this.initializing || this.ready) {
      throw new ProtocolException('E_BUSY', 'Physics backend is already initialized');
    }
    const validated: WorkerInitPayload = validatePhysicsInit(options);
    this.initializing = true;
    this.sessionId = validated.sessionId;
    this.epoch = validated.epoch;
    const transfer: Transferable[] = validated.transport?.mode === 'transferable'
      ? [...validated.transport.core, ...validated.transport.extension]
      : [];
    try {
      return await this.sendRequest<BackendReady>('init', validated, {
        transfer,
        allowNotReady: true,
      });
    } catch (error) {
      const protocolError = asProtocolException(error, 'E_WASM_INIT', {
        sessionId: this.sessionId,
        requestId: null,
      });
      this.initializing = false;
      if (protocolError.fatal) this.fault(protocolError);
      throw protocolError;
    }
  }

  evaluateFeasibility(request: FeasibilityEvalRequest): Promise<FeasibilityReportV1> {
    validateFeasibilityEvalRequest(request);
    return this.request<FeasibilityReportV1>('evaluateFeasibility', request);
  }

  solveEpisode(
    request: EpisodeSolveRequest,
    sink?: EpisodeEventSink,
  ): Promise<EpisodeSolveComplete | EpisodeCancelAck> {
    validateEpisodeSolveRequest(request);
    if (sink !== undefined && (typeof sink !== 'object' || sink === null || typeof sink.onProgress !== 'function')) {
      return Promise.reject(new ProtocolException('E_BAD_MESSAGE', 'Episode sink requires onProgress'));
    }
    return this.sendRequest<EpisodeSolveComplete | EpisodeCancelAck>('episodeSolve', request, {
      episodeEpoch: request.episodeEpoch,
      ...(sink ? { episodeSink: sink } : {}),
    });
  }

  cancelEpisode(episodeEpoch: number): Promise<EpisodeCancelAck> {
    if (!Number.isSafeInteger(episodeEpoch) || episodeEpoch < 0) {
      return Promise.reject(new ProtocolException('E_BAD_MESSAGE', 'episodeEpoch must be a non-negative safe integer'));
    }
    return this.request<EpisodeCancelAck>('episodeCancel', { episodeEpoch });
  }

  decodeReplay(request: EpisodeDecodeReplayRequest): Promise<EpisodeSolveComplete> {
    validateEpisodeDecodeReplayRequest(request);
    return this.request<EpisodeSolveComplete>('episodeDecodeReplay', request, {
      transfer: [request.data],
    });
  }

  exportReplay(request: EpisodeExportReplayRequest): Promise<ReplayExportResult> {
    validateEpisodeExportReplayRequest(request);
    return this.request<ReplayExportResult>('episodeExportReplay', request);
  }

  runSelfTests(input: PhysicsInputV1): Promise<SelfTestReport> {
    validatePhysicsInput(input);
    return this.request<SelfTestReport>('selfTests', { input });
  }

  async startSweep(request: SweepRequest, sink: SweepEventSink): Promise<SweepResult> {
    validateSweepRequest(request);
    if (this.activeSweepRunId !== null) {
      throw new ProtocolException('E_BUSY', 'A sweep is already active');
    }
    if (
      typeof sink !== 'object'
      || sink === null
      || typeof sink.onProgress !== 'function'
      || typeof sink.onCell !== 'function'
    ) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Sweep sink requires onProgress and onCell');
    }
    this.activeSweepRunId = request.runId;
    try {
      return await this.sendRequest<SweepResult>('sweepStart', request, {
        runId: request.runId,
        sweepSink: sink,
      });
    } catch (error) {
      if (this.activeSweepRunId === request.runId) this.activeSweepRunId = null;
      this.sweepRequests.delete(request.runId);
      throw error;
    }
  }

  cancelSweep(runId: string): Promise<SweepCancelAck> {
    nonEmpty(runId, 'runId');
    return this.request<SweepCancelAck>('sweepCancel', { runId });
  }

  prepareSweepGrid(request: SweepRequest, inputHash: Sha256Hex): Promise<string> {
    validateSweepRequest(request);
    nonEmpty(inputHash, 'inputHash');
    return this.request<SweepGridPreparedResult>('sweepGridPrepare', {
      request,
      inputHash,
    }).then((result) => result.gridId);
  }

  async runSweepCellFast(gridId: string, cellIndex: number, cellCount = 1): Promise<Float64Array> {
    nonEmpty(gridId, 'gridId');
    if (!Number.isSafeInteger(cellIndex) || cellIndex < 0) {
      throw new ProtocolException('E_SWEEP_INVALID', 'cellIndex must be a non-negative safe integer');
    }
    if (!Number.isSafeInteger(cellCount) || cellCount < 1 || cellCount > 32) {
      throw new ProtocolException('E_SWEEP_INVALID', 'cellCount must be an integer in [1, 32]');
    }
    const payload = cellCount > 1 ? { gridId, cellIndex, cellCount } : { gridId, cellIndex };
    const result = await this.request<SweepCellFastResult>('sweepCellFast', payload);
    if (
      !(result.words instanceof ArrayBuffer)
      || (result.words as ArrayBuffer & { detached?: boolean }).detached === true
      || result.words.byteLength % F64_BYTES !== 0
    ) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        'sweepCellFastResult words must be an 8-byte-aligned ArrayBuffer',
      );
    }
    return new Float64Array(result.words);
  }

  async disposeSweepGrid(gridId: string): Promise<void> {
    nonEmpty(gridId, 'gridId');
    await this.request<null>('sweepGridDispose', { gridId });
  }

  request<T>(type: ClientRequestType, payload: unknown, options: ClientRequestOptions = {}): Promise<T> {
    if (this.disposed || this.disposing) {
      return Promise.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposed'));
    }
    if (!this.ready) {
      return Promise.reject(new ProtocolException('E_NOT_READY', 'Physics backend is not initialized'));
    }
    return this.sendRequest<T>(type, payload, options);
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    if (this.disposed) return Promise.resolve();
    if (!this.sessionId || (!this.ready && !this.initializing)) {
      this.finalize();
      return Promise.resolve();
    }
    this.disposing = true;
    for (const [requestId, pending] of this.pending) {
      if (pending.type !== 'dispose') {
        this.pending.delete(requestId);
        this.clearTimeout(pending);
        this.cleanupRequestIndices(pending);
        pending.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposing'));
      }
    }
    const request = this.sendRequest<null>('dispose', null, {
      timeoutMs: this.options.disposeTimeoutMs ?? 5000,
      allowNotReady: true,
    }).then(
      () => undefined,
      () => undefined,
    ).finally(() => this.finalize());
    this.disposePromise = request;
    return request;
  }

  private sendRequest<T>(
    type: WorkerRequestType,
    payload: unknown,
    internal: ClientRequestOptions & {
      runId?: string;
      episodeEpoch?: number;
      sweepSink?: SweepEventSink;
      episodeSink?: EpisodeEventSink;
      allowNotReady?: boolean;
    } = {},
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposed'));
    }
    if ((!this.ready || this.disposing) && !internal.allowNotReady) {
      return Promise.reject(new ProtocolException(
        this.disposing ? 'E_DISPOSED' : 'E_NOT_READY',
        this.disposing ? 'Physics backend is disposing' : 'Physics backend is not initialized',
      ));
    }
    if (!this.sessionId) {
      return Promise.reject(new ProtocolException('E_NOT_READY', 'Missing physics session'));
    }
    const nextSeq = this.seq + 1;
    const requestId = internal.requestId ?? `${this.sessionId}:${nextSeq}:${++this.requestCounter}`;
    const bypassCache = CACHE_BYPASS_REQUEST_TYPES.has(type);
    const duplicatePending = this.pending.get(requestId);
    if (duplicatePending) return duplicatePending.promise as Promise<T>;
    if (!bypassCache) {
      const cached = this.responseCache.get(requestId);
      if (cached) {
        if (cached.ok) return Promise.resolve(cached.value as T);
        return Promise.reject(cached.error);
      }
    }

    let resolve!: (value: unknown) => void;
    let reject!: (error: ProtocolException) => void;
    const promise = new Promise<unknown>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    const pending: PendingRequest = {
      type,
      requestId,
      promise,
      resolve,
      reject,
      timeout: null,
    };
    if (internal.runId !== undefined) pending.runId = internal.runId;
    if (internal.episodeEpoch !== undefined) pending.episodeEpoch = internal.episodeEpoch;
    if (internal.sweepSink) pending.sweepSink = internal.sweepSink;
    if (internal.episodeSink) pending.episodeSink = internal.episodeSink;
    this.pending.set(requestId, pending);
    if (internal.runId !== undefined) this.sweepRequests.set(internal.runId, requestId);
    if (internal.episodeEpoch !== undefined) this.episodeRequests.set(internal.episodeEpoch, requestId);
    this.seq = nextSeq;
    const message: WorkerRequest = {
      protocol: WORKER_PROTOCOL,
      sessionId: this.sessionId,
      seq: this.seq,
      requestId,
      epoch: this.epoch,
      type,
      payload,
    };
    const timeoutMs = internal.timeoutMs ?? this.options.requestTimeoutMs ?? 0;
    if (timeoutMs > 0) {
      pending.timeout = setTimeout(() => {
        if (this.pending.get(requestId) !== pending) return;
        this.rememberTimedOutRequest(requestId);
        const error = new ProtocolException('E_IO', `Worker request timed out: ${type}`, {
          sessionId: this.sessionId,
          requestId,
          fatal: false,
        });
        this.rejectPending(pending, error, true);
        if (type === 'dispose') this.finalize();
      }, timeoutMs);
    }
    try {
      this.worker.postMessage(message, internal.transfer ?? []);
    } catch (error) {
      this.pending.delete(requestId);
      this.clearTimeout(pending);
      this.cleanupRequestIndices(pending);
      reject(asProtocolException(error, 'E_BAD_MESSAGE', { sessionId: this.sessionId, requestId }));
    }
    return promise as Promise<T>;
  }

  private onMessage(value: unknown): void {
    if (this.disposed) return;
    try {
      if (typeof value === 'object' && value !== null) {
        const candidate = value as { sessionId?: unknown; epoch?: unknown };
        if (
          (typeof candidate.sessionId === 'string' && candidate.sessionId !== this.sessionId)
          || (typeof candidate.epoch === 'number' && candidate.epoch !== this.epoch)
        ) {
          return;
        }
      }
      const envelope = validateWorkerEnvelope(value);
      if (envelope.sessionId !== this.sessionId || envelope.epoch !== this.epoch) return;
      if (this.workerSeq > 0 && envelope.seq !== this.workerSeq + 1) {
        throw new ProtocolException('E_BAD_SEQUENCE', 'Worker event sequence is not strictly increasing', {
          sessionId: envelope.sessionId,
          requestId: envelope.requestId,
          fatal: true,
        });
      }
      this.workerSeq = envelope.seq;
      const message = value as WorkerResponse;
      if (!RESPONSE_TYPES.has(message.type)) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Unknown Worker response type', { fatal: true });
      }
      if (this.disposing) {
        if (message.type === 'disposed') {
          this.onRequestResponse(message);
        } else if (message.type === 'error') {
          this.onError(message);
        }
        return;
      }
      switch (message.type) {
        case 'error':
          this.onError(message);
          break;
        case 'episodeProgress':
          this.onEpisodeProgress(message.payload);
          break;
        case 'sweepProgress':
          this.onSweepProgress(message.payload);
          break;
        case 'sweepCell':
          this.onSweepCell(message.payload);
          break;
        case 'sweepResult':
          this.onSweepResult(message);
          break;
        default:
          this.onRequestResponse(message);
          break;
      }
    } catch (error) {
      this.fault(asProtocolException(error, 'E_BAD_MESSAGE', {
        sessionId: this.sessionId,
        fatal: true,
      }));
    }
  }

  private onError(message: WorkerResponse): void {
    let resolvedRequestId: string | null = message.requestId;
    let error: ProtocolException;
    try {
      const data = validateProtocolError(message.payload);
      resolvedRequestId = data.requestId ?? message.requestId;
      error = asProtocolException(data, 'E_INTERNAL', {
        sessionId: this.sessionId,
        requestId: resolvedRequestId,
      });
    } catch (validationError) {
      const base = asProtocolException(validationError, 'E_BAD_MESSAGE', {
        sessionId: this.sessionId,
        requestId: resolvedRequestId,
      });
      error = resolvedRequestId === null
        ? new ProtocolException(base.code, base.message, {
            sessionId: this.sessionId,
            requestId: null,
            fatal: true,
            details: base.details,
            cause: validationError,
          })
        : base;
    }
    const pending = resolvedRequestId ? this.pending.get(resolvedRequestId) : undefined;
    if (pending) this.rejectPending(pending, error, true);
    if (!pending && resolvedRequestId) {
      this.timedOutRequestIds.delete(resolvedRequestId);
    }
    if (error.fatal) this.fault(error);
  }

  private onEpisodeProgress(value: unknown): void {
    const chunk = validateEpisodeProgressChunk(value);
    const requestId = this.episodeRequests.get(chunk.episodeEpoch);
    if (!requestId) return;
    const pending = this.pending.get(requestId);
    const sink = pending?.episodeSink;
    if (!sink) return;
    this.invokeSinkCallback(() => sink.onProgress(chunk));
  }

  private onRequestResponse(message: WorkerResponse): void {
    const requestId = message.requestId;
    if (!requestId) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Response is missing requestId', { fatal: true });
    }
    const pending = this.pending.get(requestId);
    if (!pending) {
      if (this.timedOutRequestIds.delete(requestId)) return;
      if (this.responseCache.has(requestId)) return;
      throw new ProtocolException('E_BAD_SEQUENCE', 'Response has no pending request', { fatal: true });
    }
    let result: unknown;
    switch (message.type) {
      case 'ready':
        if (pending.type !== 'init') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected ready response', { fatal: true });
        }
        result = validateBackendReady(message.payload, {
          sessionId: this.sessionId ?? '',
          epoch: this.epoch,
        });
        this.ready = true;
        this.initializing = false;
        break;
      case 'feasibilityResult':
        if (pending.type !== 'evaluateFeasibility') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected feasibilityResult response', { fatal: true });
        }
        result = validateFeasibilityReport(message.payload);
        break;
      case 'episodeComplete':
        if (pending.type !== 'episodeSolve' && pending.type !== 'episodeDecodeReplay') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected episodeComplete response', { fatal: true });
        }
        result = validateEpisodeSolveComplete(message.payload);
        break;
      case 'episodeCancelled':
        if (pending.type !== 'episodeSolve' && pending.type !== 'episodeCancel') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected episodeCancelled response', { fatal: true });
        }
        result = validateEpisodeCancelAck(message.payload);
        break;
      case 'replayExported':
        if (pending.type !== 'episodeExportReplay') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected replayExported response', { fatal: true });
        }
        result = validateReplayExportResult(message.payload);
        break;
      case 'selfTestReport':
        if (pending.type !== 'selfTests') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected selfTestReport response', { fatal: true });
        }
        result = validateSelfTestReport(message.payload);
        break;
      case 'sweepCancelled':
        if (pending.type !== 'sweepCancel') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepCancelled response', { fatal: true });
        }
        result = validateSweepCancelAck(message.payload);
        break;
      case 'sweepGridPrepared':
        if (pending.type !== 'sweepGridPrepare') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepGridPrepared response', { fatal: true });
        }
        if (
          typeof message.payload !== 'object'
          || message.payload === null
          || typeof (message.payload as { gridId?: unknown }).gridId !== 'string'
          || !(message.payload as { gridId: string }).gridId
        ) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepGridPrepared requires a non-empty gridId', { fatal: true });
        }
        result = message.payload;
        break;
      case 'sweepCellFastResult': {
        if (pending.type !== 'sweepCellFast') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepCellFastResult response', { fatal: true });
        }
        const cellPayload = message.payload as { cellIndex?: unknown; words?: unknown } | null;
        const words = cellPayload?.words;
        if (
          typeof cellPayload !== 'object'
          || cellPayload === null
          || typeof cellPayload.cellIndex !== 'number'
          || !Number.isSafeInteger(cellPayload.cellIndex)
          || cellPayload.cellIndex < 0
          || !(words instanceof ArrayBuffer)
          || (words as ArrayBuffer & { detached?: boolean }).detached === true
          || words.byteLength % F64_BYTES !== 0
        ) {
          throw new ProtocolException(
            'E_BAD_MESSAGE',
            'sweepCellFastResult requires non-negative safe integer cellIndex and 8-byte-aligned words ArrayBuffer',
            { fatal: true },
          );
        }
        result = cellPayload;
        break;
      }
      case 'sweepGridDisposed':
        if (pending.type !== 'sweepGridDispose') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepGridDisposed response', { fatal: true });
        }
        result = null;
        break;
      case 'disposed':
        if (pending.type !== 'dispose') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected disposed response', { fatal: true });
        }
        result = null;
        break;
      default:
        throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${message.type} response for ${pending.type}`, {
          fatal: true,
        });
    }
    this.resolvePending(pending, result);
    if (pending.type === 'dispose') this.finalize();
  }

  private onSweepProgress(value: unknown): void {
    const event = validateSweepProgress(value);
    const pending = this.pendingForSweep(event.runId);
    const sink = pending?.sweepSink;
    if (!sink) return;
    this.invokeSinkCallback(() => sink.onProgress(event));
  }

  private onSweepCell(value: unknown): void {
    const event = validateSweepCell(value);
    const pending = this.pendingForSweep(event.runId);
    const sink = pending?.sweepSink;
    if (!sink) return;
    this.invokeSinkCallback(() => sink.onCell(event));
  }

  private invokeSinkCallback(invoke: () => void): void {
    try {
      invoke();
    } catch (error) {
      try {
        this.options.onCallbackError?.(error);
      } catch {
      }
    }
  }

  private onSweepResult(message: WorkerResponse): void {
    const requestId = message.requestId;
    const runId = typeof message.payload === 'object' && message.payload !== null
      ? (message.payload as { runId?: unknown }).runId
      : undefined;
    if (typeof runId !== 'string') {
      throw new ProtocolException('E_BAD_MESSAGE', 'Sweep result is missing runId', { fatal: true });
    }
    const startRequestId = this.sweepRequests.get(runId);
    const pending = (startRequestId ? this.pending.get(startRequestId) : undefined)
      ?? (requestId ? this.pending.get(requestId) : undefined);
    if (!pending) {
      if (requestId) this.timedOutRequestIds.delete(requestId);
      return;
    }
    const result = validateSweepResult(message.payload);
    if (result.runId !== runId) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Sweep result runId mismatch', { fatal: true });
    }
    this.resolvePending(pending, result);
    if (requestId && requestId !== pending.requestId) {
      const cancellation = this.pending.get(requestId);
      if (cancellation?.type === 'sweepCancel') {
        this.resolvePending(cancellation, { runId, cancelled: result.status === 'cancelled' });
      }
    }
  }

  private pendingForSweep(runId: string): PendingRequest | undefined {
    const requestId = this.sweepRequests.get(runId);
    return requestId ? this.pending.get(requestId) : undefined;
  }

  private cleanupRequestIndices(pending: PendingRequest): void {
    if (pending.runId !== undefined) {
      if (this.sweepRequests.get(pending.runId) === pending.requestId) {
        this.sweepRequests.delete(pending.runId);
      }
      if (this.activeSweepRunId === pending.runId) this.activeSweepRunId = null;
    }
    if (pending.episodeEpoch !== undefined) {
      if (this.episodeRequests.get(pending.episodeEpoch) === pending.requestId) {
        this.episodeRequests.delete(pending.episodeEpoch);
      }
    }
  }

  private resolvePending(pending: PendingRequest, value: unknown): void {
    if (!this.pending.delete(pending.requestId)) return;
    this.clearTimeout(pending);
    this.cleanupRequestIndices(pending);
    if (!CACHE_BYPASS_REQUEST_TYPES.has(pending.type)) {
      this.rememberResponse(pending.requestId, { ok: true, value });
    }
    pending.resolve(value);
  }

  get cachedResponseCount(): number {
    return this.responseCache.size;
  }

  get timedOutRequestCount(): number {
    return this.timedOutRequestIds.size;
  }

  private rememberResponse(requestId: string, response: CachedResponse): void {
    if (this.responseCache.has(requestId)) {
      this.responseCache.delete(requestId);
    } else if (this.responseCache.size >= MAX_CACHED_RESPONSES) {
      const oldest = this.responseCache.keys().next().value;
      if (oldest !== undefined) this.responseCache.delete(oldest);
    }
    this.responseCache.set(requestId, response);
  }

  private rememberTimedOutRequest(requestId: string): void {
    if (this.timedOutRequestIds.has(requestId)) {
      this.timedOutRequestIds.delete(requestId);
    } else if (this.timedOutRequestIds.size >= MAX_TIMED_OUT_REQUEST_IDS) {
      const oldest = this.timedOutRequestIds.values().next().value;
      if (oldest !== undefined) this.timedOutRequestIds.delete(oldest);
    }
    this.timedOutRequestIds.add(requestId);
  }

  private rejectPending(pending: PendingRequest, error: ProtocolException, cache: boolean): void {
    if (!this.pending.delete(pending.requestId)) return;
    this.clearTimeout(pending);
    this.cleanupRequestIndices(pending);
    if (cache && !CACHE_BYPASS_REQUEST_TYPES.has(pending.type)) {
      this.rememberResponse(pending.requestId, { ok: false, error });
    }
    pending.reject(error);
  }

  private clearTimeout(pending: PendingRequest): void {
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
  }

  private fault(error: ProtocolException): void {
    if (this.disposed) return;
    for (const pending of this.pending.values()) {
      this.clearTimeout(pending);
      pending.reject(error);
    }
    this.pending.clear();
    this.responseCache.clear();
    this.timedOutRequestIds.clear();
    this.sweepRequests.clear();
    this.episodeRequests.clear();
    this.activeSweepRunId = null;
    this.finalize();
  }

  private finalize(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposing = false;
    this.ready = false;
    this.initializing = false;
    for (const pending of this.pending.values()) {
      this.clearTimeout(pending);
      pending.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposed'));
    }
    this.pending.clear();
    this.responseCache.clear();
    this.timedOutRequestIds.clear();
    this.sweepRequests.clear();
    this.episodeRequests.clear();
    this.activeSweepRunId = null;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.onmessageerror = null;
    this.worker.terminate();
  }
}
