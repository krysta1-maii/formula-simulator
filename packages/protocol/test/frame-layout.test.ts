import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_BYTE_LENGTH,
  CORE_FRAME_FIELDS,
  CORE_FRAME_LAYOUT,
  CORE_FRAME_OFFSETS,
  CORE_FRAME_WORD_COUNT,
  DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS,
  type FrameLayout,
  F64_BYTES,
  FRAME_ALIGNMENT_BYTES,
  FRAME_EXTENSION_BYTE_LENGTH,
  FRAME_EXTENSION_FIELDS,
  FRAME_EXTENSION_LAYOUT,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_BYTE_LENGTH,
  FRAME_PAIR_WORD_COUNT,
  isDegradedNaNAllowedFramePairSlot,
} from '../src/frame-layout';

function expectContiguous<Name extends string>(layout: FrameLayout<Name>): void {
  let nextIndex = 0;
  let nextByte = 0;
  let wordSum = 0;

  for (const field of layout.entries) {
    expect(field.index).toBe(nextIndex);
    expect(field.byteOffset).toBe(nextByte);
    expect(field.byteOffset).toBe(field.index * F64_BYTES);
    expect(field.byteOffset % FRAME_ALIGNMENT_BYTES).toBe(0);
    expect(field.byteEnd).toBe(field.byteOffset + field.length * F64_BYTES - 1);
    expect(layout.offsets[field.name]).toBe(field.index);
    expect(layout.lengths[field.name]).toBe(field.length);
    expect(layout.fields[field.name]).toBe(field);

    nextIndex += field.length;
    nextByte += field.length * F64_BYTES;
    wordSum += field.length;
  }

  expect(nextIndex).toBe(layout.wordCount);
  expect(nextByte).toBe(layout.byteLength);
  expect(wordSum).toBe(layout.wordCount);
}

describe('frozen f64 frame layout', () => {
  it('derives the 144-word core without gaps or padding', () => {
    expectContiguous(CORE_FRAME_LAYOUT);
    expect(CORE_FRAME_WORD_COUNT).toBe(144);
    expect(CORE_FRAME_BYTE_LENGTH).toBe(1152);
    expect(CORE_FRAME_LAYOUT.entries).toHaveLength(37);
    expect(CORE_FRAME_LAYOUT.entries.at(-1)?.byteEnd).toBe(1151);
    expect(CORE_FRAME_FIELDS.aero_drag_n).toMatchObject({
      index: 143,
      byteOffset: 1144,
      byteEnd: 1151,
      length: 1,
    });
  });

  it('derives the independent 30-word extension without a sequence slot', () => {
    expectContiguous(FRAME_EXTENSION_LAYOUT);
    expect(FRAME_EXTENSION_WORD_COUNT).toBe(30);
    expect(FRAME_EXTENSION_BYTE_LENGTH).toBe(240);
    expect(FRAME_EXTENSION_LAYOUT.entries).toHaveLength(9);
    expect(FRAME_EXTENSION_LAYOUT.entries[0]?.name).toBe('cg_world');
    expect(FRAME_EXTENSION_LAYOUT.entries.at(-1)?.byteEnd).toBe(239);
    expect(FRAME_EXTENSION_LAYOUT.offsets).not.toHaveProperty('frame_seq');
  });

  it('preserves corner-major array strides and quaternion ordering offsets', () => {
    expect(CORE_FRAME_OFFSETS.wheel_pos).toBe(22);
    expect(CORE_FRAME_OFFSETS.wheel_quat).toBe(34);
    expect(CORE_FRAME_OFFSETS.contact_road).toBe(58);
    expect(CORE_FRAME_FIELDS.wheel_pos.length).toBe(4 * 3);
    expect(CORE_FRAME_FIELDS.wheel_quat.length).toBe(4 * 4);
    expect(CORE_FRAME_FIELDS.contact_road.length).toBe(4 * 3);
    expect(FRAME_EXTENSION_LAYOUT.offsets.road_u_mm).toBe(9);
    expect(FRAME_EXTENSION_LAYOUT.offsets.aero_flap_rad).toBe(28);
  });

  it('keeps the complete paired frame at 174 words and 1392 bytes', () => {
    expect(FRAME_PAIR_WORD_COUNT).toBe(174);
    expect(FRAME_PAIR_BYTE_LENGTH).toBe(1392);
    const names = [...CORE_FRAME_LAYOUT.entries, ...FRAME_EXTENSION_LAYOUT.entries]
      .map((field) => field.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('freezes published metadata so consumers cannot drift at runtime', () => {
    expect(Object.isFrozen(CORE_FRAME_LAYOUT)).toBe(true);
    expect(Object.isFrozen(CORE_FRAME_LAYOUT.entries)).toBe(true);
    expect(Object.isFrozen(CORE_FRAME_LAYOUT.fields)).toBe(true);
    expect(Object.isFrozen(CORE_FRAME_LAYOUT.offsets)).toBe(true);
    expect(Object.isFrozen(FRAME_EXTENSION_LAYOUT)).toBe(true);
    expect(Object.isFrozen(DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS)).toBe(true);
  });

  it('derives degraded-NaN allowed paired-frame slots exclusively from allowDegradedNaN field specs', () => {
    expect(CORE_FRAME_FIELDS.motion_ratio.allowDegradedNaN).toBe(true);
    expect(CORE_FRAME_FIELDS.normal_load.allowDegradedNaN).toBe(false);
    expect(FRAME_EXTENSION_FIELDS.rocker_residual_mm.allowDegradedNaN).toBe(true);
    expect(FRAME_EXTENSION_FIELDS.cg_world.allowDegradedNaN).toBe(false);
    expect([...DEGRADED_NAN_ALLOWED_FRAME_PAIR_SLOTS]).toEqual([86, 87, 88, 89, 157, 158, 159, 160]);
    for (let slot = 0; slot < FRAME_PAIR_WORD_COUNT; slot += 1) {
      const expected = (slot >= 86 && slot < 90) || (slot >= 157 && slot < 161);
      expect(isDegradedNaNAllowedFramePairSlot(slot)).toBe(expected);
    }
    expect(isDegradedNaNAllowedFramePairSlot(-1)).toBe(false);
    expect(isDegradedNaNAllowedFramePairSlot(174)).toBe(false);
    expect(isDegradedNaNAllowedFramePairSlot(Number.NaN)).toBe(false);
  });
});
