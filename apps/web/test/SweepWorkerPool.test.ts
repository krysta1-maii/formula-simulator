import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  ProtocolException,
  createSharedFrameBuffer,
  resolveSweepAxisValues,
  type BackendReady,
  type PhysicsInit,
  type SweepCancelAck,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepProgressEvent,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import { HASH_A, HASH_C, makeReady, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import {
  SweepWorkerPool,
  type SweepCellEmitter,
  type SweepCellTask,
  type SweepPoolClient,
  type SweepWorkerAdapter,
  type SweepWorkerCellResult,
  type SweepWorkerContext,
} from '../src/runtime/sweep-worker-pool';

class MockClient implements SweepPoolClient {
  readonly initCalls: PhysicsInit[] = [];
  readonly cancellations: string[] = [];
  disposeCount = 0;

  async init(options: PhysicsInit): Promise<BackendReady> {
    this.initCalls.push(options);
    return {
      ...makeReady(),
      sessionId: options.sessionId,
      epoch: options.epoch,
    };
  }

  startSweep(): Promise<SweepResult> {
    throw new Error('Pool mock tests execute cells through MockSweepAdapter directly');
  }

  async cancelSweep(runId: string): Promise<SweepCancelAck> {
    this.cancellations.push(runId);
    return { runId, cancelled: true };
  }

  async dispose(): Promise<void> {
    this.disposeCount += 1;
  }
}

type ExecuteHook = (task: SweepCellTask, emit: SweepCellEmitter) => void | Promise<void>;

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

  createEmptyResult(request: SweepRequest): SweepResult {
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

  recycleResult(result: SweepResult): void {
    this.recycled.push(result.runId);
  }

  dispose(context: SweepWorkerContext): void {
    this.disposedWorkers.push(context.workerIndex);
  }
}

function emptyResult(request: SweepRequest): SweepResult {
  const total = request.axes[0].count * request.axes[1].count;
  return {
    runId: request.runId,
    status: 'completed',
    axes: request.axes.map((axis) => ({
      ...axis,
      values: resolveSweepAxisValues(axis),
    })) as SweepResult['axes'],
    metrics: request.metrics.map((metric) => ({ metric, values: new Float64Array(total) })),
    cellStatus: new Uint16Array(total).fill(3),
    cellTrim: Array.from({ length: total }, () => ({
      achievedLatG: Number.NaN,
      maxLatG: Number.NaN,
      limitAxle: null,
    })),
    inputHash: HASH_A,
    sweepRequestHash: HASH_C,
    stepHz: request.stepHz,
    seed: request.seed,
    completedCount: 0,
    error: null,
  };
}

function defaultCell(task: SweepCellTask): SweepWorkerCellResult {
  return {
    runId: task.request.runId,
    cellIndex: task.cellIndex,
    metrics: task.request.metrics.map((_, metricIndex) => task.cellIndex * (metricIndex + 1)),
    status: 0,
    trim: {
      achievedLatG: task.axisValues[0],
      maxLatG: task.axisValues[1],
      limitAxle: null,
    },
  };
}

function makeReq(runId: string): SweepRequest {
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

describe('SweepWorkerPool with explicit mock adapters (v0.11.0)', () => {
  it('dispatches every cell in row-major order with one client', async () => {
    const client = new MockClient();
    const adapter = new MockSweepAdapter();
    const pool = new SweepWorkerPool([client], adapter, { sessionIdPrefix: 'ordered' });
    const sink = recordingSink();

    const result = await pool.startSweep(makeReq('ordered-run'), sink);

    expect(adapter.started).toEqual(Array.from({ length: 256 }, (_, index) => index));
    expect(adapter.maxActive).toBe(1);
    expect(client.initCalls).toHaveLength(1);
    expect(client.initCalls[0]).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      sessionId: 'ordered:0',
      epoch: 1,
    });
    expect(result.status).toBe('completed');
    expect(result.completedCount).toBe(256);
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
      runId: 'ordered-run',
      completedCount: 256,
      total: 256,
      lastCellIndex: 255,
    });
    await pool.dispose();
  });

  it('uses exact protocol axis endpoints consistently in results, tasks, and trim', async () => {
    const client = new MockClient();
    const adapter = new MockSweepAdapter();
    const pool = new SweepWorkerPool([client], adapter);
    const req: SweepRequest = {
      ...makeReq('axis-endpoints'),
      axes: [
        { path: 'setup.torsionRateF', start: 900.1, end: 2100.7, count: 4 },
        { path: 'setup.damperRateR', start: 12000.3, end: 24000.9, count: 3 },
      ],
    };

    const result = await pool.startSweep(req);
    expect(result.axes[0].values).toEqual(resolveSweepAxisValues(req.axes[0]));
    expect(result.axes[1].values).toEqual(resolveSweepAxisValues(req.axes[1]));
    expect(result.axes[0].values[0]).toBe(900.1);
    expect(result.axes[0].values[3]).toBe(2100.7);
    expect(result.axes[1].values[0]).toBe(12000.3);
    expect(result.axes[1].values[2]).toBe(24000.9);
    expect(result.cellTrim[11]).toEqual({
      achievedLatG: 2100.7,
      maxLatG: 24000.9,
      limitAxle: null,
    });
    await pool.dispose();
  });

  it('respects concurrency limits, supports mid-flight cancellation, and retains/releases results', async () => {
    const clients = [new MockClient(), new MockClient(), new MockClient()];
    const gates = [deferred(), deferred()];
    let activeCalls = 0;
    const adapter = new MockSweepAdapter(async (task, emit) => {
      activeCalls += 1;
      const g = gates[task.cellIndex];
      if (g) await g.promise;
      if (task.signal.aborted) return;
      emit(defaultCell(task));
    });
    const pool = new SweepWorkerPool(clients, adapter, { concurrency: 2 });
    const runPromise = pool.startSweep(makeReq('cancel-run'));
    await waitFor(() => activeCalls === 2);
    expect(adapter.maxActive).toBe(2);

    const cancelPromise = pool.cancelSweep('cancel-run');
    gates[0]!.resolve();
    gates[1]!.resolve();
    await cancelPromise;

    const result = await runPromise;
    expect(result.status).toBe('cancelled');
    expect(result.completedCount).toBe(0);
    expect(pool.getResult('cancel-run')).toBe(result);
    await expect(pool.startSweep(makeReq('cancel-run'))).rejects.toMatchObject({ code: 'E_BUSY' });
    expect(await pool.releaseResult('cancel-run')).toBe(true);
    expect(adapter.recycled).toEqual(['cancel-run']);
    expect(pool.getResult('cancel-run')).toBeNull();
    await pool.dispose();
  });

  it('replaces broken workers when replaceWorkerClient is supplied and rejects reused transport buffers', async () => {
    const badBuf = createSharedFrameBuffer(1);
    const badPool = new SweepWorkerPool([new MockClient(), new MockClient()], new MockSweepAdapter(), {
      transportForWorker: () => ({ mode: 'shared', buffer: badBuf }),
    });
    await expect(badPool.startSweep(makeReq('dup-transport'))).rejects.toMatchObject({
      code: 'E_BAD_MESSAGE',
    });
    await badPool.dispose();

    const first = new MockClient();
    const replacement = new MockClient();
    let failOnce = true;
    const adapter = new MockSweepAdapter((task, emit) => {
      if (failOnce) {
        failOnce = false;
        throw new ProtocolException('E_WASM_INIT', 'simulated worker crash', { fatal: true });
      }
      emit(defaultCell(task));
    });
    const pool = new SweepWorkerPool([first], adapter, {
      replaceWorkerClient: () => replacement,
    });
    await expect(pool.startSweep(makeReq('crash-run'))).rejects.toMatchObject({ code: 'E_WASM_INIT' });
    expect(pool.hasBrokenWorker).toBe(true);
    await pool.releaseResult('crash-run');

    const recovered = await pool.startSweep(makeReq('recovered-run'));
    expect(recovered.status).toBe('completed');
    expect(replacement.initCalls).toHaveLength(1);
    expect(first.disposeCount).toBe(1);
    await pool.dispose();
  });
});
