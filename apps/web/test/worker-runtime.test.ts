import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient, ProtocolException, WORKER_PROTOCOL,
  type PhysicsInit, type WorkerEndpoint, type WorkerRequest, type WorkerRequestType, type WorkerResponse,
} from '@fs01/protocol';
import { PhysicsWorkerRuntime, type PhysicsWorkerAdapter, type WorkerHost } from '../src/runtime/worker-runtime';
import { makeAck, makeInit, makeReady, makeReplayInfo } from '../../../packages/protocol/test/fixtures';

function adapter(): PhysicsWorkerAdapter {
  return {
    initialize(init: PhysicsInit) {
      return makeReady(init.transport.mode);
    },
    execute(request) {
      if (request.type !== 'control') throw new ProtocolException('E_UNSUPPORTED', 'Mock only handles control');
      const command = (request.payload as { command: 'play' }).command;
      return makeAck(request.requestId!, command);
    },
    exportFrame(core, extension, frameSeq) {
      core.fill(frameSeq);
      extension.fill(-frameSeq);
      core[0] = frameSeq;
      core[1] = frameSeq / 100;
      core[2] = 0;
      core[3] = 0;
      core[4] = 0;
    },
    getRevisions() {
      return { geometryRevision: 0, setupRevision: 0 };
    },
  };
}

function transferableInit(): PhysicsInit {
  return makeInit({
    mode: 'transferable',
    core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
    extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
  });
}

function request(type: WorkerRequestType, payload: unknown, seq: number, requestId: string): WorkerRequest {
  return {
    protocol: WORKER_PROTOCOL, sessionId: 'session-1', seq, requestId, epoch: 1, type, payload,
  };
}

async function waitUntil(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Condition was not reached before timeout');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

async function waitFrame(client: PhysicsWorkerClient) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const view = client.readLatestFrame();
    if (view) return view;
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('No transferred frame received');
}

describe('apps/web Worker runtime with mock adapter (not browser/WASM evidence)', () => {
  it('connects client, publishes the initial frame, and transfers over MessageChannel', async () => {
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
    channel.port1.on('message', (data) => {
      clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port2.on('message', (data) => {
      workerHost.onmessage?.({ data } as MessageEvent<unknown>);
    });
    channel.port1.start();
    channel.port2.start();
    const runtime = new PhysicsWorkerRuntime(workerHost, adapter());
    const client = new PhysicsWorkerClient(clientEndpoint, { crossOriginIsolated: false });
    try {
      const ready = await client.init({
        protocolVersion: 5, sessionId: 'session-1', epoch: 1, config: makeReady('transferable').config,
        stepHz: 500, seed: 0, transport: 'auto', recordReplay: true,
      });
      expect(ready.transport).toBe('transferable');
      const view = await waitFrame(client);
      expect(view.frameSeq).toBe(1);
      expect(view.read((core, extension) => [core[5], extension[0]])).toEqual([1, -1]);
      view.release();
      await expect(client.control('play')).resolves.toMatchObject({ applied: true });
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
      postMessage(message) { messages.push(message as WorkerResponse); },
    };
    const failing = adapter();
    failing.initialize = () => {
      throw new ProtocolException('E_WASM_INIT', 'deliberate load failure');
    };
    new PhysicsWorkerRuntime(host, failing);
    host.onmessage?.({ data: request('init', transferableInit(), 1, 'init-failure') } as MessageEvent);
    await waitUntil(() => messages.length === 1);
    expect(messages[0]).toMatchObject({
      sessionId: 'session-1', requestId: 'init-failure', type: 'error',
      payload: { code: 'E_WASM_INIT', message: 'deliberate load failure', fatal: true },
    });
  });

  it('publishes replay open/seek/restored-live frames before their responses', async () => {
    const messages: WorkerResponse[] = [];
    let sequence = 1;
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) {
        const response = message as WorkerResponse;
        messages.push(response);
        if (response.type === 'frame') {
          const payload = response.payload as { frameSeq: number };
          if (payload.frameSeq < 4) {
            const recycle: WorkerRequest = {
              protocol: WORKER_PROTOCOL, sessionId: 'session-1', seq: ++sequence,
              requestId: null, epoch: 1, type: 'recycle', payload,
            };
            queueMicrotask(() => host.onmessage?.({ data: recycle } as MessageEvent));
          }
        }
      },
    };
    const replay = adapter();
    let frameSeq = 1;
    replay.execute = (value) => {
      if (value.type === 'replayOpen' || value.type === 'replaySeek') {
        frameSeq += 1;
        return { ...makeReplayInfo(), frameSeq };
      }
      if (value.type === 'replayClose') {
        frameSeq += 1;
        return null;
      }
      throw new ProtocolException('E_UNSUPPORTED', 'Replay only');
    };
    const runtime = new PhysicsWorkerRuntime(host, replay);
    const send = (value: WorkerRequest) => host.onmessage?.({ data: value } as MessageEvent);
    send(request('init', transferableInit(), sequence, 'init'));
    await waitUntil(() => messages.length === 2);
    send(request('replayOpen', { source: 'live-ring', initialSampleIndex: null }, ++sequence, 'open'));
    await waitUntil(() => messages.length === 4);
    send(request('replaySeek', { replaySessionId: 'replay-1', sampleIndex: 0 }, ++sequence, 'seek'));
    await waitUntil(() => messages.length === 6);
    send(request('replayClose', { replaySessionId: 'replay-1' }, ++sequence, 'close'));
    await waitUntil(() => messages.length === 8);
    expect(messages.map((message) => [message.type, message.requestId])).toEqual([
      ['event', 'init'], ['frame', null],
      ['frame', null], ['replayOpened', 'open'],
      ['frame', null], ['replayOpened', 'seek'],
      ['frame', null], ['replayClosed', 'close'],
    ]);
    expect(messages.filter((message) => message.type === 'frame')
      .map((message) => (message.payload as { frameSeq: number }).frameSeq)).toEqual([1, 2, 3, 4]);
    await runtime.dispose();
  });

  it('serializes asynchronous commands and suppresses duplicate side effects', async () => {
    const messages: WorkerResponse[] = [];
    const events: string[] = [];
    let releasePlay!: () => void;
    const playGate = new Promise<void>((resolve) => { releasePlay = resolve; });
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) { messages.push(message as WorkerResponse); },
    };
    const serialized = adapter();
    serialized.execute = (value) => {
      if (value.type !== 'control') throw new ProtocolException('E_UNSUPPORTED', 'Control only');
      const command = (value.payload as { command: 'play' | 'pause' }).command;
      events.push(`start:${command}`);
      const finish = () => {
        events.push(`end:${command}`);
        return makeAck(value.requestId!, command);
      };
      return command === 'play' ? playGate.then(finish) : finish();
    };
    const runtime = new PhysicsWorkerRuntime(host, serialized);
    const send = (value: WorkerRequest) => host.onmessage?.({ data: value } as MessageEvent);
    send(request('init', transferableInit(), 1, 'init'));
    send(request('control', { command: 'play' }, 2, 'play'));
    send(request('control', { command: 'pause' }, 3, 'pause'));

    await waitUntil(() => events.length === 1);
    expect(events).toEqual(['start:play']);
    releasePlay();
    await waitUntil(() => messages.filter((message) => message.type === 'ack').length === 2);
    expect(events).toEqual(['start:play', 'end:play', 'start:pause', 'end:pause']);

    send(request('control', { command: 'play' }, 4, 'play'));
    await waitUntil(() => messages.filter((message) => message.type === 'ack').length === 3);
    expect(events).toEqual(['start:play', 'end:play', 'start:pause', 'end:pause']);
    expect(messages.at(-1)).toMatchObject({
      requestId: 'play', type: 'ack', payload: { applied: false },
    });
    await runtime.dispose();
  });

  it('bounds worker response cache across 600 commands and clears on dispose', async () => {
    const messages: WorkerResponse[] = [];
    const host: WorkerHost = {
      onmessage: null,
      postMessage(message) { messages.push(message as WorkerResponse); },
    };
    const controlAdapter = adapter();
    controlAdapter.execute = (value) => makeAck(value.requestId!, 'play');
    const runtime = new PhysicsWorkerRuntime(host, controlAdapter);
    const send = (value: WorkerRequest) => host.onmessage?.({ data: value } as MessageEvent);
    send(request('init', transferableInit(), 1, 'init'));
    for (let index = 0; index < 600; index += 1) {
      send(request('control', { command: 'play' }, index + 2, `cmd-${index}`));
    }
    await waitUntil(() => messages.filter((message) => message.type === 'ack').length === 600);
    expect(runtime.cachedResponseCount).toBe(128);
    await runtime.dispose();
    expect(runtime.cachedResponseCount).toBe(0);
  });
});