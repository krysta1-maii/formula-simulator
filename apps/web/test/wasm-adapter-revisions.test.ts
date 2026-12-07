import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient, WORKER_PROTOCOL,
  type ConfigAck, type RevisionToken, type SweepRequestV1, type SweepResultV1,
  type WorkerEndpoint, type WorkerRequest, type WorkerRequestType,
} from '@fs01/protocol';
import { makeInit, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));
const bindings = instantiateWasmBindings(wasmBytes);

let requestSequence = 0;
function makeRequest(type: WorkerRequestType, payload: unknown): WorkerRequest {
  const seq = ++requestSequence;
  return {
    protocol: WORKER_PROTOCOL,
    sessionId: 'session-rev-1',
    seq,
    requestId: `rev-${seq}`,
    epoch: 1,
    type,
    payload,
  };
}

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

function expectStaleWithRevisions(
  action: () => unknown,
  expectedRevisions: RevisionToken,
  extraDetails?: Record<string, unknown>,
): void {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    code: 'E_STALE_REVISION',
    fatal: false,
    details: expect.objectContaining({
      revisions: expectedRevisions,
      ...(extraDetails ?? {}),
    }),
  });
}

describe('WASM adapter E_STALE_REVISION details.revisions propagation', () => {
  it('attaches current details.revisions on stale configure, trim, selfTests, and sweepApply errors', async () => {
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const init = makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    });
    init.sessionId = 'session-rev-1';
    const ready = await adapter.initialize(init);

    try {
      const configured = adapter.execute(makeRequest('configure', {
        patch: { spec: { wheelbase: 3.45 }, setup: { fuelMass: 22 } },
        expected: ready.revisions,
      })) as ConfigAck;
      const liveRevisions = configured.revisions;
      expect(liveRevisions).toEqual({ geometryRevision: 1, setupRevision: 1 });

      expectStaleWithRevisions(
        () => adapter.execute(makeRequest('configure', {
          patch: { setup: { fuelMass: 35 } },
          expected: { geometryRevision: 0, setupRevision: 0 },
        })),
        liveRevisions,
        { operation: 'configure', wasmCode: 'E_STALE_REVISION' },
      );

      expectStaleWithRevisions(
        () => adapter.execute(makeRequest('trim', {
          expected: { geometryRevision: 0, setupRevision: 0 },
        })),
        liveRevisions,
        {
          expected: { geometryRevision: 0, setupRevision: 0 },
          current: liveRevisions,
        },
      );

      expectStaleWithRevisions(
        () => adapter.execute(makeRequest('selfTests', {
          expected: {
            revisions: { geometryRevision: 0, setupRevision: 0 },
            physicsConfigHash: configured.physicsConfigHash,
          },
        })),
        liveRevisions,
        { operation: 'selfTests', wasmCode: 'E_STALE_REVISION' },
      );

      const baseSweep: SweepRequestV1 = {
        ...makeSweepRequest(),
        base: {
          spec: configured.config.spec,
          setup: configured.config.setup,
          condition: configured.config.condition,
          input: ready.config.input,
        },
        baseRevisions: liveRevisions,
        baseInputEventSeq: 0,
      };
      const sweepResult = await adapter.execute(makeRequest('sweepStart', baseSweep)) as SweepResultV1;
      expect(sweepResult.status).toBe('completed');

      const mutated = adapter.execute(makeRequest('configure', {
        patch: { setup: { fuelMass: 30 } },
        expected: liveRevisions,
      })) as ConfigAck;
      expect(mutated.revisions).toEqual({ geometryRevision: 1, setupRevision: 2 });

      expectStaleWithRevisions(
        () => adapter.execute(makeRequest('sweepApply', {
          runId: baseSweep.runId,
          cellIndex: 0,
          expected: {
            revisions: liveRevisions,
            physicsConfigHash: configured.physicsConfigHash,
          },
        })),
        mutated.revisions,
        { operation: 'sweepApply', wasmCode: 'E_STALE_REVISION' },
      );
    } finally {
      adapter.dispose();
    }
  }, 30_000);

  it('auto-refreshes PhysicsWorkerClient.revisions across the Worker boundary on stale configure and trim', async () => {
    const { host, endpoint } = createInProcessWorkerPair();
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const runtime = new PhysicsWorkerRuntime(host, adapter);
    const client = new PhysicsWorkerClient(endpoint, { crossOriginIsolated: false });

    try {
      const ready = await client.init({
        ...makeInit({
          mode: 'transferable',
          core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
          extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
        }),
        transport: 'transferable',
      });
      expect(client.revisions).toEqual({ geometryRevision: 0, setupRevision: 0 });

      const ack = await client.configure(
        { spec: { wheelbase: 3.52 }, setup: { fuelMass: 18 } },
        ready.revisions,
      );
      expect(ack.revisions).toEqual({ geometryRevision: 1, setupRevision: 1 });

      await expect(
        client.configure({ setup: { fuelMass: 40 } }, { geometryRevision: 0, setupRevision: 0 }),
      ).rejects.toMatchObject({
        code: 'E_STALE_REVISION',
        details: expect.objectContaining({
          revisions: { geometryRevision: 1, setupRevision: 1 },
        }),
      });
      expect(client.revisions).toEqual({ geometryRevision: 1, setupRevision: 1 });

      adapter.execute(makeRequest('configure', {
        patch: { setup: { fuelMass: 28 } },
        expected: { geometryRevision: 1, setupRevision: 1 },
      }));
      expect(adapter.getRevisions()).toEqual({ geometryRevision: 1, setupRevision: 2 });
      expect(client.revisions).toEqual({ geometryRevision: 1, setupRevision: 1 });

      await expect(
        client.computeTrim({ geometryRevision: 1, setupRevision: 1 }),
      ).rejects.toMatchObject({
        code: 'E_STALE_REVISION',
        details: expect.objectContaining({
          revisions: { geometryRevision: 1, setupRevision: 2 },
        }),
      });
      expect(client.revisions).toEqual({ geometryRevision: 1, setupRevision: 2 });

      const recovered = await client.configure({ setup: { fuelMass: 33 } }, client.revisions);
      expect(recovered.revisions).toEqual({ geometryRevision: 1, setupRevision: 3 });
      expect(client.revisions).toEqual({ geometryRevision: 1, setupRevision: 3 });
    } finally {
      await client.dispose();
      await runtime.dispose();
    }
  }, 30_000);
});
