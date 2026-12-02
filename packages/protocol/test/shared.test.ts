import { Worker as NodeWorker } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProtocolException } from '../src/errors';
import { SHARED_CONTROL, SHARED_FRAME_BYTE_LENGTH, SharedFrameConsumer, SharedFrameProducer,
  createSharedFrameBuffer, sharedSlotCoreOffset } from '../src/shared';

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error('Expected protocol error');
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolException);
    expect((error as ProtocolException).code).toBe(code);
  }
}

function publish(producer: SharedFrameProducer, time: number): number {
  return producer.publishFrame((core, extension, frameSeq) => {
    core.fill(frameSeq);
    extension.fill(-frameSeq);
    core[0] = frameSeq;
    core[1] = time;
    core[2] = 3;
    core[3] = 4;
    core[4] = 0;
  });
}

afterEach(() => vi.restoreAllMocks());

describe('BigInt64 SAB serial triple buffer', () => {
  it('uses the frozen 4240-byte layout and keeps a leased slot stable', () => {
    const buffer = createSharedFrameBuffer(7);
    expect(buffer.byteLength).toBe(SHARED_FRAME_BYTE_LENGTH);
    expect(sharedSlotCoreOffset(1)).toBe(1456);
    const producer = new SharedFrameProducer(buffer, 7);
    const consumer = new SharedFrameConsumer(buffer, 7);
    publish(producer, 0.01);
    const view = consumer.claimLatest();
    expect(view?.frameSeq).toBe(1);
    if (!view) throw new Error('missing frame');
    expectCode(() => consumer.claimLatest(), 'E_BUSY');
    view.read(() => {
      expectCode(() => view.read(() => null), 'E_BUSY');
      expectCode(() => view.release(), 'E_BUSY');
      expectCode(() => consumer.claimLatest(), 'E_BUSY');
    });
    expectCode(() => view.read(async () => 1), 'E_BAD_MESSAGE');
    const before = view.read((core, extension) => ({
      body: [core[5], core[6], core[7]], telemetry: extension[0],
    }));
    publish(producer, 0.02);
    publish(producer, 0.03);
    publish(producer, 0.04);
    expect(view.read((core, extension) => [core[5], extension[0]]))
      .toEqual([before.body?.[0], before.telemetry]);
    expectCode(() => view.read((core) => core), 'E_BAD_MESSAGE');
    view.release();
    view.release();
    expectCode(() => view.read(() => null), 'E_DISPOSED');
    const control = new BigInt64Array(buffer);
    expect(Atomics.load(control, SHARED_CONTROL.CONSUMER_SLOT)).toBe(-1n);
  });

  it('rejects same-slot ABA by rechecking serial after claim', () => {
    const buffer = createSharedFrameBuffer(1);
    const producer = new SharedFrameProducer(buffer, 1);
    const consumer = new SharedFrameConsumer(buffer, 1);
    publish(producer, 0.01);
    const control = new BigInt64Array(buffer);
    const originalStore = Atomics.store;
    let injected = false;
    vi.spyOn(Atomics, 'store').mockImplementation(((array: BigInt64Array, index: number, value: bigint) => {
      const result = originalStore(array, index, value);
      if (!injected && index === SHARED_CONTROL.CONSUMER_SLOT && value === 0n) {
        injected = true;
        const core = new Float64Array(buffer, sharedSlotCoreOffset(0), 144);
        core.fill(2);
        core[0] = 2;
        core[1] = 0.02;
        core[2] = 3;
        core[3] = 4;
        core[4] = 0;
        originalStore(control, SHARED_CONTROL.SLOT_SERIAL_0, 2n);
        originalStore(control, SHARED_CONTROL.PUBLISHED_SERIAL, 2n);
        originalStore(control, SHARED_CONTROL.PUBLISHED_SLOT, 0n);
      }
      return result;
    }) as typeof Atomics.store);
    const view = consumer.claimLatest();
    expect(injected).toBe(true);
    expect(view?.frameSeq).toBe(2);
    expect(view?.simTime).toBe(0.02);
    view?.release();
  });

  it('invalidates every claim when epoch changes', () => {
    const buffer = createSharedFrameBuffer(1);
    const producer = new SharedFrameProducer(buffer, 1);
    const consumer = new SharedFrameConsumer(buffer, 1);
    publish(producer, 0.01);
    const control = new BigInt64Array(buffer);
    const originalStore = Atomics.store;
    let injected = false;
    vi.spyOn(Atomics, 'store').mockImplementation(((array: BigInt64Array, index: number, value: bigint) => {
      const result = originalStore(array, index, value);
      if (!injected && index === SHARED_CONTROL.CONSUMER_SLOT && value === 0n) {
        injected = true;
        originalStore(control, SHARED_CONTROL.EPOCH, 2n);
      }
      return result;
    }) as typeof Atomics.store);
    expect(consumer.claimLatest()).toBeNull();
    expect(injected).toBe(true);
    expect(Atomics.load(control, SHARED_CONTROL.CONSUMER_SLOT)).toBe(-1n);
  });

  it('keeps CONSUMER_SLOT consumer-owned on producer dispose and short-circuits stale epoch without spinning (P2-2)', () => {
    const buffer = createSharedFrameBuffer(1);
    const producer = new SharedFrameProducer(buffer, 1);
    const consumer = new SharedFrameConsumer(buffer, 1);
    publish(producer, 0.01);
    const view = consumer.claimLatest();
    expect(view?.frameSeq).toBe(1);
    const control = new BigInt64Array(buffer);
    expect(Atomics.load(control, SHARED_CONTROL.CONSUMER_SLOT)).toBe(0n);

    // Producer dispose bumps epoch but MUST NOT clobber CONSUMER_SLOT owned by consumer.
    producer.dispose();
    expect(Atomics.load(control, SHARED_CONTROL.EPOCH)).toBe(2n);
    expect(Atomics.load(control, SHARED_CONTROL.CONSUMER_SLOT)).toBe(0n);
    expectCode(() => view!.read((core) => core[0]), 'E_DISPOSED');
    view!.release();
    expect(Atomics.load(control, SHARED_CONTROL.CONSUMER_SLOT)).toBe(-1n);

    // Subsequent claimLatest on stale epoch returns null immediately without touching CONSUMER_SLOT.
    const storeSpy = vi.spyOn(Atomics, 'store');
    expect(consumer.claimLatest()).toBeNull();
    expect(storeSpy).not.toHaveBeenCalled();
    consumer.dispose();
  });

  it('passes a real Node worker_threads SAB stress test (not browser/WASM evidence)', async () => {
    const buffer = createSharedFrameBuffer(1);
    const consumer = new SharedFrameConsumer(buffer, 1);
    const total = 4000;
    const worker = new NodeWorker(`
      const { parentPort } = require('node:worker_threads');
      parentPort.on('message', (buffer) => {
        const control = new BigInt64Array(buffer);
        let lastSlot = -1;
        let serial = 0n;
        const publishBatch = () => {
          for (let n = 0; n < 40 && serial < ${total}n; n += 1) {
            const published = Number(Atomics.load(control, 0));
            const consumerSlot = Number(Atomics.load(control, 1));
            let slot = -1;
            for (let offset = 1; offset <= 3; offset += 1) {
              const candidate = (lastSlot + offset + 3) % 3;
              if (candidate !== published && candidate !== consumerSlot) { slot = candidate; break; }
            }
            if (slot < 0) throw new Error('no slot');
            serial += 1n;
            const coreOffset = 64 + slot * 1392;
            const core = new Float64Array(buffer, coreOffset, 144);
            const extension = new Float64Array(buffer, coreOffset + 1152, 30);
            core.fill(Number(serial));
            extension.fill(-Number(serial));
            core[0] = Number(serial);
            core[1] = Number(serial) / 100;
            core[2] = 0; core[3] = 0; core[4] = 0;
            Atomics.store(control, 5 + slot, serial);
            Atomics.store(control, 4, serial);
            Atomics.store(control, 0, BigInt(slot));
            lastSlot = slot;
          }
          if (serial < ${total}n) setImmediate(publishBatch);
          else parentPort.postMessage('done');
        };
        publishBatch();
      });
    `, { eval: true });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('SAB stress timeout')), 12000);
        let reads = 0;
        const poll = () => {
          try {
            const view = consumer.claimLatest();
            if (view) {
              view.read((core, extension) => {
                expect(core[0]).toBe(view.frameSeq);
                expect(core[5]).toBe(view.frameSeq);
                expect(core[143]).toBe(view.frameSeq);
                expect(extension[0]).toBe(-view.frameSeq);
                expect(extension[29]).toBe(-view.frameSeq);
              });
              const final = view.frameSeq === total;
              view.release();
              reads += 1;
              if (final) {
                clearTimeout(timeout);
                expect(reads).toBeGreaterThan(1);
                resolve();
                return;
              }
            }
            setImmediate(poll);
          } catch (error) {
            clearTimeout(timeout);
            reject(error);
          }
        };
        worker.on('error', reject);
        worker.postMessage(buffer);
        poll();
      });
    } finally {
      consumer.dispose();
      await worker.terminate();
    }
  }, 15000);
});
