import type { ReplayCompression } from './backend';
import {
  decodeEpisodeBundle,
  encodeEpisodeBundle,
  type DecodedReplayContainerV2,
  type EpisodeBundleV2,
  type EpisodeMode,
  type ReplayHeaderV2,
  type SolvedEpisodeSnapshot,
  type TrackGeometrySnapshot,
} from './episode-bundle';
import {
  EPISODE_BUNDLE_ALIGNMENT_BYTES,
  EPISODE_BUNDLE_MAX_SAMPLES,
  EPISODE_BUNDLE_SAMPLE_HZ,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  FS01_REPLAY_HEADER_PREFIX_BYTES,
  alignUp8,
  assertEpisodeRecord,
  assertSafeNonNegInt,
  assertStepHz,
  assertTerminationKind,
  isDetachedBuffer,
} from './episode-bundle-constants';
import { ProtocolException } from './errors';
import { TELEMETRY_SAMPLE_LAYOUT } from './frame-layout';
import {
  FS01_REPLAY_MAGIC_BYTES,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  PROTOCOL_VERSION,
  detectReplayContainerFormat,
} from './messages';
import { hasOwnSafeKey } from './prototype-guard';
import { validatePhysicsInput, validateReplayHeader } from './validation';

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
  const expectedPayloadOffset = alignUp8(prefixAndHeader);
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
  const header = validateReplayHeader(parsed);
  assertReplayDuration(header.sampleCount, header.totalDurationS);
  return header;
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

function assertReplayFinite(value: unknown, path: string, min?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', `Invalid ${path}: finite number required`, {
      details: { path },
    });
  }
  if (min !== undefined && value < min) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', `Invalid ${path}: value must be >= ${min}`, {
      details: { path },
    });
  }
  return value;
}

function assertReplayDuration(sampleCount: number, totalDurationS: number): void {
  if (
    !Number.isSafeInteger(sampleCount)
    || sampleCount < 1
    || sampleCount > EPISODE_BUNDLE_MAX_SAMPLES
  ) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `Invalid replay sampleCount: integer in [1, ${EPISODE_BUNDLE_MAX_SAMPLES}] required`,
    );
  }
  if (typeof totalDurationS !== 'number' || !Number.isFinite(totalDurationS) || totalDurationS < 0) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      'Invalid replay totalDurationS: non-negative finite number required',
    );
  }
  const expectedDurationS = (sampleCount - 1) / EPISODE_BUNDLE_SAMPLE_HZ;
  if (!(Math.abs(totalDurationS - expectedDurationS) <= 1e-9)) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `Replay totalDurationS (${totalDurationS}) does not match sampleCount (${sampleCount}) at ${EPISODE_BUNDLE_SAMPLE_HZ} Hz`,
    );
  }
}

export function encodeReplayContainer(
  header: ReplayHeaderV2,
  bundleBuffer: ArrayBuffer,
): ArrayBuffer {
  if (isDetachedBuffer(bundleBuffer)) {
    throw new ProtocolException('E_BUFFER_DETACHED', 'Replay bundleBuffer is detached');
  }
  const bundle = decodeEpisodeBundle(bundleBuffer);
  if (bundle.tracks.length !== 1) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container requires exactly 1 track');
  }
  const track = bundle.tracks[0]!;
  if (
    header.formatMajor !== FS01_REPLAY_FORMAT_MAJOR
    || header.formatMinor !== FS01_REPLAY_FORMAT_MINOR
  ) {
    throw new ProtocolException('E_PROTOCOL_VERSION', 'Unsupported ReplayHeaderV2 format version');
  }
  if (header.contract !== FS01_REPLAY_CONTRACT_ID) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Invalid ReplayHeaderV2 format metadata');
  }
  if (
    header.stepHz !== bundle.stepHz
    || header.sampleHz !== bundle.sampleHz
    || header.sampleCount !== track.sampleCount
    || header.terminationKind !== track.terminationKind
    || header.activeExcitationDurationS !== track.activeExcitationDurationS
    || header.totalDurationS !== track.totalDurationS
    || header.settlingTimeS !== track.settlingTimeS
  ) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      'ReplayHeaderV2 metadata does not match embedded FS02 bundle',
    );
  }
  assertReplayDuration(header.sampleCount, header.totalDurationS);

  const headerBytes = TEXT_ENCODER.encode(JSON.stringify(header));
  const prefixAndHeader = FS01_REPLAY_HEADER_PREFIX_BYTES + headerBytes.byteLength;
  const payloadByteOffset = alignUp8(prefixAndHeader);
  const totalBytes = payloadByteOffset + bundleBuffer.byteLength;
  const out = new ArrayBuffer(totalBytes);
  const outBytes = new Uint8Array(out);
  outBytes.set(FS01_REPLAY_MAGIC_BYTES, 0);
  const dv = new DataView(out, 0, FS01_REPLAY_HEADER_PREFIX_BYTES);
  dv.setUint32(8, headerBytes.byteLength, true);
  dv.setUint32(12, payloadByteOffset, true);
  outBytes.set(headerBytes, FS01_REPLAY_HEADER_PREFIX_BYTES);
  outBytes.set(new Uint8Array(bundleBuffer), payloadByteOffset);
  return out;
}

export function packSolvedTrackToReplayContainer(
  snapshot: SolvedEpisodeSnapshot,
  trackId?: string,
  compression: ReplayCompression = 'none',
): Uint8Array {
  if (compression !== 'none') {
    throw new ProtocolException(
      'E_UNSUPPORTED',
      'packSolvedTrackToReplayContainer emits uncompressed FS01RPL6 bytes; compress with compressDeterministicGzip for gzip',
    );
  }
  if (
    typeof snapshot !== 'object'
    || snapshot === null
    || typeof snapshot.bundle !== 'object'
    || snapshot.bundle === null
    || !Array.isArray(snapshot.bundle.tracks)
    || snapshot.bundle.tracks.length === 0
  ) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      'SolvedEpisodeSnapshot does not contain any solved tracks',
    );
  }
  const requestedTrackId = typeof trackId === 'string' && trackId.length > 0 ? trackId : undefined;
  const track = requestedTrackId !== undefined
    ? snapshot.bundle.tracks.find((candidate) => candidate.id === requestedTrackId)
    : snapshot.bundle.tracks[0];
  if (!track) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `SolvedEpisodeSnapshot does not contain track "${requestedTrackId ?? ''}"`,
    );
  }
  if (track.sampleCount < 1) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `Track "${track.id}" has no exportable solved samples`,
    );
  }
  if (
    typeof snapshot.trackHeaders !== 'object'
    || snapshot.trackHeaders === null
    || !hasOwnSafeKey(snapshot.trackHeaders, track.id)
  ) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `SolvedEpisodeSnapshot is missing ReplayHeaderV2 metadata for track "${track.id}"`,
    );
  }
  const header = validateReplayHeader(
    snapshot.trackHeaders[track.id],
    `snapshot.trackHeaders.${track.id}`,
  );
  assertReplayDuration(header.sampleCount, header.totalDurationS);

  if (snapshot.stepHz !== snapshot.bundle.stepHz) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `SolvedEpisodeSnapshot stepHz (${snapshot.stepHz}) does not match bundle stepHz (${snapshot.bundle.stepHz})`,
    );
  }
  if (snapshot.bundle.seed !== undefined && snapshot.seed !== snapshot.bundle.seed) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `SolvedEpisodeSnapshot seed (${snapshot.seed}) does not match bundle seed (${snapshot.bundle.seed})`,
    );
  }
  if (
    header.stepHz !== snapshot.bundle.stepHz
    || header.sampleHz !== snapshot.bundle.sampleHz
    || header.seed !== snapshot.seed
    || (snapshot.bundle.seed !== undefined && header.seed !== snapshot.bundle.seed)
    || (track.inputHash !== undefined && header.inputHash !== track.inputHash)
    || (track.inputHash === undefined && snapshot.bundle.tracks.length === 1 && header.inputHash !== snapshot.inputHash)
    || header.sampleCount !== track.sampleCount
    || header.terminationKind !== track.terminationKind
    || header.activeExcitationDurationS !== track.activeExcitationDurationS
    || header.totalDurationS !== track.totalDurationS
    || header.settlingTimeS !== track.settlingTimeS
  ) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `SolvedEpisodeSnapshot ReplayHeaderV2 metadata for track "${track.id}" does not match bundle/track`,
    );
  }

  const bundleMode: EpisodeMode =
    track.terminationKind === 'steady_point' && track.sampleCount === 1
      ? 'steady_trim'
      : 'dynamic';
  const geometrySnapshot: TrackGeometrySnapshot = track.geometrySnapshot.inputSnapshot
    ? track.geometrySnapshot
    : { ...track.geometrySnapshot, inputSnapshot: header.input };
  const label = track.label.trim().length > 0 ? track.label : track.id;

  let singleTrackBundleBuffer: ArrayBuffer;
  try {
    singleTrackBundleBuffer = encodeEpisodeBundle({
      episodeEpoch: 0,
      mode: bundleMode,
      sourceKind: 'live-experiment',
      stepHz: header.stepHz,
      sampleHz: header.sampleHz,
      appVersion: header.appVersion,
      protocolVersion: PROTOCOL_VERSION,
      seed: header.seed,
      tracks: [
        {
          id: track.id,
          label,
          sampleCount: track.sampleCount,
          terminationKind: track.terminationKind,
          settlingTimeS: track.settlingTimeS,
          activeExcitationDurationS: track.activeExcitationDurationS,
          totalDurationS: track.totalDurationS,
          truncatedDistanceM: track.truncatedDistanceM,
          divergedAtSample: track.divergedAtSample,
          failureReason: track.failureReason,
          geometrySnapshot,
          staticFeatures: track.staticFeatures,
          summary: track.summary,
          inputHash: track.inputHash ?? header.inputHash,
          initialTrim: track.initialTrim !== undefined ? track.initialTrim : header.initialTrim,
          departureReason: track.departureReason ?? null,
          framesF64: track.framesF64,
          telemetryF64: track.telemetryF64,
        },
      ],
    });
  } catch (error) {
    if (error instanceof ProtocolException) {
      if (
        error.code === 'E_BUFFER_DETACHED'
        || error.code === 'E_PROTOCOL_VERSION'
        || error.code === 'E_REPLAY_INCOMPATIBLE'
      ) {
        throw error;
      }
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', error.message, {
        details: error.details,
        cause: error,
      });
    }
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }

  const containerBytes = new Uint8Array(encodeReplayContainer(header, singleTrackBundleBuffer));
  assertReplayWithinUncompressedLimit(containerBytes);
  return containerBytes;
}

export function decodeReplayContainer(input: ArrayBuffer | Uint8Array): DecodedReplayContainerV2 {
  let buffer: ArrayBufferLike;
  let baseOffset: number;
  let byteLength: number;

  if (input instanceof ArrayBuffer) {
    if (isDetachedBuffer(input)) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'Replay container ArrayBuffer is detached');
    }
    buffer = input;
    baseOffset = 0;
    byteLength = input.byteLength;
  } else if (input instanceof Uint8Array) {
    if (isDetachedBuffer(input.buffer)) {
      throw new ProtocolException('E_BUFFER_DETACHED', 'Replay container Uint8Array backing buffer is detached');
    }
    if (input.byteOffset % EPISODE_BUNDLE_ALIGNMENT_BYTES !== 0) {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        'Replay container Uint8Array byteOffset must be 8-byte aligned',
      );
    }
    buffer = input.buffer;
    baseOffset = input.byteOffset;
    byteLength = input.byteLength;
  } else {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container must be ArrayBuffer or Uint8Array');
  }

  if (byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `Replay container exceeds maximum limit (${byteLength} B > ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} B)`,
    );
  }

  if (byteLength < FS01_REPLAY_HEADER_PREFIX_BYTES) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container truncated');
  }

  const allBytes = new Uint8Array(buffer, baseOffset, byteLength);
  for (let i = 0; i < FS01_REPLAY_MAGIC_BYTES.length; i += 1) {
    if (allBytes[i] !== FS01_REPLAY_MAGIC_BYTES[i]) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Invalid replay magic; expected FS01RPL6');
    }
  }

  const dv = new DataView(buffer, baseOffset, FS01_REPLAY_HEADER_PREFIX_BYTES);
  const headerJsonByteLength = dv.getUint32(8, true);
  const payloadByteOffset = dv.getUint32(12, true);
  if (headerJsonByteLength === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay headerJsonByteLength must be > 0');
  }
  const prefixAndHeader = FS01_REPLAY_HEADER_PREFIX_BYTES + headerJsonByteLength;
  const expectedPayloadOffset = alignUp8(prefixAndHeader);
  if (
    prefixAndHeader > byteLength
    || payloadByteOffset !== expectedPayloadOffset
    || payloadByteOffset >= byteLength
  ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Invalid replay payloadByteOffset');
  }

  for (let p = prefixAndHeader; p < payloadByteOffset; p += 1) {
    if (allBytes[p] !== 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header padding bytes must be 0x00');
    }
  }

  let headerRaw: unknown;
  try {
    const headerJson = TEXT_DECODER.decode(
      allBytes.subarray(FS01_REPLAY_HEADER_PREFIX_BYTES, prefixAndHeader),
    );
    headerRaw = JSON.parse(headerJson);
  } catch (error) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header UTF-8/JSON decode failed', {
      cause: error,
    });
  }

  const rec = assertEpisodeRecord(headerRaw, 'replayHeader', 'E_REPLAY_INCOMPATIBLE');
  if (rec.formatMajor !== FS01_REPLAY_FORMAT_MAJOR || rec.formatMinor !== FS01_REPLAY_FORMAT_MINOR) {
    throw new ProtocolException('E_PROTOCOL_VERSION', 'Unsupported replay format version');
  }
  if (rec.contract !== FS01_REPLAY_CONTRACT_ID) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Incompatible replay contract identifier');
  }
  if (typeof rec.appVersion !== 'string' || rec.appVersion.length === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header appVersion required');
  }
  if (typeof rec.createdAt !== 'string' || rec.createdAt.length === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header createdAt required');
  }
  const stepHz = assertStepHz(rec.stepHz, 'replayHeader.stepHz', 'E_REPLAY_INCOMPATIBLE');
  if (rec.sampleHz !== EPISODE_BUNDLE_SAMPLE_HZ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header sampleHz must be 100');
  }
  assertSafeNonNegInt(rec.seed, 'replayHeader.seed', undefined, 'E_REPLAY_INCOMPATIBLE');
  const normalizedInput = validatePhysicsInput(rec.input, 'replayHeader.input', 'E_REPLAY_INCOMPATIBLE');
  if (typeof rec.inputHash !== 'string' || !/^[0-9a-f]{64}$/.test(rec.inputHash)) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header inputHash must be SHA-256 hex');
  }
  const terminationKind = assertTerminationKind(
    rec.terminationKind,
    'replayHeader.terminationKind',
    'E_REPLAY_INCOMPATIBLE',
  );
  const activeExcitationDurationS = assertReplayFinite(
    rec.activeExcitationDurationS,
    'replayHeader.activeExcitationDurationS',
    0,
  );
  const totalDurationS = assertReplayFinite(rec.totalDurationS, 'replayHeader.totalDurationS', 0);
  const settlingTimeS = rec.settlingTimeS === null
    ? null
    : assertReplayFinite(rec.settlingTimeS, 'replayHeader.settlingTimeS', 0);
  const sampleCount = assertSafeNonNegInt(
    rec.sampleCount,
    'replayHeader.sampleCount',
    EPISODE_BUNDLE_MAX_SAMPLES,
    'E_REPLAY_INCOMPATIBLE',
  );
  assertReplayDuration(sampleCount, totalDurationS);
  if (rec.thermalModel !== 'brake-disc-v1') {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Unsupported replay thermalModel');
  }
  for (const nullableRecField of ['initialTrim', 'staticFeatures', 'summary'] as const) {
    if (!Object.prototype.hasOwnProperty.call(rec, nullableRecField)) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', `Replay header missing ${nullableRecField}`);
    }
    const fieldVal = rec[nullableRecField];
    if (fieldVal !== null) {
      assertEpisodeRecord(fieldVal, `replayHeader.${nullableRecField}`, 'E_REPLAY_INCOMPATIBLE');
    }
  }

  const bundleSlice = new Uint8Array(buffer, baseOffset + payloadByteOffset, byteLength - payloadByteOffset);
  let bundle: EpisodeBundleV2;
  try {
    bundle = decodeEpisodeBundle(bundleSlice);
  } catch (error) {
    if (error instanceof ProtocolException) {
      if (
        error.code === 'E_PROTOCOL_VERSION'
        || error.code === 'E_BUFFER_DETACHED'
        || error.code === 'E_REPLAY_INCOMPATIBLE'
      ) {
        throw error;
      }
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', error.message, {
        details: error.details,
        cause: error,
      });
    }
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }
  if (bundle.tracks.length !== 1) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay container must embed a single-track FS02 bundle');
  }
  const track = bundle.tracks[0]!;
  if (
    bundle.stepHz !== stepHz
    || track.sampleCount !== sampleCount
    || track.terminationKind !== terminationKind
    || track.activeExcitationDurationS !== activeExcitationDurationS
    || track.totalDurationS !== totalDurationS
    || track.settlingTimeS !== settlingTimeS
  ) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay header and embedded FS02 track disagree');
  }

  const header = (
    normalizedInput !== rec.input
      ? { ...rec, input: normalizedInput }
      : rec
  ) as unknown as ReplayHeaderV2;

  return {
    header,
    bundle,
  };
}
