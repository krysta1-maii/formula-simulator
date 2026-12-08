import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient,
  PROTOCOL_VERSION,
  ProtocolException,
  WORKER_PROTOCOL,
  type PhysicsInit,
  type WorkerEndpoint,
  type WorkerRequest,
  type WorkerRequestType,
  type WorkerResponse,
} from '@fs01/protocol';
import {
  makeFeasibilityReport,
  makeInit,
  makePhysicsInput,
  makeReady,
  makeSelfTestReport,
} from '../../../packages/protocol/test/fixtures';
import {
  PhysicsWorkerRuntime,
  type PhysicsWorkerAdapter,
  type WorkerHost,
} from '../src/runtime/worker-runtime';

function mockAdapter(): PhysicsWorkerAdapter {
  return {
    initialize(init: PhysicsInit) {
      return {
        ...makeReady(),
        sessionId: init.sessionId,
        epoch: init.epoch,
      };
    },
    execute(request) {
      if (request.type === 'evaluateFeasibility') {
        return makeFeasibilityReport(true);
      }
      if (request.type === 'selfTests') {
        return makeSelfTestReport(30);
      }
      if (request.type === 'episodeCancel') {
        const epoch = (request.payload as { episodeEpoch: number }).episodeEpoch;
        return { episodeEpoch: epoch, cancelled: true };
      }
      if (request.type === 'sweepCancel') {
        const runId = (request.payload as { runId: string }).runId;
        return { runId, cancelled: true };
      }
      throw new ProtocolException('E_UNSUPPORTED', `Mock does not handle ${request.type}`);
    },
  };
}

function makeRequest(
  type: WorkerRequestType,
  payload: unknown,
  seq: number,
  requestId: string,
): WorkerRequest {
  return {
    protocol: WORKER_PROTOCOL,
    sessionId: 'session-1',
    seq,
    requestId,
    epoch: 1,
    type,
    payload,
  };
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Condition was not reached before timeout');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

describe('apps/web Worker runtime with mock adapter (fs01.worker.v6)', () => {
  it('connects PhysicsWorkerClient and PhysicsWorkerRuntime over MessageChannel', async () => {
    const channel = new MessageChannel();
    const workerHost: WorkerHost = {
      onmessage: null,
      postMessage(message, transfer = []) {
        channel.port2.postMessage(message, transfer as ArrayBuffer[]);
      },
    };
    const clientEndpoint: WorkerEndpoint = {
      onmessage: null,
      onerror: null,
      onmessageerror: null,
      postMessage(message, transfer = []) {
        channel.port1.postMessage(message, transfer as ArrayBuffer[]);
      },
      terminate() {},
    };
    channel.port1.on('message', (data) => {
      clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port2.on('message', (data) => {
      workerHost.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port1.start();
    channel.port2.start();

    const runtime = new PhysicsWorkerRuntime(workerHost, mockAdapter());
    const client = new PhysicsWorkerClient(clientEndpoint);
    try {
      const ready = await client.init({
        protocolVersion: PROTOCOL_VERSION,
        sessionId: 'session-1',
        epoch: 1,
        stepHz: 500,
        seed: 0,
      });
      expect(ready.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(ready.backend).toBe('wasm-worker');

      const report = await client.evaluateFeasibility({
        input: makePhysicsInput(),
        parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
      });
      expect(report.feasible).toBe(true);

      const tests = await client.runSelfTests(makePhysicsInput());
      expect(tests.allPass).toBe(true);

      const cancelAck = await client.cancelEpisode(4);
      expect(cancelAck).toEqual({ episodeEpoch: 4, cancelled: true });

      await client.dispose();
    } finally {
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('preserves a structured initialization failure before a session is committed', async () => {
    const messages: WorkerResponse[] = [];
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) {
        messages.push(message as WorkerResponse);
      },
    };
    const failing = mockAdapter();
    failing.initialize = () => {
      throw new ProtocolException('E_WASM_INIT', 'deliberate load failure');
    };
    new PhysicsWorkerRuntime(host, failing);
    host.onmessage?.({ data: makeRequest('init', makeInit(), 1, 'init-failure') } as MessageEvent);
    await waitUntil(() => messages.length === 1);
    expect(messages[0]).toMatchObject({
      sessionId: 'session-1',
      requestId: 'init-failure',
      type: 'error',
      payload: { code: 'E_WASM_INIT', message: 'deliberate load failure', fatal: true },
    });
  });

  it('serializes asynchronous commands and deduplicates cached requestIds', async () => {
    const messages: WorkerResponse[] = [];
    const events: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) {
        messages.push(message as WorkerResponse);
      },
    };
    const serialized = mockAdapter();
    serialized.execute = (value) => {
      if (value.type !== 'selfTests') {
        throw new ProtocolException('E_UNSUPPORTED', 'SelfTests only');
      }
      events.push(`start:${value.requestId}`);
      const finish = () => {
        events.push(`end:${value.requestId}`);
        return makeSelfTestReport(30);
      };
      return value.requestId === 'req-1' ? gate.then(finish) : finish();
    };

    const runtime = new PhysicsWorkerRuntime(host, serialized);
    const send = (value: WorkerRequest) => host.onmessage?.({ data: value } as MessageEvent);
    send(makeRequest('init', makeInit(), 1, 'init'));
    await waitUntil(() => messages.length === 1);

    const payload = { input: makePhysicsInput() };
    send(makeRequest('selfTests', payload, 2, 'req-1'));
    send(makeRequest('selfTests', payload, 3, 'req-1'));
    send(makeRequest('selfTests', payload, 4, 'req-2'));
    await waitUntil(() => events.length === 1);
    expect(events).toEqual(['start:req-1']);

    releaseFirst();
    await waitUntil(() => messages.length === 4);
    expect(events).toEqual(['start:req-1', 'end:req-1', 'start:req-2', 'end:req-2']);
    expect(messages.map((m) => [m.type, m.requestId])).toEqual([
      ['ready', 'init'],
      ['selfTestReport', 'req-1'],
      ['selfTestReport', 'req-1'],
      ['selfTestReport', 'req-2'],
    ]);
    await runtime.dispose();
  });

  it('triggers synchronous preemption and cancellation tokens before queued execution', async () => {
    const messages: WorkerResponse[] = [];
    const tokens: string[] = [];
    let releaseSolve!: () => void;
    const solveGate = new Promise<void>((resolve) => {
      releaseSolve = resolve;
    });
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) {
        messages.push(message as WorkerResponse);
      },
    };
    const preemptAdapter: PhysicsWorkerAdapter = {
      ...mockAdapter(),
      requestEpisodeCancellation(epoch) {
        tokens.push(`cancel:${epoch}`);
      },
      requestEpisodePreemption(nextEpoch) {
        tokens.push(`preempt:${nextEpoch}`);
      },
      execute(req) {
        if (req.type === 'episodeSolve') {
          const ep = (req.payload as { episodeEpoch: number }).episodeEpoch;
          if (ep === 1) {
            return solveGate.then(() => ({ episodeEpoch: 1, cancelled: true }));
          }
          return { episodeEpoch: ep, cancelled: true };
        }
        if (req.type === 'episodeCancel') {
          const ep = (req.payload as { episodeEpoch: number }).episodeEpoch;
          return { episodeEpoch: ep, cancelled: true };
        }
        return makeFeasibilityReport(true);
      },
    };
    const runtime = new PhysicsWorkerRuntime(host, preemptAdapter);
    const send = (value: WorkerRequest) => host.onmessage?.({ data: value } as MessageEvent);
    send(makeRequest('init', makeInit(), 1, 'init'));
    await waitUntil(() => messages.length === 1);

    send(makeRequest('episodeSolve', { episodeEpoch: 1 }, 2, 'ep-1'));
    send(makeRequest('episodeCancel', { episodeEpoch: 1 }, 3, 'cancel-1'));
    send(makeRequest('episodeSolve', { episodeEpoch: 2 }, 4, 'ep-2'));

    expect(tokens).toEqual(['preempt:1', 'cancel:1', 'preempt:2']);
    releaseSolve();
    await waitUntil(() => messages.length === 4);
    expect(messages.map((m) => m.type)).toEqual([
      'ready',
      'episodeCancelled',
      'episodeCancelled',
      'episodeCancelled',
    ]);
    await runtime.dispose();
  });

  it('rejects out-of-order sequences and stops after repeated malformed messages', async () => {
    const messages: WorkerResponse[] = [];
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) {
        messages.push(message as WorkerResponse);
      },
    };
    const runtime = new PhysicsWorkerRuntime(host, mockAdapter());
    const send = (value: unknown) => host.onmessage?.({ data: value } as MessageEvent);
    send(makeRequest('init', makeInit(), 1, 'init'));
    await waitUntil(() => messages.length === 1);

    send(makeRequest('selfTests', { input: makePhysicsInput() }, 5, 'bad-seq-1'));
    await waitUntil(() => messages.length === 2);
    expect(messages[1]).toMatchObject({
      type: 'error',
      payload: { code: 'E_BAD_SEQUENCE' },
    });

    send(makeRequest('selfTests', { input: makePhysicsInput() }, 6, 'bad-seq-2'));
    await waitUntil(() => messages.length === 3);
    expect(runtime.isStopped).toBe(true);
    await runtime.dispose();
  });
});
