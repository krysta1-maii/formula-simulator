import {
  ProtocolException, asProtocolException, createTransferableBufferPairs, resolveSweepAxis, validateSweepRequest,
  type BackendReady, type PhysicsWorkerClient, type TransportInit,
  type ResolvedSweepAxis, type SweepCellEvent, type SweepEventSink, type SweepRequestV1,
  type SweepResultV1, type SweepTrimCell, type ViewV3,
} from '@fs01/protocol';

/** The subset used by the pool; PhysicsWorkerClient is structurally assignable. */
export type SweepPoolClient = Pick<
  PhysicsWorkerClient, 'init' | 'startSweep' | 'cancelSweep' | 'dispose'
> & Partial<Pick<PhysicsWorkerClient, 'prepareSweepGrid' | 'runSweepCellFast' | 'disposeSweepGrid'>>;

export interface SweepWorkerContext {
  readonly client: SweepPoolClient;
  readonly workerIndex: number;
  readonly sessionId: string;
}

export interface SweepGridIdentity {
  readonly physicsConfigHash: string;
  readonly experimentConfigHash: string;
}

export interface SweepCellTask extends SweepWorkerContext {
  readonly request: SweepRequestV1;
  /** Identity returned by this run's independent template, never by an old Worker base. */
  readonly gridIdentity: SweepGridIdentity;
  readonly cellIndex: number;
  readonly ix: number;
  readonly iy: number;
  readonly axisValues: readonly [number, number];
  readonly signal: AbortSignal;
}

export interface SweepWorkerCellResult {
  readonly runId: string;
  readonly cellIndex: number;
  readonly metrics: number[];
  readonly status: SweepCellEvent['status'];
  readonly trim: SweepTrimCell;
}

export type SweepCellEmitter = (cell: SweepWorkerCellResult) => void;

/**
 * WASM-specific cell boundary. executeCell must construct an independent t=0 Sim
 * for the task and emit at most once. It must not read or copy the live frame channel.
 * request.base is a self-contained grid capture: its input and baseInputEventSeq must not
 * be checked against the Worker session's unrelated live Sim. Client initialization only
 * establishes that session and does not make the first run's base a later precondition.
 */
export interface SweepWorkerAdapter {
  readonly maxBatchSize?: number;
  /** Prepares each run independently with real grid metadata and fresh pool-owned arrays. */
  createEmptyResult(request: SweepRequestV1): SweepResultV1 | Promise<SweepResultV1>;
  executeCell(task: SweepCellTask, emit: SweepCellEmitter): void | Promise<void>;
  executeBatch?(tasks: readonly SweepCellTask[], emit: SweepCellEmitter): void | Promise<void>;
  /** Registers a completed aggregate with an explicit owner before startSweep resolves. */
  registerResult?(request: SweepRequestV1, result: SweepResultV1): void | Promise<void>;
  /** Defaults to client.cancelSweep(runId) when omitted. */
  cancel?(context: SweepWorkerContext, runId: string): void | Promise<void>;
  /** Called once when a retained result is released or the pool is disposed. */
  recycleResult?(result: SweepResultV1): void | Promise<void>;
  /** Releases adapter state allocated for one run once all workers stop. */
  finishRun?(runId: string): void | Promise<void>;
  /** Releases adapter state before the corresponding client is disposed. */
  dispose?(context: SweepWorkerContext): void | Promise<void>;
}

export interface SweepWorkerPoolOptions {
  /** Fixed for the pool lifetime; defaults to clients.length. */
  readonly concurrency?: number;
  /** Returns fresh backing stores for each client; called once per active worker. */
  readonly transportForWorker?: (workerIndex: number) => TransportInit;
  /** Optional factory to recreate a crashed or disposed worker client in-place (R4-F21). */
  readonly replaceWorkerClient?: (workerIndex: number) => SweepPoolClient;
  readonly sessionIdPrefix?: string;
  /** View has no physical effect; it is needed only to construct RigConfigV3. */
  readonly view?: ViewV3;
}

interface WorkerSlot {
  context: SweepWorkerContext;
  initPromise: Promise<BackendReady> | null;
  ready: boolean;
  broken: boolean;
}

function isClientDisposed(client: SweepPoolClient): boolean {
  const c = client as unknown as { isDisposed?: boolean; disposed?: boolean };
  return Boolean(c.isDisposed || c.disposed);
}

interface MutableCellTask extends SweepCellTask {
  emitted: boolean;
}

interface RunRecord {
  readonly request: SweepRequestV1;
  readonly sink: SweepEventSink;
  readonly axes: [ResolvedSweepAxis, ResolvedSweepAxis];
  readonly total: number;
  readonly controller: AbortController;
  nextCell: number;
  completedCount: number;
  result: SweepResultV1 | null;
  cancelRequested: boolean;
  cancelPromise: Promise<void> | null;
  failure: ProtocolException | null;
  finalized: boolean;
  settled: boolean;
  promise: Promise<SweepResultV1> | null;
}

const NOOP_SINK: SweepEventSink = {
  onProgress() {},
  onCell() {},
};

const DEFAULT_VIEW: ViewV3 = {
  units: 'N', xray: false, showLoads: false, showTireForces: false,
  showAeroCoP: false, showCG: false, showLabels: false, showParts: false,
  showTires: false, cameraMode: 'preset', playbackRate: 1,
  renderBackend: 'auto', qualityPreset: 'balanced', showBrakeGlow: false,
  showSparks: false, showTireMarks: false, showAeroFlow: false,
};

/** Fixed-concurrency, row-major scheduler over independent PhysicsWorkerClient sessions. */
export class SweepWorkerPool {
  readonly concurrency: number;

  private readonly adapter: SweepWorkerAdapter;
  private readonly workers: readonly WorkerSlot[];
  private readonly activeWorkers: readonly WorkerSlot[];
  private readonly transportForWorker: (workerIndex: number) => TransportInit;
  private readonly replaceWorkerClient: ((workerIndex: number) => SweepPoolClient) | null;
  private readonly sessionIdPrefix: string;
  private readonly transportBuffers = new Set<object>();
  private readonly view: ViewV3;
  private readonly runs = new Map<string, RunRecord>();
  private workerGeneration = 0;
  private active: RunRecord | null = null;
  private disposing = false;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(
    clients: readonly SweepPoolClient[],
    adapter: SweepWorkerAdapter,
    options: SweepWorkerPoolOptions = {},
  ) {
    if (clients.length === 0) {
      throw new ProtocolException('E_SWEEP_INVALID', 'SweepWorkerPool requires at least one client');
    }
    const concurrency = options.concurrency ?? clients.length;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > clients.length) {
      throw new ProtocolException('E_SWEEP_INVALID', 'concurrency must be an integer in [1, clients.length]');
    }
    const prefix = options.sessionIdPrefix ?? 'sweep';
    if (prefix.length === 0) {
      throw new ProtocolException('E_SWEEP_INVALID', 'sessionIdPrefix must not be empty');
    }
    this.concurrency = concurrency;
    this.adapter = adapter;
    this.sessionIdPrefix = prefix;
    this.replaceWorkerClient = options.replaceWorkerClient ?? null;
    this.transportForWorker = options.transportForWorker ?? (() => ({
      mode: 'transferable', ...createTransferableBufferPairs(),
    }));
    this.view = { ...(options.view ?? DEFAULT_VIEW) };
    this.workers = clients.map((client, workerIndex) => ({
      context: { client, workerIndex, sessionId: `${prefix}:${workerIndex}` },
      initPromise: null,
      ready: false,
      broken: false,
    }));
    this.activeWorkers = this.workers.slice(0, concurrency);
  }

  get isDisposed(): boolean {
    return this.disposed || this.disposing;
  }

  get hasBrokenWorker(): boolean {
    return this.activeWorkers.some((w) => w.broken || isClientDisposed(w.context.client));
  }

  get activeRunId(): string | null {
    return this.active?.request.runId ?? null;
  }

  /** Starts one pooled run. Another run may start after this promise settles. */
  startSweep(request: SweepRequestV1, sink: SweepEventSink = NOOP_SINK): Promise<SweepResultV1> {
    if (this.disposed || this.disposing) {
      return Promise.reject(new ProtocolException('E_DISPOSED', 'SweepWorkerPool is disposed'));
    }
    try {
      validateSweepRequest(request);
      if (typeof sink !== 'object' || sink === null
          || typeof sink.onCell !== 'function' || typeof sink.onProgress !== 'function') {
        throw new ProtocolException('E_BAD_MESSAGE', 'Sweep sink requires onCell and onProgress');
      }
      if (this.active) throw new ProtocolException('E_BUSY', 'A pooled sweep is already active');
      if (this.runs.has(request.runId)) {
        throw new ProtocolException('E_BUSY', 'runId is retained; call releaseResult before reusing it');
      }
    } catch (error) {
      return Promise.reject(error);
    }

    const run: RunRecord = {
      request,
      sink,
      axes: [resolveSweepAxis(request.axes[0]), resolveSweepAxis(request.axes[1])],
      total: request.axes[0].count * request.axes[1].count,
      controller: new AbortController(),
      nextCell: 0,
      completedCount: 0,
      result: null,
      cancelRequested: false,
      cancelPromise: null,
      failure: null,
      finalized: false,
      settled: false,
      promise: null,
    };
    this.runs.set(request.runId, run);
    this.active = run;
    const promise = Promise.resolve().then(() => this.executeRun(run));
    run.promise = promise;
    return promise;
  }

  /**
   * Stops new dispatch immediately, waits for already-executing cells to finish at
   * their boundary, and resolves only after `executeRun()` `finally` clears `this.active` (R4-F20).
   */
  async cancelSweep(runId: string): Promise<void> {
    const run = this.active;
    if (!run || run.request.runId !== runId) return;
    let cancelErr: unknown = null;
    if (!run.finalized) {
      try {
        await this.requestCancellation(run);
      } catch (err) {
        cancelErr = err;
      }
    }
    if (run.promise) {
      await run.promise.catch(() => undefined);
    }
    if (cancelErr) throw cancelErr;
  }

  /** Returns a settled result retained by runId, or null while running/after release. */
  getResult(runId: string): SweepResultV1 | null {
    const run = this.runs.get(runId);
    return run?.settled ? run.result : null;
  }

  /** Releases retained arrays and backend result state exactly once. */
  async releaseResult(runId: string): Promise<boolean> {
    if (this.active?.request.runId === runId) {
      throw new ProtocolException('E_BUSY', 'Cannot release an active sweep result');
    }
    const run = this.runs.get(runId);
    if (!run) return false;
    this.runs.delete(runId);
    if (run.result) await this.adapter.recycleResult?.(run.result);
    return true;
  }

  /** Cancels the active run, recycles every retained result, then disposes every client. */
  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    if (this.disposed) return Promise.resolve();
    this.disposing = true;
    const run = this.active;
    const cancellation = run ? this.requestCancellation(run) : Promise.resolve();
    this.disposePromise = this.disposeAll(run, cancellation);
    return this.disposePromise;
  }

  private async executeRun(run: RunRecord): Promise<SweepResultV1> {
    try {
      const empty = await this.adapter.createEmptyResult(run.request);
      run.result = prepareEmptyResult(empty, run.request, run.axes);
      if (!run.cancelRequested) await this.initializeWorkers(run.request);
      if (!run.cancelRequested) {
        await Promise.all(this.activeWorkers.map((worker) => this.workerLoop(run, worker)));
      }
      if (run.cancelPromise) await run.cancelPromise.catch(() => undefined);
      if (run.failure) throw run.failure;
      const result = run.result;
      result.status = run.cancelRequested ? 'cancelled' : 'completed';
      result.completedCount = run.completedCount;
      if (result.status === 'completed') {
        await this.adapter.registerResult?.(run.request, result);
      }
      return result;
    } catch (error) {
      const failure = run.failure ?? asProtocolException(error, 'E_INTERNAL');
      run.failure = failure;
      if (run.result) {
        run.result.status = 'failed';
        run.result.error = failure.toProtocolError();
        run.result.completedCount = run.completedCount;
      }
      throw failure;
    } finally {
      run.finalized = true;
      run.settled = true;
      await Promise.resolve(this.adapter.finishRun?.(run.request.runId)).catch(() => undefined);
      if (this.active === run) this.active = null;
    }
  }

  private async initializeWorkers(request: SweepRequestV1): Promise<void> {
    const initializations = this.activeWorkers.map(async (worker) => {
      if (worker.broken || isClientDisposed(worker.context.client)) {
        worker.ready = false;
        worker.initPromise = null;
        if (this.replaceWorkerClient) {
          const oldCtx = worker.context;
          await Promise.resolve(this.adapter.dispose?.(oldCtx)).catch(() => undefined);
          await Promise.resolve(oldCtx.client.dispose()).catch(() => undefined);
          const nextClient = this.replaceWorkerClient(oldCtx.workerIndex);
          worker.context = {
            client: nextClient,
            workerIndex: oldCtx.workerIndex,
            sessionId: `${this.sessionIdPrefix}:${oldCtx.workerIndex}:r${++this.workerGeneration}`,
          };
          worker.broken = false;
        }
      }
      if (!worker.initPromise) {
        const { client, sessionId, workerIndex } = worker.context;
        let claimed: object[] = [];
        const initTask = Promise.resolve().then(() => {
          const transport = this.transportForWorker(workerIndex);
          claimed = this.claimTransportBuffers(transport);
          return client.init({
            protocolVersion: 5,
            sessionId,
            epoch: 1,
            config: {
              spec: request.base.spec,
              setup: request.base.setup,
              condition: request.base.condition,
              input: request.base.input,
              view: { ...this.view },
            },
            stepHz: request.stepHz,
            seed: request.seed,
            transport,
            recordReplay: false,
          });
        }).then((ready) => {
          if (ready.sessionId !== sessionId) {
            throw new ProtocolException('E_BAD_MESSAGE', 'Worker returned a mismatched sessionId');
          }
          worker.ready = true;
          worker.broken = false;
          return ready;
        }).catch((err) => {
          // R4-F21: Never poison worker slot with a cached rejected initPromise.
          if (worker.initPromise === initTask) {
            worker.initPromise = null;
          }
          worker.ready = false;
          const protoErr = err instanceof ProtocolException ? err : null;
          worker.broken = isClientDisposed(client)
            || Boolean(protoErr && (protoErr.fatal || protoErr.code === 'E_DISPOSED'));
          for (const buffer of claimed) {
            this.transportBuffers.delete(buffer);
          }
          throw err;
        });
        worker.initPromise = initTask;
      }
      return worker.initPromise;
    });
    const outcomes = await Promise.allSettled(initializations);
    const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (failed) throw failed.reason;
  }

  private claimTransportBuffers(transport: TransportInit): object[] {
    const buffers: object[] = transport.mode === 'shared'
      ? [transport.buffer] : [...transport.core, ...transport.extension];
    if (new Set(buffers).size !== buffers.length
        || buffers.some((buffer) => this.transportBuffers.has(buffer))) {
      throw new ProtocolException('E_BAD_MESSAGE',
        'transportForWorker must return fresh backing stores for every client');
    }
    for (const buffer of buffers) this.transportBuffers.add(buffer);
    return buffers;
  }

  private async workerLoop(run: RunRecord, worker: WorkerSlot): Promise<void> {
    while (!run.finalized && !run.cancelRequested && !run.failure) {
      if (typeof this.adapter.executeBatch === 'function') {
        const remaining = run.total - run.nextCell;
        if (remaining <= 0) return;
        const count = Math.min(
          Math.max(1, this.adapter.maxBatchSize ?? 1),
          remaining,
          Math.max(1, Math.floor(remaining / (this.concurrency * 2))),
        );
        const startCell = run.nextCell;
        run.nextCell += count;
        const yCount = run.request.axes[1].count;
        const axes = run.axes;
        const batch: MutableCellTask[] = new Array(count);
        for (let offset = 0; offset < count; offset += 1) {
          const cellIndex = startCell + offset;
          const ix = Math.floor(cellIndex / yCount);
          const iy = cellIndex % yCount;
          batch[offset] = {
            ...worker.context,
            request: run.request,
            gridIdentity: {
              physicsConfigHash: run.result!.physicsConfigHash,
              experimentConfigHash: run.result!.experimentConfigHash,
            },
            cellIndex,
            ix,
            iy,
            axisValues: [axes[0].values[ix]!, axes[1].values[iy]!],
            signal: run.controller.signal,
            emitted: false,
          };
        }
        try {
          await this.adapter.executeBatch(batch, (cell) => {
            const match = batch[cell.cellIndex - startCell];
            if (match) this.acceptCell(run, match, cell);
          });
        } catch (error) {
          this.markWorkerIfBroken(worker, error);
          if (!run.finalized && (!run.cancelRequested || run.failure)) this.fail(run, error);
        }
        if (run.finalized || run.failure) return;
        for (const task of batch) {
          if (!task.emitted && !run.cancelRequested) {
            this.fail(run, new ProtocolException('E_BAD_MESSAGE',
              `Cell ${task.cellIndex} resolved without emitting a result`));
            return;
          }
        }
        continue;
      }
      const cellIndex = run.nextCell;
      if (cellIndex >= run.total) return;
      run.nextCell += 1;
      const yCount = run.request.axes[1].count;
      const ix = Math.floor(cellIndex / yCount);
      const iy = cellIndex % yCount;
      const axes = run.axes;
      const task: MutableCellTask = {
        ...worker.context,
        request: run.request,
        gridIdentity: {
          physicsConfigHash: run.result!.physicsConfigHash,
          experimentConfigHash: run.result!.experimentConfigHash,
        },
        cellIndex,
        ix,
        iy,
        axisValues: [axes[0].values[ix]!, axes[1].values[iy]!],
        signal: run.controller.signal,
        emitted: false,
      };
      try {
        await this.adapter.executeCell(task, (cell) => this.acceptCell(run, task, cell));
      } catch (error) {
        this.markWorkerIfBroken(worker, error);
        if (!run.finalized && (!run.cancelRequested || run.failure)) this.fail(run, error);
      }
      if (run.finalized || run.failure) return;
      if (!task.emitted && !run.cancelRequested) {
        this.fail(run, new ProtocolException('E_BAD_MESSAGE',
          `Cell ${cellIndex} resolved without emitting a result`));
      }
    }
  }

  private acceptCell(run: RunRecord, task: MutableCellTask, cell: SweepWorkerCellResult): void {
    // The task identity check also isolates a reused runId across generations.
    if (run.finalized || this.active !== run || task.emitted || run.failure) return;
    if (cell.runId !== run.request.runId) return;
    task.emitted = true;
    try {
      if (!run.result || cell.cellIndex !== task.cellIndex) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Sweep cell index does not match its task');
      }
      if (!Array.isArray(cell.metrics) || cell.metrics.length !== run.request.metrics.length
          || cell.metrics.some((value) => typeof value !== 'number')) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Sweep cell metrics do not match the request');
      }
      if (!Number.isInteger(cell.status) || cell.status < 0 || cell.status > 5) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Sweep cell status must be an integer in [0, 5]');
      }
      if (cell.status === 0 && cell.metrics.some((value) => !Number.isFinite(value))) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Successful sweep cell metrics must be finite');
      }
      if (cell.status === 3) {
        void this.requestCancellation(run);
        return;
      }
      const index = task.cellIndex;
      // No consumer callback runs until every field for this cell has been committed.
      run.request.metrics.forEach((_, metricIndex) => {
        run.result!.metrics[metricIndex]!.values[index] = cell.metrics[metricIndex]!;
      });
      run.result.cellStatus[index] = cell.status;
      run.result.cellTrim[index] = { ...cell.trim };
      run.completedCount += 1;
      run.result.completedCount = run.completedCount;
      run.sink.onCell({
        runId: run.request.runId,
        cellIndex: index,
        metrics: [...cell.metrics],
        status: cell.status,
      });
      run.sink.onProgress({
        runId: run.request.runId,
        completedCount: run.completedCount,
        total: run.total,
        lastCellIndex: index,
      });
    } catch (error) {
      this.fail(run, error);
    }
  }

  private markWorkerIfBroken(worker: WorkerSlot, error: unknown): void {
    const proto = error instanceof ProtocolException ? error : null;
    if (
      isClientDisposed(worker.context.client)
      || (proto !== null && (proto.fatal || proto.code === 'E_DISPOSED' || proto.code === 'E_WASM_INIT'))
    ) {
      worker.ready = false;
      worker.initPromise = null;
      worker.broken = true;
    }
  }

  private fail(run: RunRecord, error: unknown): void {
    if (run.finalized || run.failure) return;
    run.failure = asProtocolException(error, 'E_INTERNAL');
    void this.requestCancellation(run);
  }

  private requestCancellation(run: RunRecord): Promise<void> {
    if (run.cancelPromise) return run.cancelPromise;
    run.cancelRequested = true;
    run.controller.abort();
    const cancellations = this.activeWorkers
      .filter((worker) => worker.ready)
      .map((worker) => Promise.resolve().then(() => {
        if (this.adapter.cancel) return this.adapter.cancel(worker.context, run.request.runId);
        return worker.context.client.cancelSweep(run.request.runId);
      }));
    const promise = Promise.allSettled(cancellations).then((outcomes) => {
      const failed = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
      if (failed) throw failed.reason;
    });
    run.cancelPromise = promise;
    // dispose/executeRun attach their own handlers; this also prevents an ignored
    // internal cancellation from becoming an unhandled rejection.
    void promise.catch(() => undefined);
    return promise;
  }

  private async disposeAll(run: RunRecord | null, cancellation: Promise<void>): Promise<void> {
    const errors: unknown[] = [];
    try {
      if (run?.promise) await run.promise.catch(() => undefined);
      await cancellation.catch((error) => { errors.push(error); });
      const retained = [...this.runs.values()];
      this.runs.clear();
      for (const record of retained) {
        if (!record.result) continue;
        try {
          await this.adapter.recycleResult?.(record.result);
        } catch (error) {
          errors.push(error);
        }
      }
      await Promise.all(this.workers.map(async (worker) => {
        try {
          await this.adapter.dispose?.(worker.context);
        } catch (error) {
          errors.push(error);
        }
        try {
          await worker.context.client.dispose();
        } catch (error) {
          errors.push(error);
        }
      }));
      if (errors.length > 0) throw errors[0];
    } finally {
      this.disposed = true;
      this.disposing = false;
      if (this.active === run) this.active = null;
    }
  }
}

function prepareEmptyResult(
  template: SweepResultV1,
  request: SweepRequestV1,
  axes: [ResolvedSweepAxis, ResolvedSweepAxis],
): SweepResultV1 {
  const total = request.axes[0].count * request.axes[1].count;
  if (template.runId !== request.runId || template.metrics.length !== request.metrics.length
      || !(template.cellStatus instanceof Uint16Array) || template.cellStatus.length !== total
      || !Array.isArray(template.cellTrim) || template.cellTrim.length !== total) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Adapter returned an invalid empty sweep result');
  }
  request.metrics.forEach((metric, index) => {
    const series = template.metrics[index];
    if (!series || series.metric !== metric || !(series.values instanceof Float64Array)
        || series.values.length !== total) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Adapter result metrics do not match the request');
    }
    series.values.fill(Number.NaN);
  });
  const stride = request.stepHz / 100;
  const totalSteps = Math.round(request.durationS * request.stepHz);
  let activeSteps = 0;
  let tailSteps = 0;
  const excitation = request.base.input.excitation;
  if (excitation) {
    activeSteps = Math.round(excitation.duration * request.stepHz);
    const category = ['kerbStrike', 'kerbSawtooth', 'heaveSweep', 'rollWarp'].includes(excitation.kind)
      ? 'road' : ['impulseHeave', 'impulseRoll', 'impulsePitch'].includes(excitation.kind) ? 'impulse' : 'maneuver';
    const tailDuration = category === 'road' ? 0.6 : category === 'impulse' ? 1.4 : 0.4;
    tailSteps = Math.round(tailDuration * request.stepHz);
  }
  template.axes = axes;
  template.cellStatus.fill(3);
  for (let index = 0; index < total; index += 1) {
    template.cellTrim[index] = {
      achievedLatG: Number.NaN,
      maxLatG: Number.NaN,
      limitAxle: null,
    };
  }
  template.status = 'completed';
  template.durationS = request.durationS;
  template.stepHz = request.stepHz;
  template.seed = request.seed;
  template.totalSteps = totalSteps;
  template.activeSteps = activeSteps;
  template.tailSteps = tailSteps;
  template.sampleStride = stride;
  template.completedCount = 0;
  template.error = null;
  template.baseRevisions = { ...request.baseRevisions };
  template.baseInputEventSeq = request.baseInputEventSeq;
  return template;
}
