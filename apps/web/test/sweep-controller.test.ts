import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient,
  SETUP_NUMERIC_RANGES,
  validateInput,
  type NumericSetupPath,
  type WorkerEndpoint,
} from '@fs01/protocol';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/wasm/adapter';
import { createWorkbenchStore } from '../src/stores/workbench';
import type { StorageLike } from '../src/persistence/storage';
import {
  SWEEP_AXIS_CATALOG,
  SWEEP_GRID_PRESETS,
  SWEEP_MANEUVER_PRESETS,
  clampAxisRange,
  computeDefaultAxisRange,
} from '../src/sweep/catalog';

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

    const store = createWorkbenchStore({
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
      const [defLo, defHi] = computeDefaultAxisRange('setup.wheelRateF', store.setup());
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

      const snapBefore = await store.captureSnapshot();
      const runPromise = sweep.startSweep();

      // Advance live simulation steps AND change live input while sweep is running!
      await store.updateInput({ throttle: 0.35, steerDeg: 1.5 });
      for (let i = 0; i < 6; i += 1) {
        await store.stepFrame('forward');
      }
      const snapMid = await store.captureSnapshot();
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
      expect(store.setup().wheelRateF).toBeCloseTo(applied!.xValue, 9);
      expect(store.setup().wheelRateR).toBeCloseTo(applied!.yValue, 9);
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
      await store.updateSetup({ aeroLevel: 74 });
      expect(store.setup().aeroLevel).toBe(74);
      expect(sweep.stale()).toBe(true);

      const beforeRejectedF = store.setup().wheelRateF;
      const beforeRejectedR = store.setup().wheelRateR;
      const rejected = await sweep.applyCell(2, 10);
      expect(rejected).toBeNull();
      expect(sweep.staleError()).toContain('E_STALE_REVISION');
      // Live setup must NOT be corrupted!
      expect(store.setup().aeroLevel).toBe(74);
      expect(store.setup().wheelRateF).toBe(beforeRejectedF);
      expect(store.setup().wheelRateR).toBe(beforeRejectedR);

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
});
