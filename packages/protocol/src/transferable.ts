import type { FrameView, RevisionToken, TransportInit } from './backend';
import { ProtocolException } from './errors';
import { CORE_FRAME_BYTE_LENGTH, FRAME_EXTENSION_BYTE_LENGTH } from './frame-layout';
import { copyFramePair, readFrameHeader } from './frame-io';
import { LeaseGate } from './frame-view';
import type { FrameMessagePayload, RecycleMessagePayload } from './messages';
import { MAX_FRAME_SERIAL, type FrameWriteCallback } from './shared';

export interface TransferableBufferPairs {
  core: [ArrayBuffer, ArrayBuffer];
  extension: [ArrayBuffer, ArrayBuffer];
}

export function createTransferableBufferPairs(): TransferableBufferPairs {
  return {
    core: [new ArrayBuffer(CORE_FRAME_BYTE_LENGTH), new ArrayBuffer(CORE_FRAME_BYTE_LENGTH)],
    extension: [
      new ArrayBuffer(FRAME_EXTENSION_BYTE_LENGTH), new ArrayBuffer(FRAME_EXTENSION_BYTE_LENGTH),
    ],
  };
}

function assertBuffer(value: unknown, byteLength: number, label: string): ArrayBuffer {
  if (!(value instanceof ArrayBuffer)) {
    throw new ProtocolException('E_BAD_MESSAGE', `${label} must be an ArrayBuffer`);
  }
  if (value.byteLength !== byteLength) {
    throw new ProtocolException('E_BUFFER_DETACHED',
      `${label} must be ${byteLength} bytes; received ${value.byteLength}`);
  }
  return value;
}

interface OwnedPair {
  core: ArrayBuffer;
  extension: ArrayBuffer;
  coreView: Float64Array;
  extensionView: Float64Array;
  frameSeq: number;
  revisions: RevisionToken;
}

function ownPair(payload: FrameMessagePayload): OwnedPair {
  if (typeof payload !== 'object' || payload === null
      || !Number.isSafeInteger(payload.frameSeq) || payload.frameSeq < 1
      || payload.frameSeq > MAX_FRAME_SERIAL) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid transferable frame sequence');
  }
  const core = assertBuffer(payload.core, CORE_FRAME_BYTE_LENGTH, 'Frame core');
  const extension = assertBuffer(payload.extension, FRAME_EXTENSION_BYTE_LENGTH, 'Frame extension');
  let coreView: Float64Array;
  let extensionView: Float64Array;
  try {
    coreView = new Float64Array(core);
    extensionView = new Float64Array(extension);
  } catch (error) {
    throw new ProtocolException('E_BUFFER_DETACHED', 'Cannot view detached frame buffers', {
      cause: error,
    });
  }
  const header = readFrameHeader(coreView);
  if (header.frameSeq !== payload.frameSeq) {
    throw new ProtocolException('E_BUFFER_DETACHED', 'Frame message and core sequence differ');
  }
  const revisions = payload.revisions;
  if (typeof revisions !== 'object' || revisions === null
      || !Number.isSafeInteger(revisions.geometryRevision)
      || !Number.isSafeInteger(revisions.setupRevision)
      || revisions.geometryRevision !== header.revisions.geometryRevision
      || revisions.setupRevision !== header.revisions.setupRevision) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Frame revisions differ from the core header');
  }
  return {
    core, extension, coreView, extensionView, frameSeq: payload.frameSeq,
    revisions: { geometryRevision: revisions.geometryRevision, setupRevision: revisions.setupRevision },
  };
}

export type RecyclePairSender = (payload: RecycleMessagePayload) => void;

/** Main-thread owner of at most the current pair and one pair awaiting a leased pair. */
export class TransferableFrameConsumer {
  readonly gate = new LeaseGate();
  private readonly recycle: RecyclePairSender;
  private current: OwnedPair | null = null;
  private pending: OwnedPair | null = null;
  private leased: OwnedPair | null = null;
  private disposed = false;

  constructor(recycle: RecyclePairSender) {
    this.recycle = recycle;
  }

  install(payload: FrameMessagePayload): void {
    if (this.disposed) throw new ProtocolException('E_DISPOSED', 'Transferable consumer is disposed');
    const incoming = ownPair(payload);
    if (this.current?.core === incoming.core || this.current?.extension === incoming.extension
        || this.pending?.core === incoming.core || this.pending?.extension === incoming.extension) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'A transferable buffer was delivered twice');
    }
    if (this.gate.hasActiveLease) {
      if (this.pending !== null) {
        throw new ProtocolException('E_BUFFER_DETACHED', 'Transferable double-buffer capacity exceeded');
      }
      this.pending = incoming;
      return;
    }
    if (this.current) this.recyclePair(this.current);
    this.current = incoming;
  }

  /**
   * Claims the latest transferred buffer pair as an active FrameView lease.
   * Unlike `SharedFrameConsumer.claimLatest()`, releasing the lease recycles the
   * owned buffers back to the Worker, so repeated calls without a newly transferred
   * frame return `null`.
   */
  readLatestFrame(): FrameView | null {
    this.gate.assertCanAcquire();
    if (this.disposed) throw new ProtocolException('E_DISPOSED', 'Transferable consumer is disposed');
    const pair = this.current;
    if (!pair) return null;
    this.leased = pair;
    try {
      return this.gate.acquire({
        transport: 'transferable', frameSeq: pair.frameSeq,
        simTime: readFrameHeader(pair.coreView).simTime, revisions: pair.revisions,
      }, pair.coreView, pair.extensionView, () => {
        if (this.leased !== pair || this.current !== pair) {
          throw new ProtocolException('E_BUFFER_DETACHED', 'Transferable lease ownership changed');
        }
        this.leased = null;
        this.current = null;
        this.recyclePair(pair);
        if (this.pending) {
          this.current = this.pending;
          this.pending = null;
        }
      }, () => {
        if (pair.core.byteLength !== CORE_FRAME_BYTE_LENGTH
            || pair.extension.byteLength !== FRAME_EXTENSION_BYTE_LENGTH) {
          throw new ProtocolException('E_BUFFER_DETACHED', 'Leased transferable buffer was detached');
        }
      });
    } catch (error) {
      if (this.leased === pair) this.leased = null;
      throw error;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.gate.dispose();
    this.current = null;
    this.pending = null;
    this.leased = null;
  }

  private recyclePair(pair: OwnedPair): void {
    this.recycle({
      frameSeq: pair.frameSeq,
      revisions: pair.revisions,
      core: pair.core,
      extension: pair.extension,
    });
  }
}

export type FramePairSender = (
  payload: FrameMessagePayload,
  transfer: [ArrayBuffer, ArrayBuffer],
) => void;

/** Worker-side pool. A posted pair is immediately forgotten, never read after detach. */
export class TransferableFrameProducer {
  private available: OwnedPair[] = [];
  private readonly send: FramePairSender;
  private readonly outstanding = new Set<number>();
  private lastSerial = 0;
  private stopped = false;
  private publishPending = false;
  private republishLatest: (() => void) | null = null;

  constructor(pairs: TransferableBufferPairs, send: FramePairSender) {
    this.send = send;
    for (let index = 0; index < 2; index += 1) {
      const core = pairs.core[index];
      const extension = pairs.extension[index];
      if (!core || !extension) throw new ProtocolException('E_BAD_MESSAGE', 'Two buffer pairs required');
      this.available.push(this.attachPair(core, extension));
    }
  }

  static fromTransport(transport: TransportInit, send: FramePairSender): TransferableFrameProducer {
    if (transport.mode !== 'transferable') {
      throw new ProtocolException('E_BAD_MESSAGE', 'Transferable transport init required');
    }
    return new TransferableFrameProducer({ core: transport.core, extension: transport.extension }, send);
  }

  get availablePairs(): number {
    return this.available.length;
  }

  setRepublishLatest(callback: (() => void) | null): void {
    this.republishLatest = callback;
  }

  publish(coreSource: Float64Array, extensionSource: Float64Array, revisions: RevisionToken): number | null {
    return this.publishFrame((core, extension) => {
      copyFramePair(coreSource, extensionSource, core, extension);
    }, revisions);
  }

  publishFrame(write: FrameWriteCallback, revisions: RevisionToken): number | null {
    if (this.stopped) throw new ProtocolException('E_DISPOSED', 'Transferable producer is stopped');
    const pair = this.available.shift();
    if (!pair) {
      this.publishPending = true;
      return null;
    }
    let frameSeq = this.lastSerial + 1;
    if (frameSeq > MAX_FRAME_SERIAL) {
      throw new ProtocolException('E_BAD_SEQUENCE', 'Frame serial exhausted; start a new session');
    }
    pair.revisions = { ...revisions };
    try {
      const writtenFrameSeq = write(pair.coreView, pair.extensionView, frameSeq);
      if (writtenFrameSeq !== undefined) {
        if (!Number.isSafeInteger(writtenFrameSeq) || writtenFrameSeq <= this.lastSerial
            || writtenFrameSeq > MAX_FRAME_SERIAL) {
          throw new ProtocolException('E_BAD_SEQUENCE', 'WASM frame sequence is not monotonic');
        }
        frameSeq = writtenFrameSeq;
      }
      pair.frameSeq = frameSeq;
      pair.coreView[0] = frameSeq;
      pair.coreView[2] = revisions.geometryRevision;
      pair.coreView[3] = revisions.setupRevision;
      const header = readFrameHeader(pair.coreView);
      if (header.frameSeq !== frameSeq
          || header.revisions.geometryRevision !== revisions.geometryRevision
          || header.revisions.setupRevision !== revisions.setupRevision) {
        throw new ProtocolException('E_BAD_MESSAGE', 'Written frame header is inconsistent');
      }
    } catch (error) {
      this.available.unshift(pair);
      throw error;
    }
    const payload: FrameMessagePayload = {
      frameSeq,
      revisions: pair.revisions,
      core: pair.core,
      extension: pair.extension,
    };
    this.outstanding.add(frameSeq);
    this.lastSerial = frameSeq;
    this.publishPending = false;
    try {
      this.send(payload, [pair.core, pair.extension]);
    } catch (error) {
      this.stopped = true;
      throw new ProtocolException('E_BUFFER_DETACHED', 'Frame pair transfer failed', { cause: error });
    }
    return frameSeq;
  }

  acceptRecycle(payload: RecycleMessagePayload): void {
    if (this.stopped) throw new ProtocolException('E_DISPOSED', 'Transferable producer is stopped');
    if (!this.outstanding.has(payload.frameSeq)) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'Duplicate or unknown frame recycle');
    }
    const pair = ownPair(payload);
    this.outstanding.delete(payload.frameSeq);
    this.available.push(pair);
    if (this.available.length > 2) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'More than two transferable pairs returned');
    }
    if (this.publishPending && this.republishLatest) {
      const publish = this.republishLatest;
      this.publishPending = false;
      publish();
    }
  }

  dispose(): void {
    this.stopped = true;
    this.available = [];
    this.outstanding.clear();
    this.republishLatest = null;
  }

  private attachPair(coreBuffer: ArrayBuffer, extensionBuffer: ArrayBuffer): OwnedPair {
    const core = assertBuffer(coreBuffer, CORE_FRAME_BYTE_LENGTH, 'Frame core');
    const extension = assertBuffer(extensionBuffer, FRAME_EXTENSION_BYTE_LENGTH, 'Frame extension');
    return {
      core,
      extension,
      coreView: new Float64Array(core),
      extensionView: new Float64Array(extension),
      frameSeq: 0,
      revisions: { geometryRevision: 0, setupRevision: 0 },
    };
  }
}
