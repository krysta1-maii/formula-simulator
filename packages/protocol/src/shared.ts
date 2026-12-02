import type { FrameView, RevisionToken } from './backend';
import { ProtocolException } from './errors';
import { CORE_FRAME_BYTE_LENGTH, FRAME_PAIR_BYTE_LENGTH } from './frame-layout';
import { copyFramePair, createCoreFrameView, createFrameExtensionView, readFrameHeader } from './frame-io';
import { LeaseGate } from './frame-view';

export const SHARED_CONTROL_WORD_COUNT = 8;
export const SHARED_CONTROL_BYTE_LENGTH = SHARED_CONTROL_WORD_COUNT * 8;
export const SHARED_SLOT_COUNT = 3;
export const SHARED_FRAME_BYTE_LENGTH = SHARED_CONTROL_BYTE_LENGTH
  + SHARED_SLOT_COUNT * FRAME_PAIR_BYTE_LENGTH;
export const MAX_FRAME_SERIAL = Number.MAX_SAFE_INTEGER;

export const SHARED_CONTROL = Object.freeze({
  PUBLISHED_SLOT: 0,
  CONSUMER_SLOT: 1,
  EPOCH: 2,
  PRODUCER_STATE: 3,
  PUBLISHED_SERIAL: 4,
  SLOT_SERIAL_0: 5,
  SLOT_SERIAL_1: 6,
  SLOT_SERIAL_2: 7,
} as const);

export const PRODUCER_INIT = 0n;
export const PRODUCER_READY = 1n;
export const PRODUCER_STOPPED = 2n;
export const PRODUCER_FAULT = 3n;

export type FrameWriteCallback = (
  core: Float64Array, extension: Float64Array, frameSeq: number,
) => number | void;

export function isSharedArrayBuffer(value: unknown): value is SharedArrayBuffer {
  return typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer;
}

export function assertSharedFrameBuffer(value: unknown): SharedArrayBuffer {
  if (!isSharedArrayBuffer(value)) {
    throw new ProtocolException('E_SAB_UNAVAILABLE', 'SharedArrayBuffer is unavailable');
  }
  if (value.byteLength !== SHARED_FRAME_BYTE_LENGTH) {
    throw new ProtocolException('E_BAD_MESSAGE',
      `Shared frame buffer must be ${SHARED_FRAME_BYTE_LENGTH} bytes`);
  }
  try {
    const control = new BigInt64Array(value, 0, SHARED_CONTROL_WORD_COUNT);
    if (control.length !== SHARED_CONTROL_WORD_COUNT) throw new Error('short control view');
  } catch (error) {
    throw new ProtocolException('E_SAB_UNAVAILABLE', 'Cannot create BigInt64 SAB control view', {
      cause: error,
    });
  }
  return value;
}

export function sharedSlotCoreOffset(slot: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot >= SHARED_SLOT_COUNT) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid shared slot: ${slot}`);
  }
  return SHARED_CONTROL_BYTE_LENGTH + slot * FRAME_PAIR_BYTE_LENGTH;
}

export function createSharedFrameBuffer(epoch = 1): SharedArrayBuffer {
  if (!Number.isSafeInteger(epoch) || epoch < 1) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Shared epoch must be a positive safe integer');
  }
  const buffer = assertSharedFrameBuffer(new SharedArrayBuffer(SHARED_FRAME_BYTE_LENGTH));
  const control = new BigInt64Array(buffer, 0, SHARED_CONTROL_WORD_COUNT);
  control.fill(0n);
  Atomics.store(control, SHARED_CONTROL.PUBLISHED_SLOT, -1n);
  Atomics.store(control, SHARED_CONTROL.CONSUMER_SLOT, -1n);
  Atomics.store(control, SHARED_CONTROL.EPOCH, BigInt(epoch));
  Atomics.store(control, SHARED_CONTROL.PRODUCER_STATE, PRODUCER_INIT);
  return buffer;
}

function controlOf(buffer: SharedArrayBuffer): BigInt64Array {
  return new BigInt64Array(buffer, 0, SHARED_CONTROL_WORD_COUNT);
}

function slotSerialIndex(slot: number): number {
  return SHARED_CONTROL.SLOT_SERIAL_0 + slot;
}

export class SharedFrameProducer {
  readonly buffer: SharedArrayBuffer;
  readonly epoch: number;
  private readonly control: BigInt64Array;
  private readonly core: readonly Float64Array[];
  private readonly extension: readonly Float64Array[];
  private lastSlot: number;
  private lastSerial: bigint;
  private stopped = false;

  constructor(buffer: SharedArrayBuffer, expectedEpoch?: number) {
    this.buffer = assertSharedFrameBuffer(buffer);
    this.control = controlOf(buffer);
    const epoch = Atomics.load(this.control, SHARED_CONTROL.EPOCH);
    if (epoch < 1n || epoch > BigInt(MAX_FRAME_SERIAL)
        || (expectedEpoch !== undefined && epoch !== BigInt(expectedEpoch))) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Shared buffer epoch mismatch');
    }
    this.epoch = Number(epoch);
    this.lastSlot = Number(Atomics.load(this.control, SHARED_CONTROL.PUBLISHED_SLOT));
    this.lastSerial = Atomics.load(this.control, SHARED_CONTROL.PUBLISHED_SERIAL);
    if (this.lastSlot < -1 || this.lastSlot >= SHARED_SLOT_COUNT
        || this.lastSerial < 0n || this.lastSerial > BigInt(MAX_FRAME_SERIAL)) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Invalid initial shared producer state');
    }
    this.core = Array.from({ length: SHARED_SLOT_COUNT }, (_, slot) =>
      createCoreFrameView(buffer, sharedSlotCoreOffset(slot)));
    this.extension = Array.from({ length: SHARED_SLOT_COUNT }, (_, slot) =>
      createFrameExtensionView(buffer, sharedSlotCoreOffset(slot) + CORE_FRAME_BYTE_LENGTH));
    Atomics.store(this.control, SHARED_CONTROL.PRODUCER_STATE, PRODUCER_READY);
  }

  publish(coreSource: Float64Array, extensionSource: Float64Array): number {
    return this.publishFrame((core, extension) => {
      copyFramePair(coreSource, extensionSource, core, extension);
    });
  }

  publishFrame(write: FrameWriteCallback): number {
    this.assertReady();
    const published = Number(Atomics.load(this.control, SHARED_CONTROL.PUBLISHED_SLOT));
    const consumer = Number(Atomics.load(this.control, SHARED_CONTROL.CONSUMER_SLOT));
    let slot = -1;
    for (let offset = 1; offset <= SHARED_SLOT_COUNT; offset += 1) {
      const candidate = (this.lastSlot + offset + SHARED_SLOT_COUNT) % SHARED_SLOT_COUNT;
      if (candidate !== published && candidate !== consumer) {
        slot = candidate;
        break;
      }
    }
    if (slot < 0) throw new ProtocolException('E_BUSY', 'No writable shared frame slot');

    const serial = this.lastSerial + 1n;
    if (serial < 1n || serial > BigInt(MAX_FRAME_SERIAL)) {
      throw new ProtocolException('E_BAD_SEQUENCE', 'Frame serial exhausted; start a new session');
    }
    const core = this.core[slot];
    const extension = this.extension[slot];
    if (!core || !extension) throw new ProtocolException('E_INTERNAL', 'Missing shared slot view');
    const writtenFrameSeq = write(core, extension, Number(serial));
    if (writtenFrameSeq !== undefined && writtenFrameSeq !== Number(serial)) {
      throw new ProtocolException('E_BAD_SEQUENCE', 'WASM frame sequence differs from shared serial');
    }
    core[0] = Number(serial);
    readFrameHeader(core);
    if (Atomics.load(this.control, SHARED_CONTROL.EPOCH) !== BigInt(this.epoch)) {
      throw new ProtocolException('E_DISPOSED', 'Shared epoch changed during publish');
    }
    Atomics.store(this.control, slotSerialIndex(slot), serial);
    Atomics.store(this.control, SHARED_CONTROL.PUBLISHED_SERIAL, serial);
    Atomics.store(this.control, SHARED_CONTROL.PUBLISHED_SLOT, BigInt(slot));
    this.lastSlot = slot;
    this.lastSerial = serial;
    return Number(serial);
  }

  stop(fault = false): void {
    if (this.stopped) return;
    this.stopped = true;
    Atomics.store(this.control, SHARED_CONTROL.PRODUCER_STATE,
      fault ? PRODUCER_FAULT : PRODUCER_STOPPED);
    Atomics.add(this.control, SHARED_CONTROL.EPOCH, 1n);
  }

  dispose(): void {
    if (!this.stopped) this.stop(false);
  }

  private assertReady(): void {
    if (this.stopped
        || Atomics.load(this.control, SHARED_CONTROL.EPOCH) !== BigInt(this.epoch)
        || Atomics.load(this.control, SHARED_CONTROL.PRODUCER_STATE) !== PRODUCER_READY) {
      throw new ProtocolException('E_DISPOSED', 'Shared frame producer is stopped');
    }
  }
}

export class SharedFrameConsumer {
  readonly buffer: SharedArrayBuffer;
  readonly epoch: number;
  readonly gate = new LeaseGate();
  private readonly control: BigInt64Array;
  private readonly core: readonly Float64Array[];
  private readonly extension: readonly Float64Array[];
  private lastConsumedSerial = 0;
  private skipped = 0;
  private disposed = false;

  constructor(buffer: SharedArrayBuffer, expectedEpoch?: number) {
    this.buffer = assertSharedFrameBuffer(buffer);
    this.control = controlOf(buffer);
    const epoch = Atomics.load(this.control, SHARED_CONTROL.EPOCH);
    if (epoch < 1n || epoch > BigInt(MAX_FRAME_SERIAL)
        || (expectedEpoch !== undefined && epoch !== BigInt(expectedEpoch))) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Shared buffer epoch mismatch');
    }
    this.epoch = Number(epoch);
    this.core = Array.from({ length: SHARED_SLOT_COUNT }, (_, slot) =>
      createCoreFrameView(buffer, sharedSlotCoreOffset(slot)));
    this.extension = Array.from({ length: SHARED_SLOT_COUNT }, (_, slot) =>
      createFrameExtensionView(buffer, sharedSlotCoreOffset(slot) + CORE_FRAME_BYTE_LENGTH));
  }

  get skippedFrames(): number {
    return this.skipped;
  }

  /**
   * Claims the latest published SAB slot as an active FrameView lease.
   *
   * Consumption semantics differ intentionally from `TransferableFrameConsumer.readLatestFrame()`:
   * - `shared` (triple-buffer SAB): non-destructive snapshot of `PUBLISHED_SLOT`. Calling
   *   `claimLatest()` again after releasing a lease, before a newer frame is published, returns
   *   a fresh lease pointing to the same `frameSeq`.
   * - `transferable` (double-buffer ownership transfer): releasing a lease recycles the owned
   *   buffer pair back to the Worker, so repeated `readLatestFrame()` calls return `null` until
   *   the Worker transfers a newer pair.
   */
  claimLatest(): FrameView | null {
    this.gate.assertCanAcquire();
    if (this.disposed) throw new ProtocolException('E_DISPOSED', 'Shared consumer is disposed');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const epoch = Atomics.load(this.control, SHARED_CONTROL.EPOCH);
      if (epoch !== BigInt(this.epoch)) return null;
      const published = Atomics.load(this.control, SHARED_CONTROL.PUBLISHED_SLOT);
      if (published < 0n) return null;
      if (published >= BigInt(SHARED_SLOT_COUNT)) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Published shared slot is out of range');
      }
      const slot = Number(published);
      const serial = Atomics.load(this.control, SHARED_CONTROL.PUBLISHED_SERIAL);
      const slotSerial = Atomics.load(this.control, slotSerialIndex(slot));
      if (serial <= 0n || serial !== slotSerial) {
        Atomics.store(this.control, SHARED_CONTROL.CONSUMER_SLOT, -1n);
        continue;
      }
      Atomics.store(this.control, SHARED_CONTROL.CONSUMER_SLOT, published);
      const stable = Atomics.load(this.control, SHARED_CONTROL.EPOCH) === epoch
        && Atomics.load(this.control, SHARED_CONTROL.PUBLISHED_SLOT) === published
        && Atomics.load(this.control, SHARED_CONTROL.PUBLISHED_SERIAL) === serial
        && Atomics.load(this.control, slotSerialIndex(slot)) === serial;
      if (!stable) {
        Atomics.store(this.control, SHARED_CONTROL.CONSUMER_SLOT, -1n);
        continue;
      }
      const core = this.core[slot];
      const extension = this.extension[slot];
      if (!core || !extension) throw new ProtocolException('E_INTERNAL', 'Missing shared slot view');
      try {
        const header = readFrameHeader(core);
        if (BigInt(header.frameSeq) !== serial) {
          throw new ProtocolException('E_BAD_MESSAGE', 'Shared core frame sequence differs from serial');
        }
        if (this.lastConsumedSerial > 0 && header.frameSeq > this.lastConsumedSerial + 1) {
          this.skipped += header.frameSeq - this.lastConsumedSerial - 1;
        }
        this.lastConsumedSerial = header.frameSeq;
        const revisions: RevisionToken = header.revisions;
        return this.gate.acquire({
          transport: 'shared', frameSeq: header.frameSeq,
          simTime: header.simTime, revisions,
        }, core, extension, () => {
          Atomics.store(this.control, SHARED_CONTROL.CONSUMER_SLOT, -1n);
        }, () => {
          if (Atomics.load(this.control, SHARED_CONTROL.EPOCH) !== BigInt(this.epoch)
              || Atomics.load(this.control, SHARED_CONTROL.CONSUMER_SLOT) !== BigInt(slot)) {
            throw new ProtocolException('E_DISPOSED', 'Shared lease was invalidated by epoch or ownership change');
          }
        });
      } catch (error) {
        Atomics.store(this.control, SHARED_CONTROL.CONSUMER_SLOT, -1n);
        throw error;
      }
    }
    return null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gate.dispose();
    Atomics.store(this.control, SHARED_CONTROL.CONSUMER_SLOT, -1n);
  }

  fault(): void {
    if (this.disposed) return;
    this.gate.dispose();
    Atomics.store(this.control, SHARED_CONTROL.CONSUMER_SLOT, -1n);
    Atomics.store(this.control, SHARED_CONTROL.PRODUCER_STATE, PRODUCER_FAULT);
    Atomics.add(this.control, SHARED_CONTROL.EPOCH, 1n);
    this.disposed = true;
  }
}
