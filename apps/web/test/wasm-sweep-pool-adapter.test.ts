import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient,
  validateSweepResult,
  type SweepRequest,
  type WorkerEndpoint,
} from '@fs01/protocol';
import { makePhysicsInput, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { SweepWorkerPool } from '../src/runtime/sweep-worker-pool';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import {
  createWasmPhysicsAdapter,
  decodeSweepResultJson,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';
import { createWasmSweepWorkerAdapter } from '../src/runtime/wasm/sweep-pool-adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

function createInProcessClient(): { client: PhysicsWorkerClient; cleanup: () => Promise<void> } {
  const host: WorkerHost = {
    onmessage: null,
    postMessage(message: unknown) {
      queueMicrotask(() => {
        endpoint.onmessage?.({ data: message } as MessageEvent<unknown>);
      });
    },
  };
  const endpoint: WorkerEndpoint = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(message: unknown) {
      queueMicrotask(() => {
        host.onmessage?.({ data: message } as MessageEvent<unknown>);
      });
    },
    terminate() {
      host.onmessage = null;
    },
  };
  const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
  const runtime = new PhysicsWorkerRuntime(host, adapter);
  const client = new PhysicsWorkerClient(endpoint);
  return {
    client,
    cleanup: async () => {
      await client.dispose();
      await runtime.dispose();
    },
  };
}

describe('SweepWorkerPool with real WASM fast-grid adapter (v0.11.0)', () => {
  it('matches single-shot WASM run_sweep bitwise across multiple pooled workers and reused bases', async () => {
    const w0 = createInProcessClient();
    const w1 = createInProcessClient();
    const adapter = createWasmSweepWorkerAdapter({ loadBindings: () => bindingsPromise });
    const pool = new SweepWorkerPool([w0.client, w1.client], adapter, { sessionIdPrefix: 'real-pool' });
    const wasm = await bindingsPromise;

    const req: SweepRequest = {
      ...makeSweepRequest(),
      runId: 'real-pool-run-1',
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 4 },
        { path: 'setup.damperRateR', start: 14000, end: 22000, count: 4 },
      ],
      metrics: ['cplvN', 'minGapMm', 'settlingTimeS'],
    };

    const cells: number[] = [];
    try {
      const pooled = await pool.startSweep(req, {
        onCell(event) {
          cells.push(event.cellIndex);
        },
        onProgress() {},
      });
      validateSweepResult(pooled);
      expect(pooled.status).toBe('completed');
      expect(pooled.completedCount).toBe(16);
      expect(cells.sort((a, b) => a - b)).toEqual(Array.from({ length: 16 }, (_, i) => i));

      const direct = decodeSweepResultJson(wasm.run_sweep(JSON.stringify({
        ...req,
        runId: 'real-direct-1',
      })));
      expect(pooled.inputHash).toBe(direct.inputHash);
      expect(Array.from(pooled.cellStatus)).toEqual(Array.from(direct.cellStatus));
      expect(pooled.cellTrim).toEqual(direct.cellTrim);
      for (let m = 0; m < req.metrics.length; m += 1) {
        for (let i = 0; i < 16; i += 1) {
          const pv = pooled.metrics[m]!.values[i]!;
          const dv = direct.metrics[m]!.values[i]!;
          if (Number.isNaN(dv)) {
            expect(Number.isNaN(pv)).toBe(true);
          } else {
            expect(pv).toBe(dv);
          }
        }
      }

      const secondBase = makePhysicsInput();
      secondBase.setup.fuelMass = 45;
      const secondReq: SweepRequest = {
        ...req,
        runId: 'real-pool-run-2',
        base: secondBase,
      };
      const second = await pool.startSweep(secondReq);
      validateSweepResult(second);
      expect(second.status).toBe('completed');
      expect(second.completedCount).toBe(16);
      expect(second.inputHash).not.toBe(pooled.inputHash);

      await pool.releaseResult(req.runId);
      await pool.releaseResult(secondReq.runId);
    } finally {
      await pool.dispose();
      await w0.cleanup();
      await w1.cleanup();
    }
  }, 30_000);
});
