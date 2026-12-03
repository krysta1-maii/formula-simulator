import { describe, expect, it } from 'vitest';
import {
  ProtocolException, createSharedFrameBuffer, resolveSweepAxisValues,
  type BackendReady, type PhysicsInit, type PhysicsWorkerInit, type SweepCellEvent, type SweepEventSink,
  type SweepProgressEvent, type SweepRequestV1, type SweepResultV1,
} from '@fs01/protocol';
import { HASH_A, HASH_B, makeReady, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import {
  SweepWorkerPool,
  type SweepCellEmitter, type SweepCellTask, type SweepPoolClient, type SweepWorkerAdapter,
  type SweepWorkerCellResult, type SweepWorkerContext,
} from '../src/runtime/sweep-worker-pool';

class MockClient implements SweepPoolClient {
  readonly initCalls: PhysicsInit[] = [];
  readonly cancellations: string[] = [];
  disposeCount = 0;

  async init(options: PhysicsWorkerInit): Promise<BackendReady> {
    if (typeof options.transport === 'string' || !options.transport) {
      throw new Error('SweepWorkerPool must provide a concrete TransportInit');
    }
    const init = options as PhysicsInit;
    this.initCalls.push(init);
    return {
      ...makeReady(init.transport.mode),
      sessionId: options.sessionId,
      epoch: options.epoch,
      config: options.config,
      physicsConfigHash: HASH_A,
      experimentConfigHash: HASH_B,
    };
  }

  startSweep(): Promise<SweepResultV1> {
    throw new Error('Pool mock tests execute cells through MockSweepAdapter directly');
  }

  async cancelSweep(runId: string): Promise<void> {
    this.cancellations.push(runId);
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }
}

type ExecuteHook = (task: SweepCellTask, emit: SweepCellEmitter) => void | Promise<void>;

/** Explicit in-memory adapter: these tests contain no browser Worker or WASM execution. */
class MockSweepAdapter implements SweepWorkerAdapter {
  readonly started: number[] = [];
  readonly tasks: SweepCellTask[] = [];
  readonly recycled: string[] = [];
  readonly disposedWorkers: number[] = [];
  active = 0;
  maxActive = 0;
  private readonly hook: ExecuteHook;

  constructor(hook: ExecuteHook = (task, emit) => { emit(defaultCell(task)); }) {
    this.hook = hook;
  }

  createEmptyResult(request: SweepRequestV1): SweepResultV1 {
    return emptyResult(request);
  }

  async executeCell(task: SweepCellTask, emit: SweepCellEmitter): Promise<void> {
    this.started.push(task.cellIndex);
    this.tasks.push(task);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await this.hook(task, emit);
    } finally {
      this.active -= 1;
    }
  }

  recycleResult(result: SweepResultV1): void {
    this.recycled.push(result.runId);
  }

  dispose(context: SweepWorkerContext): void {
    this.disposedWorkers.push(context.workerIndex);
  }
}

function emptyResult(request: SweepRequestV1): SweepResultV1 {
  const total = request.axes[0].count * request.axes[1].count;
  return {
    runId: request.runId,
    status: 'completed',
    axes: request.axes.map((axis) => ({
      ...axis,
      values: Array.from({ length: axis.count }, (_, index) =>
        axis.start + (axis.end - axis.start) * index / (axis.count - 1)),
    })) as SweepResultV1['axes'],
    metrics: request.metrics.map((metric) => ({ metric, values: new Float64Array(total) })),
    cellStatus: new Uint16Array(total).fill(3),
    cellTrim: Array.from({ length: total }, () => ({
      achievedLatG: Number.NaN, maxLatG: Number.NaN, limitAxle: null,
    })),
    physicsConfigHash: HASH_A,
    experimentConfigHash: HASH_B,
    sweepRequestHash: 'c'.repeat(64),
    durationS: request.durationS,
    stepHz: request.stepHz,
    seed: request.seed,
    totalSteps: 10,
    activeSteps: 0,
    tailSteps: 0,
    sampleStride: 5,
    completedCount: 0,
    error: null,
    baseRevisions: { ...request.baseRevisions },
    baseInputEventSeq: request.baseInputEventSeq,
  };
}

function defaultCell(task: SweepCellTask): SweepWorkerCellResult {
  return {
    runId: task.request.runId,
    cellIndex: task.cellIndex,
    metrics: task.request.metrics.map((_, metricIndex) => task.cellIndex * (metricIndex + 1)),
    status: 0,
    trim: {
      achievedLatG: task.axisValues[0], maxLatG: task.axisValues[1], limitAxle: null,
    },
  };
}

function request(runId: string): SweepRequestV1 {
  return { ...makeSweepRequest(), runId, metrics: ['cplvN', 'minGapMm'] };
}

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void } {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await Promise.resolve();
  }
  throw new Error('Mock condition did not become true');
}

function recordingSink(): SweepEventSink & { cells: SweepCellEvent[]; progress: SweepProgressEvent[] } {
  const cells: SweepCellEvent[] = [];
  const progress: SweepProgressEvent[] = [];
  return {
    cells,
    progress,
    onCell(event) { cells.push(event); },
    onProgress(event) { progress.push(event); },
  };
}

describe('SweepWorkerPool with explicit mock adapters (no browser/WASM performance evidence)', () => {
  it('dispatches every cell in row-major order with one client', async () => {
    const client = new MockClient();
    const adapter = new MockSweepAdapter();
    const pool = new SweepWorkerPool([client], adapter, { sessionIdPrefix: 'ordered' });
    const sink = recordingSink();

    const result = await pool.startSweep(request('ordered-run'), sink);

    expect(adapter.started).toEqual(Array.from({ length: 256 }, (_, index) => index));
    expect(adapter.maxActive).toBe(1);
    expect(client.initCalls).toHaveLength(1);
    expect(client.initCalls[0]).toMatchObject({
      sessionId: 'ordered:0', epoch: 1, recordReplay: false, transport: { mode: 'transferable' },
    });
    expect(result.status).toBe('completed');
    expect(result.completedCount).toBe(256);
    expect(result.totalSteps).toBe(10);
    expect(result.sampleStride).toBe(5);
    expect(result.metrics.map((series) => series.metric)).toEqual(['cplvN', 'minGapMm']);
    for (const index of [0, 1, 15, 16, 17, 255]) {
      const ix = Math.floor(index / 16);
      const iy = index % 16;
      expect(adapter.tasks[index]).toMatchObject({ cellIndex: index, ix, iy });
      expect(result.metrics[0]!.values[index]).toBe(index);
      expect(result.metrics[1]!.values[index]).toBe(index * 2);
      expect(result.cellStatus[index]).toBe(0);
    }
    expect(sink.cells).toHaveLength(256);
    expect(sink.progress.at(-1)).toEqual({
      runId: 'ordered-run', completedCount: 256, total: 256, lastCellIndex: 255,
    });
    await pool.dispose();
  });

  it('uses exact protocol axis endpoints consistently in results, tasks, and trim', async () => {
    const client = new MockClient();
    const adapter = new MockSweepAdapter();
    const pool = new SweepWorkerPool([client], adapter);
    const input = request('exact-axis-endpoints');
    input.axes[0] = { ...input.axes[0], start: 50.1, end: 114.2, count: 16 };
    const expected = resolveSweepAxisValues(input.axes[0]);

    const result = await pool.startSweep(input);

    expect(expected[0]).toBe(50.1);
    expect(expected[15]).toBe(114.2);
    expect(result.axes[0].values).toEqual(expected);
    expect(result.axes[0].values[15]).toBe(114.2);
    for (const task of adapter.tasks) {
      expect(task.axisValues[0]).toBe(expected[task.ix]!);
    }
    const lastXCell = 15 * 16;
    expect(adapter.tasks[lastXCell]).toMatchObject({ ix: 15, iy: 0 });
    expect(adapter.tasks[lastXCell]!.axisValues[0]).toBe(114.2);
    expect(result.cellTrim[lastXCell]!.achievedLatG).toBe(114.2);
    await pool.dispose();
  });

  it('treats a later run base input as a new grid capture, not a live-session precondition', async () => {
    const client = new MockClient();
    const adapter = new MockSweepAdapter();
    const pool = new SweepWorkerPool([client], adapter);
    await pool.startSweep(request('initial-grid-capture'));

    const changed = request('changed-grid-capture');
    changed.base = {
      ...changed.base,
      input: { ...changed.base.input, throttle: 0.4 },
    };
    changed.baseInputEventSeq = 1;
    const result = await pool.startSweep(changed);

    expect(client.initCalls).toHaveLength(1);
    expect(result.status).toBe('completed');
    expect(result.completedCount).toBe(256);
    expect(result.baseInputEventSeq).toBe(1);
    const changedTasks = adapter.tasks.slice(256);
    expect(changedTasks).toHaveLength(256);
    for (const task of changedTasks) {
      expect(task.request.runId).toBe('changed-grid-capture');
      expect(task.request.base.input.throttle).toBe(0.4);
      expect(task.request.baseInputEventSeq).toBe(1);
    }
    await pool.dispose();
  });

  it('holds fixed concurrency and preserves indices when cells finish out of order', async () => {
    const clients = [new MockClient(), new MockClient(), new MockClient()];
    const gates = [deferred(), deferred()];
    const adapter = new MockSweepAdapter(async (task, emit) => {
      if (task.cellIndex < 2) await gates[task.cellIndex]!.promise;
      emit(defaultCell(task));
    });
    const pool = new SweepWorkerPool(clients, adapter, { concurrency: 2, sessionIdPrefix: 'parallel' });

    const running = pool.startSweep(request('parallel-run'));
    await waitFor(() => adapter.started.length === 2);
    expect(adapter.started).toEqual([0, 1]);
    expect(adapter.active).toBe(2);
    expect(clients[2]!.initCalls).toHaveLength(0);
    expect(new Set(clients.slice(0, 2).map((client) => client.initCalls[0]!.sessionId)).size).toBe(2);

    gates[1]!.resolve();
    await waitFor(() => adapter.started.includes(2));
    expect(adapter.started).toEqual([0, 1, 2]);
    expect(adapter.maxActive).toBe(2);
    gates[0]!.resolve();
    const result = await running;

    expect(result.status).toBe('completed');
    expect(result.completedCount).toBe(256);
    expect(adapter.maxActive).toBe(2);
    for (let index = 0; index < 256; index += 1) {
      expect(result.metrics[0]!.values[index]).toBe(index);
      expect(result.cellStatus[index]).toBe(0);
    }
    await pool.dispose();
    expect(clients.map((client) => client.disposeCount)).toEqual([1, 1, 1]);
  });

  it('allocates independent transferable backing stores without detaching the first client', async () => {
    const clients = [new MockClient(), new MockClient()];
    const pool = new SweepWorkerPool(clients, new MockSweepAdapter());
    await pool.startSweep(request('transferable-isolation'));

    const first = clients[0]!.initCalls[0]!.transport;
    const second = clients[1]!.initCalls[0]!.transport;
    if (first.mode !== 'transferable' || second.mode !== 'transferable') {
      throw new Error('Expected concrete transferable transports');
    }
    const firstBuffers = [...first.core, ...first.extension];
    const secondBuffers = [...second.core, ...second.extension];
    expect(new Set([...firstBuffers, ...secondBuffers]).size).toBe(8);
    for (const buffer of firstBuffers) expect(buffer.byteLength).toBeGreaterThan(0);
    for (const buffer of secondBuffers) expect(buffer.byteLength).toBeGreaterThan(0);
    await pool.dispose();
  });

  it('uses transportForWorker to allocate a distinct SAB for every client', async () => {
    const clients = [new MockClient(), new MockClient()];
    const indices: number[] = [];
    const pool = new SweepWorkerPool(clients, new MockSweepAdapter(), {
      transportForWorker(workerIndex) {
        indices.push(workerIndex);
        return { mode: 'shared', buffer: createSharedFrameBuffer(1) };
      },
    });
    await pool.startSweep(request('shared-isolation'));

    expect(indices).toEqual([0, 1]);
    const first = clients[0]!.initCalls[0]!.transport;
    const second = clients[1]!.initCalls[0]!.transport;
    if (first.mode !== 'shared' || second.mode !== 'shared') {
      throw new Error('Expected shared transports');
    }
    expect(first.buffer).not.toBe(second.buffer);
    expect(first.buffer.byteLength).toBeGreaterThan(0);
    expect(second.buffer.byteLength).toBeGreaterThan(0);
    await pool.dispose();
  });

  it('cancels new dispatch, aborts tasks, waits for executeRun cleanup, and allows immediate rerun without E_BUSY (R4-F20)', async () => {
    const clients = [new MockClient(), new MockClient()];
    const gates = [deferred(), deferred()];
    const adapter = new MockSweepAdapter(async (task, emit) => {
      if (task.request.runId === 'cancel-run' && task.cellIndex < 2) await gates[task.cellIndex]!.promise;
      emit(defaultCell(task));
    });
    const pool = new SweepWorkerPool(clients, adapter);
    const sink = recordingSink();
    const running = pool.startSweep(request('cancel-run'), sink);
    await waitFor(() => adapter.started.length === 2);

    let cancelResolved = false;
    const cancel1 = pool.cancelSweep('cancel-run').then(() => { cancelResolved = true; });
    await waitFor(() => clients.flatMap((client) => client.cancellations).length === 2);
    expect(adapter.started).toEqual([0, 1]);
    expect(clients.flatMap((client) => client.cancellations)).toEqual(['cancel-run', 'cancel-run']);
    expect(adapter.tasks.every((task) => task.signal.aborted)).toBe(true);
    // R4-F20: cancelSweep must NOT resolve until executeRun finally clears this.active!
    expect(cancelResolved).toBe(false);

    const cancel2 = pool.cancelSweep('cancel-run');
    expect(clients[0]!.cancellations).toHaveLength(1);

    gates[1]!.resolve();
    gates[0]!.resolve();
    await Promise.all([cancel1, cancel2]);
    expect(cancelResolved).toBe(true);
    expect(pool.activeRunId).toBeNull();

    const result = await running;
    expect(result.status).toBe('cancelled');
    expect(result.completedCount).toBe(2);
    expect(adapter.started).toEqual([0, 1]);
    expect([...result.cellStatus.slice(0, 4)]).toEqual([0, 0, 3, 3]);
    expect(sink.progress.at(-1)?.completedCount).toBe(2);
    expect(pool.getResult('cancel-run')).toBe(result);

    // Immediate rerun right after cancelSweep resolves must NEVER hit E_BUSY!
    const rerun = await pool.startSweep(request('rerun-after-cancel'));
    expect(rerun.status).toBe('completed');
    expect(rerun.completedCount).toBe(256);
    await pool.dispose();
  });

  it('rejects with the original adapter failure and retains a failed partial result', async () => {
    const clients = [new MockClient(), new MockClient()];
    const gates = [deferred(), deferred()];
    const failure = new ProtocolException('E_IO', 'injected cell failure', { fatal: false });
    const adapter = new MockSweepAdapter(async (task, emit) => {
      if (task.cellIndex === 0) {
        await gates[0]!.promise;
        emit(defaultCell(task));
        return;
      }
      if (task.cellIndex === 1) {
        await gates[1]!.promise;
        throw failure;
      }
      emit(defaultCell(task));
    });
    const pool = new SweepWorkerPool(clients, adapter);
    const running = pool.startSweep(request('failure-run'));
    await waitFor(() => adapter.started.length === 2);

    gates[1]!.resolve();
    await waitFor(() => clients.every((client) => client.cancellations.length === 1));
    gates[0]!.resolve();
    await expect(running).rejects.toBe(failure);

    expect(adapter.started).toEqual([0, 1]);
    expect(pool.getResult('failure-run')).toMatchObject({
      runId: 'failure-run', status: 'failed', completedCount: 0,
      error: { code: 'E_IO', message: 'injected cell failure' },
    });
    await pool.dispose();
  });

  it('drops late events from an old runId without touching the active result', async () => {
    const oldEmitters: SweepCellEmitter[] = [];
    const newGate = deferred();
    let adapter: MockSweepAdapter;
    adapter = new MockSweepAdapter(async (task, emit) => {
      if (task.cellIndex === 0 && task.request.runId === 'old-run') oldEmitters.push(emit);
      if (task.request.runId === 'new-run' && task.cellIndex === 0) await newGate.promise;
      emit(defaultCell(task));
    });
    const pool = new SweepWorkerPool([new MockClient()], adapter);
    const oldSink = recordingSink();
    const oldResult = await pool.startSweep(request('old-run'), oldSink);
    const oldCellCount = oldSink.cells.length;
    const lateEvent: SweepWorkerCellResult = {
      ...defaultCell(adapter.tasks[0]!), runId: 'old-run', cellIndex: 0, metrics: [999, 999],
    };
    oldEmitters[0]!(lateEvent);
    expect(oldResult.metrics[0]!.values[0]).toBe(0);
    expect(oldSink.cells).toHaveLength(oldCellCount);

    const newSink = recordingSink();
    const running = pool.startSweep(request('new-run'), newSink);
    await waitFor(() => adapter.started.length === 257);
    oldEmitters[0]!(lateEvent);
    expect(newSink.cells).toHaveLength(0);
    expect(pool.getResult('new-run')).toBeNull();
    newGate.resolve();
    const newResult = await running;
    expect(newResult.metrics[0]!.values[0]).toBe(0);
    expect(newResult.metrics[1]!.values[0]).toBe(0);
    expect(newSink.cells.some((cell) => cell.metrics.includes(999))).toBe(false);
    await pool.dispose();
  });

  it('releases results once and dispose cancels, recycles, and closes every client', async () => {
    const client = new MockClient();
    const finalGate = deferred();
    let adapter: MockSweepAdapter;
    adapter = new MockSweepAdapter(async (task, emit) => {
      if (task.request.runId === 'active-run' && task.cellIndex === 0) await finalGate.promise;
      emit(defaultCell(task));
    });
    const pool = new SweepWorkerPool([client], adapter);
    await pool.startSweep(request('retained-a'));
    await pool.startSweep(request('retained-b'));

    await expect(pool.releaseResult('retained-a')).resolves.toBe(true);
    await expect(pool.releaseResult('retained-a')).resolves.toBe(false);
    expect(adapter.recycled).toEqual(['retained-a']);
    expect(pool.getResult('retained-a')).toBeNull();

    const running = pool.startSweep(request('active-run'));
    await waitFor(() => adapter.started.length === 513);
    const disposing = pool.dispose();
    await waitFor(() => client.cancellations.length === 1);
    expect(pool.isDisposed).toBe(true);
    await expect(pool.releaseResult('active-run')).rejects.toMatchObject({ code: 'E_BUSY' });
    finalGate.resolve();
    await expect(running).resolves.toMatchObject({ status: 'cancelled', completedCount: 1 });
    await disposing;

    expect(adapter.recycled).toEqual(['retained-a', 'retained-b', 'active-run']);
    expect(adapter.disposedWorkers).toEqual([0]);
    expect(client.disposeCount).toBe(1);
    expect(pool.getResult('retained-b')).toBeNull();
    expect(pool.getResult('active-run')).toBeNull();
    await pool.dispose();
    expect(client.disposeCount).toBe(1);
    await expect(pool.startSweep(request('after-dispose'))).rejects.toMatchObject({ code: 'E_DISPOSED' });
  });

  it('clears rejected initPromise on init failure and recovers crashed/disposed workers without permanent poisoning (R4-F21)', async () => {
    let failFirstInit = true;
    class FlakyInitClient extends MockClient {
      disposed = false;
      override async init(options: PhysicsWorkerInit): Promise<BackendReady> {
        if (failFirstInit) {
          failFirstInit = false;
          throw new ProtocolException('E_WASM_INIT', 'transient init error', { fatal: false });
        }
        return super.init(options);
      }
      override async dispose(): Promise<void> {
        this.disposed = true;
        await super.dispose();
      }
    }

    const flaky = new FlakyInitClient();
    const replacements: MockClient[] = [];
    const pool = new SweepWorkerPool([flaky], new MockSweepAdapter(), {
      replaceWorkerClient: () => {
        const next = new MockClient();
        replacements.push(next);
        return next;
      },
    });

    // 1. Transient init rejection must NOT permanently poison worker.initPromise.
    await expect(pool.startSweep(request('init-fail-1'))).rejects.toMatchObject({ code: 'E_WASM_INIT' });
    await pool.releaseResult('init-fail-1');
    const recovered = await pool.startSweep(request('init-recover-2'));
    expect(recovered.status).toBe('completed');
    expect(recovered.completedCount).toBe(256);

    // 2. Simulate worker crash (disposed = true) -> pool flags hasBrokenWorker and auto-replaces via replaceWorkerClient.
    flaky.disposed = true;
    expect(pool.hasBrokenWorker).toBe(true);
    const rebuilt = await pool.startSweep(request('after-crash-3'));
    expect(rebuilt.status).toBe('completed');
    expect(rebuilt.completedCount).toBe(256);
    expect(replacements).toHaveLength(1);
    expect(pool.hasBrokenWorker).toBe(false);

    await pool.dispose();
  });
});
