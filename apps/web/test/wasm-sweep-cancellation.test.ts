import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  WORKER_PROTOCOL, validateSweepResult,
  type PhysicsInit, type SweepResultV1, type WorkerRequest, type WorkerResponse,
} from '@fs01/protocol';
import { makeInit, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import {
  createWasmPhysicsAdapter, instantiateWasmBindings, type WasmBindings,
} from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));

function init(): PhysicsInit {
  return makeInit({
    mode: 'transferable',
    core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
    extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
  });
}

function request(type: WorkerRequest['type'], payload: unknown, seq: number, id: string): WorkerRequest {
  return {
    protocol: WORKER_PROTOCOL, sessionId: 'session-1', seq, requestId: id, epoch: 1, type, payload,
  };
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for real WASM condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

describe('real cooperative WASM sweep cancellation', () => {
  it('sets cancellation at message arrival and returns a partial result', async () => {
    const real = await instantiateWasmBindings(wasmBytes);
    let cellCalls = 0;
    const counting = Object.create(real) as WasmBindings;
    Object.defineProperty(counting, 'run_sweep_cell', { value: (handle: number, json: string, cellIndex: number) => {
      cellCalls += 1;
      return real.run_sweep_cell(handle, json, cellIndex);
    } });
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => Promise.resolve(counting) });
    const messages: WorkerResponse[] = [];
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) { messages.push(message as WorkerResponse); },
    };
    const runtime = new PhysicsWorkerRuntime(host, adapter);
    const send = (value: WorkerRequest) => host.onmessage?.({ data: value } as MessageEvent);
    send(request('init', init(), 1, 'init'));
    await waitFor(() => messages.some((message) => message.requestId === 'init' && message.type === 'event'));
    const sweep = { ...makeSweepRequest(), runId: 'running-cancel' };
    send(request('sweepStart', sweep, 2, 'start'));
    await waitFor(() => cellCalls >= 3);
    send(request('sweepCancel', { runId: sweep.runId }, 3, 'cancel'));
    await waitFor(() => messages.some((message) => message.type === 'sweepResult')
      && messages.some((message) => message.requestId === 'cancel'));
    const response = messages.find((message) => message.type === 'sweepResult');
    const result = response?.payload as SweepResultV1;
    validateSweepResult(result, 'start');
    expect(result.status).toBe('cancelled');
    expect(result.completedCount).toBeGreaterThan(0);
    expect(result.completedCount).toBeLessThan(256);
    expect(cellCalls).toBe(result.completedCount);
    await runtime.dispose();
  }, 30_000);
});
