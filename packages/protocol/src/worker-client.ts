import type {
  BackendCommand, BackendReady, CommandAck, ConfigAck, ExportReplayOptions, FrameView,
  InputAck, OpenReplayRequest, PhysicsBackend, PhysicsInit, ReplayExportResult,
  ReplaySeriesData, ReplaySessionInfo, RevisionToken, SelfTestExpected, SelfTestReport,
  SweepApplyAck, SweepCellApplyRequest, SweepEventSink, SweepRequestV1, SweepResultV1,
  TelemetrySampleBatch, TelemetrySnapshotV1, TransportInit, TrimResponse,
} from './backend';
import type { ConditionV3, InputPatch, SetupV3, SpecV3 } from './schema';
import type { TelemetrySampleStride } from './frame-layout';
import { ProtocolException, asProtocolException } from './errors';
import type {
  FrameMessagePayload, PlaybackRateSetPayload, RecycleMessagePayload, SweepCellFastResult,
  SweepGridPreparedResult, WorkerRequest, WorkerRequestType, WorkerResponse, WorkerResponseType,
} from './messages';
import { CACHE_BYPASS_REQUEST_TYPES, WORKER_PROTOCOL } from './messages';
import { TelemetrySampleRing } from './telemetry-ring';
import { TransferableFrameConsumer, createTransferableBufferPairs } from './transferable';
import {
  isSharedTransportAvailable as sharedAvailable,
  validateBackendReady, validateCommandAck, validateExportReplayOptions, validateInputPatch,
  validateOpenReplayRequest, validatePhysicsInit, validatePlaybackRate, validateProtocolError,
  validateReplayClosedPayload, validateReplayExportResult, validateReplaySeriesData, validateReplaySessionInfo,
  validateRevisionToken, validateSelfTestExpected, validateSelfTestReport, validateSweepCell,
  validateSweepCellApplyRequest, validateSweepProgress, validateSweepRequest,
  validateSweepResult, validateTelemetrySamplesPayload, validateTelemetrySnapshot,
  validateTransportInit, validateTrimResponse, validateWorkerEnvelope,
} from './validation';
import { createSharedFrameBuffer as createBuffer, SharedFrameConsumer as Consumer } from './shared';

export type TransportPreference = 'auto' | 'shared' | 'transferable';
export type PhysicsWorkerInit = Omit<PhysicsInit, 'transport'> & {
  transport?: TransportInit | TransportPreference;
};

export interface WorkerEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null;
  onerror: ((event: ErrorEvent) => unknown) | null;
  onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null;
}

export interface PhysicsWorkerClientOptions {
  crossOriginIsolated?: boolean;
  requestTimeoutMs?: number;
  disposeTimeoutMs?: number;
  telemetrySampleWordCount?: TelemetrySampleStride;
}

interface PendingRequest {
  type: WorkerRequestType;
  requestId: string;
  command?: BackendCommand;
  runId?: string;
  sink?: SweepEventSink;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: ProtocolException) => void;
  timeout: ReturnType<typeof setTimeout> | null;
}

interface CachedSuccess { ok: true; value: unknown }
interface CachedFailure { ok: false; error: ProtocolException }
type CachedResponse = CachedSuccess | CachedFailure;

type ClientRequestType = Exclude<WorkerRequestType, 'init' | 'recycle' | 'dispose'>;

export interface ClientRequestOptions {
  requestId?: string;
  command?: BackendCommand;
  transfer?: Transferable[];
  timeoutMs?: number;
}

const RESPONSE_TYPES = new Set<WorkerResponseType>([
  'ack', 'event', 'disposed', 'playbackRateSet', 'frame', 'telemetrySamples',
  'snapshot', 'replayOpened', 'replayClosed', 'replayExported', 'replaySeriesResult',
  'selfTestReport', 'sweepProgress', 'sweepCell', 'sweepResult', 'sweepResultRegistered',
  'sweepGridPrepared', 'sweepCellFastResult', 'sweepGridDisposed',
  'episodeProgress', 'episodeComplete', 'episodeCancelled', 'error',
]);
const CONTROL_COMMANDS = new Set<BackendCommand>([
  'play', 'pause', 'resume', 'stepForward', 'stepBackward', 'reset', 'resetDynamics', 'stopExcitation',
]);

function duplicateResponse(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && 'applied' in value
      && typeof (value as { applied?: unknown }).applied === 'boolean') {
    return { ...value, applied: false };
  }
  return value;
}

function nonEmpty(value: string, path: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ProtocolException('E_BAD_MESSAGE', `${path} must not be empty`);
  }
  return value;
}

export const MAX_CACHED_RESPONSES = 128;
export const MAX_TIMED_OUT_REQUEST_IDS = 256;

/** Worker-backed PhysicsBackend. Frame traffic never uses JSON or structured cloning of payloads. */
export class PhysicsWorkerClient implements PhysicsBackend {
  private readonly worker: WorkerEndpoint;
  private readonly options: PhysicsWorkerClientOptions;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly responseCache = new Map<string, CachedResponse>();
  private readonly timedOutRequestIds = new Set<string>();
  private readonly sweepRequests = new Map<string, string>();
  private readonly telemetryRing: TelemetrySampleRing;
  private shared: Consumer | null = null;
  private transferable: TransferableFrameConsumer | null = null;
  private sessionId: string | null = null;
  private epoch = 0;
  private seq = 0;
  private workerSeq = 0;
  private requestCounter = 0;
  private transportMode: 'shared' | 'transferable' | null = null;
  private currentRevisions: RevisionToken = { geometryRevision: 0, setupRevision: 0 };
  private backendRunning = false;
  private ready = false;
  private initializing = false;
  private disposed = false;
  private disposing = false;
  private disposePromise: Promise<void> | null = null;
  private activeSweepRunId: string | null = null;

  constructor(worker: WorkerEndpoint, options: PhysicsWorkerClientOptions = {}) {
    this.worker = worker;
    this.options = options;
    this.telemetryRing = new TelemetrySampleRing(undefined, options.telemetrySampleWordCount);
    this.worker.onmessage = (event) => this.onMessage(event.data);
    this.worker.onerror = (event) => {
      this.fault(new ProtocolException('E_INTERNAL', 'Physics Worker error', {
        details: { message: event.message }, cause: event.error,
      }));
    };
    this.worker.onmessageerror = () => {
      this.fault(new ProtocolException('E_BAD_MESSAGE', 'Physics Worker message deserialization failed', {
        fatal: true,
      }));
    };
  }

  get revisions(): RevisionToken {
    return { ...this.currentRevisions };
  }

  get isReady(): boolean {
    return this.ready && !this.disposed && !this.disposing;
  }

  get isRunning(): boolean {
    return this.ready && !this.disposed && !this.disposing && this.backendRunning;
  }

  async init(options: PhysicsWorkerInit): Promise<BackendReady> {
    if (this.disposed || this.disposing) throw new ProtocolException('E_DISPOSED', 'Physics backend is disposed');
    if (this.initializing || this.ready) throw new ProtocolException('E_BUSY', 'Physics backend is already initialized');
    const sessionId = nonEmpty(options.sessionId, 'init.sessionId');
    this.initializing = true;
    this.sessionId = sessionId;
    this.epoch = options.epoch;
    const preference = options.transport ?? 'auto';
    const automatic = preference === 'auto';
    let transport: TransportInit;
    try {
      transport = this.resolveTransport(preference, options.epoch);
      const init = { ...options, transport } as PhysicsInit;
      validatePhysicsInit(init);
      return await this.sendInit(init, transport);
    } catch (error) {
      const protocolError = asProtocolException(error, 'E_WASM_INIT', {
        sessionId: this.sessionId, requestId: null,
      });
      if (automatic && this.transportMode === 'shared' && protocolError.code === 'E_SAB_UNAVAILABLE') {
        this.shared?.dispose();
        this.shared = null;
        this.transportMode = null;
        try {
          transport = this.resolveTransport('transferable', options.epoch);
          const init = { ...options, transport } as PhysicsInit;
          validatePhysicsInit(init);
          return await this.sendInit(init, transport);
        } catch (fallbackError) {
          const fallbackProtocolError = asProtocolException(fallbackError, 'E_WASM_INIT', {
            sessionId: this.sessionId, requestId: null,
          });
          this.initializing = false;
          this.transferable?.dispose();
          this.transferable = null;
          this.transportMode = null;
          if (fallbackProtocolError.fatal) this.fault(fallbackProtocolError);
          throw fallbackProtocolError;
        }
      }
      this.initializing = false;
      if (protocolError.fatal) {
        this.fault(protocolError);
      } else {
        this.shared?.dispose();
        this.transferable?.dispose();
      }
      this.shared = null;
      this.transferable = null;
      this.transportMode = null;
      throw protocolError;
    }
  }

  configure(
    patch: { spec?: Partial<SpecV3>; setup?: Partial<SetupV3>; condition?: Partial<ConditionV3> },
    expected: RevisionToken,
  ): Promise<ConfigAck> {
    if (typeof patch !== 'object' || patch === null) {
      return Promise.reject(new ProtocolException('E_BAD_CONFIG', 'Configure patch must be an object'));
    }
    validateRevisionToken(expected, 'expected');
    return this.request<ConfigAck>('configure', { patch, expected }, { command: 'configure' });
  }

  setInput(patch: InputPatch): Promise<InputAck> {
    validateInputPatch(patch);
    return this.request<InputAck>('input', patch, { command: 'input' });
  }

  control(command: 'play' | 'pause' | 'resume' | 'stepForward' | 'stepBackward'
    | 'reset' | 'resetDynamics' | 'stopExcitation'): Promise<CommandAck> {
    if (!CONTROL_COMMANDS.has(command)) {
      return Promise.reject(new ProtocolException('E_BAD_MESSAGE', 'Unsupported control command'));
    }
    return this.request<CommandAck>('control', { command }, { command });
  }

  async setPlaybackRate(rate: number): Promise<void> {
    const validated = validatePlaybackRate(rate);
    await this.request<PlaybackRateSetPayload>('setPlaybackRate', { rate: validated }, {
      command: 'setPlaybackRate',
    });
  }

  computeTrim(expected?: RevisionToken): Promise<TrimResponse> {
    if (expected) validateRevisionToken(expected, 'expected');
    return this.request<TrimResponse>('trim', { expected: expected ?? null }, { command: 'trim' });
  }

  readLatestFrame(): FrameView | null {
    if (this.disposed || this.disposing) throw new ProtocolException('E_DISPOSED', 'Physics backend is disposed');
    if (!this.ready) throw new ProtocolException('E_NOT_READY', 'Physics backend is not initialized');
    if (this.transportMode === 'shared') {
      if (!this.shared) throw new ProtocolException('E_INTERNAL', 'Shared consumer is absent');
      return this.shared.claimLatest();
    }
    if (!this.transferable) throw new ProtocolException('E_INTERNAL', 'Transferable consumer is absent');
    return this.transferable.readLatestFrame();
  }

  drainTelemetrySamples(): TelemetrySampleBatch | null {
    if (this.disposed || this.disposing) throw new ProtocolException('E_DISPOSED', 'Physics backend is disposed');
    if (!this.ready) throw new ProtocolException('E_NOT_READY', 'Physics backend is not initialized');
    return this.telemetryRing.drain();
  }

  captureSnapshot(): Promise<TelemetrySnapshotV1> {
    return this.request<TelemetrySnapshotV1>('snapshot', null, { command: 'snapshot' });
  }

  openReplay(request: OpenReplayRequest): Promise<ReplaySessionInfo> {
    validateOpenReplayRequest(request);
    const transfer: Transferable[] = request.source === 'fs01replay' ? [request.data] : [];
    return this.request<ReplaySessionInfo>('replayOpen', request, {
      command: 'replayOpen', transfer,
    });
  }

  seekReplay(replaySessionId: string, sampleIndex: number): Promise<ReplaySessionInfo> {
    nonEmpty(replaySessionId, 'replaySessionId');
    if (!Number.isSafeInteger(sampleIndex) || sampleIndex < 0) {
      return Promise.reject(new ProtocolException('E_BAD_MESSAGE', 'Invalid replay sample index'));
    }
    return this.request<ReplaySessionInfo>('replaySeek', { replaySessionId, sampleIndex }, { command: 'replaySeek' });
  }

  async closeReplay(replaySessionId: string): Promise<void> {
    nonEmpty(replaySessionId, 'replaySessionId');
    await this.request<null>('replayClose', { replaySessionId }, { command: 'replayClose' });
  }

  exportReplay(options?: ExportReplayOptions): Promise<ReplayExportResult> {
    const validated = validateExportReplayOptions(options);
    return this.request<ReplayExportResult>('replayExport', validated, { command: 'replayExport' });
  }

  readReplaySeries(replaySessionId: string): Promise<ReplaySeriesData> {
    nonEmpty(replaySessionId, 'replaySessionId');
    return this.request<ReplaySeriesData>('replaySeries', { replaySessionId }, {
      command: 'replaySeries',
    });
  }

  runSelfTests(expected?: SelfTestExpected): Promise<SelfTestReport> {
    const validated = expected !== undefined ? validateSelfTestExpected(expected) : null;
    return this.request<SelfTestReport>('selfTests', { expected: validated }, {
      command: 'selfTests',
    });
  }

  async startSweep(request: SweepRequestV1, sink: SweepEventSink): Promise<SweepResultV1> {
    validateSweepRequest(request);
    if (this.activeSweepRunId !== null) throw new ProtocolException('E_BUSY', 'A sweep is already active');
    if (typeof sink !== 'object' || sink === null
        || typeof sink.onProgress !== 'function' || typeof sink.onCell !== 'function') {
      throw new ProtocolException('E_BAD_MESSAGE', 'Sweep sink requires onProgress and onCell');
    }
    this.activeSweepRunId = request.runId;
    try {
      return await this.sendRequest<SweepResultV1>('sweepStart', request, {
        runId: request.runId, sink,
      });
    } catch (error) {
      if (this.activeSweepRunId === request.runId) this.activeSweepRunId = null;
      this.sweepRequests.delete(request.runId);
      throw error;
    }
  }

  async cancelSweep(runId: string): Promise<void> {
    nonEmpty(runId, 'runId');
    await this.request<null>('sweepCancel', { runId });
  }

  async registerSweepResult(
    request: SweepRequestV1,
    result: SweepResultV1,
    options?: { crossBackend?: boolean },
  ): Promise<void> {
    validateSweepRequest(request);
    validateSweepResult(result);
    if (options?.crossBackend !== undefined && typeof options.crossBackend !== 'boolean') {
      throw new ProtocolException('E_BAD_MESSAGE', 'sweepRegisterResult.crossBackend must be a boolean');
    }
    const payload = options?.crossBackend === true
      ? { request, result, crossBackend: true }
      : { request, result };
    await this.request<null>('sweepRegisterResult', payload);
  }

  applySweepCell(request: SweepCellApplyRequest): Promise<SweepApplyAck> {
    validateSweepCellApplyRequest(request);
    return this.request<SweepApplyAck>('sweepApply', request, { command: 'sweepApply' });
  }

  prepareSweepGrid(
    request: SweepRequestV1,
    physicsConfigHash: string,
    experimentConfigHash: string,
  ): Promise<string> {
    validateSweepRequest(request);
    nonEmpty(physicsConfigHash, 'physicsConfigHash');
    nonEmpty(experimentConfigHash, 'experimentConfigHash');
    return this.request<SweepGridPreparedResult>('sweepGridPrepare', {
      request, physicsConfigHash, experimentConfigHash,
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
    return new Float64Array(result.words);
  }

  async disposeSweepGrid(gridId: string): Promise<void> {
    nonEmpty(gridId, 'gridId');
    await this.request<null>('sweepGridDispose', { gridId });
  }

  request<T>(type: ClientRequestType, payload: unknown, options: ClientRequestOptions = {}): Promise<T> {
    if (this.disposed || this.disposing) return Promise.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposed'));
    if (!this.ready) return Promise.reject(new ProtocolException('E_NOT_READY', 'Physics backend is not initialized'));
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
        if (pending.runId) {
          this.sweepRequests.delete(pending.runId);
          if (this.activeSweepRunId === pending.runId) this.activeSweepRunId = null;
        }
        pending.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposing'));
      }
    }
    const request = this.sendRequest<null>('dispose', null, {
      command: 'dispose', timeoutMs: this.options.disposeTimeoutMs ?? 5000, allowNotReady: true,
    }).then(
      () => undefined,
      () => undefined,
    ).finally(() => this.finalize());
    this.disposePromise = request;
    return request;
  }

  private resolveTransport(preference: TransportPreference | TransportInit, epoch: number): TransportInit {
    if (typeof preference !== 'string') {
      validateTransportInit(preference, epoch);
      this.transportMode = preference.mode;
      if (preference.mode === 'shared') this.shared = new Consumer(preference.buffer, epoch);
      else this.transferable = new TransferableFrameConsumer((payload) => this.recycle(payload));
      return preference;
    }
    const crossOriginIsolated = this.options.crossOriginIsolated ?? globalThis.crossOriginIsolated === true;
    const shared = preference === 'shared'
      || (preference === 'auto' && sharedAvailable(crossOriginIsolated));
    if (preference === 'shared' && !sharedAvailable(crossOriginIsolated)) {
      throw new ProtocolException('E_SAB_UNAVAILABLE', 'Shared transport is unavailable');
    }
    if (shared) {
      const buffer = createBuffer(epoch);
      this.shared = new Consumer(buffer, epoch);
      this.transportMode = 'shared';
      return { mode: 'shared', buffer };
    }
    const pairs = createTransferableBufferPairs();
    this.transferable = new TransferableFrameConsumer((payload) => this.recycle(payload));
    this.transportMode = 'transferable';
    return { mode: 'transferable', core: pairs.core, extension: pairs.extension };
  }

  private sendInit(init: PhysicsInit, transport: TransportInit): Promise<BackendReady> {
    const transfer: Transferable[] = transport.mode === 'transferable'
      ? [...transport.core, ...transport.extension] : [];
    return this.sendRequest<BackendReady>('init', init, { transfer, allowNotReady: true });
  }

  private sendRequest<T>(type: WorkerRequestType, payload: unknown, internal: ClientRequestOptions & {
    command?: BackendCommand;
    runId?: string;
    sink?: SweepEventSink;
    allowNotReady?: boolean;
  } = {}): Promise<T> {
    if (this.disposed) return Promise.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposed'));
    if ((!this.ready || this.disposing) && !internal.allowNotReady) {
      return Promise.reject(new ProtocolException(this.disposing ? 'E_DISPOSED' : 'E_NOT_READY',
        this.disposing ? 'Physics backend is disposing' : 'Physics backend is not initialized'));
    }
    if (!this.sessionId) return Promise.reject(new ProtocolException('E_NOT_READY', 'Missing physics session'));
    const nextSeq = this.seq + 1;
    const requestId = internal.requestId ?? `${this.sessionId}:${nextSeq}:${++this.requestCounter}`;
    const bypassCache = CACHE_BYPASS_REQUEST_TYPES.has(type);
    const duplicatePending = this.pending.get(requestId);
    if (duplicatePending) return duplicatePending.promise.then(duplicateResponse) as Promise<T>;
    if (!bypassCache) {
      const cached = this.responseCache.get(requestId);
      if (cached) {
        if (cached.ok) return Promise.resolve(duplicateResponse(cached.value) as T);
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
      type, requestId, promise, resolve, reject, timeout: null,
    };
    if (internal.command) pending.command = internal.command;
    if (internal.runId) pending.runId = internal.runId;
    if (internal.sink) pending.sink = internal.sink;
    this.pending.set(requestId, pending);
    if (internal.runId) this.sweepRequests.set(internal.runId, requestId);
    this.seq = nextSeq;
    const message: WorkerRequest = {
      protocol: WORKER_PROTOCOL, sessionId: this.sessionId, seq: this.seq,
      requestId, epoch: this.epoch, type, payload,
    };
    const timeoutMs = internal.timeoutMs ?? this.options.requestTimeoutMs ?? 0;
    if (timeoutMs > 0) {
      pending.timeout = setTimeout(() => {
        if (this.pending.get(requestId) !== pending) return;
        this.rememberTimedOutRequest(requestId);
        const error = new ProtocolException('E_IO', `Worker request timed out: ${type}`, {
          sessionId: this.sessionId, requestId, fatal: false,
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
      if (pending.runId) this.sweepRequests.delete(pending.runId);
      reject(asProtocolException(error, 'E_BAD_MESSAGE', { sessionId: this.sessionId, requestId }));
    }
    return promise as Promise<T>;
  }

  private onMessage(value: unknown): void {
    if (this.disposed) return;
    try {
      if (typeof value === 'object' && value !== null) {
        const candidate = value as { sessionId?: unknown; epoch?: unknown };
        if ((typeof candidate.sessionId === 'string' && candidate.sessionId !== this.sessionId)
            || (typeof candidate.epoch === 'number' && candidate.epoch !== this.epoch)) return;
      }
      const envelope = validateWorkerEnvelope(value);
      if (envelope.sessionId !== this.sessionId || envelope.epoch !== this.epoch) return;
      if (this.workerSeq > 0 && envelope.seq !== this.workerSeq + 1) {
        throw new ProtocolException('E_BAD_SEQUENCE', 'Worker event sequence is not strictly increasing', {
          sessionId: envelope.sessionId, requestId: envelope.requestId, fatal: true,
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
          this.onError(message.payload);
        }
        return;
      }
      switch (message.type) {
        case 'frame': this.onFrame(message.payload as FrameMessagePayload); break;
        case 'telemetrySamples': this.onTelemetrySamples(message.payload); break;
        case 'error': this.onError(message.payload); break;
        case 'sweepProgress': this.onSweepProgress(message.payload); break;
        case 'sweepCell': this.onSweepCell(message.payload); break;
        case 'sweepResult': this.onSweepResult(message); break;
        default: this.onRequestResponse(message); break;
      }
    } catch (error) {
      this.fault(asProtocolException(error, 'E_BAD_MESSAGE', {
        sessionId: this.sessionId, fatal: true,
      }));
    }
  }

  private onFrame(payload: FrameMessagePayload): void {
    if (!this.ready || this.transportMode !== 'transferable' || !this.transferable) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected transferable frame', { fatal: true });
    }
    this.transferable.install(payload);
  }

  private onTelemetrySamples(value: unknown): void {
    if (!this.ready) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected telemetry samples before ready', { fatal: true });
    }
    const payload = validateTelemetrySamplesPayload(value, this.telemetryRing.sampleWordCount);
    this.telemetryRing.pushBuffer(payload.words, payload.experimentConfigHash, payload.reset);
  }

  private onError(value: unknown): void {
    const data = validateProtocolError(value);
    const error = asProtocolException(data, 'E_INTERNAL');
    const pending = data.requestId ? this.pending.get(data.requestId) : undefined;
    if (pending) this.rejectPending(pending, error, true);
    if (error.code === 'E_STALE_REVISION') this.updateRevisionFromDetails(error.details);
    if (!pending) {
      const timedOut = data.requestId ? this.timedOutRequestIds.delete(data.requestId) : false;
      if (!error.fatal && (timedOut || this.disposing)) return;
    }
    if (error.fatal || !pending) this.fault(error);
  }

  private onRequestResponse(message: WorkerResponse): void {
    const requestId = message.requestId;
    if (!requestId) throw new ProtocolException('E_BAD_MESSAGE', 'Response is missing requestId', { fatal: true });
    const pending = this.pending.get(requestId);
    if (!pending) {
      if (this.timedOutRequestIds.delete(requestId)) return;
      if (this.responseCache.has(requestId)) return;
      throw new ProtocolException('E_BAD_SEQUENCE', 'Response has no pending request', { fatal: true });
    }
    let result: unknown;
    switch (message.type) {
      case 'event':
        if (pending.type === 'sweepCancel') {
          result = null;
          break;
        }
        if (pending.type !== 'init') return;
        result = validateBackendReady(message.payload, {
          sessionId: this.sessionId ?? '', epoch: this.epoch,
          ...(this.transportMode ? { transport: this.transportMode } : {}),
        });
        this.ready = true;
        this.initializing = false;
        this.backendRunning = true;
        this.currentRevisions = (result as BackendReady).revisions;
        break;
      case 'ack':
        if (pending.type === 'trim') result = validateTrimResponse(message.payload, requestId);
        else {
          result = validateCommandAck(message.payload, {
            sessionId: this.sessionId ?? '', epoch: this.epoch, requestId,
            ...(pending.command ? { command: pending.command } : {}),
          });
          const ack = result as CommandAck;
          this.currentRevisions = ack.revisions;
          if (ack.command === 'play' || ack.command === 'resume') {
            this.backendRunning = true;
          } else if (ack.command === 'pause' || ack.command === 'stepForward') {
            this.backendRunning = false;
          }
        }
        break;
      case 'disposed':
        if (pending.type !== 'dispose') throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected disposed response', { fatal: true });
        result = null;
        break;
      case 'playbackRateSet':
        if (pending.type !== 'setPlaybackRate') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected playbackRateSet response', { fatal: true });
        }
        if (typeof message.payload !== 'object' || message.payload === null) {
          throw new ProtocolException('E_BAD_MESSAGE', 'playbackRateSet payload must be an object', { fatal: true });
        }
        validatePlaybackRate((message.payload as { rate?: unknown }).rate, 'playbackRateSet.rate');
        result = message.payload;
        break;
      case 'snapshot':
        if (pending.type !== 'snapshot') throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected snapshot response', { fatal: true });
        result = validateTelemetrySnapshot(message.payload);
        break;
      case 'replayOpened':
        if (pending.type !== 'replayOpen' && pending.type !== 'replaySeek') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected replayOpened response', { fatal: true });
        }
        result = validateReplaySessionInfo(message.payload, requestId);
        this.currentRevisions = (result as ReplaySessionInfo).revisions;
        this.backendRunning = false;
        break;
      case 'replayClosed': {
        if (pending.type !== 'replayClose') throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected replayClosed response', { fatal: true });
        const closed = validateReplayClosedPayload(message.payload);
        if (closed) {
          this.currentRevisions = closed.revisions;
          this.backendRunning = closed.running;
        }
        result = null;
        break;
      }
      case 'replayExported':
        if (pending.type !== 'replayExport') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected replayExported response', { fatal: true });
        }
        result = validateReplayExportResult(message.payload);
        break;
      case 'replaySeriesResult':
        if (pending.type !== 'replaySeries') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected replaySeriesResult response', { fatal: true });
        }
        result = validateReplaySeriesData(message.payload);
        break;
      case 'selfTestReport':
        if (pending.type !== 'selfTests') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected selfTestReport response', { fatal: true });
        }
        result = validateSelfTestReport(message.payload);
        break;
      case 'sweepGridPrepared':
        if (pending.type !== 'sweepGridPrepare') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepGridPrepared response', { fatal: true });
        }
        if (typeof message.payload !== 'object' || message.payload === null
            || typeof (message.payload as { gridId?: unknown }).gridId !== 'string'
            || !(message.payload as { gridId: string }).gridId) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepGridPrepared requires a non-empty gridId', { fatal: true });
        }
        result = message.payload;
        break;
      case 'sweepCellFastResult':
        if (pending.type !== 'sweepCellFast') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepCellFastResult response', { fatal: true });
        }
        if (typeof message.payload !== 'object' || message.payload === null
            || typeof (message.payload as { cellIndex?: unknown }).cellIndex !== 'number'
            || !((message.payload as { words?: unknown }).words instanceof ArrayBuffer)) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepCellFastResult requires cellIndex and words ArrayBuffer', { fatal: true });
        }
        result = message.payload;
        break;
      case 'sweepGridDisposed':
        if (pending.type !== 'sweepGridDispose') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepGridDisposed response', { fatal: true });
        }
        result = null;
        break;
      case 'sweepResultRegistered':
        if (pending.type !== 'sweepRegisterResult') {
          throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected sweepResultRegistered response', { fatal: true });
        }
        result = null;
        break;
      default:
        throw new ProtocolException('E_BAD_MESSAGE', `Invalid ${message.type} response for ${pending.type}`, { fatal: true });
    }
    this.resolvePending(pending, result);
    if (pending.type === 'dispose') this.finalize();
  }

  private onSweepProgress(value: unknown): void {
    const event = validateSweepProgress(value);
    const pending = this.pendingForSweep(event.runId);
    if (!pending) return;
    pending.sink?.onProgress(event);
  }

  private onSweepCell(value: unknown): void {
    const event = validateSweepCell(value);
    const pending = this.pendingForSweep(event.runId);
    if (!pending) return;
    pending.sink?.onCell(event);
  }

  private onSweepResult(message: WorkerResponse): void {
    const requestId = message.requestId;
    const runId = typeof message.payload === 'object' && message.payload !== null
      ? (message.payload as { runId?: unknown }).runId : undefined;
    if (typeof runId !== 'string') throw new ProtocolException('E_BAD_MESSAGE', 'Sweep result is missing runId', { fatal: true });
    const startRequestId = this.sweepRequests.get(runId);
    const pending = (startRequestId ? this.pending.get(startRequestId) : undefined)
      ?? (requestId ? this.pending.get(requestId) : undefined);
    if (!pending) {
      if (requestId) this.timedOutRequestIds.delete(requestId);
      return;
    }
    const result = validateSweepResult(message.payload, pending.requestId);
    if (result.runId !== runId) throw new ProtocolException('E_BAD_MESSAGE', 'Sweep result runId mismatch', { fatal: true });
    this.resolvePending(pending, result);
    if (this.activeSweepRunId === runId) this.activeSweepRunId = null;
    this.sweepRequests.delete(runId);
    if (requestId && requestId !== pending.requestId) {
      const cancellation = this.pending.get(requestId);
      if (cancellation?.type === 'sweepCancel') this.resolvePending(cancellation, null);
    }
  }

  private pendingForSweep(runId: string): PendingRequest | undefined {
    const requestId = this.sweepRequests.get(runId);
    return requestId ? this.pending.get(requestId) : undefined;
  }

  private resolvePending(pending: PendingRequest, value: unknown): void {
    if (!this.pending.delete(pending.requestId)) return;
    this.clearTimeout(pending);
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
    if (pending.runId) {
      this.sweepRequests.delete(pending.runId);
      if (this.activeSweepRunId === pending.runId) this.activeSweepRunId = null;
    }
    if (cache && !CACHE_BYPASS_REQUEST_TYPES.has(pending.type)) {
      this.rememberResponse(pending.requestId, { ok: false, error });
    }
    pending.reject(error);
  }

  private recycle(payload: RecycleMessagePayload): void {
    if (this.disposed || this.disposing || !this.sessionId) return;
    const message: WorkerRequest<RecycleMessagePayload> = {
      protocol: WORKER_PROTOCOL, sessionId: this.sessionId, seq: ++this.seq,
      requestId: null, epoch: this.epoch, type: 'recycle', payload,
    };
    try {
      this.worker.postMessage(message, [payload.core, payload.extension]);
    } catch (error) {
      const protocolError = asProtocolException(error, 'E_BUFFER_DETACHED', {
        sessionId: this.sessionId, fatal: true,
      });
      this.fault(protocolError);
      throw protocolError;
    }
  }

  private updateRevisionFromDetails(details: Record<string, unknown> | null): void {
    if (!details || typeof details.revisions !== 'object' || details.revisions === null) return;
    try {
      this.currentRevisions = validateRevisionToken(details.revisions);
    } catch {
      // Error details are diagnostic; malformed details were already rejected if required.
    }
  }

  private clearTimeout(pending: PendingRequest): void {
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
  }

  private fault(error: ProtocolException): void {
    if (this.disposed) return;
    this.shared?.fault();
    this.transferable?.dispose();
    for (const pending of this.pending.values()) {
      this.clearTimeout(pending);
      pending.reject(error);
    }
    this.pending.clear();
    this.responseCache.clear();
    this.timedOutRequestIds.clear();
    this.sweepRequests.clear();
    this.telemetryRing.clear();
    this.activeSweepRunId = null;
    this.finalize();
  }

  private finalize(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposing = false;
    this.ready = false;
    this.initializing = false;
    this.shared?.dispose();
    this.transferable?.dispose();
    for (const pending of this.pending.values()) {
      this.clearTimeout(pending);
      pending.reject(new ProtocolException('E_DISPOSED', 'Physics backend is disposed'));
    }
    this.pending.clear();
    this.responseCache.clear();
    this.timedOutRequestIds.clear();
    this.sweepRequests.clear();
    this.telemetryRing.clear();
    this.activeSweepRunId = null;
    this.worker.onmessage = null;
    this.worker.onerror = null;
    this.worker.onmessageerror = null;
    this.worker.terminate();
  }
}
