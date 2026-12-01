import { performance } from 'node:perf_hooks';
import { MeshoptDecoder } from 'meshoptimizer';

export function parseGlb(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.byteLength < 20) throw new Error('GLB: truncated header');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) throw new Error('GLB: bad magic');
  if (view.getUint32(4, true) !== 2) throw new Error('GLB: only version 2 is supported');
  if (view.getUint32(8, true) !== data.byteLength) throw new Error('GLB: length mismatch');
  let offset = 12;
  let json = null;
  let binary = null;
  while (offset < data.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (start + length > data.byteLength || length % 4 !== 0) throw new Error('GLB: invalid chunk');
    const chunk = data.subarray(start, start + length);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
    else if (type === 0x004e4942) binary = chunk;
    offset = start + length;
  }
  if (!json || !binary) throw new Error('GLB: missing JSON or BIN chunk');
  return { json, binary };
}

let processDecoderInitialized = false;

export function decodeMeshoptBuffers(bytes) {
  const { json, binary } = parseGlb(bytes);
  let decodedBytes = 0;
  let compressedBytes = 0;
  let views = 0;
  for (const bufferView of json.bufferViews ?? []) {
    const extension = bufferView.extensions?.EXT_meshopt_compression;
    if (!extension) continue;
    if (!Number.isInteger(extension.count) || extension.count <= 0) {
      throw new Error('Meshopt: invalid count');
    }
    if (!Number.isInteger(extension.byteStride) || extension.byteStride <= 0) {
      throw new Error('Meshopt: invalid stride');
    }
    if (extension.mode === 'ATTRIBUTES' && extension.byteStride % 4 !== 0) {
      throw new Error('Meshopt: attribute stride must be 4-byte aligned');
    }
    const offset = extension.byteOffset ?? 0;
    const byteLength = extension.byteLength;
    if (
      !Number.isInteger(offset) || offset < 0 ||
      !Number.isInteger(byteLength) || byteLength < 0 ||
      offset + byteLength > binary.byteLength
    ) {
      throw new Error('Meshopt: buffer slice out of bounds');
    }
    const targetByteLength = extension.count * extension.byteStride;
    if (!Number.isSafeInteger(targetByteLength) || targetByteLength <= 0 || targetByteLength > 128 * 1024 * 1024) {
      throw new Error('Meshopt: invalid target buffer size');
    }
    const source = binary.subarray(offset, offset + byteLength);
    const target = new Uint8Array(targetByteLength);
    MeshoptDecoder.decodeGltfBuffer(
      target,
      extension.count,
      extension.byteStride,
      source,
      extension.mode,
      extension.filter,
    );
    decodedBytes += target.byteLength;
    compressedBytes += source.byteLength;
    views += 1;
  }
  if (views === 0) throw new Error('Meshopt: no compressed bufferViews');
  return { decodedBytes, compressedBytes, views };
}

function percentile(sorted, p) {
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}

export async function benchmarkMeshopt(bytes, { samples = 60, warmup = 30, coldProcess = false } = {}) {
  if (!Number.isInteger(samples) || samples < 30 || !Number.isInteger(warmup) || warmup < 30) {
    throw new Error('Meshopt benchmark requires at least 30 warmup and measured rounds');
  }
  const coldMeasurementValid = Boolean(coldProcess && !processDecoderInitialized);
  const coldStart = performance.now();
  await MeshoptDecoder.ready;
  const coldReadyMs = performance.now() - coldStart;
  processDecoderInitialized = true;
  if (!MeshoptDecoder.supported) throw new Error('MeshoptDecoder is unsupported');
  const firstStart = performance.now();
  const decoded = decodeMeshoptBuffers(bytes);
  const firstDecodeMs = performance.now() - firstStart;
  for (let i = 0; i < warmup; i += 1) decodeMeshoptBuffers(bytes);
  const timings = [];
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now();
    decodeMeshoptBuffers(bytes);
    timings.push(performance.now() - start);
  }
  const sorted = [...timings].sort((a, b) => a - b);
  const median = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  const max = sorted[sorted.length - 1];
  return {
    ...decoded,
    measurementMode: coldMeasurementValid ? 'cold-standalone-process' : 'warm-embedded',
    coldMeasurementValid,
    coldReadyMs,
    firstDecodeMs,
    samples,
    warmup,
    median,
    p95,
    max,
    warmMedianMs: median,
    warmP95Ms: p95,
    warmMaxMs: max,
  };
}
