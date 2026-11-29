import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  WORKER_PROTOCOL, validateSweepResult, validateTelemetrySnapshot,
  type BackendReady, type CommandAck, type ConfigAck, type InputAck,
  type PhysicsInit, type PhysicsWorkerInit, type SweepEventSink,
  type SweepRequestV1, type SweepResultV1, type TelemetrySnapshotV1,
  type WorkerRequest, type WorkerRequestType,
} from '@fs01/protocol';
import { makeInit, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { SweepWorkerPool, type SweepPoolClient } from '../src/runtime/SweepWorkerPool';
import {
  createWasmPhysicsAdapter, instantiateWasmBindings, type WasmPhysicsAdapter,
} from '../src/wasm/adapter';
import { createWasmSweepWorkerAdapter } from '../src/wasm/sweep-pool-adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));
const bindings = instantiateWasmBindings(wasmBytes);
let liveSequence = 0;

type RealApplyAck = CommandAck & {
  cellIndex: number;
  metrics: number[];
  trim: SweepResultV1['cellTrim'][number];
  totalSteps: number;
  activeSteps: number;
  tailSteps: number;
  sampleCount: number;
};

function transferableInit(): PhysicsInit {
  return makeInit({
    mode: 'transferable',
    core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
    extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
  });
}

function liveRequest(type: WorkerRequestType, payload: unknown): WorkerRequest {
  const seq = ++liveSequence;
  return {
    protocol: WORKER_PROTOCOL, sessionId: 'live-owner', seq,
    requestId: 'live-owner:' + seq, epoch: 1, type, payload,
  };
}

class LocalRealClient implements SweepPoolClient {
  readonly requestedCellIndices: Array<number | undefined> = [];
  readonly results: SweepResultV1[] = [];
  readonly initializations: PhysicsInit[] = [];
  private readonly physics: WasmPhysicsAdapter;
  private sessionId = '';
  private sequence = 0;

  constructor() {
    this.physics = createWasmPhysicsAdapter({ loadBindings: () => bindings });
  }

  async init(options: PhysicsWorkerInit): Promise<BackendReady> {
    if (!options.transport || typeof options.transport === 'string') {
      throw new Error('Pool must provide a concrete transport');
    }
    this.sessionId = options.sessionId;
    const init = { ...options, transport: options.transport } as PhysicsInit;
    this.initializations.push(init);
    return this.physics.initialize(init);
  }

  async startSweep(request: SweepRequestV1, _sink: SweepEventSink): Promise<SweepResultV1> {
    const cellIndex = (request as SweepRequestV1 & { cellIndex?: number }).cellIndex;
    this.requestedCellIndices.push(cellIndex);
    const result = this.physics.execute({
      protocol: WORKER_PROTOCOL, sessionId: this.sessionId, seq: ++this.sequence,
      requestId: `${this.sessionId}:${this.sequence}`, epoch: 1, type: 'sweepStart', payload: request,
    }) as SweepResultV1;
    validateSweepResult(result, `${this.sessionId}:${this.sequence}`);
    this.results.push(result);
    return result;
  }

  async cancelSweep(runId: string): Promise<void> {
    this.physics.execute({
      protocol: WORKER_PROTOCOL, sessionId: this.sessionId, seq: ++this.sequence,
      requestId: `${this.sessionId}:${this.sequence}`, epoch: 1, type: 'sweepCancel', payload: { runId },
    });
  }

  async dispose(): Promise<void> {
    this.physics.dispose();
  }
}

describe('SweepWorkerPool with real WASM single-cell adapter', () => {
  it('uses detached grid identities for nonzero input and a second base on reused Workers', async () => {
    const clients = [new LocalRealClient(), new LocalRealClient()];
    const adapter = createWasmSweepWorkerAdapter({ loadBindings: () => bindings });
    const pool = new SweepWorkerPool(clients, adapter, { sessionIdPrefix: 'real-pool' });
    const template = makeSweepRequest();
    const request = {
      ...template,
      runId: 'real-pool-run',
      metrics: ['cplvN', 'minGapMm'],
      base: { ...template.base, input: { ...template.base.input, throttle: 0.4 } },
      baseInputEventSeq: 1,
    } as SweepRequestV1;
    const cells: number[] = [];
    try {
      const result = await pool.startSweep(request, {
        onCell(event) { cells.push(event.cellIndex); },
        onProgress() {},
      });
      validateSweepResult(result, request.runId);
      expect(result.status).toBe('completed');
      expect(result.completedCount).toBe(256);
      expect(result.baseInputEventSeq).toBe(1);
      expect(cells.sort((a, b) => a - b)).toEqual(Array.from({ length: 256 }, (_, index) => index));
      const dispatched = clients.flatMap((client) => client.requestedCellIndices);
      expect(dispatched.every((index) => index !== undefined)).toBe(true);
      expect([...dispatched].sort((a, b) => (a ?? 0) - (b ?? 0)))
        .toEqual(Array.from({ length: 256 }, (_, index) => index));
      expect(clients[0]?.requestedCellIndices.length).toBeGreaterThan(0);
      expect(clients[1]?.requestedCellIndices.length).toBeGreaterThan(0);
      for (const client of clients) {
        for (const cellResult of client.results) {
          expect(cellResult.completedCount).toBe(1);
          expect(cellResult.physicsConfigHash).toBe(result.physicsConfigHash);
          expect(cellResult.experimentConfigHash).toBe(result.experimentConfigHash);
          expect(cellResult.sweepRequestHash).toBe(result.sweepRequestHash);
        }
      }

      const secondRequest = {
        ...request,
        runId: 'real-pool-second-base',
        base: {
          ...request.base,
          input: { ...request.base.input, throttle: 0.65, steerDeg: 1 },
        },
        baseInputEventSeq: 2,
      } as SweepRequestV1;
      const second = await pool.startSweep(secondRequest);
      validateSweepResult(second, secondRequest.runId);
      expect(second.status).toBe('completed');
      expect(second.completedCount).toBe(256);
      expect(second.baseInputEventSeq).toBe(2);
      expect(second.experimentConfigHash).not.toBe(result.experimentConfigHash);
      expect(clients.flatMap((client) => client.requestedCellIndices)).toHaveLength(512);
      for (const client of clients) {
        expect(client.initializations).toHaveLength(1);
        expect(client.initializations[0]?.config.input.throttle).toBe(0.4);
        const secondCells = client.results.filter((cell) => cell.runId === secondRequest.runId);
        expect(secondCells.length).toBeGreaterThan(0);
        for (const cell of secondCells) {
          expect(cell.physicsConfigHash).toBe(second.physicsConfigHash);
          expect(cell.experimentConfigHash).toBe(second.experimentConfigHash);
          expect(cell.sweepRequestHash).toBe(second.sweepRequestHash);
        }
      }
      await pool.releaseResult(request.runId);
      await pool.releaseResult(secondRequest.runId);
    } finally {
      await pool.dispose();
    }
  }, 30_000);

  it('registers the aggregate with live and applies a complete bitwise-matching real run', async () => {
    const owner = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const client = new LocalRealClient();
    const pool = new SweepWorkerPool(
      [client],
      createWasmSweepWorkerAdapter({ loadBindings: () => bindings, resultOwner: owner }),
      { sessionIdPrefix: 'real-owner-pool' },
    );
    try {
      const ready = await owner.initialize(transferableInit());
      const input = owner.execute(liveRequest('input', {
        throttle: 0.4,
        excitation: {
          kind: 'stepSteer', startTime: 0, duration: 0.05, loop: false,
          loopMode: 'continuous', cycleCount: 1, params: { steerDeg: 2 },
        },
      })) as InputAck;
      const identity = owner.getSweepIdentity();
      const template = makeSweepRequest();
      const request = {
        ...template,
        runId: 'real-owner-apply',
        metrics: ['cplvN', 'minGapMm'],
        base: {
          spec: ready.config.spec,
          setup: ready.config.setup,
          condition: ready.config.condition,
          input: input.input,
        },
        baseRevisions: ready.revisions,
        baseInputEventSeq: input.inputEventSeq,
        durationS: 0.46,
      } as SweepRequestV1;
      const result = await pool.startSweep(request);
      validateSweepResult(result, request.runId);
      expect(result.totalSteps).toBe(230);
      expect(result.activeSteps).toBe(25);
      expect(result.tailSteps).toBe(200);
      expect(result.sampleStride).toBe(5);
      expect(result.experimentConfigHash).toBe(identity.experimentConfigHash);
      const cellIndex = result.cellStatus.findIndex((status) => status === 0);
      expect(cellIndex).toBeGreaterThanOrEqual(0);

      const apply = {
        runId: request.runId,
        cellIndex,
        expected: {
          revisions: ready.revisions,
          physicsConfigHash: identity.physicsConfigHash,
          experimentConfigHash: identity.experimentConfigHash,
          inputEventSeq: input.inputEventSeq,
        },
      };
      const applied = owner.execute(liveRequest('sweepApply', apply)) as RealApplyAck;
      expect(applied).toMatchObject({
        command: 'sweepApply', applied: true, cellIndex, effectiveStep: 230,
        inputEventSeq: 2, totalSteps: 230, activeSteps: 25, tailSteps: 200, sampleCount: 46,
        revisions: { geometryRevision: 0, setupRevision: 1 },
      });
      for (let metricIndex = 0; metricIndex < result.metrics.length; metricIndex += 1) {
        expect(applied.metrics[metricIndex]).toBe(result.metrics[metricIndex]!.values[cellIndex]);
      }
      expect(applied.trim.achievedLatG).toBe(result.cellTrim[cellIndex]!.achievedLatG);
      expect(applied.trim.maxLatG).toBe(result.cellTrim[cellIndex]!.maxLatG);
      expect(applied.trim.limitAxle).toBe(result.cellTrim[cellIndex]!.limitAxle);
      expect(owner.getSweepIdentity().experimentConfigHash).not.toBe(identity.experimentConfigHash);

      const snapshot = owner.execute(liveRequest('snapshot', null)) as TelemetrySnapshotV1;
      validateTelemetrySnapshot(snapshot);
      expect(snapshot.replay.stepCount).toBe(230);
      expect(snapshot.replay.t).toBeCloseTo(0.46, 12);
      expect(snapshot.replay.inputEventSeq).toBe(2);
      expect(snapshot.replay.currentInput).toEqual(request.base.input);
      expect(snapshot.replay.scheduler.resetCount).toBe(1);

      const configured = owner.execute(liveRequest('configure', {
        patch: {}, expected: applied.revisions,
      })) as ConfigAck;
      const yCount = result.axes[1].count;
      const ix = Math.floor(cellIndex / yCount);
      const iy = cellIndex % yCount;
      expect(configured.config.spec).toEqual(request.base.spec);
      expect(configured.config.condition).toEqual(request.base.condition);
      expect(configured.config.input).toEqual(request.base.input);
      expect(configured.config.setup).toEqual({
        ...request.base.setup,
        wheelRateF: result.axes[0].values[ix],
        wheelRateR: result.axes[1].values[iy],
      });
      expect(configured.effectiveStep).toBe(230);
    } finally {
      await pool.dispose();
      owner.dispose();
    }
  }, 30_000);

  it('rejects invalid cells and advanced live timelines without changing the car', async () => {
    const owner = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const pool = new SweepWorkerPool(
      [new LocalRealClient()],
      createWasmSweepWorkerAdapter({ loadBindings: () => bindings, resultOwner: owner }),
    );
    try {
      const ready = await owner.initialize(transferableInit());
      const input = owner.execute(liveRequest('input', { throttle: 0.4 })) as InputAck;
      const identity = owner.getSweepIdentity();
      const template = makeSweepRequest();
      const request = {
        ...template,
        runId: 'real-owner-stale',
        base: {
          spec: ready.config.spec,
          setup: ready.config.setup,
          condition: ready.config.condition,
          input: input.input,
        },
        baseRevisions: ready.revisions,
        baseInputEventSeq: input.inputEventSeq,
      } as SweepRequestV1;
      await pool.startSweep(request);
      const apply = {
        runId: request.runId,
        cellIndex: 0,
        expected: {
          revisions: ready.revisions,
          physicsConfigHash: identity.physicsConfigHash,
          experimentConfigHash: identity.experimentConfigHash,
          inputEventSeq: input.inputEventSeq,
        },
      };
      const before = owner.execute(liveRequest('snapshot', null)) as TelemetrySnapshotV1;
      expect(() => owner.execute(liveRequest('sweepApply', { ...apply, cellIndex: 256 })))
        .toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
      expect(owner.execute(liveRequest('snapshot', null))).toEqual(before);

      const stepped = owner.execute(liveRequest('control', { command: 'stepForward' })) as CommandAck;
      expect(stepped.effectiveStep).toBe(5);
      const afterStep = owner.execute(liveRequest('snapshot', null)) as TelemetrySnapshotV1;
      expect(() => owner.execute(liveRequest('sweepApply', apply)))
        .toThrowError(expect.objectContaining({ code: 'E_STALE_REVISION' }));
      expect(owner.execute(liveRequest('snapshot', null))).toEqual(afterStep);

      owner.execute(liveRequest('input', { throttle: 0.5 }));
      const afterInput = owner.execute(liveRequest('snapshot', null)) as TelemetrySnapshotV1;
      expect(() => owner.execute(liveRequest('sweepApply', apply)))
        .toThrowError(expect.objectContaining({ code: 'E_STALE_REVISION' }));
      expect(owner.execute(liveRequest('snapshot', null))).toEqual(afterInput);
    } finally {
      await pool.dispose();
      owner.dispose();
    }
  }, 30_000);
});
