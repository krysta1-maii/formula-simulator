import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_RING_CAPACITY,
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_LAYOUT,
  TELEMETRY_SAMPLE_WORD_COUNT,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  detectReplayContainerFormat,
} from '../src';
import {
  TELEMETRY_SAMPLE_BYTE_LENGTH,
  TELEMETRY_SAMPLE_OFFSETS,
} from '../src/frame-layout';
import { FS01_REPLAY_MAGIC_BYTES, GZIP_MAGIC_BYTES } from '../src/messages';
import { encodeTelemetrySampleFlags } from '../src/telemetry-ring';

describe('100 Hz telemetry v6 sample layout and flag codecs', () => {
  it('freezes the 87-word (696 B) v6 record geometry without gaps', () => {
    expect(TELEMETRY_SAMPLE_WORD_COUNT).toBe(87);
    expect(TELEMETRY_SAMPLE_BYTE_LENGTH).toBe(696);
    expect(TELEMETRY_RING_CAPACITY).toBe(6000);
    expect(TELEMETRY_SAMPLE_OFFSETS.sample_seq).toBe(0);
    expect(TELEMETRY_SAMPLE_OFFSETS.t).toBe(1);
    expect(TELEMETRY_SAMPLE_OFFSETS.tire_usage).toBe(68);
    expect(TELEMETRY_SAMPLE_OFFSETS.driver_steer_correction_deg).toBe(84);
    expect(TELEMETRY_SAMPLE_OFFSETS.driver_pedal_correction).toBe(85);
    expect(TELEMETRY_SAMPLE_OFFSETS.driver_passive_lateral_drift_m).toBe(86);
    const last = TELEMETRY_SAMPLE_LAYOUT.entries.at(-1)!;
    expect(last.byteEnd).toBe(695);
  });

  it('encodes and decodes telemetry sample flags, lock wheel, and departure codes', () => {
    for (const wheel of [null, 'FL', 'FR', 'RL', 'RR'] as const) {
      const mask = encodeTelemetrySampleFlags({
        bottomed: true,
        lifted: false,
        excitationActive: true,
        lockWheel: wheel,
        departureKind: 'rear_oversteer_spin',
      });
      expect(mask & TELEMETRY_SAMPLE_FLAGS.BOTTOMED).toBe(TELEMETRY_SAMPLE_FLAGS.BOTTOMED);
      expect(mask & TELEMETRY_SAMPLE_FLAGS.LIFTED).toBe(0);
      expect(mask & TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE).toBe(TELEMETRY_SAMPLE_FLAGS.EXCITATION_ACTIVE);
      expect(decodeTelemetrySampleLockWheel(mask)).toBe(wheel);
      expect(decodeTelemetrySampleDepartureKind(mask)).toBe('rear_oversteer_spin');
    }
  });

  it('detects raw FS01RPL6 vs deterministic gzip replay containers unambiguously', () => {
    const raw = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 0xa0]);
    const gzip = new Uint8Array([...GZIP_MAGIC_BYTES, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03]);
    expect(detectReplayContainerFormat(raw)).toBe('raw');
    expect(detectReplayContainerFormat(gzip)).toBe('gzip');
    expect(detectReplayContainerFormat(new Uint8Array([0x00, 0x01]))).toBe('unknown');
    expect(detectReplayContainerFormat(new Uint8Array([]))).toBe('unknown');
  });
});
