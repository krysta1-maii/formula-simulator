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

export function decodeMeshoptBuffers(bytes) {
  const { json, binary } = parseGlb(bytes);
  let decodedBytes = 0;
  let compressedBytes = 0;
  let views = 0;
  for (const bufferView of json.bufferViews ?? []) {
    const extension = bufferView.extensions?.EXT_meshopt_compression;
    if (!extension) continue;
    const offset = extension.byteOffset ?? 0;
    const source = binary.subarray(offset, offset + extension.byteLength);
    const target = new Uint8Array(extension.count * extension.byteStride);
    MeshoptDecoder.decodeGltfBuffer(
      target,
      extension.count,
      extension.byteStride,
      source,
      extension.mode,
      extension.filter,
    );
    if (!Number.isInteger(extension.byteStride) || extension.byteStride <= 0) {
      throw new Error('Meshopt: invalid stride');
    }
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

export async function benchmarkMeshopt(bytes, { samples = 30, warmup = 30 } = {}) {
  if (!Number.isInteger(samples) || samples < 30 || !Number.isInteger(warmup) || warmup < 30) {
    throw new Error('Meshopt benchmark requires at least 30 warmup and measured rounds');
  }
  const coldStart = performance.now();
  await MeshoptDecoder.ready;
  const coldReadyMs = performance.now() - coldStart;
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
  return {
    ...decoded,
    coldReadyMs,
    firstDecodeMs,
    samples,
    warmup,
    median: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    max: sorted[sorted.length - 1],
  };
}
