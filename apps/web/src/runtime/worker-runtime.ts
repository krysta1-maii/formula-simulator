import {
  CACHE_BYPASS_REQUEST_TYPES, ProtocolException, WORKER_PROTOCOL, asProtocolException,
  SharedFrameProducer, TransferableFrameProducer, validateBackendReady, validateCommandAck,
  validateEpisodeProgressChunk, validateEpisodeSolveComplete,
  validatePhysicsInit, validatePlaybackRate, validateReplayClosedPayload, validateReplayExportResult,
  validateReplaySeriesData, validateReplaySessionInfo, validateSelfTestReport, validateSweepCell,
  validateSweepProgress, validateSweepResult, validateTelemetrySamplesPayload, validateTelemetrySnapshot,
  validateTrimResponse, validateWorkerEnvelope,
  type BackendReady, type EpisodeCancelAck, type EpisodeProgressChunk, type EpisodeSolveComplete,
  type ReplayExportResult, type ReplaySeriesData,
  type RevisionToken, type SweepCellEvent, type SweepProgressEvent, type TelemetrySamplesPayload,
  type TransportInit, type WorkerInitPayload, type WorkerRequest, type WorkerRequestType, type WorkerResponse,
  type WorkerResponseType,
} from '@fs01/protocol';

export interface WorkerHost {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null;
}

export interface PhysicsWorkerAdapter {
  initialize(init: WorkerInitPayload): BackendReady | Promise<BackendReady>;
  execute(request: WorkerRequest): unknown | Promise<unknown>;
  exportFrame(core: Float64Array, extension: Float64Array, frameSeq: number): number | void;
  drainTelemetrySamples?(): TelemetrySamplesPayload | null;
  getRevisions(): RevisionToken;
  /** Called at message arrival, before the ordered command queue. */
  requestSweepCancellation?(runId: string): void;
  /** Called at message arrival when an explicit episodeCancel arrives. */
  requestEpisodeCancellation?(episodeEpoch: number): void;
  /** Called at message arrival when a newer episodeSolve arrives to preempt older epochs. */
  requestEpisodePreemption?(nextEpisodeEpoch: number): void;
  /** Registers a progress callback used to stream EpisodeProgressChunk events. */
  setEpisodeProgressSink?(sink: ((requestId: string, chunk: EpisodeProgressChunk) => void) | null): void;
  dispose?(): void | Promise<void>;
}

interface CachedResponse {
  type: WorkerResponseType;
  payload: unknown;
}

const REQUEST_TYPES = new Set<WorkerRequestType>([
  'init', 'configure', 'input', 'control', 'setPlaybackRate', 'trim', 'snapshot',
  'replayOpen', 'replaySeek', 'replayClose', 'replayExport', 'replaySeries', 'selfTests',
  'sweepStart', 'sweepCancel', 'sweepRegisterResult', 'sweepApply', 'sweepGridPrepare', 'sweepCellFast',
  'sweepGridDispose', 'episodeSolve', 'episodeCancel', 'episodeDecodeReplay', 'episodeExportReplay',
  'recycle', 'dispose',
]);

function commandFor(request: WorkerRequest): string | undefined {
  if (request.type === 'configure' || request.type === 'input' || request.type === 'sweepApply') {
    return request.type === 'input' ? 'input' : request.type;
  }
  if (request.type === 'control' && typeof request.payload === 'object' && request.payload !== null) {
    return (request.payload as { command?: string }).command;
  }
  return undefined;
}

/** Protocol adapter for the real WASM module; it does not implement physics itself. */
export const MAX_CACHED_RESPONSES = 128;

export class PhysicsWorkerRuntime {
  private readonly host: WorkerHost;
  private readonly adapter: PhysicsWorkerAdapter;
  private shared: SharedFrameProducer | null = null;
  private transferable: TransferableFrameProducer | null = null;
  private sessionId: string | null = null;
  private epoch = 0;
  private inputSeq = 0;
  private eventSeq = 0;
  private ready = false;
  private stopped = false;
  private autoStartClock = true;
  private badMessages = 0;
  private readonly responses = new Map<string, CachedResponse>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly sweepRequests = new Map<string, string>();
  private messageQueue: Promise<void> = Promise.resolve();
  private lastPublishedFrameSeq = 0;
  private activeSweepRunId: string | null = null;

  constructor(host: WorkerHost, adapter: PhysicsWorkerAdapter) {
    this.host = host;
    this.adapter = adapter;
    this.adapter.setEpisodeProgressSink?.((requestId, chunk) => {
      this.emitEpisodeProgress(requestId, chunk);
    });
    this.host.onmessage = (event) => {
      this.setSweepCancellationToken(event.data);
      this.setEpisodePreemptionToken(event.data);
      // Every response crosses one global boundary in arrival order. In particular,
      // asynchronous commands must not overlap configure/input/trim/replay/sweepApply.
      const task = this.messageQueue.then(() => this.receive(event.data));
      this.messageQueue = task.catch((error) => {
        try {
          this.reportBackgroundError(error);
        } catch {
          // A failed host postMessage cannot produce another protocol message.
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

  get isClockAutoStarted(): boolean {
    return this.autoStartClock;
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

  publishLatest(): number | null {
    if (!this.ready || this.stopped) return null;
    let published: number | null;
    if (this.shared) {
      published = this.shared.publishFrame((core, extension, frameSeq) => {
        return this.adapter.exportFrame(core, extension, frameSeq);
      });
    } else if (this.transferable) {
      published = this.transferable.publishFrame((core, extension, frameSeq) => {
        return this.adapter.exportFrame(core, extension, frameSeq);
      }, this.adapter.getRevisions());
    } else {
      throw new ProtocolException('E_INTERNAL', 'Frame transport is not initialized');
    }
    if (published !== null) this.lastPublishedFrameSeq = published;
    return published;
  }

  /** Drains any newly committed 100 Hz telemetry samples and transfers them to the client. */
  publishTelemetrySamples(): number {
    if (!this.ready || this.stopped || !this.adapter.drainTelemetrySamples) return 0;
    const batch = this.adapter.drainTelemetrySamples();
    if (!batch) return 0;
    validateTelemetrySamplesPayload(batch);
    this.post('telemetrySamples', null, batch, [batch.words]);
    return batch.sampleCount;
  }

  /** Reports a fatal asynchronous stepping/export failure through the Worker protocol. */
  reportBackgroundError(error: unknown): void {
    if (this.stopped) return;
    const original = asProtocolException(error, 'E_INTERNAL', { sessionId: this.sessionId });
    const protocolError = original.fatal ? original : new ProtocolException(original.code, original.message, {
      sessionId: original.sessionId ?? this.sessionId,
      requestId: null,
      fatal: true,
      details: original.details,
      cause: original,
    });
    this.stopped = true;
    this.ready = false;
    this.shared?.stop(true);
    this.transferable?.dispose();
    if (this.sessionId) this.post('error', null, protocolError.toProtocolError());
    void Promise.resolve(this.adapter.dispose?.()).catch(() => undefined);
  }

  emitSweepProgress(event: SweepProgressEvent): void {
    validateSweepProgress(event);
    const requestId = this.sweepRequests.get(event.runId);
    if (!requestId || !this.sessionId) return;
    this.post('sweepProgress', requestId, event);
  }

  emitSweepCell(event: SweepCellEvent): void {
    validateSweepCell(event);
    const requestId = this.sweepRequests.get(event.runId);
    if (!requestId || !this.sessionId) return;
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
    await this.adapter.dispose?.();
    this.responses.clear();
    this.shared?.dispose();
    this.transferable?.dispose();
  }

  private setEpisodePreemptionToken(value: unknown): void {
    if (!this.adapter.requestEpisodeCancellation && !this.adapter.requestEpisodePreemption) return;
    try {
      const envelope = validateWorkerEnvelope(value);
      const candidate = value as WorkerRequest;
      if (envelope.sessionId !== this.sessionId || envelope.epoch !== this.epoch || envelope.seq <= this.inputSeq) {
        return;
      }
      if (candidate.type !== 'episodeCancel' && candidate.type !== 'episodeSolve') return;
      const episodeEpoch = typeof candidate.payload === 'object' && candidate.payload !== null
        ? (candidate.payload as { episodeEpoch?: unknown }).episodeEpoch : undefined;
      if (typeof episodeEpoch !== 'number' || !Number.isSafeInteger(episodeEpoch) || episodeEpoch < 0) return;
      if (candidate.type === 'episodeCancel') {
        this.adapter.requestEpisodeCancellation?.(episodeEpoch);
      } else {
        this.adapter.requestEpisodePreemption?.(episodeEpoch);
      }
    } catch {
      // Ordered receiver reports malformed messages through the standard error path.
    }
  }

  private setSweepCancellationToken(value: unknown): void {
    if (!this.activeSweepRunId || !this.adapter.requestSweepCancellation) return;
    try {
      const envelope = validateWorkerEnvelope(value);
      const candidate = value as WorkerRequest;
      if (candidate.type !== 'sweepCancel' || envelope.sessionId !== this.sessionId
          || envelope.epoch !== this.epoch || envelope.seq <= this.inputSeq
          || (envelope.requestId !== null && this.responses.has(envelope.requestId))) return;
      const runId = typeof candidate.payload === 'object' && candidate.payload !== null
        ? (candidate.payload as { runId?: unknown }).runId : undefined;
      if (runId === this.activeSweepRunId) this.adapter.requestSweepCancellation(runId);
    } catch {
      // The ordered receiver reports malformed cancellation messages normally.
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
        sessionId: this.sessionId, requestId: request.requestId,
      });
    }
    this.inputSeq = request.seq;
    if (request.type === 'recycle') {
      if (!this.transferable || !this.ready || this.stopped) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected transferable recycle');
      }
      this.transferable.acceptRecycle(request.payload as never);
      return;
    }
    if (!request.requestId) throw new ProtocolException('E_BAD_MESSAGE', 'Command requestId is required');
    const bypassCache = CACHE_BYPASS_REQUEST_TYPES.has(request.type);
    if (!bypassCache) {
      const duplicate = this.responses.get(request.requestId);
      if (duplicate) {
        if (!this.sessionId && duplicate.type === 'error') {
          await this.sendError(duplicate.payload, request.sessionId, request.requestId, request.epoch);
        } else this.post(duplicate.type, request.requestId, duplicateResponse(duplicate.payload));
        return;
      }
    }
    const running = this.inFlight.get(request.requestId);
    if (running) {
      await running;
      if (!bypassCache) {
        const cached = this.responses.get(request.requestId);
        if (cached) this.post(cached.type, request.requestId, duplicateResponse(cached.payload));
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
        if (this.sessionId || this.ready) throw new ProtocolException('E_BUSY', 'Worker is already initialized');
        const init = validatePhysicsInit(request.payload);
        const ready = await this.adapter.initialize(init);
        this.sessionId = init.sessionId;
        this.epoch = init.epoch;
        this.autoStartClock = init.autoStartClock !== false;
        this.createTransport(init.transport);
        validateBackendReady(ready, {
          sessionId: init.sessionId, epoch: init.epoch, transport: init.transport.mode,
        });
        this.ready = true;
        this.lastPublishedFrameSeq = 0;
        this.respond('init', 'event', requestId, ready);
        // Transferable frames and initial 100 Hz telemetry samples must follow ready
        // because the client rejects early frames/events before BackendReady.
        // Batch-only workers (`autoStartClock === false`) do not subscribe to live
        // frame/telemetry pushes and must stay completely silent on init & idle.
        if (this.autoStartClock) {
          this.publishLatest();
          this.publishTelemetrySamples();
        }
        return;
      }
      if (this.stopped || !this.ready) throw new ProtocolException('E_DISPOSED', 'Worker is disposed');
      if (request.type === 'dispose') {
        await this.adapter.dispose?.();
        this.ready = false;
        this.stopped = true;
        this.shared?.dispose();
        this.transferable?.dispose();
        this.respond('dispose', 'disposed', requestId, null);
        this.responses.clear();
        return;
      }
      const activeRunId = request.type === 'sweepStart' && typeof request.payload === 'object'
        && request.payload !== null && typeof (request.payload as { runId?: unknown }).runId === 'string'
        ? (request.payload as { runId: string }).runId : null;
      if (activeRunId) this.activeSweepRunId = activeRunId;
      let payload: unknown;
      try {
        payload = await this.adapter.execute(request);
      } finally {
        if (activeRunId && this.activeSweepRunId === activeRunId) this.activeSweepRunId = null;
      }
      if (request.type === 'sweepStart' && typeof payload === 'object' && payload !== null) {
        const runId = (payload as { runId?: unknown }).runId;
        if (typeof runId === 'string') this.sweepRequests.set(runId, requestId);
      }
      const responseType = this.validateResponse(request, payload);
      if (hasUnpublishedCommandFrame(request, payload, this.lastPublishedFrameSeq)) {
        // Publish before the ack so awaiting a mutating command also observes its frame.
        this.publishLatest();
      }
      if (mayProduceTelemetrySamples(request)) {
        this.publishTelemetrySamples();
      }
      this.respond(request.type, responseType, requestId, payload);
    } catch (error) {
      const protocolError = asProtocolException(error, 'E_INTERNAL', {
        sessionId: this.sessionId, requestId,
      });
      const response: CachedResponse = { type: 'error', payload: protocolError.toProtocolError() };
      if (!CACHE_BYPASS_REQUEST_TYPES.has(request.type)) {
        this.rememberResponse(requestId, response);
      }
      if (request.type === 'init' && !this.sessionId) {
        // A failed init has no committed session, but its error still belongs to the
        // requested session and must not be replaced by E_NOT_READY from post().
        const message: WorkerResponse = {
          protocol: WORKER_PROTOCOL, sessionId: request.sessionId, seq: ++this.eventSeq,
          requestId, epoch: request.epoch, type: 'error', payload: response.payload,
        };
        this.host.postMessage(message);
      } else {
        this.post('error', requestId, response.payload);
      }
      if (protocolError.fatal) {
        this.stopped = true;
        this.ready = false;
        this.responses.clear();
        this.shared?.stop(true);
        this.transferable?.dispose();
      }
    }
  }

  private createTransport(transport: TransportInit): void {
    if (transport.mode === 'shared') {
      this.shared = new SharedFrameProducer(transport.buffer, this.epoch);
    } else {
      this.transferable = TransferableFrameProducer.fromTransport(transport, (payload, transfer) => {
        this.post('frame', null, payload, transfer);
      });
      this.transferable.setRepublishLatest(() => {
        this.publishLatest();
      });
    }
  }

  private validateResponse(request: WorkerRequest, payload: unknown): WorkerResponseType {
    const requestId = request.requestId ?? '';
    const command = commandFor(request);
    switch (request.type) {
      case 'configure': case 'input': case 'control': case 'sweepApply':
        validateCommandAck(payload, {
          sessionId: this.sessionId ?? '', epoch: this.epoch, requestId,
          ...(command ? { command } : {}),
        });
        return 'ack';
      case 'setPlaybackRate':
        if (typeof payload !== 'object' || payload === null) {
          throw new ProtocolException('E_BAD_MESSAGE', 'setPlaybackRate must return { rate }');
        }
        validatePlaybackRate((payload as { rate?: unknown }).rate, 'playbackRateSet.rate');
        return 'playbackRateSet';
      case 'trim': validateTrimResponse(payload, requestId); return 'ack';
      case 'snapshot': validateTelemetrySnapshot(payload); return 'snapshot';
      case 'replayOpen': case 'replaySeek': validateReplaySessionInfo(payload, requestId); return 'replayOpened';
      case 'replayClose': validateReplayClosedPayload(payload); return 'replayClosed';
      case 'replayExport': validateReplayExportResult(payload); return 'replayExported';
      case 'replaySeries': validateReplaySeriesData(payload); return 'replaySeriesResult';
      case 'selfTests': validateSelfTestReport(payload); return 'selfTestReport';
      case 'sweepStart': validateSweepResult(payload, requestId); return 'sweepResult';
      case 'sweepCancel':
        if (payload === null || payload === undefined) return 'event';
        validateSweepResult(payload, requestId);
        return 'sweepResult';
      case 'sweepRegisterResult':
        return 'sweepResultRegistered';
      case 'sweepGridPrepare':
        if (typeof payload !== 'object' || payload === null
            || typeof (payload as { gridId?: unknown }).gridId !== 'string'
            || !(payload as { gridId: string }).gridId) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepGridPrepare must return a non-empty gridId');
        }
        return 'sweepGridPrepared';
      case 'sweepCellFast':
        if (typeof payload !== 'object' || payload === null
            || typeof (payload as { cellIndex?: unknown }).cellIndex !== 'number'
            || !((payload as { words?: unknown }).words instanceof ArrayBuffer)) {
          throw new ProtocolException('E_BAD_MESSAGE', 'sweepCellFast must return { cellIndex, words }');
        }
        return 'sweepCellFastResult';
      case 'sweepGridDispose':
        return 'sweepGridDisposed';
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
      default: throw new ProtocolException('E_BAD_MESSAGE', `No response mapping for ${request.type}`);
    }
  }

  private respond(
    requestType: WorkerRequestType, type: WorkerResponseType, requestId: string, payload: unknown,
  ): void {
    const transfer = extractResponseTransferables(type, payload);
    if (!CACHE_BYPASS_REQUEST_TYPES.has(requestType) && transfer.length === 0) {
      this.rememberResponse(requestId, { type, payload });
    }
    this.post(type, requestId, payload, transfer);
  }

  private post(
    type: WorkerResponseType, requestId: string | null, payload: unknown, transfer: Transferable[] = [],
  ): void {
    if (!this.sessionId) throw new ProtocolException('E_NOT_READY', 'Cannot respond without a session');
    const message: WorkerResponse = {
      protocol: WORKER_PROTOCOL, sessionId: this.sessionId, seq: ++this.eventSeq,
      requestId, epoch: this.epoch, type, payload,
    };
    this.host.postMessage(message, transfer);
  }

  private async sendError(
    error: unknown, sessionId: string | null, requestId: string | null, suppliedEpoch = this.epoch || 1,
  ): Promise<void> {
    const protocolError = asProtocolException(error, 'E_BAD_MESSAGE', { sessionId, requestId });
    const responseSession = this.sessionId ?? sessionId;
    if (!responseSession) return;
    const message: WorkerResponse = {
      protocol: WORKER_PROTOCOL, sessionId: responseSession, seq: ++this.eventSeq,
      requestId, epoch: this.sessionId ? this.epoch : suppliedEpoch,
      type: 'error', payload: protocolError.toProtocolError(),
    };
    this.host.postMessage(message);
    this.badMessages += 1;
    if (protocolError.fatal || this.badMessages >= 2) {
      this.stopped = true;
      this.ready = false;
      this.responses.clear();
      this.shared?.stop(true);
      this.transferable?.dispose();
    }
  }

  private looseEnvelope(value: unknown): { sessionId: string | null; requestId: string | null; epoch: number } {
    if (typeof value !== 'object' || value === null) {
      return { sessionId: null, requestId: null, epoch: 1 };
    }
    const record = value as { sessionId?: unknown; requestId?: unknown; epoch?: unknown };
    return {
      sessionId: typeof record.sessionId === 'string' ? record.sessionId : this.sessionId,
      requestId: typeof record.requestId === 'string' ? record.requestId : null,
      epoch: typeof record.epoch === 'number' && Number.isSafeInteger(record.epoch) && record.epoch >= 1
        ? record.epoch : this.epoch || 1,
    };
  }
}

function duplicateResponse(payload: unknown): unknown {
  if (typeof payload === 'object' && payload !== null && 'applied' in payload
      && typeof (payload as { applied?: unknown }).applied === 'boolean') {
    return { ...payload, applied: false };
  }
  return payload;
}

function isEpisodeCancelAck(value: unknown): value is EpisodeCancelAck {
  return typeof value === 'object' && value !== null && 'cancelled' in value && !('bundleBuffer' in value);
}

function validateEpisodeCancelAck(value: unknown): EpisodeCancelAck {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ProtocolException('E_BAD_MESSAGE', 'episodeCancelled must be an object');
  }
  const rec = value as { episodeEpoch?: unknown; cancelled?: unknown };
  if (typeof rec.episodeEpoch !== 'number' || !Number.isSafeInteger(rec.episodeEpoch) || rec.episodeEpoch < 0) {
    throw new ProtocolException('E_BAD_MESSAGE', 'episodeCancelled.episodeEpoch must be a non-negative integer');
  }
  if (typeof rec.cancelled !== 'boolean') {
    throw new ProtocolException('E_BAD_MESSAGE', 'episodeCancelled.cancelled must be a boolean');
  }
  return rec as EpisodeCancelAck;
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
    case 'replaySeriesResult': {
      const words = (payload as Partial<ReplaySeriesData>).words;
      return words instanceof ArrayBuffer ? [words] : [];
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

function mayProduceTelemetrySamples(request: WorkerRequest): boolean {
  return request.type === 'configure'
    || request.type === 'input'
    || request.type === 'control'
    || request.type === 'sweepApply';
}

function hasUnpublishedCommandFrame(
  request: WorkerRequest, payload: unknown, lastPublishedFrameSeq: number,
): boolean {
  if (request.type === 'replayOpen' || request.type === 'replaySeek' || request.type === 'replayClose') {
    // Rust replay open/seek/close always publish the newly selected/restored frame.
    return true;
  }
  if (request.type !== 'configure' && request.type !== 'input'
      && request.type !== 'control' && request.type !== 'sweepApply') return false;
  if (typeof payload !== 'object' || payload === null) return false;
  const frameSeq = (payload as { frameSeq?: unknown }).frameSeq;
  return typeof frameSeq === 'number' && Number.isSafeInteger(frameSeq)
    && frameSeq > lastPublishedFrameSeq;
}
