import assert from 'node:assert/strict';
import test from 'node:test';
import { SRGB8_TO_LINEAR, srgbHexToLinearRgba } from '../src/srgb-lut.mjs';

function referenceSrgbToLinear(byteValue) {
  const c = byteValue / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function threeSrgbToLinear(byteValue) {
  const c = byteValue / 255;
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

test('SRGB8_TO_LINEAR is frozen, 256-entry, strictly monotonic, bounded, and accurate to IEC 61966-2-1', () => {
  assert.equal(Object.isFrozen(SRGB8_TO_LINEAR), true);
  assert.equal(SRGB8_TO_LINEAR.length, 256);
  assert.equal(SRGB8_TO_LINEAR[0], 0);
  assert.equal(SRGB8_TO_LINEAR[255], 1);

  for (let i = 0; i < 256; i += 1) {
    const val = SRGB8_TO_LINEAR[i];
    assert.equal(typeof val, 'number');
    assert.equal(Number.isFinite(val), true);
    assert.ok(val >= 0 && val <= 1, `entry ${i} out of [0,1]: ${val}`);
    if (i > 0) {
      assert.ok(val > SRGB8_TO_LINEAR[i - 1], `LUT not strictly monotonic at ${i}`);
    }
    const iecRef = referenceSrgbToLinear(i);
    assert.ok(Math.abs(val - iecRef) <= 1e-10, `IEC LUT drift at ${i}: got ${val}, expected ${iecRef}`);
    const threeRef = threeSrgbToLinear(i);
    assert.ok(Math.abs(val - threeRef) <= 1e-15, `Three.js LUT drift at ${i}: got ${val}, expected ${threeRef}`);
  }
});

test('srgbHexToLinearRgba converts finite hex numbers and THREE.Color-like objects accurately', () => {
  assert.deepEqual(srgbHexToLinearRgba(0x000000), [0, 0, 0, 1]);
  assert.deepEqual(srgbHexToLinearRgba(0xffffff), [1, 1, 1, 1]);
  assert.deepEqual(srgbHexToLinearRgba(0x101a2c), [
    SRGB8_TO_LINEAR[0x10],
    SRGB8_TO_LINEAR[0x1a],
    SRGB8_TO_LINEAR[0x2c],
    1,
  ]);
  assert.deepEqual(srgbHexToLinearRgba({ getHex: () => 0x343b44 }), [
    SRGB8_TO_LINEAR[0x34],
    SRGB8_TO_LINEAR[0x3b],
    SRGB8_TO_LINEAR[0x44],
    1,
  ]);
});

test('srgbHexToLinearRgba throws TypeError on non-numeric or non-finite inputs (P3-5)', () => {
  const invalidInputs = [
    undefined,
    null,
    '#ffffff',
    '0xffffff',
    true,
    false,
    {},
    [],
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    { getHex: () => Number.NaN },
    { getHex: () => Number.POSITIVE_INFINITY },
    { getHex: () => Number.NEGATIVE_INFINITY },
    { getHex: () => 'ffffff' },
  ];
  for (const input of invalidInputs) {
    assert.throws(() => srgbHexToLinearRgba(input), TypeError);
  }
});
