import type { FrameView, RevisionToken, TransportMode } from './backend';
import { ProtocolException } from './errors';

export interface FrameViewMetadata {
  transport: TransportMode;
  frameSeq: number;
  simTime: number;
  revisions: RevisionToken;
}

type ReleaseCallback = () => void;

export class FrameViewLease implements FrameView {
  readonly transport: TransportMode;
  readonly frameSeq: number;
  readonly simTime: number;
  readonly revisions: RevisionToken;
  private readonly core: Float64Array;
  private readonly extension: Float64Array;
  private releasedFlag = false;
  private readonly gate: LeaseGate;
  private readonly releaseCallback: ReleaseCallback;
  private readonly validityCheck: (() => void) | null;

  constructor(
    metadata: FrameViewMetadata,
    core: Float64Array,
    extension: Float64Array,
    gate: LeaseGate,
    releaseCallback: ReleaseCallback,
    validityCheck: (() => void) | null = null,
  ) {
    this.transport = metadata.transport;
    this.frameSeq = metadata.frameSeq;
    this.simTime = metadata.simTime;
    this.revisions = Object.freeze({ ...metadata.revisions });
    this.core = core;
    this.extension = extension;
    this.gate = gate;
    this.releaseCallback = releaseCallback;
    this.validityCheck = validityCheck;
  }

  get released(): boolean {
    return this.releasedFlag;
  }

  read<T>(reader: (core: Float64Array, extension: Float64Array) => T): T {
    this.gate.beginRead(this);
    try {
      this.validityCheck?.();
      const result = reader(this.core, this.extension);
      this.assertResultDoesNotEscape(result);
      return result;
    } finally {
      this.gate.endRead(this);
    }
  }

  release(): void {
    this.gate.release(this);
  }

  markReleased(): void {
    this.releasedFlag = true;
  }

  releaseOwnedResource(): void {
    this.releaseCallback();
  }

  private assertResultDoesNotEscape(result: unknown): void {
    if (typeof result === 'object' && result !== null && 'then' in result
        && typeof (result as { then?: unknown }).then === 'function') {
      throw new ProtocolException('E_BAD_MESSAGE', 'FrameView reader must be synchronous');
    }
    if (ArrayBuffer.isView(result)
        && (result.buffer === this.core.buffer || result.buffer === this.extension.buffer)) {
      throw new ProtocolException('E_BAD_MESSAGE', 'FrameView reader returned a borrowed view');
    }
    if (result === this.core.buffer || result === this.extension.buffer) {
      throw new ProtocolException('E_BAD_MESSAGE', 'FrameView reader returned a borrowed buffer');
    }
  }
}

/** One outstanding lease and one synchronous reader per backend. */
export class LeaseGate {
  private active: FrameViewLease | null = null;
  private reading = false;
  private disposed = false;

  get hasActiveLease(): boolean {
    return this.active !== null;
  }

  assertCanAcquire(): void {
    if (this.disposed) throw new ProtocolException('E_DISPOSED', 'Physics backend is disposed');
    if (this.active !== null || this.reading) {
      throw new ProtocolException('E_BUSY', 'A FrameView lease is already outstanding');
    }
  }

  acquire(
    metadata: FrameViewMetadata,
    core: Float64Array,
    extension: Float64Array,
    releaseCallback: ReleaseCallback,
    validityCheck: (() => void) | null = null,
  ): FrameViewLease {
    this.assertCanAcquire();
    const view = new FrameViewLease(metadata, core, extension, this, releaseCallback, validityCheck);
    this.active = view;
    return view;
  }

  beginRead(view: FrameViewLease): void {
    if (this.reading) throw new ProtocolException('E_BUSY', 'Nested FrameView.read is forbidden');
    if (this.disposed || view.released || this.active !== view) {
      throw new ProtocolException('E_DISPOSED', 'FrameView lease has been released');
    }
    this.reading = true;
  }

  endRead(view: FrameViewLease): void {
    if (this.active === view) this.reading = false;
  }

  release(view: FrameViewLease): void {
    if (this.reading) throw new ProtocolException('E_BUSY', 'Cannot release during FrameView.read');
    if (view.released) return;
    if (this.active !== view) {
      view.markReleased();
      return;
    }
    try {
      view.releaseOwnedResource();
    } finally {
      view.markReleased();
      this.active = null;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.active?.markReleased();
    this.active = null;
    this.reading = false;
  }
}
