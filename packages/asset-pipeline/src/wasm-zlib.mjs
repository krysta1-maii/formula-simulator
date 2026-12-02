import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const WASM_URL = new URL('./wasm-zlib/fs01-zlib.wasm', import.meta.url);
const WASM_BYTES = readFileSync(WASM_URL);
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);
const WASM_INSTANCE = new WebAssembly.Instance(WASM_MODULE);
const {
  memory,
  alloc,
  dealloc,
  last_len: lastLen,
  gzip9_compress: gzip9Compress,
  gunzip_decompress: gunzipDecompress,
} = WASM_INSTANCE.exports;

export const WASM_ZLIB_SHA256 = createHash('sha256').update(WASM_BYTES).digest('hex');
export const WASM_ZLIB_VERSION = `fs01-zlib-wasm@1.0.0+flate2@1.1.9+miniz_oxide@0.8.9`;

function toUint8Array(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return Buffer.from(data, 'utf8');
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new TypeError('wasm-zlib expects a Buffer, TypedArray, ArrayBuffer, or string');
}

function callWasm(fn, data, opName) {
  const input = toUint8Array(data);
  const inLen = input.byteLength;
  const inPtr = inLen > 0 ? alloc(inLen) : 1;
  if (inPtr === 0) throw new Error(`wasm-zlib ${opName}: failed to allocate ${inLen} bytes`);
  let outPtr = 0;
  let outLen = 0;
  try {
    if (inLen > 0) {
      new Uint8Array(memory.buffer, inPtr, inLen).set(input);
    }
    outPtr = fn(inPtr, inLen);
    outLen = lastLen();
  } finally {
    if (inLen > 0) dealloc(inPtr, inLen);
  }
  if (outPtr === 0) {
    throw new Error(`wasm-zlib ${opName}: codec failed on ${inLen}-byte input`);
  }
  try {
    return Buffer.from(new Uint8Array(memory.buffer, outPtr, outLen));
  } finally {
    if (outLen > 0) dealloc(outPtr, outLen);
  }
}

/**
 * Deterministic RFC 1952 gzip compression (level=9, mtime=0, OS=3) executed
 * inside a version-locked Rust/miniz_oxide WASM module, completely decoupled
 * from host Node.js C++ zlib versions.
 */
export function gzip9Wasm(data) {
  const out = callWasm(gzip9Compress, data, 'gzip9');
  if (out.byteLength < 18 || out[0] !== 0x1f || out[1] !== 0x8b || out.readUInt32LE(4) !== 0 || out[9] !== 3) {
    throw new Error('wasm-zlib gzip9 produced non-canonical RFC 1952 header');
  }
  return out;
}

/**
 * Deterministic RFC 1952 gunzip decompression via the same version-locked WASM module.
 */
export function gunzipWasm(data) {
  return callWasm(gunzipDecompress, data, 'gunzip');
}
