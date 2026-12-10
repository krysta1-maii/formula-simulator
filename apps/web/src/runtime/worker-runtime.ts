import {
  CACHE_BYPASS_REQUEST_TYPES,
  ProtocolException,
  WORKER_PROTOCOL,
  asProtocolException,
  validateBackendReady,
  validateEpisodeCancelAck,
  validateEpisodeProgressChunk,
  validateEpisodeSolveComplete,
  validateFeasibilityReport,
  validatePhysicsInit,
  validateReplayExportResult,
  validateSelfTestReport,
  validateSweepCancelAck,
  validateSweepCell,
  validateSweepProgress,
  validateSweepResult,
  validateWorkerEnvelope,
  type BackendReady,
  type EpisodeCancelAck,
  type EpisodeProgressChunk,
  type EpisodeSolveComplete,
  type ProtocolError,
  type ReplayExportResult,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepProgressEvent,
  type WorkerInitPayload,
  type WorkerRequest,
  type WorkerRequestType,
  type WorkerResponse,
  type WorkerResponseType,
} from '@fs01/protocol';

export interface WorkerHost {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null;
}

export interface PhysicsWorkerAdapter {
  initialize(init: WorkerInitPayload): BackendReady | Promise<BackendReady>;
  execute(request: WorkerRequest): unknown | Promise<unknown>;
  requestSweepCancellation?(runId: string): void;
  setSweepEventSink?(sink: SweepEventSink | null): void;
  requestEpisodeCancellation?(episodeEpoch: number): void;
  requestEpisodePreemption?(nextEpisodeEpoch: number): void;
  setEpisodeProgressSink?(sink: ((requestId: string, chunk: EpisodeProgressChunk) => void) | null): void;
  dispose?(): void | Promise<void>;
}

interface CachedResponse {
  type: WorkerResponseType;
  payload: unknown;
}

const REQUEST_TYPES = new Set<WorkerRequestType>([
  'init',
  'evaluateFeasibility',
  'episodeSolve',
  'episodeCancel',
  'episodeDecodeReplay',
  'episodeExportReplay',
  'selfTests',
  'sweepStart',
  'sweepCancel',
  'sweepGridPrepare',
  'sweepCellFast',
  'sweepGridDispose',
  'dispose',
]);

export const MAX_CACHED_RESPONSES = 128;

export class PhysicsWorkerRuntime {
  private readonly host: WorkerHost;
  private readonly adapter: PhysicsWorkerAdapter;
  private sessionId: string | null = null;
  private epoch = 0;
  private inputSeq = 0;
  private eventSeq = 0;
  private ready = false;
  private stopped = false;
  private badMessages = 0;
  private readonly responses = new Map<string, CachedResponse>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly sweepRequests = new Map<string, string>();
  private messageQueue: Promise<void> = Promise.resolve();
  private activeSweepRunId: string | null = null;

  constructor(host: WorkerHost, adapter: PhysicsWorkerAdapter) {
    this.host = host;
    this.adapter = adapter;
    this.adapter.setEpisodeProgressSink?.((requestId, chunk) => {
      this.emitEpisodeProgress(requestId, chunk);
    });
    this.adapter.setSweepEventSink?.({
      onProgress: (event) => this.emitSweepProgress(event),
      onCell: (event) => this.emitSweepCell(event),
    });
    this.host.onmessage = (event) => {
      this.setSweepCancellationToken(event.data);
      this.setEpisodePreemptionToken(event.data);
      const task = this.messageQueue.then(() => this.receive(event.data));
      this.messageQueue = task.catch((error) => {
        try {
          this.reportBackgroundError(error);
        } catch {
        }
      });
    };
  }

  get isStopped(): boolean {
    return this.stopped;
  }

  get isReady(): boolean {
    return this.ready && !this.stopped;
  }

  get cachedResponseCount(): number {
    return this.responses.size;
  }

  private rememberResponse(requestId: string, response: CachedResponse): void {
    if (this.responses.has(requestId)) {
      this.responses.delete(requestId);
    } else if (this.responses.size >= MAX_CACHED_RESPONSES) {
      const oldest = this.responses.keys().next().value;
      if (oldest !== undefined) this.responses.delete(oldest);
    }
    this.responses.set(requestId, response);
  }

  reportBackgroundError(error: unknown): void {
    if (this.stopped) return;
    const original = asProtocolException(error, 'E_INTERNAL', { sessionId: this.sessionId });
    const protocolError = original.fatal
      ? original
      : new ProtocolException(original.code, original.message, {
          sessionId: original.sessionId ?? this.sessionId,
          requestId: null,
          fatal: true,
          details: original.details,
          cause: original,
        });
    this.stopped = true;
    this.ready = false;
    if (this.sessionId) {
      this.post('error', null, serializeProtocolErrorPayload(protocolError, this.sessionId, null));
    }
    void Promise.resolve(this.adapter.dispose?.()).catch(() => undefined);
  }

  emitSweepProgress(event: SweepProgressEvent): void {
    if (!this.sessionId || this.stopped) return;
    validateSweepProgress(event);
    const requestId = this.sweepRequests.get(event.runId);
    if (!requestId) return;
    this.post('sweepProgress', requestId, event);
  }

  emitSweepCell(event: SweepCellEvent): void {
    if (!this.sessionId || this.stopped) return;
    validateSweepCell(event);
    const requestId = this.sweepRequests.get(event.runId);
    if (!requestId) return;
    this.post('sweepCell', requestId, event);
  }

  emitEpisodeProgress(requestId: string, chunk: EpisodeProgressChunk): void {
    if (!this.sessionId || this.stopped) return;
    validateEpisodeProgressChunk(chunk);
    const transfer: Transferable[] = [];
    if (chunk.framesBuffer instanceof ArrayBuffer) transfer.push(chunk.framesBuffer);
    if (chunk.telemetryBuffer instanceof ArrayBuffer) transfer.push(chunk.telemetryBuffer);
    this.post('episodeProgress', requestId, chunk, transfer);
  }

  async dispose(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.ready = false;
    this.adapter.setEpisodeProgressSink?.(null);
    this.adapter.setSweepEventSink?.(null);
    await this.adapter.dispose?.();
    this.responses.clear();
    this.sweepRequests.clear();
  }

  private setEpisodePreemptionToken(value: unknown): void {
    if (!this.adapter.requestEpisodeCancellation && !this.adapter.requestEpisodePreemption) return;
    try {
      const envelope = validateWorkerEnvelope(value);
      const candidate = value as WorkerRequest;
      if (
        envelope.sessionId !== this.sessionId
        || envelope.epoch !== this.epoch
        || envelope.seq <= this.inputSeq
        || (envelope.requestId !== null && this.responses.has(envelope.requestId))
      ) {
        return;
      }
      if (candidate.type !== 'episodeCancel' && candidate.type !== 'episodeSolve') return;
      const episodeEpoch = typeof candidate.payload === 'object' && candidate.payload !== null
        ? (candidate.payload as { episodeEpoch?: unknown }).episodeEpoch
        : undefined;
      if (typeof episodeEpoch !== 'number' || !Number.isSafeInteger(episodeEpoch) || episodeEpoch < 0) return;
      if (candidate.type === 'episodeCancel') {
        this.adapter.requestEpisodeCancellation?.(episodeEpoch);
      } else {
        this.adapter.requestEpisodePreemption?.(episodeEpoch);
      }
    } catch {
    }
  }

  private setSweepCancellationToken(value: unknown): void {
    if (!this.adapter.requestSweepCancellation) return;
    try {
      const envelope = validateWorkerEnvelope(value);
      const candidate = value as WorkerRequest;
      if (
        candidate.type !== 'sweepCancel'
        || envelope.sessionId !== this.sessionId
        || envelope.epoch !== this.epoch
        || envelope.seq <= this.inputSeq
        || (envelope.requestId !== null && this.responses.has(envelope.requestId))
      ) {
        return;
      }
      const runId = typeof candidate.payload === 'object' && candidate.payload !== null
        ? (candidate.payload as { runId?: unknown }).runId
        : undefined;
      if (typeof runId === 'string' && runId.length > 0) {
        this.adapter.requestSweepCancellation(runId);
      }
    } catch {
    }
  }

  private async receive(value: unknown): Promise<void> {
    let request: WorkerRequest;
    try {
      const envelope = validateWorkerEnvelope(value);
      const candidate = value as WorkerRequest;
      if (!REQUEST_TYPES.has(candidate.type) || !('payload' in candidate)) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Unknown Worker request type');
      }
      request = candidate;
      if (this.sessionId && (envelope.sessionId !== this.sessionId || envelope.epoch !== this.epoch)) return;
      await this.receiveValid(request);
    } catch (error) {
      const envelope = this.looseEnvelope(value);
      await this.sendError(error, envelope.sessionId, envelope.requestId, envelope.epoch);
    }
  }

  private async receiveValid(request: WorkerRequest): Promise<void> {
    if (request.type !== 'init' && !this.sessionId) {
      throw new ProtocolException('E_NOT_READY', 'Worker is not initialized', { requestId: request.requestId });
    }
    if (request.seq !== this.inputSeq + 1) {
      throw new ProtocolException('E_BAD_SEQUENCE', 'Main-to-Worker sequence must increase by one', {
        sessionId: this.sessionId,
        requestId: request.requestId,
      });
    }
    this.inputSeq = request.seq;
    if (!request.requestId) throw new ProtocolException('E_BAD_MESSAGE', 'Command requestId is required');
    const bypassCache = CACHE_BYPASS_REQUEST_TYPES.has(request.type);
    if (!bypassCache) {
      const duplicate = this.responses.get(request.requestId);
      if (duplicate) {
        if (!this.sessionId && duplicate.type === 'error') {
          await this.sendError(duplicate.payload, request.sessionId, request.requestId, request.epoch);
        } else {
          this.post(duplicate.type, request.requestId, duplicate.payload);
        }
        return;
      }
    }
    const running = this.inFlight.get(request.requestId);
    if (running) {
      await running;
      if (!bypassCache) {
        const cached = this.responses.get(request.requestId);
        if (cached) this.post(cached.type, request.requestId, cached.payload);
      }
      return;
    }
    const task = this.execute(request);
    this.inFlight.set(request.requestId, task);
    try {
      await task;
    } finally {
      this.inFlight.delete(request.requestId);
    }
  }

  private async execute(request: WorkerRequest): Promise<void> {
    const requestId = request.requestId;
    if (!requestId) return;
    try {
      if (request.type === 'init') {
        if (this.sessionId || this.ready) {
          throw new ProtocolException('E_BUSY', 'Worker is already initialized');
        }
        const init = validatePhysicsInit(request.payload);
        const ready = await this.adapter.initialize(init);
        validateBackendReady(ready, {
          sessionId: init.sessionId,
          epoch: init.epoch,
        });
        this.sessionId = init.sessionId;
        this.epoch = init.epoch;
        this.ready = true;
        this.respond('init', 'ready', requestId, ready);
        return;
      }
      if (this.stopped || !this.ready) {
        throw new ProtocolException('E_DISPOSED', 'Worker is disposed');
      }
      if (request.type === 'dispose') {
        this.adapter.setEpisodeProgressSink?.(null);
        this.adapter.setSweepEventSink?.(null);
        await this.adapter.dispose?.();
        this.ready = false;
        this.stopped = true;
        this.respond('dispose', 'disposed', requestId, null);
        this.responses.clear();
        this.sweepRequests.clear();
        return;
      }
      const activeRunId = request.type === 'sweepStart'
        && typeof request.payload === 'object'
        && request.payload !== null
        && typeof (request.payload as { runId?: unknown }).runId === 'string'
        ? (request.payload as { runId: string }).runId
        : null;
      if (activeRunId) {
        this.activeSweepRunId = activeRunId;
        this.sweepRequests.set(activeRunId, requestId);
      }
      let payload: unknown;
      try {
        payload = await this.adapter.execute(request);
      } finally {
        if (activeRunId) {
          if (this.activeSweepRunId === activeRunId) this.activeSweepRunId = null;
          if (this.sweepRequests.get(activeRunId) === requestId) {
            this.sweepRequests.delete(activeRunId);
          }
        }
      }
      const responseType = this.validateResponse(request, payload);
      this.respond(request.type, responseType, requestId, payload);
    } catch (error) {
      const responseSession = this.sessionId ?? request.sessionId;
      const protocolError = asProtocolException(error, 'E_INTERNAL', {
        sessionId: responseSession,
        requestId,
      });
      const response: CachedResponse = {
        type: 'error',
        payload: serializeProtocolErrorPayload(protocolError, responseSession, requestId),
      };
      if (!CACHE_BYPASS_REQUEST_TYPES.has(request.type)) {
        this.rememberResponse(requestId, response);
      }
      if (request.type === 'init' && !this.sessionId) {
        const message: WorkerResponse = {
          protocol: WORKER_PROTOCOL,
          sessionId: request.sessionId,
          seq: ++this.eventSeq,
          requestId,
          epoch: request.epoch,
          type: 'error',
          payload: response.payload,
        };
        this.host.postMessage(message);
      } else {
        this.post('error', requestId, response.payload);
      }
      if (protocolError.fatal) {
        this.stopped = true;
        this.ready = false;
        this.responses.clear();
        this.sweepRequests.clear();
      }
    }
  }

  private validateResponse(request: WorkerRequest, payload: unknown): WorkerResponseType {
    switch (request.type) {
      case 'evaluateFeasibility':
        validateFeasibilityReport(payload);
        return 'feasibilityResult';
      case 'episodeSolve':
        if (isEpisodeCancelAck(payload)) {
          validateEpisodeCancelAck(payload);
          return 'episodeCancelled';
        }
        validateEpisodeSolveComplete(payload);
        return 'episodeComplete';
      case 'episodeCancel':
        validateEpisodeCancelAck(payload);
        return 'episodeCancelled';
      case 'episodeDecodeReplay':
        validateEpisodeSolveComplete(payload);
        return 'episodeComplete';
      case 'episodeExportReplay':
        validateReplayExportResult(payload);
        return 'replayExported';
      case 'selfTests':
        validateSelfTestReport(payload);
        return 'selfTestReport';
      case 'sweepStart':
        validateSweepResult(payload);
        return 'sweepResult';
      case 'sweepCancel':
        validateSweepCancelAck(payload);
        return 'sweepCancelled';
      case 'sweepGridPrepare':
        if (
          typeof payload !== 'object'
          || payload === null
          || typeof (payload as { gridId?: unknown }).gridId !== 'string'
          || !(payload as { gridId: string }).gridId
        ) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepGridPrepare must return a non-empty gridId');
        }
        return 'sweepGridPrepared';
      case 'sweepCellFast':
        if (
          typeof payload !== 'object'
          || payload === null
          || typeof (payload as { cellIndex?: unknown }).cellIndex !== 'number'
          || !((payload as { words?: unknown }).words instanceof ArrayBuffer)
        ) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepCellFast must return { cellIndex, words }');
        }
        return 'sweepCellFastResult';
      case 'sweepGridDispose':
        return 'sweepGridDisposed';
      default:
        throw new ProtocolException('E_BAD_MESSAGE', `No response mapping for ${request.type}`);
    }
  }

  private respond(
    requestType: WorkerRequestType,
    type: WorkerResponseType,
    requestId: string,
    payload: unknown,
  ): void {
    const transfer = extractResponseTransferables(type, payload);
    if (!CACHE_BYPASS_REQUEST_TYPES.has(requestType) && transfer.length === 0) {
      this.rememberResponse(requestId, { type, payload });
    }
    this.post(type, requestId, payload, transfer);
  }

  private post(
    type: WorkerResponseType,
    requestId: string | null,
    payload: unknown,
    transfer: Transferable[] = [],
  ): void {
    if (!this.sessionId) throw new ProtocolException('E_NOT_READY', 'Cannot respond without a session');
    const message: WorkerResponse = {
      protocol: WORKER_PROTOCOL,
      sessionId: this.sessionId,
      seq: ++this.eventSeq,
      requestId,
      epoch: this.epoch,
      type,
      payload,
    };
    this.host.postMessage(message, transfer);
  }

  private async sendError(
    error: unknown,
    sessionId: string | null,
    requestId: string | null,
    suppliedEpoch = this.epoch || 1,
  ): Promise<void> {
    const responseSession = this.sessionId ?? sessionId;
    const protocolError = asProtocolException(error, 'E_BAD_MESSAGE', {
      sessionId: responseSession,
      requestId,
    });
    if (!responseSession) return;
    const message: WorkerResponse = {
      protocol: WORKER_PROTOCOL,
      sessionId: responseSession,
      seq: ++this.eventSeq,
      requestId,
      epoch: this.sessionId ? this.epoch : suppliedEpoch,
      type: 'error',
      payload: serializeProtocolErrorPayload(protocolError, responseSession, requestId),
    };
    this.host.postMessage(message);
    this.badMessages += 1;
    if (protocolError.fatal || this.badMessages >= 2) {
      this.stopped = true;
      this.ready = false;
      this.responses.clear();
      this.sweepRequests.clear();
    }
  }

  private looseEnvelope(value: unknown): { sessionId: string | null; requestId: string | null; epoch: number } {
    if (typeof value !== 'object' || value === null) {
      return { sessionId: null, requestId: null, epoch: 1 };
    }
    const rec = value as { sessionId?: unknown; requestId?: unknown; epoch?: unknown };
    return {
      sessionId: typeof rec.sessionId === 'string' ? rec.sessionId : this.sessionId,
      requestId: typeof rec.requestId === 'string' ? rec.requestId : null,
      epoch: typeof rec.epoch === 'number' && Number.isSafeInteger(rec.epoch) && rec.epoch >= 1
        ? rec.epoch
        : this.epoch || 1,
    };
  }
}

function serializeProtocolErrorPayload(
  protocolError: ProtocolException,
  sessionId: string | null,
  requestId: string | null,
): ProtocolError {
  const base = protocolError.toProtocolError();
  return {
    ...base,
    sessionId: base.sessionId ?? sessionId,
    requestId: base.requestId ?? requestId,
  };
}

function isEpisodeCancelAck(value: unknown): value is EpisodeCancelAck {
  return typeof value === 'object' && value !== null && 'cancelled' in value && !('bundleBuffer' in value);
}

function extractResponseTransferables(type: WorkerResponseType, payload: unknown): Transferable[] {
  if (typeof payload !== 'object' || payload === null) return [];
  switch (type) {
    case 'sweepCellFastResult': {
      const words = (payload as { words?: unknown }).words;
      return words instanceof ArrayBuffer ? [words] : [];
    }
    case 'replayExported': {
      const data = (payload as Partial<ReplayExportResult>).data;
      return data instanceof ArrayBuffer ? [data] : [];
    }
    case 'episodeComplete': {
      const bundle = (payload as Partial<EpisodeSolveComplete>).bundleBuffer;
      return bundle instanceof ArrayBuffer ? [bundle] : [];
    }
    case 'episodeProgress': {
      const chunk = payload as Partial<EpisodeProgressChunk>;
      const transfer: Transferable[] = [];
      if (chunk.framesBuffer instanceof ArrayBuffer) transfer.push(chunk.framesBuffer);
      if (chunk.telemetryBuffer instanceof ArrayBuffer) transfer.push(chunk.telemetryBuffer);
      return transfer;
    }
    default:
      return [];
  }
}
