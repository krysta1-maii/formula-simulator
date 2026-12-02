import type { Sha256Hex, TelemetrySampleBatch } from './backend';
import { ProtocolException } from './errors';
import {
  TELEMETRY_SAMPLE_BYTE_LENGTH,
  TELEMETRY_SAMPLE_WORD_COUNT,
} from './frame-layout';

export const TELEMETRY_RING_CAPACITY = 6000 as const;

export const TELEMETRY_SAMPLE_FLAGS = Object.freeze({
  BOTTOMED: 1,
  LIFTED: 2,
  EXCITATION_ACTIVE: 4,
  LOCK_WHEEL_SHIFT: 3,
  LOCK_WHEEL_MASK: 7 << 3,
} as const);

export type TelemetryLockWheel = 'FL' | 'FR' | 'RL' | 'RR' | null;

const LOCK_WHEEL_BY_CODE: readonly TelemetryLockWheel[] = [null, 'FL', 'FR', 'RL', 'RR'];

export function encodeTelemetrySampleFlags(options: {
  bottomed?: boolean;
  lifted?: boolean;
  excitationActive?: boolean;
  lockWheel?: TelemetryLockWheel;
}): number {
  let mask = 0;
  if (options.bottomed) mask |= TELEMETRY_SAMPLE_FLAGS.BOTTOMED;
  if (options.lifted) mask |= TELEMETRY_SAMPLE_FLAGS.LIFTED;
  if (options.excitationActive) mask |= TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE;
  if (options.lockWheel) {
    const code = LOCK_WHEEL_BY_CODE.indexOf(options.lockWheel);
    if (code > 0) mask |= code << TELEMETRY_SAMPLE_FLAGS.LOCK_WHEEL_SHIFT;
  }
  return mask;
}

export function decodeTelemetrySampleLockWheel(flags: number): TelemetryLockWheel {
  if (!Number.isSafeInteger(flags) || flags < 0) return null;
  const code = (flags & TELEMETRY_SAMPLE_FLAGS.LOCK_WHEEL_MASK) >> TELEMETRY_SAMPLE_FLAGS.LOCK_WHEEL_SHIFT;
  return LOCK_WHEEL_BY_CODE[code] ?? null;
}

/**
 * Fixed-capacity preallocated 100 Hz telemetry ring buffer.
 * Stores packed 72-f64 records with zero per-sample object allocation and
 * zero drops across 0.05x-2x playback rates as long as the consumer drains
 * at least once every 60.0 s (capacity = 6,000 samples).
 */
export class TelemetrySampleRing {
  readonly capacity: number;
  private readonly storage: Float64Array;
  private head = 0;
  private count = 0;
  private pendingReset = false;
  private droppedSinceDrain = 0;
  private lastHash: Sha256Hex | null = null;

  constructor(capacity: number = TELEMETRY_RING_CAPACITY) {
    if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > TELEMETRY_RING_CAPACITY) {
      throw new ProtocolException('E_BAD_MESSAGE', `Invalid telemetry ring capacity: ${capacity}`);
    }
    this.capacity = capacity;
    this.storage = new Float64Array(capacity * TELEMETRY_SAMPLE_WORD_COUNT);
  }

  get pendingCount(): number {
    return this.count;
  }

  get hasPending(): boolean {
    return this.count > 0 || this.pendingReset;
  }

  get droppedCount(): number {
    return this.droppedSinceDrain;
  }

  pushBatch(words: Float64Array, experimentConfigHash: Sha256Hex, reset: boolean): void {
    if (words.length % TELEMETRY_SAMPLE_WORD_COUNT !== 0) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Telemetry batch length must be a multiple of ${TELEMETRY_SAMPLE_WORD_COUNT}`,
      );
    }
    if (reset || (this.lastHash !== null && this.lastHash !== experimentConfigHash)) {
      this.head = 0;
      this.count = 0;
      this.droppedSinceDrain = 0;
      this.pendingReset = true;
    }
    this.lastHash = experimentConfigHash;

    const incomingCount = words.length / TELEMETRY_SAMPLE_WORD_COUNT;
    if (incomingCount === 0) return;

    let srcStartSample = 0;
    let copySamples = incomingCount;
    if (copySamples > this.capacity) {
      this.droppedSinceDrain += this.count + (copySamples - this.capacity);
      srcStartSample = copySamples - this.capacity;
      copySamples = this.capacity;
      this.head = 0;
      this.count = 0;
    } else if (this.count + copySamples > this.capacity) {
      const overflow = this.count + copySamples - this.capacity;
      this.droppedSinceDrain += overflow;
      this.head = (this.head + overflow) % this.capacity;
      this.count -= overflow;
    }

    const tail = (this.head + this.count) % this.capacity;
    const firstChunk = Math.min(copySamples, this.capacity - tail);
    const secondChunk = copySamples - firstChunk;

    const srcOffset1 = srcStartSample * TELEMETRY_SAMPLE_WORD_COUNT;
    const dstOffset1 = tail * TELEMETRY_SAMPLE_WORD_COUNT;
    this.storage.set(
      words.subarray(srcOffset1, srcOffset1 + firstChunk * TELEMETRY_SAMPLE_WORD_COUNT),
      dstOffset1,
    );

    if (secondChunk > 0) {
      const srcOffset2 = (srcStartSample + firstChunk) * TELEMETRY_SAMPLE_WORD_COUNT;
      this.storage.set(
        words.subarray(srcOffset2, srcOffset2 + secondChunk * TELEMETRY_SAMPLE_WORD_COUNT),
        0,
      );
    }
    this.count += copySamples;
  }

  pushBuffer(buffer: ArrayBuffer, experimentConfigHash: Sha256Hex, reset: boolean): void {
    if (!(buffer instanceof ArrayBuffer)) {
      throw new ProtocolException('E_BAD_MESSAGE', 'Telemetry buffer must be an ArrayBuffer');
    }
    if ('detached' in buffer && (buffer as ArrayBuffer & { detached?: boolean }).detached) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'Telemetry buffer is detached');
    }
    if (buffer.byteLength % TELEMETRY_SAMPLE_BYTE_LENGTH !== 0) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Telemetry buffer byteLength must be a multiple of ${TELEMETRY_SAMPLE_BYTE_LENGTH}`,
      );
    }
    let words: Float64Array;
    try {
      words = new Float64Array(buffer);
    } catch (error) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'Telemetry buffer is detached', { cause: error });
    }
    this.pushBatch(words, experimentConfigHash, reset);
  }

  drain(): TelemetrySampleBatch | null {
    if (!this.hasPending || this.lastHash === null) return null;
    const sampleCount = this.count;
    const words = new Float64Array(sampleCount * TELEMETRY_SAMPLE_WORD_COUNT);
    if (sampleCount > 0) {
      const firstChunk = Math.min(sampleCount, this.capacity - this.head);
      const secondChunk = sampleCount - firstChunk;
      const headOffset = this.head * TELEMETRY_SAMPLE_WORD_COUNT;
      words.set(
        this.storage.subarray(headOffset, headOffset + firstChunk * TELEMETRY_SAMPLE_WORD_COUNT),
        0,
      );
      if (secondChunk > 0) {
        words.set(
          this.storage.subarray(0, secondChunk * TELEMETRY_SAMPLE_WORD_COUNT),
          firstChunk * TELEMETRY_SAMPLE_WORD_COUNT,
        );
      }
    }
    const batch: TelemetrySampleBatch = {
      experimentConfigHash: this.lastHash,
      reset: this.pendingReset,
      sampleCount,
      droppedCount: this.droppedSinceDrain,
      words,
    };
    this.head = 0;
    this.count = 0;
    this.pendingReset = false;
    this.droppedSinceDrain = 0;
    return batch;
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
    this.pendingReset = false;
    this.droppedSinceDrain = 0;
    this.lastHash = null;
  }
}
