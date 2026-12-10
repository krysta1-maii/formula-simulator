import {
  ProtocolException,
  validateSweepRequest,
  type SweepCellEvent,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import type {
  SweepCellEmitter,
  SweepCellTask,
  SweepWorkerAdapter,
  SweepWorkerCellResult,
} from '../sweep-worker-pool';
import {
  decodeSweepResultJson,
  getProductionBindings,
  toWasmProtocolException,
  type WasmBindings,
  type WasmPhysicsAdapterOptions,
} from './adapter';

export interface WasmSweepWorkerAdapterOptions extends WasmPhysicsAdapterOptions {}

export class WasmSweepWorkerAdapter implements SweepWorkerAdapter {
  readonly maxBatchSize = 8;
  private readonly loadBindings: () => Promise<WasmBindings>;
  private readonly activeRunGrids = new Map<string, Map<unknown, Promise<string>>>();

  constructor(options: WasmSweepWorkerAdapterOptions = {}) {
    this.loadBindings = options.loadBindings ?? getProductionBindings;
  }

  async createEmptyResult(request: SweepRequest): Promise<SweepResult> {
    validateSweepRequest(request);
    const bindings = await this.loadBindings();
    try {
      const inputHash = bindings.compute_input_hash(
        JSON.stringify(request.base),
        request.stepHz,
        request.seed,
      );
      const json = bindings.sweep_template(JSON.stringify(request), inputHash);
      return decodeSweepResultJson(json);
    } catch (error) {
      throw toWasmProtocolException(error, 'E_SWEEP_INVALID', 'createEmptyResult');
    }
  }

  async executeBatch(tasks: readonly SweepCellTask[], emit: SweepCellEmitter): Promise<void> {
    if (tasks.length === 0) return;
    const first = tasks[0]!;
    if (first.signal.aborted) return;
    const { prepareSweepGrid, runSweepCellFast } = first.client;
    if (typeof prepareSweepGrid !== 'function' || typeof runSweepCellFast !== 'function') {
      throw new ProtocolException(
        'E_UNSUPPORTED',
        'Sweep pool worker client must implement prepareSweepGrid and runSweepCellFast',
      );
    }
    const gridId = await this.ensureWorkerGrid(first, prepareSweepGrid);
    if (first.signal.aborted) return;
    const words = await runSweepCellFast.call(first.client, gridId, first.cellIndex, tasks.length);
    if (first.signal.aborted) return;
    const stride = 4 + first.request.metrics.length;
    for (let offset = 0; offset < tasks.length; offset += 1) {
      const task = tasks[offset]!;
      if (task.signal.aborted) return;
      emit(decodeFastCell(words.subarray(offset * stride, (offset + 1) * stride), task.cellIndex, first.request));
    }
  }

  async executeCell(task: SweepCellTask, emit: SweepCellEmitter): Promise<void> {
    if (task.signal.aborted) return;
    const { prepareSweepGrid, runSweepCellFast } = task.client;
    if (typeof prepareSweepGrid !== 'function' || typeof runSweepCellFast !== 'function') {
      throw new ProtocolException(
        'E_UNSUPPORTED',
        'Sweep pool worker client must implement prepareSweepGrid and runSweepCellFast',
      );
    }
    const gridId = await this.ensureWorkerGrid(task, prepareSweepGrid);
    if (task.signal.aborted) return;
    const words = await runSweepCellFast.call(task.client, gridId, task.cellIndex);
    if (task.signal.aborted) return;
    emit(decodeFastCell(words, task.cellIndex, task.request));
  }

  async finishRun(runId: string): Promise<void> {
    const runGrids = this.activeRunGrids.get(runId);
    if (!runGrids) return;
    this.activeRunGrids.delete(runId);
    await Promise.allSettled([...runGrids.entries()].map(async ([client, gridPromise]) => {
      const gridId = await gridPromise;
      const disposeFn = (client as { disposeSweepGrid?: (id: string) => Promise<void> }).disposeSweepGrid;
      if (typeof disposeFn === 'function') {
        await disposeFn.call(client, gridId);
      }
    }));
  }

  private ensureWorkerGrid(
    task: SweepCellTask,
    prepareSweepGrid: NonNullable<SweepCellTask['client']['prepareSweepGrid']>,
  ): Promise<string> {
    let runGrids = this.activeRunGrids.get(task.request.runId);
    if (!runGrids) {
      runGrids = new Map();
      this.activeRunGrids.set(task.request.runId, runGrids);
    }
    let existing = runGrids.get(task.client);
    if (!existing) {
      existing = prepareSweepGrid.call(
        task.client,
        task.request,
        task.gridIdentity.inputHash,
      );
      void existing.catch(() => undefined);
      runGrids.set(task.client, existing);
    }
    return existing;
  }
}

function decodeFastCell(
  words: Float64Array,
  cellIndex: number,
  request: SweepRequest,
): SweepWorkerCellResult {
  const metricCount = request.metrics.length;
  if (words.length < 4 + metricCount) {
    throw new ProtocolException('E_BAD_MESSAGE', `WASM binary cell ${cellIndex} has insufficient scalars`);
  }
  const rawStatus = words[0]!;
  if (!Number.isInteger(rawStatus) || rawStatus < 0 || rawStatus > 5) {
    throw new ProtocolException('E_BAD_MESSAGE', `WASM binary cell ${cellIndex} returned invalid status ${rawStatus}`);
  }
  const limitCode = words[3]!;
  const limitAxle = limitCode === 1 ? 'front' : limitCode === 2 ? 'rear' : null;
  const metrics = new Array<number>(metricCount);
  for (let m = 0; m < metricCount; m += 1) {
    metrics[m] = words[4 + m]!;
  }
  return {
    runId: request.runId,
    cellIndex,
    metrics,
    status: rawStatus as SweepCellEvent['status'],
    trim: {
      achievedLatG: words[1]!,
      maxLatG: words[2]!,
      limitAxle,
    },
  };
}

export function createWasmSweepWorkerAdapter(
  options: WasmSweepWorkerAdapterOptions = {},
): WasmSweepWorkerAdapter {
  return new WasmSweepWorkerAdapter(options);
}
