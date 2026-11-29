import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { ProtocolException } from '../src/errors';
import { TransferableFrameConsumer, TransferableFrameProducer, createTransferableBufferPairs } from '../src/transferable';
import type { FrameMessagePayload } from '../src/messages';

function source(frameSeq: number): { core: Float64Array; extension: Float64Array } {
  const core = new Float64Array(144);
  const extension = new Float64Array(30);
  core.fill(frameSeq);
  extension.fill(-frameSeq);
  core[0] = frameSeq;
  core[1] = frameSeq / 100;
  core[2] = 2;
  core[3] = 3;
  core[4] = 0;
  return { core, extension };
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error('Expected protocol error');
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolException);
    expect((error as ProtocolException).code).toBe(code);
  }
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('MessageChannel condition timeout');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

describe('Transferable pair ownership with real Node MessageChannel transfer', () => {
  it('detaches both buffers, replaces old pairs, and never allocates a third pair', async () => {
    const channel = new MessageChannel();
    const received: number[] = [];
    const sent: FrameMessagePayload[] = [];
    const recycled: FrameMessagePayload[] = [];
    let producer: TransferableFrameProducer;
    const consumer = new TransferableFrameConsumer((payload) => {
      recycled.push(payload);
      channel.port1.postMessage({ type: 'recycle', payload }, [payload.core, payload.extension]);
      expect(payload.core.byteLength).toBe(0);
      expect(payload.extension.byteLength).toBe(0);
    });
    producer = new TransferableFrameProducer(createTransferableBufferPairs(), (payload, transfer) => {
      sent.push(payload);
      channel.port2.postMessage({ type: 'frame', payload }, transfer);
      expect(payload.core.byteLength).toBe(0);
      expect(payload.extension.byteLength).toBe(0);
    });
    channel.port1.on('message', (message: { payload: FrameMessagePayload }) => {
      received.push(message.payload.frameSeq);
      consumer.install(message.payload);
    });
    channel.port2.on('message', (message: { payload: FrameMessagePayload }) => {
      producer.acceptRecycle(message.payload);
    });
    channel.port1.start();
    channel.port2.start();
    try {
      const first = source(1);
      expect(producer.publish(first.core, first.extension, { geometryRevision: 2, setupRevision: 3 })).toBe(1);
      const second = source(2);
      expect(producer.publish(second.core, second.extension, { geometryRevision: 2, setupRevision: 3 })).toBe(2);
      const third = source(3);
      expect(producer.publish(third.core, third.extension, { geometryRevision: 2, setupRevision: 3 })).toBeNull();
      expect(producer.availablePairs).toBe(0);
      await waitFor(() => received.length === 2);
      expect(received).toEqual([1, 2]);
      const view = consumer.readLatestFrame();
      expect(view?.frameSeq).toBe(2);
      if (!view) throw new Error('missing second frame');
      expectCode(() => consumer.readLatestFrame(), 'E_BUSY');
      expect(view.read((core, extension) => ({ body: core[5], telemetry: extension[0] })))
        .toEqual({ body: 2, telemetry: -2 });
      view.release();
      view.release();
      await waitFor(() => producer.availablePairs === 2 && recycled.length === 2);
      expect(sent).toHaveLength(2);
      expect(sent[0]?.core.byteLength).toBe(0);
      expect(recycled[0]?.core.byteLength).toBe(0);
      expectCode(() => producer.acceptRecycle(sent[0]!), 'E_BUFFER_DETACHED');
    } finally {
      consumer.dispose();
      producer.dispose();
      channel.port1.close();
      channel.port2.close();
    }
  });

  it('rejects detached buffers and mismatched core sequence', () => {
    const consumer = new TransferableFrameConsumer(() => undefined);
    const detached = createTransferableBufferPairs();
    const sink = new MessageChannel();
    sink.port1.postMessage({}, [detached.core[0]]);
    expect(detached.core[0].byteLength).toBe(0);
    expectCode(() => consumer.install({
      frameSeq: 1, revisions: { geometryRevision: 0, setupRevision: 0 },
      core: detached.core[0], extension: detached.extension[0],
    }), 'E_BUFFER_DETACHED');

    const mismatched = source(9);
    expectCode(() => consumer.install({
      frameSeq: 8, revisions: { geometryRevision: 2, setupRevision: 3 },
      core: mismatched.core.buffer as ArrayBuffer,
      extension: mismatched.extension.buffer as ArrayBuffer,
    }), 'E_BUFFER_DETACHED');
    consumer.dispose();
    sink.port1.close();
    sink.port2.close();
  });
});
