import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { gunzipSync, gzipSync } from 'node:zlib';
import test from 'node:test';
import { gzip9, sha256, PACKAGE_ROOT } from '../src/common.mjs';
import { WASM_ZLIB_SHA256, WASM_ZLIB_VERSION, gunzipWasm, gzip9Wasm } from '../src/wasm-zlib.mjs';

test('deterministic WASM zlib emits canonical RFC 1952 gzip (level 9, mtime=0, OS=3)', async () => {
  assert.match(WASM_ZLIB_SHA256, /^[0-9a-f]{64}$/);
  assert.ok(WASM_ZLIB_VERSION.includes('flate2@1.1.9'));

  const payload = Buffer.alloc(16384);
  for (let i = 0; i < payload.length; i += 1) {
    payload[i] = (i * 31 + (i >> 3)) & 0xff;
  }

  const gzA = gzip9(payload);
  const gzB = gzip9Wasm(payload);
  assert.ok(Buffer.isBuffer(gzA));
  assert.equal(gzA.equals(gzB), true);
  assert.equal(gzA[0], 0x1f);
  assert.equal(gzA[1], 0x8b);
  assert.equal(gzA[2], 0x08);
  assert.equal(gzA.readUInt32LE(4), 0, 'mtime must be 0');
  assert.equal(gzA[9], 3, 'OS byte must be Unix (3)');

  // Triple roundtrip: WASM gunzip, Node C++ gunzipSync, Web DecompressionStream
  assert.equal(gunzipWasm(gzA).equals(payload), true);
  assert.equal(gunzipSync(gzA).equals(payload), true);
  const stream = new Blob([gzA]).stream().pipeThrough(new DecompressionStream('gzip'));
  const webDecoded = Buffer.from(await new Response(stream).arrayBuffer());
  assert.equal(webDecoded.equals(payload), true);
});

test('WASM zlib handles empty payloads, rejects corrupt streams, and is deterministic across processes', () => {
  const emptyGz = gzip9(Buffer.alloc(0));
  assert.equal(emptyGz[0], 0x1f);
  assert.equal(emptyGz[1], 0x8b);
  assert.equal(emptyGz.readUInt32LE(4), 0);
  assert.equal(emptyGz[9], 3);
  assert.equal(gunzipWasm(emptyGz).byteLength, 0);
  assert.equal(gunzipSync(emptyGz).byteLength, 0);

  assert.throws(() => gunzipWasm(Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad])), /codec failed/);
  assert.throws(() => gunzipWasm(Buffer.alloc(0)), /codec failed/);

  const sample = Buffer.from('fs01-deterministic-wasm-zlib-cross-process-check'.repeat(64), 'utf8');
  const expectedSha = sha256(gzip9(sample));
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { gzip9, sha256 } from './src/common.mjs'; const s = Buffer.from('fs01-deterministic-wasm-zlib-cross-process-check'.repeat(64), 'utf8'); process.stdout.write(sha256(gzip9(s)));",
    ],
    { cwd: PACKAGE_ROOT, encoding: 'utf8' },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, expectedSha);
});

test('WASM gunzip enforces 64 MiB decompression limit instead of OOMing (P3-4)', () => {
  const oversized = Buffer.alloc(64 * 1024 * 1024 + 1);
  const bomb = gzipSync(oversized, { level: 1 });
  assert.throws(() => gunzipWasm(bomb), /codec failed/);
});
