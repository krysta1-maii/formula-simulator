import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient, WORKER_PROTOCOL, validateSweepResult, validateTelemetrySnapshot,
  type BackendReady, type CommandAck, type ConfigAck, type InputAck,
  type PhysicsInit, type PhysicsWorkerInit, type SweepEventSink,
  type SweepRequestV1, type SweepResultV1, type TelemetrySnapshotV1,
  type WorkerEndpoint, type WorkerRequest, type WorkerRequestType,
} from '@fs01/protocol';
import { makeInit, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { SweepWorkerPool, type SweepPoolClient } from '../src/runtime/sweep-worker-pool';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import {
  createWasmPhysicsAdapter, instantiateWasmBindings, type WasmPhysicsAdapter,
} from '../src/runtime/wasm/adapter';
import { createWasmSweepWorkerAdapter } from '../src/runtime/wasm/sweep-pool-adapter';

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
      expect(result.physicsConfigHash).toBe(identity.physicsConfigHash);
      // v5.3: sweep experimentConfigHash is computed from request.base.input, not live initialInput.
      expect(result.experimentConfigHash).not.toBe(identity.experimentConfigHash);
      const cellIndex = result.cellStatus.findIndex((status) => status === 0);
      expect(cellIndex).toBeGreaterThanOrEqual(0);

      const apply = {
        runId: request.runId,
        cellIndex,
        expected: {
          revisions: ready.revisions,
          physicsConfigHash: identity.physicsConfigHash,
          experimentConfigHash: result.experimentConfigHash,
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

  it('decouples sweepApply from live stepping/input and rejects invalid cells or mutated config', async () => {
    const owner = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const pool = new SweepWorkerPool(
      [new LocalRealClient()],
      createWasmSweepWorkerAdapter({ loadBindings: () => bindings, resultOwner: owner }),
    );
    try {
      const ready = await owner.initialize(transferableInit());
      const identity = owner.getSweepIdentity();
      const template = makeSweepRequest();
      // Independent preset input (different from live currentInput) with startTime=0, loop=false
      const presetInput = {
        ...ready.config.input,
        throttle: 0.4,
        excitationLoop: false,
        excitation: {
          kind: 'stepSteer' as const,
          startTime: 0,
          duration: 0.2,
          loop: false,
          loopMode: 'continuous' as const,
          cycleCount: 1,
          params: {
            amplitudeMm: 25,
            speedKph: 140,
            side: 'left' as const,
            pulseLengthM: 0.9,
            freqHz: 1.5,
            cycles: 1,
            fStartHz: 0.5,
            fEndHz: 5,
            sweepDuration: 0.2,
            scale: 1,
            steerDeg: 2,
            throttlePeak: 0.85,
            brakePeak: 0.85,
            speedHold: false,
            impulseKind: null,
          },
        },
      };
      const request = {
        ...template,
        runId: 'real-owner-decoupled',
        metrics: ['cplvN', 'minGapMm'],
        base: {
          spec: ready.config.spec,
          setup: ready.config.setup,
          condition: ready.config.condition,
          input: presetInput,
        },
        baseRevisions: ready.revisions,
        baseInputEventSeq: 0,
        durationS: 0.62,
      } as SweepRequestV1;
      const result = await pool.startSweep(request);
      validateSweepResult(result, request.runId);
      const cellIndex = result.cellStatus.findIndex((status) => status === 0);
      expect(cellIndex).toBeGreaterThanOrEqual(0);

      const apply = {
        runId: request.runId,
        cellIndex,
        expected: {
          revisions: ready.revisions,
          physicsConfigHash: identity.physicsConfigHash,
        },
      };
      const before = owner.execute(liveRequest('snapshot', null)) as TelemetrySnapshotV1;
      expect(() => owner.execute(liveRequest('sweepApply', { ...apply, cellIndex: 256 })))
        .toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
      expect(owner.execute(liveRequest('snapshot', null))).toEqual(before);

      // Advance live simulation AND mutate live input — sweepApply MUST still succeed bit-exact!
      const stepped = owner.execute(liveRequest('control', { command: 'stepForward' })) as CommandAck;
      expect(stepped.effectiveStep).toBe(5);
      owner.execute(liveRequest('input', { throttle: 0.85, steerDeg: -3 }));
      owner.execute(liveRequest('control', { command: 'stepForward' }));

      const applied = owner.execute(liveRequest('sweepApply', apply)) as RealApplyAck;
      expect(applied).toMatchObject({
        command: 'sweepApply', applied: true, cellIndex, effectiveStep: 310,
        revisions: { geometryRevision: 0, setupRevision: 1 },
      });
      for (let metricIndex = 0; metricIndex < result.metrics.length; metricIndex += 1) {
        expect(applied.metrics[metricIndex]).toBe(result.metrics[metricIndex]!.values[cellIndex]);
      }
      expect(applied.trim.achievedLatG).toBe(result.cellTrim[cellIndex]!.achievedLatG);
      expect(applied.trim.maxLatG).toBe(result.cellTrim[cellIndex]!.maxLatG);
      expect(applied.trim.limitAxle).toBe(result.cellTrim[cellIndex]!.limitAxle);

      // Now run a fresh sweep at the updated revisions, then mutate setup -> MUST fail E_STALE_REVISION!
      const nextReadyConfig = owner.execute(liveRequest('configure', {
        patch: {}, expected: applied.revisions,
      })) as ConfigAck;
      const staleSweepReq = {
        ...request,
        runId: 'real-owner-stale-config',
        base: {
          spec: nextReadyConfig.config.spec,
          setup: nextReadyConfig.config.setup,
          condition: nextReadyConfig.config.condition,
          input: presetInput,
        },
        baseRevisions: nextReadyConfig.revisions,
        baseInputEventSeq: 0,
      } as SweepRequestV1;
      await pool.startSweep(staleSweepReq);

      const mutated = owner.execute(liveRequest('configure', {
        patch: { setup: { fuelMass: 45 } },
        expected: nextReadyConfig.revisions,
      })) as ConfigAck;
      expect(mutated.revisions.setupRevision).toBe(nextReadyConfig.revisions.setupRevision + 1);
      const afterConfigMutation = owner.execute(liveRequest('snapshot', null)) as TelemetrySnapshotV1;

      expect(() => owner.execute(liveRequest('sweepApply', {
        runId: staleSweepReq.runId,
        cellIndex,
        expected: {
          revisions: nextReadyConfig.revisions,
          physicsConfigHash: nextReadyConfig.physicsConfigHash,
        },
      }))).toThrowError(expect.objectContaining({ code: 'E_STALE_REVISION' }));
      expect(owner.execute(liveRequest('snapshot', null))).toEqual(afterConfigMutation);
    } finally {
      await pool.dispose();
      owner.dispose();
    }
  }, 30_000);

  it('executes 4-worker binary sweep cells over MessageChannel with zero sweepStart and bitwise equality', async () => {
    class PortEndpoint implements WorkerEndpoint {
      private readonly port: MessagePort;
      private handler: ((event: MessageEvent<unknown>) => unknown) | null = null;
      onerror: ((event: ErrorEvent) => unknown) | null = null;
      onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null = null;

      constructor(port: MessagePort) {
        this.port = port;
        this.port.onmessage = (event) => this.handler?.(event);
        this.port.start();
      }
      get onmessage() { return this.handler; }
      set onmessage(fn: ((event: MessageEvent<unknown>) => unknown) | null) { this.handler = fn; }
      postMessage(message: unknown, transfer: Transferable[] = []): void {
        this.port.postMessage(message, transfer);
      }
      terminate(): void {
        this.handler = null;
        this.port.onmessage = null;
        this.port.close();
      }
    }

    class PortHost implements WorkerHost {
      private readonly port: MessagePort;
      private handler: ((event: MessageEvent<unknown>) => unknown) | null = null;

      constructor(port: MessagePort) {
        this.port = port;
        this.port.onmessage = (event) => this.handler?.(event);
        this.port.start();
      }
      get onmessage() { return this.handler; }
      set onmessage(fn: ((event: MessageEvent<unknown>) => unknown) | null) { this.handler = fn; }
      postMessage(message: unknown, transfer: Transferable[] = []): void {
        this.port.postMessage(message, transfer);
      }
    }

    const runtimes: PhysicsWorkerRuntime[] = [];
    let workerSweepStartCalls = 0;
    const clients = Array.from({ length: 4 }, () => {
      const channel = new MessageChannel();
      const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
      const origExecute = adapter.execute.bind(adapter);
      adapter.execute = (req) => {
        if (req.type === 'sweepStart') workerSweepStartCalls += 1;
        return origExecute(req);
      };
      runtimes.push(new PhysicsWorkerRuntime(new PortHost(channel.port2), adapter));
      return new PhysicsWorkerClient(new PortEndpoint(channel.port1));
    });

    const owner = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const pool = new SweepWorkerPool(
      clients,
      createWasmSweepWorkerAdapter({ loadBindings: () => bindings, resultOwner: owner }),
      { sessionIdPrefix: 'binary-mc-pool' },
    );
    try {
      const ready = await owner.initialize(transferableInit());
      const template = makeSweepRequest();
      const request = {
        ...template,
        runId: 'binary-mc-run',
        metrics: ['cplvN', 'minGapMm'],
        base: {
          spec: ready.config.spec,
          setup: ready.config.setup,
          condition: ready.config.condition,
          input: ready.config.input,
        },
        baseRevisions: ready.revisions,
        baseInputEventSeq: 0,
      } as SweepRequestV1;

      const pooled = await pool.startSweep(request);
      validateSweepResult(pooled, request.runId);
      expect(workerSweepStartCalls).toBe(0);
      expect(pooled.completedCount).toBe(256);

      const sequential = await owner.execute({
        protocol: WORKER_PROTOCOL, sessionId: 'seq-ref', seq: ++liveSequence,
        requestId: `seq-ref:${liveSequence}`, epoch: 1, type: 'sweepStart',
        payload: { ...request, runId: 'seq-ref-run' },
      }) as SweepResultV1;

      expect(pooled.physicsConfigHash).toBe(sequential.physicsConfigHash);
      expect(pooled.experimentConfigHash).toBe(sequential.experimentConfigHash);
      expect(pooled.sweepRequestHash).toBe(sequential.sweepRequestHash);
      expect(Array.from(pooled.cellStatus)).toEqual(Array.from(sequential.cellStatus));
      for (let m = 0; m < request.metrics.length; m += 1) {
        const pVals = pooled.metrics[m]!.values;
        const sVals = sequential.metrics[m]!.values;
        for (let i = 0; i < pVals.length; i += 1) {
          expect(Object.is(pVals[i], sVals[i])).toBe(true);
        }
      }
      for (let i = 0; i < pooled.cellTrim.length; i += 1) {
        expect(Object.is(pooled.cellTrim[i]!.achievedLatG, sequential.cellTrim[i]!.achievedLatG)).toBe(true);
        expect(Object.is(pooled.cellTrim[i]!.maxLatG, sequential.cellTrim[i]!.maxLatG)).toBe(true);
        expect(pooled.cellTrim[i]!.limitAxle).toBe(sequential.cellTrim[i]!.limitAxle);
      }
    } finally {
      await pool.dispose();
      await Promise.all(runtimes.map((runtime) => runtime.dispose()));
      owner.dispose();
    }
  }, 30_000);
});
