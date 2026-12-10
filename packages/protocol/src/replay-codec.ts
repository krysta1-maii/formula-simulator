import type { ReplayHeaderV2 } from './episode-bundle';
import {
  EPISODE_BUNDLE_ALIGNMENT_BYTES,
  FS01_REPLAY_HEADER_PREFIX_BYTES,
} from './episode-bundle-constants';
import { ProtocolException } from './errors';
import { TELEMETRY_SAMPLE_LAYOUT } from './frame-layout';
import {
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  detectReplayContainerFormat,
} from './messages';
import { validateReplayHeader } from './validation';

const CORNER_SUFFIXES = ['FL', 'FR', 'RL', 'RR'] as const;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

export function assertReplayWithinUncompressedLimit(
  rawBytes: Uint8Array,
  maxBytes: number = FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
): void {
  if (rawBytes.byteLength > maxBytes) {
    const actualMiB = (rawBytes.byteLength / (1024 * 1024)).toFixed(1);
    const limitMiB = Math.round(maxBytes / (1024 * 1024));
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `导出的未压缩回放体积 ${actualMiB} MiB 超过 ${limitMiB} MiB 导入上限，请缩短实验时长或减少激励事件数后重试`,
    );
  }
}

export function readReplayHeaderMeta(rawBytes: Uint8Array): ReplayHeaderV2 {
  assertReplayWithinUncompressedLimit(rawBytes);
  if (detectReplayContainerFormat(rawBytes) !== 'raw') {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      'Expected raw FS01RPL6 container header',
    );
  }
  if (rawBytes.byteLength < FS01_REPLAY_HEADER_PREFIX_BYTES) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Truncated FS01RPL6 container prefix');
  }
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, FS01_REPLAY_HEADER_PREFIX_BYTES);
  const headerJsonByteLength = view.getUint32(8, true);
  const payloadByteOffset = view.getUint32(12, true);
  if (headerJsonByteLength === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'FS01RPL6 header JSON length must be > 0');
  }
  const prefixAndHeader = FS01_REPLAY_HEADER_PREFIX_BYTES + headerJsonByteLength;
  const expectedPayloadOffset = Math.ceil(prefixAndHeader / EPISODE_BUNDLE_ALIGNMENT_BYTES) * EPISODE_BUNDLE_ALIGNMENT_BYTES;
  if (
    prefixAndHeader > rawBytes.byteLength
    || payloadByteOffset !== expectedPayloadOffset
    || payloadByteOffset >= rawBytes.byteLength
  ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Invalid FS01RPL6 payload offset');
  }
  for (let p = prefixAndHeader; p < payloadByteOffset; p += 1) {
    if (rawBytes[p] !== 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'FS01RPL6 header padding bytes must be 0x00');
    }
  }
  let parsed: unknown;
  try {
    const json = TEXT_DECODER.decode(
      rawBytes.subarray(FS01_REPLAY_HEADER_PREFIX_BYTES, prefixAndHeader),
    );
    parsed = JSON.parse(json);
  } catch (error) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'FS01RPL6 header JSON decode failed', {
      cause: error,
    });
  }
  return validateReplayHeader(parsed);
}

const CSV_HEADER_LINE = TELEMETRY_SAMPLE_LAYOUT.entries.flatMap((entry) => {
  if (entry.length === 1) return [entry.name];
  if (entry.length === 4) return CORNER_SUFFIXES.map((corner) => `${entry.name}_${corner}`);
  return Array.from({ length: entry.length }, (_, index) => `${entry.name}_${index}`);
}).join(',');

function concatUint8Arrays(chunks: readonly Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer
    && bytes.byteOffset === 0
    && bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function compressDeterministicGzip(raw: Uint8Array): Promise<ArrayBuffer> {
  if (typeof CompressionStream === 'undefined') {
    throw new ProtocolException('E_UNSUPPORTED', 'CompressionStream("gzip") is unavailable in this runtime');
  }
  const compressor = new CompressionStream('gzip');
  const writer = compressor.writable.getWriter();
  const reader = compressor.readable.getReader();

  const writePromise = (async () => {
    try {
      await writer.write(raw as Uint8Array<ArrayBuffer>);
      await writer.close();
    } catch (error) {
      await writer.abort(error).catch(() => undefined);
      throw error;
    }
  })();

  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        chunks.push(value);
        totalLength += value.byteLength;
      }
    }
    await writePromise;
  } catch (error) {
    throw new ProtocolException('E_IO', 'Failed to gzip-compress replay payload', { cause: error });
  }

  const out = concatUint8Arrays(chunks, totalLength);
  if (out.byteLength < 18 || out[0] !== 0x1f || out[1] !== 0x8b || out[2] !== 0x08) {
    throw new ProtocolException('E_INTERNAL', 'CompressionStream("gzip") produced an invalid RFC 1952 header');
  }
  if (out[3] === 0) {
    out[4] = 0;
    out[5] = 0;
    out[6] = 0;
    out[7] = 0;
    out[9] = 3;
  }
  return toOwnedArrayBuffer(out);
}

export async function decompressGzipBounded(
  compressed: Uint8Array,
  maxBytes: number = FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new ProtocolException('E_UNSUPPORTED', 'DecompressionStream("gzip") is unavailable in this runtime');
  }
  const decompressor = new DecompressionStream('gzip');
  const writer = decompressor.writable.getWriter();
  const reader = decompressor.readable.getReader();

  const writePromise = (async () => {
    try {
      await writer.write(compressed as Uint8Array<ArrayBuffer>);
      await writer.close();
    } catch {
    }
  })();

  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        totalLength += value.byteLength;
        if (totalLength > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new ProtocolException(
            'E_REPLAY_INCOMPATIBLE',
            `Decompressed replay payload exceeds maximum limit of ${maxBytes} bytes`,
          );
        }
        chunks.push(value);
      }
    }
    await writePromise;
  } catch (error) {
    if (error instanceof ProtocolException) throw error;
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Failed to decompress gzip replay payload', {
      cause: error,
    });
  }

  return concatUint8Arrays(chunks, totalLength);
}

export async function decodeReplayContainerBytes(
  buffer: ArrayBuffer | Uint8Array,
): Promise<Uint8Array> {
  let bytes: Uint8Array;
  if (buffer instanceof Uint8Array) {
    const backing = buffer.buffer as ArrayBuffer & { detached?: boolean };
    if (backing.detached || buffer.byteLength === 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay buffer is empty or detached');
    }
    bytes = buffer;
  } else if (buffer instanceof ArrayBuffer) {
    const candidate = buffer as ArrayBuffer & { detached?: boolean };
    if (candidate.detached || buffer.byteLength === 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay buffer is empty or detached');
    }
    bytes = new Uint8Array(buffer);
  } else {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay buffer is empty or detached');
  }
  const format = detectReplayContainerFormat(bytes);
  if (format === 'raw') {
    if (bytes.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        `Raw replay payload exceeds maximum limit of ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} bytes`,
      );
    }
    return bytes;
  }
  if (format === 'gzip') {
    const decompressed = await decompressGzipBounded(bytes, FS01_REPLAY_MAX_UNCOMPRESSED_BYTES);
    if (detectReplayContainerFormat(decompressed) !== 'raw') {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        'Gzip-decompressed replay payload does not start with FS01RPL6 magic',
      );
    }
    return decompressed;
  }
  throw new ProtocolException(
    'E_REPLAY_INCOMPATIBLE',
    'Unrecognized replay container magic (expected FS01RPL6 or RFC 1952 gzip)',
  );
}

export function formatTelemetrySeriesCsv(words: Float64Array, sampleCount: number): ArrayBuffer {
  const stride = TELEMETRY_SAMPLE_LAYOUT.wordCount;
  if (words.length < sampleCount * stride) {
    throw new ProtocolException('E_INTERNAL', 'Insufficient telemetry words for CSV export');
  }
  const lines = new Array<string>(sampleCount + 1);
  lines[0] = CSV_HEADER_LINE;
  const cols = new Array<string>(stride);
  for (let row = 0; row < sampleCount; row += 1) {
    const base = row * stride;
    for (let col = 0; col < stride; col += 1) {
      const value = words[base + col]!;
      cols[col] = Number.isFinite(value) ? String(value) : '';
    }
    lines[row + 1] = cols.join(',');
  }
  const encoded = TEXT_ENCODER.encode(`${lines.join('\n')}\n`);
  return toOwnedArrayBuffer(encoded);
}
