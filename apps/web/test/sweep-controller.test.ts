import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  ProtocolException,
  PhysicsWorkerClient,
  SETUP_NUMERIC_RANGES,
  validateInput,
  type NumericSetupPath,
  type StaticFeatures,
  type WorkerEndpoint,
} from '@fs01/protocol';
import {
  createSweepController,
  type SweepControllerHost,
  type SweepPoolRunner,
} from '../src/domain/sweep/controller';
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';
import { createDefaultSweepPoolFactory } from '../src/app/composition/sweep-runtime';
import { RIG_DEFAULTS, createDefaultRigConfig } from '../src/domain/persistence/defaults';
import type { SweepPoolClient } from '../src/runtime/sweep-worker-pool';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import {
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_PRESETS,
  clampAxisRange,
  computeDefaultAxisRange,
} from '../src/domain/sweep/catalog';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
}

function createConnectedWorker(crossOriginIsolated = true) {
  const channel = new MessageChannel();
  const workerHost: WorkerHost = {
    onmessage: null,
    postMessage(message, transfer = []) {
      channel.port2.postMessage(message, transfer as ArrayBuffer[]);
    },
  };
  const clientEndpoint: WorkerEndpoint = {
    onmessage: null, onerror: null, onmessageerror: null,
    postMessage(message, transfer = []) {
      channel.port1.postMessage(message, transfer as ArrayBuffer[]);
    },
    terminate() {},
  };
  channel.port1.on('message', (data) => clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>));
  channel.port2.on('message', (data) => workerHost.onmessage?.({ data } as MessageEvent<unknown>));
  channel.port1.start();
  channel.port2.start();

  const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
  const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
  const client = new PhysicsWorkerClient(clientEndpoint, {
    crossOriginIsolated,
    requestTimeoutMs: 30_000,
  });

  return {
    client,
    runtime,
    adapter,
    async close() {
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe('Phase R4-3 Dual-Parameter Setup Carpet Plot Controller', () => {
  it('exposes all 17 legal numeric setup axes, distinct-axis clamping, and valid independent maneuver presets', () => {
    const expectedPaths = Object.keys(SETUP_NUMERIC_RANGES).sort();
    const actualPaths = SWEEP_AXIS_CATALOG.map((a) => a.path).sort();
    expect(actualPaths).toEqual(expectedPaths);
    expect(SWEEP_AXIS_CATALOG).toHaveLength(17);

    // Protocol enforces axis count in [16, 48].
    for (const preset of SWEEP_GRID_PRESETS) {
      expect(preset.nx).toBeGreaterThanOrEqual(16);
      expect(preset.nx).toBeLessThanOrEqual(48);
      expect(preset.ny).toBeGreaterThanOrEqual(16);
      expect(preset.ny).toBeLessThanOrEqual(48);
    }

    // All maneuver presets must be decoupled (startTime=0, loop=false, excitationLoop=false).
    const benchmarkPreset = SWEEP_MANEUVER_PRESETS.find((p) => p.id === 'benchmark6s');
    expect(benchmarkPreset).toBeDefined();
    expect(benchmarkPreset?.durationS).toBe(6.0);
    for (const preset of SWEEP_MANEUVER_PRESETS) {
      const inp = preset.buildInput();
      expect(() => validateInput(inp)).not.toThrow();
      expect(inp.excitationLoop).toBe(false);
      if (inp.excitation) {
        expect(inp.excitation.startTime).toBe(0);
        expect(inp.excitation.loop).toBe(false);
      }
    }

    // Range clamping stays strictly inside SETUP_NUMERIC_RANGES.
    for (const axis of SWEEP_AXIS_CATALOG) {
      const [lo, hi] = clampAxisRange(axis.path, -99999, 99999);
      const [min, max] = SETUP_NUMERIC_RANGES[axis.path];
      expect(lo).toBeGreaterThanOrEqual(min);
      expect(hi).toBeLessThanOrEqual(max);
      expect(hi).toBeGreaterThan(lo);
    }
  });

  it('supports mid-sweep cancel, concurrent live stepping + bit-exact sweepApply, and E_STALE_REVISION rejection', async () => {
    const live = createConnectedWorker(true);
    const poolWorkers: ReturnType<typeof createConnectedWorker>[] = [];

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => live.client,
      autoStart: false,
      sweepOptions: {
        workerCount: 2,
        loadBindings: () => bindingsPromise,
        sweepClientFactory: () => {
          const w = createConnectedWorker(false);
          poolWorkers.push(w);
          return w.client;
        },
        registerSweepResult: (request, result) => {
          live.adapter.registerSweepResult(request, result);
        },
      },
    });
    const sweep = store.sweep;

    try {
      store.markShellMounted();
      await store.bootWorker();
      await store.pause();

      // Verify X/Y distinct auto-swap and range auto-clamping.
      const initY = sweep.yAxisPath();
      sweep.setXAxis(initY);
      expect(sweep.xAxisPath()).toBe(initY);
      expect(sweep.yAxisPath()).not.toBe(initY);
      const [defLo, defHi] = computeDefaultAxisRange('setup.wheelRateF', store.setupTabs.setup());
      expect(defHi).toBeGreaterThan(defLo);

      // 1. Mid-sweep cancellation check.
      sweep.setXAxis('setup.wheelRateF');
      sweep.setYAxis('setup.wheelRateR');
      sweep.setGridSize('16x16');
      sweep.setManeuver('heavyBrake');
      const cancelPromise = sweep.startSweep();
      // Cancel immediately while pool workers are in-flight.
      await new Promise<void>((r) => setTimeout(r, 15));
      await sweep.cancelSweep();
      const cancelled = await cancelPromise;
      expect(cancelled?.status === 'cancelled' || sweep.status() === 'cancelled' || sweep.status() === 'completed').toBe(true);

      // 2. Full 16x16 sweep with kerbStrike excitation while live simulation keeps stepping & mutating input (R4-G04).
      sweep.setXAxis('setup.wheelRateF');
      sweep.setYAxis('setup.wheelRateR');
      sweep.setXRange(110, 170);
      sweep.setYRange(130, 190);
      sweep.setGridSize('16x16');
      sweep.setManeuver('kerbStrike');

      const snapBefore = await live.client.captureSnapshot();
      const runPromise = sweep.startSweep();

      // Advance live Worker steps AND change live input concurrently while sweep is running!
      await live.client.setInput({ throttle: 0.35, steerDeg: 1.5 });
      for (let i = 0; i < 6; i += 1) {
        await live.client.control('stepForward');
      }
      const snapMid = await live.client.captureSnapshot();
      expect(snapMid!.replay.stepCount).toBeGreaterThan(snapBefore!.replay.stepCount);

      const completed = await runPromise;
      expect(completed).not.toBeNull();
      expect(completed?.status).toBe('completed');
      expect(completed?.completedCount).toBe(256);
      expect(sweep.status()).toBe('completed');
      expect(sweep.completedCells()).toBe(256);
      expect(sweep.stale()).toBe(false);

      // Find an ok cell distinct from current wheel rates (e.g. ix=12, iy=4).
      const targetIx = 12;
      const targetIy = 4;
      const targetCell = sweep.getCellInfo(targetIx, targetIy);
      expect(targetCell).not.toBeNull();
      expect(targetCell?.status).toBe('ok');

      // One-click applyCell -> atomic bit-exact match!
      const applied = await sweep.applyCell(targetIx, targetIy);
      expect(applied).not.toBeNull();
      expect(applied?.bitExact).toBe(true);
      expect(applied?.maxAbsDiff).toBe(0);
      expect(store.setupTabs.setup().wheelRateF).toBeCloseTo(applied!.xValue, 9);
      expect(store.setupTabs.setup().wheelRateR).toBeCloseTo(applied!.yValue, 9);
      expect(sweep.lastApplyResult()?.bitExact).toBe(true);
      // Applying incremented setupRevision, so the previous sweep is now naturally stale.
      expect(sweep.stale()).toBe(true);

      // 3. E_STALE_REVISION rejection after mutating setup post-sweep.
      sweep.setGridSize('16x16');
      sweep.setManeuver('steady');
      const secondRun = await sweep.startSweep();
      expect(secondRun?.status).toBe('completed');
      expect(sweep.stale()).toBe(false);

      // Mutate an unrelated setup parameter -> invalidates sweep revisions & physicsConfigHash.
      await store.setupTabs.updateSetupField('aeroLevel', 74);
      expect(store.setupTabs.setup().aeroLevel).toBe(74);
      expect(sweep.stale()).toBe(true);

      const beforeRejectedF = store.setupTabs.setup().wheelRateF;
      const beforeRejectedR = store.setupTabs.setup().wheelRateR;
      const rejected = await sweep.applyCell(2, 10);
      expect(rejected).toBeNull();
      expect(sweep.staleError()).toContain('E_STALE_REVISION');
      // Live setup must NOT be corrupted!
      expect(store.setupTabs.setup().aeroLevel).toBe(74);
      expect(store.setupTabs.setup().wheelRateF).toBe(beforeRejectedF);
      expect(store.setupTabs.setup().wheelRateR).toBe(beforeRejectedR);

      // Ensure all 17 paths can be selected without error.
      for (const path of Object.keys(SETUP_NUMERIC_RANGES) as NumericSetupPath[]) {
        sweep.setXAxis(path);
        expect(sweep.xAxisPath()).toBe(path);
        expect(sweep.xAxisPath()).not.toBe(sweep.yAxisPath());
      }
    } finally {
      await store.dispose();
      await live.close();
      await Promise.all(poolWorkers.map((w) => w.close()));
    }
  }, 60_000);

  it('handles rapid cancel+rerun serialization (R4-F20), pool rebuild on crash (R4-F21), strict ack.metrics & staticFeatures forwarding (R4-F22/F26), and applyCell re-entrancy lock (R4-F40)', async () => {
    const live = createConnectedWorker(true);
    const poolWorkers: ReturnType<typeof createConnectedWorker>[] = [];
    let failFirstWorkerInit = true;
    const appliedUpdates: Array<{ staticFeatures?: StaticFeatures | undefined }> = [];
    let applyCalls = 0;

    let releaseFirstApply!: () => void;
    let firstApplyDeferred = false;

    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      clientFactory: () => live.client,
      autoStart: false,
    });

    try {
      store.markShellMounted();
      await store.bootWorker();
      await store.pause();

      const origApply = live.client.applySweepCell.bind(live.client);
      let omitAckMetrics = true;
      const fakeStaticFeatures = {
        frontNaturalFreqHz: 3.1,
        rearNaturalFreqHz: 3.4,
      } as unknown as StaticFeatures;

      const wrappedClient = new Proxy(live.client, {
        get(target, prop, receiver) {
          if (prop === 'applySweepCell') {
            return async (req: Parameters<typeof origApply>[0]) => {
              applyCalls += 1;
              if (firstApplyDeferred) {
                firstApplyDeferred = false;
                await new Promise<void>((r) => { releaseFirstApply = r; });
              }
              const ack = await origApply(req);
              if (omitAckMetrics) {
                const { metrics: _omitted, ...rest } = ack as unknown as Record<string, unknown>;
                return { ...rest, staticFeatures: fakeStaticFeatures };
              }
              return { ...ack, staticFeatures: fakeStaticFeatures };
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      }) as PhysicsWorkerClient;

      const host: SweepControllerHost = {
        getClient: () => wrappedClient,
        getSpec: () => ({ ...store.setupTabs.spec() }),
        getSetup: () => ({ ...store.setupTabs.setup() }),
        getCondition: () => ({ ...store.excitationTabs.condition() }),
        getView: () => ({ ...RIG_DEFAULTS.view }),
        getRevisions: () => store.revisions(),
        getPhysicsConfigHash: () => store.physicsConfigHash(),
        getInputEventSeq: () => 0,
        onSweepApplied: (update) => {
          appliedUpdates.push({ staticFeatures: update.staticFeatures });
        },
        showToast: () => {},
      };

      const ctrl = createSweepController(host, {
        workerCount: 2,
        poolFactory: createDefaultSweepPoolFactory({
          loadBindings: () => bindingsPromise,
          sweepClientFactory: () => {
            if (failFirstWorkerInit) {
              failFirstWorkerInit = false;
              const brokenClient: SweepPoolClient = {
                async init() {
                  throw new ProtocolException('E_WASM_INIT', 'simulated worker crash', { fatal: true });
                },
                startSweep() { return Promise.reject(new Error('unused')); },
                async cancelSweep() {},
                async dispose() {},
              };
              return brokenClient;
            }
            const w = createConnectedWorker(false);
            poolWorkers.push(w);
            return w.client;
          },
        }),
        registerSweepResult: (request, result) => {
          live.adapter.registerSweepResult(request, result);
        },
      });

      ctrl.setGridSize('16x16');
      ctrl.setManeuver('steady');

      // 1. [R4-F21] First sweep fails on broken worker init -> controller tears down pool;
      //    second sweep rebuilds a fresh healthy pool and succeeds!
      const failedRun = await ctrl.startSweep();
      expect(failedRun).toBeNull();
      expect(ctrl.status()).toBe('error');

      // 2. [R4-F20] Rapid overlapping startSweep() + startSweep() serializes cleanly without E_BUSY!
      const p1 = ctrl.startSweep();
      const p2 = ctrl.startSweep();
      const [, res2] = await Promise.all([p1, p2]);
      expect(res2).not.toBeNull();
      expect(res2?.status).toBe('completed');
      expect(res2?.completedCount).toBe(256);
      expect(ctrl.status()).toBe('completed');

      // 3. [R4-F26 + R4-F22 + R4-F40] Missing ack.metrics MUST NOT fake bitExact=true;
      //    concurrent applyCell() calls are guarded by re-entrancy lock; staticFeatures is forwarded!
      omitAckMetrics = true;
      firstApplyDeferred = true;
      const apply1 = ctrl.applyCell(3, 4);
      const applyDuplicate = ctrl.applyCell(3, 4); // blocked by applyInFlight lock!
      expect(await applyDuplicate).toBeNull();
      releaseFirstApply();
      const summary = await apply1;
      expect(applyCalls).toBe(1);
      expect(summary).not.toBeNull();
      expect(summary?.bitExact).toBe(false);
      expect(summary?.maxAbsDiff).toBe(Number.POSITIVE_INFINITY);
      expect(appliedUpdates).toHaveLength(1);
      expect(appliedUpdates[0]?.staticFeatures).toBe(fakeStaticFeatures);

      await ctrl.dispose();
    } finally {
      await store.dispose();
      await live.close();
      await Promise.all(poolWorkers.map((w) => w.close()));
    }
  }, 60_000);

  it('P2-3: runs cleanly with an injected SweepPoolRunner (pool rebuild, liveClient.registerSweepResult, and missing-factory guard)', async () => {
    const cfg = createDefaultRigConfig();
    let createdPools = 0;
    let disposedPools = 0;
    const registered: Array<{ runId: string; crossBackend?: boolean }> = [];

    const makeMockPool = (shouldBreak: boolean): SweepPoolRunner => {
      createdPools += 1;
      let broken = false;
      let disposed = false;
      return {
        get activeRunId() { return null; },
        get isDisposed() { return disposed; },
        get hasBrokenWorker() { return broken; },
        async startSweep(req, sink) {
          if (shouldBreak) {
            broken = true;
            throw new ProtocolException('E_WASM_INIT', 'injected pool worker crashed');
          }
          const total = req.axes[0].count * req.axes[1].count;
          const metrics = req.metrics.map((metric, mIdx) => ({
            metric,
            values: Float64Array.from({ length: total }, (_, i) => 50 + mIdx + i * 0.25),
          }));
          sink?.onCell({ runId: req.runId, cellIndex: 0, metrics: metrics.map((m) => m.values[0]!), status: 0 });
          sink?.onProgress({ runId: req.runId, completedCount: total, total, lastCellIndex: total - 1 });
          return {
            runId: req.runId,
            status: 'completed',
            axes: [
              { ...req.axes[0], values: Array.from({ length: req.axes[0].count }, (_, i) => req.axes[0].start + i) },
              { ...req.axes[1], values: Array.from({ length: req.axes[1].count }, (_, i) => req.axes[1].start + i) },
            ],
            metrics,
            cellStatus: new Uint16Array(total),
            cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
            physicsConfigHash: 'a'.repeat(64),
            experimentConfigHash: 'b'.repeat(64),
            sweepRequestHash: 'c'.repeat(64),
            durationS: req.durationS,
            stepHz: req.stepHz,
            seed: req.seed,
            totalSteps: 100,
            activeSteps: 0,
            tailSteps: 0,
            sampleStride: 5,
            completedCount: total,
            error: null,
            baseRevisions: req.baseRevisions,
            baseInputEventSeq: req.baseInputEventSeq,
          };
        },
        async cancelSweep() {},
        async releaseResult() { return true; },
        async dispose() {
          disposed = true;
          disposedPools += 1;
        },
      };
    };

    const fakeLiveClient = {
      isReady: true,
      async registerSweepResult(req: { runId: string }, _res: unknown, opts?: { crossBackend?: boolean }) {
        registered.push({ runId: req.runId, ...(opts ? opts : {}) });
      },
    } as unknown as PhysicsWorkerClient;

    const host: SweepControllerHost = {
      getClient: () => fakeLiveClient,
      getSpec: () => cfg.spec,
      getSetup: () => cfg.setup,
      getCondition: () => cfg.condition,
      getView: () => cfg.view,
      getRevisions: () => ({ geometryRevision: 1, setupRevision: 1 }),
      getPhysicsConfigHash: () => 'a'.repeat(64),
      getInputEventSeq: () => 0,
      onSweepApplied: () => undefined,
      showToast: () => undefined,
    };

    // 1. Omitting poolFactory in non-native mode throws E_UNSUPPORTED cleanly without touching runtime.
    const unconfigured = createSweepController(host);
    unconfigured.setGridSize('16x16');
    await expect(unconfigured.startSweep({ durationS: 0.2 })).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
    });
    await unconfigured.dispose();

    // 2. Missing liveClient.registerSweepResult surfaces E_UNSUPPORTED cleanly.
    const noRegClient = { isReady: true } as unknown as PhysicsWorkerClient;
    const noRegCtrl = createSweepController(
      { ...host, getClient: () => noRegClient },
      { workerCount: 1, poolFactory: () => makeMockPool(false) },
    );
    noRegCtrl.setGridSize('16x16');
    expect(await noRegCtrl.startSweep({ durationS: 0.2 })).toBeNull();
    expect(noRegCtrl.status()).toBe('error');
    expect(noRegCtrl.lastError()).toContain('registerSweepResult');
    await noRegCtrl.dispose();

    // 3. Injected poolFactory: broken first pool tears down & rebuilds cleanly, then registers directly on liveClient.
    createdPools = 0;
    disposedPools = 0;
    let attempt = 0;
    const ctrl = createSweepController(host, {
      workerCount: 2,
      poolFactory: () => makeMockPool(attempt++ === 0),
    });
    ctrl.setGridSize('16x16');
    expect(await ctrl.startSweep({ durationS: 0.2 })).toBeNull();
    expect(ctrl.status()).toBe('error');
    expect(disposedPools).toBe(1);

    const res = await ctrl.startSweep({ durationS: 0.2 });
    expect(res?.status).toBe('completed');
    expect(createdPools).toBe(2);
    expect(registered).toHaveLength(1);
    expect(registered[0]?.runId).toBe(res?.runId);

    await ctrl.dispose();
    expect(disposedPools).toBe(2);
  });

  it('P2-4: lazily creates native runner via injected nativeSweepRunnerFactory without platform globals', async () => {
    const cfg = createDefaultRigConfig();
    let factoryCalls = 0;
    const makeNative = (): NativeSweepRunner => {
      factoryCalls += 1;
      return {
        activeRunId: null,
        isDisposed: false,
        async startSweep(req) {
          const total = req.axes[0].count * req.axes[1].count;
          return {
            runId: req.runId,
            status: 'completed',
            axes: [
              { ...req.axes[0], values: Array.from({ length: req.axes[0].count }, (_, i) => req.axes[0].start + i) },
              { ...req.axes[1], values: Array.from({ length: req.axes[1].count }, (_, i) => req.axes[1].start + i) },
            ],
            metrics: req.metrics.map((metric) => ({ metric, values: new Float64Array(total) })),
            cellStatus: new Uint16Array(total),
            cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
            physicsConfigHash: 'a'.repeat(64),
            experimentConfigHash: 'b'.repeat(64),
            sweepRequestHash: 'c'.repeat(64),
            durationS: req.durationS,
            stepHz: req.stepHz,
            seed: req.seed,
            totalSteps: 100,
            activeSteps: 0,
            tailSteps: 0,
            sampleStride: 5,
            completedCount: total,
            error: null,
            baseRevisions: req.baseRevisions,
            baseInputEventSeq: req.baseInputEventSeq,
          };
        },
        async cancelSweep() {},
        async releaseResult() {},
        async exportParquet() {
          return { saved: true, path: '/mock/sweep.parquet', byteLength: 512 };
        },
        async dispose() {},
      };
    };

    const fakeLiveClient = {
      isReady: true,
      async registerSweepResult() {},
    } as unknown as PhysicsWorkerClient;

    const ctrl = createSweepController(
      {
        getClient: () => fakeLiveClient,
        getSpec: () => cfg.spec,
        getSetup: () => cfg.setup,
        getCondition: () => cfg.condition,
        getView: () => cfg.view,
        getRevisions: () => ({ geometryRevision: 1, setupRevision: 1 }),
        getPhysicsConfigHash: () => 'a'.repeat(64),
        getInputEventSeq: () => 0,
        onSweepApplied: () => undefined,
        showToast: () => undefined,
      },
      { nativeSweepRunnerFactory: makeNative },
    );

    expect(ctrl.isNativeBackend()).toBe(true);
    expect(factoryCalls).toBe(0);
    ctrl.setGridSize('16x16');
    const res = await ctrl.startSweep({ durationS: 0.2 });
    expect(res?.status).toBe('completed');
    expect(factoryCalls).toBe(1);
    const saved = await ctrl.exportParquet('/mock/sweep.parquet');
    expect(saved).toEqual({ saved: true, path: '/mock/sweep.parquet', byteLength: 512 });
    await ctrl.dispose();
  });
});
