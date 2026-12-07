import {
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES, ProtocolException, TELEMETRY_SAMPLE_LAYOUT,
  detectReplayContainerFormat,
} from '@fs01/protocol';

const CORNER_SUFFIXES = ['FL', 'FR', 'RL', 'RR'] as const;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true });

export interface ReplayHeaderMeta {
  readonly formatMajor: number;
  readonly formatMinor: number;
  readonly physicsConfigHash: string;
  readonly experimentConfigHash: string;
  readonly sampleCount: number;
}

/**
 * Enforces the 64 MiB uncompressed FS01RPL5 safety budget before returning or writing
 * an exported replay so no exported artifact can exceed the reader's import ceiling.
 */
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

/**
 * Scans the deterministic CBOR top-level header of raw `FS01RPL5` bytes in O(header)
 * time (without decoding per-frame snapshots) to extract format version, config hashes,
 * and exact sample count.
 */
export function readReplayHeaderMeta(rawBytes: Uint8Array): ReplayHeaderMeta {
  if (detectReplayContainerFormat(rawBytes) !== 'raw') {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      'Expected raw FS01RPL5 container header',
    );
  }
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  let pos = 8;

  const ensure = (n: number): void => {
    if (pos + n > rawBytes.byteLength) {
      throw new ProtocolException('E_SNAPSHOT_INVALID', 'Truncated FS01RPL5 CBOR header');
    }
  };

  const readArg = (expectedMajor?: number): { major: number; arg: number } => {
    ensure(1);
    const ib = rawBytes[pos++]!;
    const major = ib >> 5;
    const ai = ib & 0x1f;
    if (expectedMajor !== undefined && major !== expectedMajor) {
      throw new ProtocolException('E_SNAPSHOT_INVALID', 'Unexpected CBOR major type in FS01RPL5 header');
    }
    if (ai <= 23) return { major, arg: ai };
    if (ai === 24) {
      ensure(1);
      return { major, arg: rawBytes[pos++]! };
    }
    if (ai === 25) {
      ensure(2);
      const val = view.getUint16(pos, false);
      pos += 2;
      return { major, arg: val };
    }
    if (ai === 26) {
      ensure(4);
      const val = view.getUint32(pos, false);
      pos += 4;
      return { major, arg: val };
    }
    if (ai === 27) {
      ensure(8);
      const hi = view.getUint32(pos, false);
      const lo = view.getUint32(pos + 4, false);
      pos += 8;
      return { major, arg: hi * 0x1_0000_0000 + lo };
    }
    throw new ProtocolException('E_SNAPSHOT_INVALID', 'Unsupported CBOR additional info in FS01RPL5 header');
  };

  const readText = (): string => {
    const { arg: len } = readArg(3);
    ensure(len);
    const s = TEXT_DECODER.decode(rawBytes.subarray(pos, pos + len));
    pos += len;
    return s;
  };

  const readF64 = (): number => {
    ensure(9);
    if (rawBytes[pos++] !== 0xfb) {
      throw new ProtocolException('E_SNAPSHOT_INVALID', 'Expected CBOR float64 in FS01RPL5 header');
    }
    const val = view.getFloat64(pos, false);
    pos += 8;
    return val;
  };

  const skipValue = (depth = 0): void => {
    if (depth > 32) {
      throw new ProtocolException('E_SNAPSHOT_INVALID', 'Excessive CBOR nesting in FS01RPL5 header');
    }
    ensure(1);
    const ib = rawBytes[pos]!;
    const major = ib >> 5;
    if (major === 7) {
      if (ib === 0xf4 || ib === 0xf5 || ib === 0xf6) {
        pos += 1;
        return;
      }
      if (ib === 0xfb) {
        ensure(9);
        pos += 9;
        return;
      }
      throw new ProtocolException('E_SNAPSHOT_INVALID', 'Unsupported CBOR simple value in FS01RPL5 header');
    }
    const { arg } = readArg();
    if (major === 0 || major === 1) return;
    if (major === 2 || major === 3) {
      ensure(arg);
      pos += arg;
      return;
    }
    if (major === 4) {
      for (let i = 0; i < arg; i += 1) skipValue(depth + 1);
      return;
    }
    if (major === 5) {
      for (let i = 0; i < arg * 2; i += 1) skipValue(depth + 1);
      return;
    }
    throw new ProtocolException('E_SNAPSHOT_INVALID', 'Unsupported CBOR tag in FS01RPL5 header');
  };

  const { arg: mapLen } = readArg(5);
  let formatMajor: number | null = null;
  let formatMinor: number | null = null;
  let physicsConfigHash: string | null = null;
  let experimentConfigHash: string | null = null;
  let sampleCount: number | null = null;

  for (let i = 0; i < mapLen; i += 1) {
    const key = readText();
    if (key === 'formatMajor') {
      formatMajor = readF64();
    } else if (key === 'formatMinor') {
      formatMinor = readF64();
    } else if (key === 'physicsConfigHash') {
      physicsConfigHash = readText();
    } else if (key === 'experimentConfigHash') {
      experimentConfigHash = readText();
    } else if (key === 'samples') {
      sampleCount = readArg(4).arg;
      break;
    } else {
      skipValue(0);
    }
  }

  if (
    formatMajor === null
    || formatMinor === null
    || physicsConfigHash === null
    || experimentConfigHash === null
    || sampleCount === null
  ) {
    throw new ProtocolException('E_SNAPSHOT_INVALID', 'Missing required FS01RPL5 header metadata');
  }
  return {
    formatMajor,
    formatMinor,
    physicsConfigHash,
    experimentConfigHash,
    sampleCount,
  };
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
  if (bytes.buffer instanceof ArrayBuffer
      && bytes.byteOffset === 0
      && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Compresses raw bytes with standard RFC 1952 gzip via Web CompressionStream
 * and normalizes header MTIME=0 and OS=3 (Unix) for deterministic output.
 */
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
  // Normalize RFC 1952 MTIME (bytes 4..7) to 0 and OS (byte 9) to Unix (3).
  // When FLG == 0 (no FHCRC), header bytes are outside the RFC 1952 payload CRC32.
  if (out[3] === 0) {
    out[4] = 0;
    out[5] = 0;
    out[6] = 0;
    out[7] = 0;
    out[9] = 3;
  }
  return toOwnedArrayBuffer(out);
}

/**
 * Decompresses RFC 1952 gzip bytes with a strict upper bound to prevent OOM bombs.
 */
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
      // Errors are surfaced through reader.read() or cancellation.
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

/**
 * Detects raw FS01RPL5 vs gzip-wrapped FS01RPL5 container and returns the raw
 * FS01RPL5 CBOR bytes, enforcing the 64 MiB uncompressed limit.
 */
export async function decodeReplayContainerBytes(buffer: ArrayBuffer): Promise<Uint8Array> {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay buffer is empty or detached');
  }
  const bytes = new Uint8Array(buffer);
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
        'Gzip-decompressed replay payload does not start with FS01RPL5 magic',
      );
    }
    return decompressed;
  }
  throw new ProtocolException(
    'E_REPLAY_INCOMPATIBLE',
    'Unrecognized replay container magic (expected FS01RPL5 or RFC 1952 gzip)',
  );
}

/**
 * Formats packed 84-f64 100 Hz telemetry samples into UTF-8 CSV bytes inside the Worker.
 */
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
