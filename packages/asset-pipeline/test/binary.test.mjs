import assert from 'node:assert/strict';
import test from 'node:test';
import { benchmarkMeshopt, decodeMeshoptBuffers, parseGlb } from '../src/binary.mjs';
import { minimalGlb, patchGlbJson } from './helpers.mjs';

test('GLB parser accepts exact chunks and rejects truncation', () => {
  const bytes = minimalGlb();
  assert.equal(parseGlb(bytes).json.asset.version, '2.0');
  assert.throws(() => parseGlb(bytes.slice(0, -1)), /length mismatch|invalid chunk/);
});

test('Meshopt decoder cannot pass an uncompressed placeholder', () => {
  assert.throws(() => decodeMeshoptBuffers(minimalGlb()), /no compressed bufferViews/);
});

test('Meshopt decoder validates stride and buffer bounds before decoding (R2-F20)', () => {
  const badStride = patchGlbJson(minimalGlb(), (json) => {
    json.bufferViews = [{
      buffer: 0,
      byteLength: 4,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: 0,
          byteLength: 4,
          byteStride: 0,
          count: 1,
          mode: 'ATTRIBUTES',
        },
      },
    }];
  });
  assert.throws(() => decodeMeshoptBuffers(badStride), /invalid stride/);

  const unalignedAttrStride = patchGlbJson(minimalGlb(), (json) => {
    json.bufferViews = [{
      buffer: 0,
      byteLength: 6,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: 0,
          byteLength: 4,
          byteStride: 6,
          count: 1,
          mode: 'ATTRIBUTES',
        },
      },
    }];
  });
  assert.throws(() => decodeMeshoptBuffers(unalignedAttrStride), /4-byte aligned/);

  const outOfBounds = patchGlbJson(minimalGlb(), (json) => {
    json.bufferViews = [{
      buffer: 0,
      byteLength: 4,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: 2,
          byteLength: 100,
          byteStride: 4,
          count: 1,
          mode: 'ATTRIBUTES',
        },
      },
    }];
  });
  assert.throws(() => decodeMeshoptBuffers(outOfBounds), /out of bounds/);
});

test('benchmarkMeshopt validates sample counts and distinguishes warm vs cold mode (R2-F20)', async () => {
  await assert.rejects(
    () => benchmarkMeshopt(minimalGlb(), { samples: 10, warmup: 30 }),
    /at least 30/,
  );
  await assert.rejects(
    () => benchmarkMeshopt(minimalGlb(), { samples: 60, warmup: 30 }),
    /no compressed bufferViews/,
  );
});
