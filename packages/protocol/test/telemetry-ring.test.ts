import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  FS01_REPLAY_MAGIC_BYTES,
  GZIP_MAGIC_BYTES,
  ProtocolException,
  TELEMETRY_RING_CAPACITY,
  TELEMETRY_SAMPLE_BYTE_LENGTH,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_LAYOUT,
  TELEMETRY_SAMPLE_OFFSETS,
  TELEMETRY_SAMPLE_WORD_COUNT,
  TelemetrySampleRing,
  decodeTelemetrySampleLockWheel,
  detectReplayContainerFormat,
  encodeTelemetrySampleFlags,
  validateTelemetrySamplesPayload,
} from '../src';
import { HASH_A, HASH_B, makeTelemetrySampleWords } from './fixtures';

describe('100 Hz telemetry sample layout and lossless ring', () => {
  it('freezes the 84-word (672 B) default v6 record geometry without gaps', () => {
    expect(TELEMETRY_SAMPLE_WORD_COUNT).toBe(84);
    expect(TELEMETRY_SAMPLE_BYTE_LENGTH).toBe(672);
    expect(TELEMETRY_RING_CAPACITY).toBe(6000);
    expect(TELEMETRY_SAMPLE_OFFSETS.sample_seq).toBe(0);
    expect(TELEMETRY_SAMPLE_OFFSETS.t).toBe(1);
    expect(TELEMETRY_SAMPLE_OFFSETS.tire_usage).toBe(68);
    const last = TELEMETRY_SAMPLE_LAYOUT.entries.at(-1)!;
    expect(last.byteEnd).toBe(671);
  });

  it('encodes and decodes telemetry sample flags and lock wheel codes', () => {
    for (const wheel of [null, 'FL', 'FR', 'RL', 'RR'] as const) {
      const mask = encodeTelemetrySampleFlags({
        bottomed: true,
        lifted: false,
        excitationActive: true,
        lockWheel: wheel,
      });
      expect(mask & TELEMETRY_SAMPLE_FLAGS.BOTTOMED).toBe(TELEMETRY_SAMPLE_FLAGS.BOTTOMED);
      expect(mask & TELEMETRY_SAMPLE_FLAGS.LIFTED).toBe(0);
      expect(mask & TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE).toBe(TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE);
      expect(decodeTelemetrySampleLockWheel(mask)).toBe(wheel);
    }
  });

  it('maintains zero-drop ordering across variable batch sizes (0.05x to 2x)', () => {
    const ring = new TelemetrySampleRing();
    const drainedSeqs: number[] = [];
    let seq = 1;
    // Simulate variable 60 Hz ticks at 0.05x (0-1 samples), 1x (1-2), and 2x (3-4)
    const batchSizes = [0, 1, 0, 1, 2, 1, 3, 4, 3, 4, 2, 0, 5];
    for (const count of batchSizes) {
      if (count > 0) {
        ring.pushBuffer(makeTelemetrySampleWords(count, seq), HASH_A, false);
        seq += count;
      }
      if (ring.pendingCount >= 3) {
        const batch = ring.drain();
        expect(batch).not.toBeNull();
        expect(batch!.droppedCount).toBe(0);
        expect(batch!.reset).toBe(false);
        for (let i = 0; i < batch!.sampleCount; i += 1) {
          drainedSeqs.push(batch!.words[i * TELEMETRY_SAMPLE_WORD_COUNT]!);
        }
      }
    }
    const tail = ring.drain();
    if (tail) {
      for (let i = 0; i < tail.sampleCount; i += 1) {
        drainedSeqs.push(tail.words[i * TELEMETRY_SAMPLE_WORD_COUNT]!);
      }
    }
    const expected = Array.from({ length: seq - 1 }, (_, i) => i + 1);
    expect(drainedSeqs).toEqual(expected);
    expect(ring.drain()).toBeNull();
  });

  it('handles ring wraparound, overflow counting, and experiment reset cleanly', () => {
    const ring = new TelemetrySampleRing(4);
    ring.pushBuffer(makeTelemetrySampleWords(3, 1), HASH_A, false);
    ring.pushBuffer(makeTelemetrySampleWords(3, 4), HASH_A, false);
    const wrapped = ring.drain();
    expect(wrapped).not.toBeNull();
    expect(wrapped!.sampleCount).toBe(4);
    expect(wrapped!.droppedCount).toBe(2);
    expect([0, 1, 2, 3].map((i) => wrapped!.words[i * TELEMETRY_SAMPLE_WORD_COUNT])).toEqual([3, 4, 5, 6]);

    // Experiment hash change triggers reset latch
    ring.pushBuffer(makeTelemetrySampleWords(2, 1), HASH_B, false);
    const resetBatch = ring.drain();
    expect(resetBatch!.reset).toBe(true);
    expect(resetBatch!.experimentConfigHash).toBe(HASH_B);
    expect(resetBatch!.sampleCount).toBe(2);
  });

  it('counts overwritten existing samples when an over-capacity batch arrives (R4-F31)', () => {
    const ring = new TelemetrySampleRing(4);
    ring.pushBuffer(makeTelemetrySampleWords(3, 1), HASH_A, false);
    expect(ring.pendingCount).toBe(3);
    expect(ring.droppedCount).toBe(0);

    // Pushing 6 samples into capacity 4 drops all 3 existing + (6 - 4) = 5 total dropped.
    ring.pushBuffer(makeTelemetrySampleWords(6, 4), HASH_A, false);
    expect(ring.pendingCount).toBe(4);
    expect(ring.droppedCount).toBe(5);
    const drained = ring.drain();
    expect(drained).not.toBeNull();
    expect(drained!.droppedCount).toBe(5);
    expect(drained!.sampleCount).toBe(4);
    expect([0, 1, 2, 3].map((i) => drained!.words[i * TELEMETRY_SAMPLE_WORD_COUNT])).toEqual([6, 7, 8, 9]);
  });

  it('detects raw FS01RPL5 vs deterministic gzip replay containers unambiguously', () => {
    const raw = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 0xa0]);
    const gzip = new Uint8Array([...GZIP_MAGIC_BYTES, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]);
    expect(detectReplayContainerFormat(raw)).toBe('raw');
    expect(detectReplayContainerFormat(gzip)).toBe('gzip');
    expect(detectReplayContainerFormat(new Uint8Array([0x00, 0x01]))).toBe('unknown');
    expect(detectReplayContainerFormat(new Uint8Array([]))).toBe('unknown');
  });

  it('throws E_BUFFER_DETACHED on detached 0-byte ArrayBuffer and rejects empty non-reset payloads (P3-2)', () => {
    const ring = new TelemetrySampleRing(8);
    const detached = new ArrayBuffer(TELEMETRY_SAMPLE_BYTE_LENGTH);
    const channel = new MessageChannel();
    try {
      channel.port1.postMessage({}, [detached]);
      expect(detached.byteLength).toBe(0);

      expect(() => ring.pushBuffer(detached, HASH_A, false)).toThrowError(ProtocolException);
      expect(() => ring.pushBuffer(detached, HASH_A, false)).toThrowError(
        expect.objectContaining({ code: 'E_BUFFER_DETACHED' }),
      );

      // Empty non-reset telemetrySamples payload is rejected
      expect(() => validateTelemetrySamplesPayload({
        experimentConfigHash: HASH_A,
        segment: 0,
        sampleCount: 0,
        reset: false,
        words: new ArrayBuffer(0),
      })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

      // Empty reset payload with a valid 0-byte buffer is accepted
      const resetOnly = {
        experimentConfigHash: HASH_A,
        segment: 0,
        sampleCount: 0,
        reset: true,
        words: new ArrayBuffer(0),
      };
      expect(validateTelemetrySamplesPayload(resetOnly)).toBe(resetOnly);

      // Empty reset payload with a detached 0-byte buffer is rejected with E_BUFFER_DETACHED
      expect(() => validateTelemetrySamplesPayload({
        experimentConfigHash: HASH_A,
        segment: 0,
        sampleCount: 0,
        reset: true,
        words: detached,
      })).toThrowError(expect.objectContaining({ code: 'E_BUFFER_DETACHED' }));
    } finally {
      channel.port1.close();
      channel.port2.close();
    }
  });
});
