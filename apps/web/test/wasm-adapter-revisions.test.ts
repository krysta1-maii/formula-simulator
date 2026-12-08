import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient,
  PROTOCOL_VERSION,
  createEmptyExcitationFunctions,
  type EpisodeSolveRequest,
  type WorkerEndpoint,
} from '@fs01/protocol';
import { makePhysicsInput, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindings = instantiateWasmBindings(wasmBytes);

function createInProcessWorkerPair() {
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
  return { host, endpoint };
}

function makeDynamicSolveRequest(episodeEpoch: number): EpisodeSolveRequest {
  const input = makePhysicsInput();
  input.boundary.speedKph = 160;
  input.boundary.speedHold = true;
  const exc = createEmptyExcitationFunctions('time_t', 1.2);
  const bump = {
    keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 20 }],
    clampOutside: false,
  };
  exc.road = { dispatchMode: 'left', corners: [bump, null, bump, null] };
  return {
    episodeEpoch,
    tracks: [
      { id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup },
    ],
    boundary: input.boundary,
    excitation: exc,
    stepHz: 500,
    seed: 0,
    chunkSamples: 10,
  };
}

describe('WASM adapter epoch preemption and inputHash integrity across Worker boundary', () => {
  it('preempts superseded episodeEpoch and rejects mismatched sweep inputHash', async () => {
    const { host, endpoint } = createInProcessWorkerPair();
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const runtime = new PhysicsWorkerRuntime(host, adapter);
    const client = new PhysicsWorkerClient(endpoint);

    try {
      const ready = await client.init({
        protocolVersion: PROTOCOL_VERSION,
        sessionId: 'session-epoch-1',
        epoch: 1,
        stepHz: 500,
        seed: 0,
      });
      expect(ready.protocolVersion).toBe(PROTOCOL_VERSION);

      const firstPromise = client.solveEpisode(makeDynamicSolveRequest(1));
      const secondPromise = client.solveEpisode(makeDynamicSolveRequest(2));
      const [first, second] = await Promise.all([firstPromise, secondPromise]);

      expect('cancelled' in first && first.cancelled).toBe(true);
      expect('bundleBuffer' in second).toBe(true);
      if ('bundleBuffer' in second) {
        expect(second.episodeEpoch).toBe(2);
      }

      const stale = await client.solveEpisode(makeDynamicSolveRequest(1));
      expect(stale).toEqual({ episodeEpoch: 1, cancelled: true });

      const preCancel = await client.cancelEpisode(5);
      expect(preCancel).toEqual({ episodeEpoch: 5, cancelled: false });
      const cancelledEpoch5 = await client.solveEpisode(makeDynamicSolveRequest(5));
      expect(cancelledEpoch5).toEqual({ episodeEpoch: 5, cancelled: true });

      const sweepReq = makeSweepRequest();
      await expect(
        client.prepareSweepGrid(sweepReq, '0'.repeat(64)),
      ).rejects.toMatchObject({ code: 'E_SWEEP_INVALID' });

      const validHash = adapter.computeInputHash(sweepReq.base, sweepReq.stepHz, sweepReq.seed);
      const gridId = await client.prepareSweepGrid(sweepReq, validHash);
      expect(gridId).toBeTruthy();
      await client.disposeSweepGrid(gridId);
    } finally {
      await client.dispose();
      await runtime.dispose();
    }
  }, 30_000);
});
