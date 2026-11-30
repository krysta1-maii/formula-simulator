import {
  createTransferableBufferPairs, ProtocolException, validateSweepRequest,
  type SweepCellEvent, type SweepEventSink, type SweepRequestV1, type SweepResultV1, type ViewV3,
} from '@fs01/protocol';
import type {
  SweepCellEmitter, SweepCellTask, SweepWorkerAdapter, SweepWorkerCellResult,
} from '../runtime/SweepWorkerPool';
import {
  createWasmPhysicsAdapter,
  type WasmPhysicsAdapterOptions, type WasmSweepIdentity,
} from './adapter';

const LOCAL_SINK: SweepEventSink = {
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

export interface WasmSweepResultOwner {
  getSweepIdentity(): WasmSweepIdentity;
  sweepTemplateDetached(request: SweepRequestV1, physicsHash: string, experimentHash: string): SweepResultV1;
  registerSweepResult(request: SweepRequestV1, result: SweepResultV1): void;
}

export interface WasmSweepWorkerAdapterOptions extends WasmPhysicsAdapterOptions {
  /** View has no physical effect; it only completes RigConfigV3 for the template instance. */
  readonly view?: ViewV3;
  /** Optional live adapter that supplies the captured identity and retains completed aggregates. */
  readonly resultOwner?: WasmSweepResultOwner;
}

/** Real fs01-wasm cell adapter for SweepWorkerPool; no cell result is synthesized here. */
export class WasmSweepWorkerAdapter implements SweepWorkerAdapter {
  readonly maxBatchSize = 8;
  private readonly wasmOptions: WasmPhysicsAdapterOptions;
  private readonly view: ViewV3;
  private readonly resultOwner: WasmSweepResultOwner | null;
  private readonly activeRunGrids = new Map<string, Map<unknown, Promise<string>>>();
  private templateSequence = 0;

  constructor(options: WasmSweepWorkerAdapterOptions = {}) {
    this.wasmOptions = options.loadBindings ? { loadBindings: options.loadBindings } : {};
    this.view = { ...(options.view ?? DEFAULT_VIEW) };
    this.resultOwner = options.resultOwner ?? null;
  }

  async createEmptyResult(request: SweepRequestV1): Promise<SweepResultV1> {
    validateSweepRequest(request);
    const temporary = this.resultOwner ? null : createWasmPhysicsAdapter(this.wasmOptions);
    const physics: WasmSweepResultOwner = this.resultOwner ?? temporary!;
    const sessionId = `sweep-template:${++this.templateSequence}`;
    try {
      if (temporary) {
        await temporary.initialize({
          protocolVersion: 5, sessionId, epoch: 1,
          config: {
            spec: request.base.spec, setup: request.base.setup,
            condition: request.base.condition, input: request.base.input,
            view: { ...this.view },
          },
          stepHz: request.stepHz, seed: request.seed,
          transport: { mode: 'transferable', ...createTransferableBufferPairs() },
          recordReplay: false,
        });
      }
      const identity = physics.getSweepIdentity();
      return physics.sweepTemplateDetached(
        request, identity.physicsConfigHash, identity.experimentConfigHash,
      );
    } finally {
      temporary?.dispose();
    }
  }

  async executeBatch(tasks: readonly SweepCellTask[], emit: SweepCellEmitter): Promise<void> {
    if (tasks.length === 0) return;
    const first = tasks[0]!;
    if (first.signal.aborted) return;
    const { prepareSweepGrid, runSweepCellFast } = first.client;
    if (tasks.length === 1 || typeof prepareSweepGrid !== 'function' || typeof runSweepCellFast !== 'function') {
      for (const task of tasks) {
        if (task.signal.aborted) return;
        await this.executeCell(task, emit);
      }
      return;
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
    if (typeof prepareSweepGrid === 'function' && typeof runSweepCellFast === 'function') {
      const gridId = await this.ensureWorkerGrid(task, prepareSweepGrid);
      if (task.signal.aborted) return;
      const words = await runSweepCellFast.call(task.client, gridId, task.cellIndex);
      if (task.signal.aborted) return;
      emit(decodeFastCell(words, task.cellIndex, task.request));
      return;
    }
    const request = {
      ...task.request,
      cellIndex: task.cellIndex,
      detachedPhysicsConfigHash: task.gridIdentity.physicsConfigHash,
      detachedExperimentConfigHash: task.gridIdentity.experimentConfigHash,
    } as SweepRequestV1;
    // Raw single-cell events stay local. SweepWorkerPool alone emits user progress.
    const result = await task.client.startSweep(request, LOCAL_SINK);
    if (task.signal.aborted) return;
    emit(extractCell(result, task.cellIndex, task.request));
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
        task.gridIdentity.physicsConfigHash,
        task.gridIdentity.experimentConfigHash,
      );
      void existing.catch(() => undefined);
      runGrids.set(task.client, existing);
    }
    return existing;
  }

  registerResult(request: SweepRequestV1, result: SweepResultV1): void {
    this.resultOwner?.registerSweepResult(request, result);
  }
}

function decodeFastCell(
  words: Float64Array, cellIndex: number, request: SweepRequestV1,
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

function extractCell(
  result: SweepResultV1, cellIndex: number, request: SweepRequestV1,
): SweepWorkerCellResult {
  if (result.runId !== request.runId || result.status !== 'completed' || result.completedCount !== 1) {
    throw new ProtocolException('E_BAD_MESSAGE', 'WASM single-cell sweep returned an invalid run envelope');
  }
  const rawStatus = result.cellStatus[cellIndex];
  const trim = result.cellTrim[cellIndex];
  if (rawStatus === undefined || rawStatus > 5 || !trim) {
    throw new ProtocolException('E_BAD_MESSAGE', `WASM single-cell sweep omitted cell ${cellIndex}`);
  }
  const metrics = result.metrics.map((series, metricIndex) => {
    if (series.metric !== request.metrics[metricIndex]) {
      throw new ProtocolException('E_BAD_MESSAGE', 'WASM single-cell sweep metric order mismatch');
    }
    const value = series.values[cellIndex];
    if (value === undefined) {
      throw new ProtocolException('E_BAD_MESSAGE', `WASM metric ${metricIndex} omitted cell ${cellIndex}`);
    }
    return value;
  });
  return {
    runId: result.runId,
    cellIndex,
    metrics,
    status: rawStatus as SweepCellEvent['status'],
    trim: { ...trim },
  };
}
