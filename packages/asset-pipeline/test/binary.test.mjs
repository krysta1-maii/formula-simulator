import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeMeshoptBuffers, parseGlb } from '../src/binary.mjs';
import { minimalGlb } from './helpers.mjs';

test('GLB parser accepts exact chunks and rejects truncation', () => {
  const bytes = minimalGlb();
  assert.equal(parseGlb(bytes).json.asset.version, '2.0');
  assert.throws(() => parseGlb(bytes.slice(0, -1)), /length mismatch|invalid chunk/);
});

test('Meshopt decoder cannot pass an uncompressed placeholder', () => {
  assert.throws(() => decodeMeshoptBuffers(minimalGlb()), /no compressed bufferViews/);
});
