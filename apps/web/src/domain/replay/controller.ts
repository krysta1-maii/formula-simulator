import { createSignal, type Accessor } from 'solid-js';
import {
  EPISODE_BUNDLE_MAGIC_BYTES,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  FS01_REPLAY_HEADER_PREFIX_BYTES,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  TELEMETRY_SAMPLE_LAYOUT,
  detectReplayContainerFormat,
  encodeReplayContainer,
  type EpisodeBundleV2,
  type EpisodeSourceKind,
  type PhysicsInputV1,
  type ReplayCompression,
  type ReplayExportFormat,
  type ReplayExportResult,
  type ReplayHeaderV2,
  type StepHz,
} from '@fs01/protocol';
import { APP_VERSION } from '../persistence/defaults';
import type { EpisodeSolverHost } from '../ports/episode-solver';
import type { FileSink } from '../ports/file-sink';

export interface PinnedBaselineTrack {
  readonly label: string;
  readonly pinnedAtIso: string;
  readonly sampleCount: number;
  readonly durationSec: number;
  readonly sampleHz: number;
  readonly telemetryF64: Float64Array;
}

export interface ReplayImportResult {
  readonly fileName: string;
  readonly bundle: EpisodeBundleV2;
  readonly inputSnapshot: PhysicsInputV1 | null;
}

export interface ReplayIoHost {
  readonly getSolverHost: () => EpisodeSolverHost | null;
  readonly getPhysicsInput: () => PhysicsInputV1;
  readonly getActiveBundle: () => EpisodeBundleV2 | null;
  readonly getFocusTrackId: () => string | null;
  readonly getSourceKind?: () => EpisodeSourceKind;
  readonly getCommittedFocusInput?: () => PhysicsInputV1 | null;
  readonly getEpisodeEpoch?: () => number;
  readonly computeInputHash?: (input: PhysicsInputV1) => string;
  readonly getStepHz?: () => StepHz;
  readonly getSeed?: () => number;
  readonly onImportedBundle: (result: ReplayImportResult) => void;
  readonly onExitImported: () => void;
  readonly onCloneImportedToEditable: () => void;
  readonly showToast: (message: string, durationMs?: number) => void;
  readonly fileSink?: FileSink;
}

export interface ReplayIoController {
  readonly baselineA: Accessor<PinnedBaselineTrack | null>;
  readonly busyIo: Accessor<boolean>;
  pinBaselineA(label?: string): PinnedBaselineTrack | null;
  clearBaselineA(): void;
  exportReplayFile(
    format: ReplayExportFormat,
    compression?: ReplayCompression,
    download?: boolean,
  ): Promise<ReplayExportResult>;
  importReplayFile(
    input: ArrayBuffer | Uint8Array | File,
    fileName?: string,
  ): Promise<ReplayImportResult>;
  openNativeReplayFile(directPath?: string): Promise<ReplayImportResult | null>;
  returnToLive(): void;
  cloneToEditable(): void;
  dispose(): void;
}

const CORNER_SUFFIXES = ['FL', 'FR', 'RL', 'RR'] as const;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

const CSV_HEADER_LINE = TELEMETRY_SAMPLE_LAYOUT.entries.flatMap((entry) => {
  if (entry.length === 1) return [entry.name];
  if (entry.length === 4) return CORNER_SUFFIXES.map((corner) => `${entry.name}_${corner}`);
  return Array.from({ length: entry.length }, (_, index) => `${entry.name}_${index}`);
}).join(',');

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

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

function formatTelemetryCsvFromWords(words: Float64Array, sampleCount: number): ArrayBuffer {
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
  return toOwnedArrayBuffer(TEXT_ENCODER.encode(`${lines.join('\n')}\n`));
}

async function compressGzipDeterministic(raw: Uint8Array): Promise<ArrayBuffer> {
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
  if (out.byteLength >= 10 && out[0] === 0x1f && out[1] === 0x8b && out[2] === 0x08 && out[3] === 0) {
    out[4] = 0;
    out[5] = 0;
    out[6] = 0;
    out[7] = 0;
    out[9] = 3;
  }
  return toOwnedArrayBuffer(out);
}

async function decompressGzipLimited(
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

function tryReadRawReplayInputHash(rawBytes: Uint8Array): string | null {
  if (
    detectReplayContainerFormat(rawBytes) !== 'raw'
    || rawBytes.byteLength < FS01_REPLAY_HEADER_PREFIX_BYTES
  ) {
    return null;
  }
  try {
    const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, FS01_REPLAY_HEADER_PREFIX_BYTES);
    const headerLen = view.getUint32(8, true);
    const end = FS01_REPLAY_HEADER_PREFIX_BYTES + headerLen;
    if (headerLen === 0 || end > rawBytes.byteLength) return null;
    const parsed = JSON.parse(
      TEXT_DECODER.decode(rawBytes.subarray(FS01_REPLAY_HEADER_PREFIX_BYTES, end)),
    ) as { inputHash?: unknown };
    return typeof parsed.inputHash === 'string' && /^[0-9a-f]{64}$/.test(parsed.inputHash)
      ? parsed.inputHash
      : null;
  } catch {
    return null;
  }
}

function hasValidFs02Magic(bundle: Readonly<EpisodeBundleV2>): boolean {
  if (bundle.byteLength < 48 || bundle.buffer.byteLength < bundle.byteOffset + bundle.byteLength) {
    return false;
  }
  const bytes = new Uint8Array(bundle.buffer, bundle.byteOffset, 4);
  return (
    bytes[0] === EPISODE_BUNDLE_MAGIC_BYTES[0]
    && bytes[1] === EPISODE_BUNDLE_MAGIC_BYTES[1]
    && bytes[2] === EPISODE_BUNDLE_MAGIC_BYTES[2]
    && bytes[3] === EPISODE_BUNDLE_MAGIC_BYTES[3]
  );
}

async function normalizeReplayInputBytes(
  input: ArrayBuffer | Uint8Array | File,
  fallbackName?: string,
): Promise<{ readonly bytes: Uint8Array; readonly fileName: string }> {
  if (input instanceof ArrayBuffer) {
    return {
      bytes: new Uint8Array(input.slice(0)),
      fileName: fallbackName ?? 'imported.fs01replay',
    };
  }
  if (input instanceof Uint8Array) {
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    return {
      bytes: copy,
      fileName: fallbackName ?? 'imported.fs01replay',
    };
  }
  const buffer = await input.arrayBuffer();
  return {
    bytes: new Uint8Array(buffer),
    fileName: fallbackName ?? input.name ?? 'imported.fs01replay',
  };
}

interface ImportedContainerRecord {
  readonly bundleRef: EpisodeBundleV2;
  readonly bytes: Uint8Array;
  readonly format: 'raw' | 'gzip';
  readonly fileName: string;
  readonly inputHash: string | null;
}

export function createReplayIoController(host: ReplayIoHost): ReplayIoController {
  const [baselineA, setBaselineA] = createSignal<PinnedBaselineTrack | null>(null);
  const [busyIo, setBusyIo] = createSignal(false);
  let ioInFlight = false;
  let ioEpoch = 0;
  let importEpoch = 1;
  let disposed = false;
  let importedContainer: ImportedContainerRecord | null = null;

  const assertActiveOperation = (expectedIoEpoch: number, expectedHostEpoch?: number): void => {
    if (disposed) {
      throw new ProtocolException('E_DISPOSED', 'Replay I/O controller has been disposed');
    }
    if (expectedIoEpoch !== ioEpoch) {
      throw new ProtocolException('E_CANCELLED', 'Replay I/O operation was superseded');
    }
    if (expectedHostEpoch !== undefined && host.getEpisodeEpoch && host.getEpisodeEpoch() !== expectedHostEpoch) {
      throw new ProtocolException('E_CANCELLED', 'Replay I/O operation superseded by newer episode epoch');
    }
  };

  async function saveResultToDisk(
    result: ReplayExportResult,
    download: boolean,
  ): Promise<void> {
    if (!download) return;
    if (host.fileSink?.hasNativeDialog) {
      const format = result.format === 'csv' ? 'csv' : 'fs01replay';
      await host.fileSink.saveBinary(format, result.data, result.suggestedFileName);
      return;
    }
    if (typeof document !== 'undefined' && typeof URL !== 'undefined') {
      const blob = new Blob([result.data], { type: result.mimeType });
      const url = URL.createObjectURL(blob);
      try {
        const a = document.createElement('a');
        a.href = url;
        a.download = result.suggestedFileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    }
  }

  async function importReplayFileUnlocked(
    input: ArrayBuffer | Uint8Array | File,
    fileName: string | undefined,
    opIoEpoch: number,
  ): Promise<ReplayImportResult> {
    const solver = host.getSolverHost();
    if (!solver) {
      throw new ProtocolException('E_NOT_READY', 'Episode solver host is not ready');
    }
    const preHostEpoch = host.getEpisodeEpoch ? host.getEpisodeEpoch() : undefined;
    const normalized = await normalizeReplayInputBytes(input, fileName);
    assertActiveOperation(opIoEpoch, preHostEpoch);

    if (normalized.bytes.byteLength === 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay file is empty');
    }
    if (normalized.bytes.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        `Replay file exceeds ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} byte limit`,
      );
    }
    const format = detectReplayContainerFormat(normalized.bytes);
    if (format === 'unknown') {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        'Unsupported replay file format (expected FS01RPL6 raw or gzip)',
      );
    }

    const preservedBytes = normalized.bytes.slice();
    const rawHash = format === 'raw' ? tryReadRawReplayInputHash(preservedBytes) : null;

    importEpoch += 1;
    const myImportEpoch = importEpoch;
    const decoded = await solver.decodeReplay({
      episodeEpoch: myImportEpoch,
      data: normalized.bytes.buffer as ArrayBuffer,
      fileName: normalized.fileName,
    });
    assertActiveOperation(opIoEpoch, preHostEpoch);
    if (myImportEpoch !== importEpoch) {
      throw new ProtocolException('E_CANCELLED', 'Replay import was superseded');
    }

    const inputSnapshot = decoded.bundle.tracks[0]?.geometrySnapshot.inputSnapshot ?? null;
    importedContainer = {
      bundleRef: decoded.bundle,
      bytes: preservedBytes,
      format,
      fileName: normalized.fileName,
      inputHash: rawHash,
    };

    const result: ReplayImportResult = {
      fileName: normalized.fileName,
      bundle: decoded.bundle,
      inputSnapshot,
    };
    host.onImportedBundle(result);
    if (!disposed && opIoEpoch === ioEpoch) {
      host.showToast(`已加载回放文件 ${normalized.fileName}`, 2400);
    }
    return result;
  }

  return {
    baselineA,
    busyIo,

    pinBaselineA(label?: string): PinnedBaselineTrack | null {
      const bundle = host.getActiveBundle();
      if (!bundle || bundle.tracks.length === 0) return null;
      const focusId = host.getFocusTrackId();
      const track = bundle.tracks.find((t) => t.id === focusId) ?? bundle.tracks[0]!;
      if (track.sampleCount <= 0) return null;
      const copy = new Float64Array(track.telemetryF64);
      const pinned: PinnedBaselineTrack = {
        label: label?.trim() || track.label || '基准 A',
        pinnedAtIso: new Date().toISOString(),
        sampleCount: track.sampleCount,
        durationSec: track.totalDurationS,
        sampleHz: bundle.sampleHz,
        telemetryF64: copy,
      };
      setBaselineA(pinned);
      return pinned;
    },

    clearBaselineA(): void {
      setBaselineA(null);
    },

    async exportReplayFile(
      format: ReplayExportFormat,
      compression: ReplayCompression = format === 'fs01replay' ? 'gzip' : 'none',
      download = true,
    ): Promise<ReplayExportResult> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Replay I/O controller has been disposed');
      }
      if (ioInFlight || busyIo()) {
        throw new ProtocolException('E_BUSY', 'Another replay I/O operation is already in progress');
      }
      const activeBundle = host.getActiveBundle();
      const focusId = host.getFocusTrackId();
      const focusTrack = activeBundle
        ? (activeBundle.tracks.find((t) => t.id === focusId) ?? activeBundle.tracks[0] ?? null)
        : null;
      const isImported = host.getSourceKind
        ? host.getSourceKind() === 'imported-file'
        : activeBundle?.sourceKind === 'imported-file';

      const canExportCsvDirect =
        format === 'csv'
        && focusTrack !== null
        && focusTrack.sampleCount > 0
        && focusTrack.telemetryF64.length >= focusTrack.sampleCount * TELEMETRY_SAMPLE_LAYOUT.wordCount;

      const matchedImportedCache =
        isImported
        && importedContainer !== null
        && activeBundle !== null
        && importedContainer.bundleRef === activeBundle
          ? importedContainer
          : null;

      const canExportImportedFs02Direct =
        format === 'fs01replay'
        && isImported
        && matchedImportedCache === null
        && activeBundle !== null
        && activeBundle.tracks.length === 1
        && focusTrack !== null
        && hasValidFs02Magic(activeBundle)
        && (focusTrack.geometrySnapshot.inputSnapshot != null || host.getCommittedFocusInput?.() != null);

      const solver = host.getSolverHost();
      if (!canExportCsvDirect && matchedImportedCache === null && !canExportImportedFs02Direct && !solver?.exportReplay) {
        throw new ProtocolException('E_UNSUPPORTED', 'Active solver host does not support replay export');
      }

      ioInFlight = true;
      setBusyIo(true);
      const opIoEpoch = ++ioEpoch;
      const preHostEpoch = host.getEpisodeEpoch ? host.getEpisodeEpoch() : undefined;
      try {
        let result: ReplayExportResult;
        if (canExportCsvDirect && focusTrack) {
          const data = formatTelemetryCsvFromWords(focusTrack.telemetryF64, focusTrack.sampleCount);
          const committedInput =
            focusTrack.geometrySnapshot.inputSnapshot
            ?? host.getCommittedFocusInput?.()
            ?? null;
          let inputHash = matchedImportedCache?.inputHash ?? null;
          if (!inputHash && committedInput && host.computeInputHash) {
            try {
              const computed = host.computeInputHash(committedInput);
              inputHash = /^[0-9a-f]{64}$/.test(computed) ? computed : null;
            } catch {
              inputHash = null;
            }
          }
          result = {
            format: 'csv',
            compression: 'none',
            mimeType: 'text/csv;charset=utf-8',
            suggestedFileName: 'fs01-replay.csv',
            byteLength: data.byteLength,
            sampleCount: focusTrack.sampleCount,
            inputHash: inputHash ?? '0'.repeat(64),
            data,
          };
        } else if (format === 'fs01replay' && matchedImportedCache !== null && focusTrack !== null) {
          let outData: ArrayBuffer;
          let inputHash = matchedImportedCache.inputHash;
          if (compression === 'gzip') {
            if (matchedImportedCache.format === 'gzip') {
              outData = toOwnedArrayBuffer(matchedImportedCache.bytes);
            } else {
              outData = await compressGzipDeterministic(matchedImportedCache.bytes);
            }
          } else {
            if (matchedImportedCache.format === 'raw') {
              outData = toOwnedArrayBuffer(matchedImportedCache.bytes);
            } else {
              const rawBytes = await decompressGzipLimited(matchedImportedCache.bytes);
              inputHash = inputHash ?? tryReadRawReplayInputHash(rawBytes);
              outData = toOwnedArrayBuffer(rawBytes);
            }
          }
          assertActiveOperation(opIoEpoch, preHostEpoch);
          result = {
            format: 'fs01replay',
            compression,
            mimeType: 'application/octet-stream',
            suggestedFileName: matchedImportedCache.fileName || 'fs01-replay.fs01replay',
            byteLength: outData.byteLength,
            sampleCount: focusTrack.sampleCount,
            inputHash: inputHash ?? '0'.repeat(64),
            data: outData,
          };
        } else if (canExportImportedFs02Direct && activeBundle && focusTrack) {
          const committedInput =
            focusTrack.geometrySnapshot.inputSnapshot
            ?? host.getCommittedFocusInput?.()
            ?? host.getPhysicsInput();
          let inputHash = '0'.repeat(64);
          if (host.computeInputHash) {
            try {
              const computed = host.computeInputHash(committedInput);
              if (/^[0-9a-f]{64}$/.test(computed)) {
                inputHash = computed;
              }
            } catch {
            }
          }
          const fs02Copy = new Uint8Array(activeBundle.byteLength);
          fs02Copy.set(
            new Uint8Array(activeBundle.buffer, activeBundle.byteOffset, activeBundle.byteLength),
          );
          const header: ReplayHeaderV2 = {
            formatMajor: FS01_REPLAY_FORMAT_MAJOR,
            formatMinor: FS01_REPLAY_FORMAT_MINOR,
            contract: FS01_REPLAY_CONTRACT_ID,
            appVersion: APP_VERSION,
            createdAt: new Date().toISOString(),
            stepHz: activeBundle.stepHz,
            sampleHz: activeBundle.sampleHz,
            seed: host.getSeed ? host.getSeed() : 0,
            input: committedInput,
            inputHash,
            terminationKind: focusTrack.terminationKind,
            activeExcitationDurationS: focusTrack.activeExcitationDurationS,
            totalDurationS: focusTrack.totalDurationS,
            settlingTimeS: focusTrack.settlingTimeS,
            sampleCount: focusTrack.sampleCount,
            thermalModel: 'brake-disc-v1',
            initialTrim: null,
            staticFeatures: focusTrack.staticFeatures,
            summary: focusTrack.summary,
          };
          const rawContainer = new Uint8Array(encodeReplayContainer(header, fs02Copy.buffer));
          const outData = compression === 'gzip'
            ? await compressGzipDeterministic(rawContainer)
            : toOwnedArrayBuffer(rawContainer);
          assertActiveOperation(opIoEpoch, preHostEpoch);
          result = {
            format: 'fs01replay',
            compression,
            mimeType: 'application/octet-stream',
            suggestedFileName: 'fs01-replay.fs01replay',
            byteLength: outData.byteLength,
            sampleCount: focusTrack.sampleCount,
            inputHash,
            data: outData,
          };
        } else {
          const exportInput =
            host.getCommittedFocusInput?.()
            ?? focusTrack?.geometrySnapshot.inputSnapshot
            ?? host.getPhysicsInput();
          result = await solver!.exportReplay!({
            input: exportInput,
            stepHz: host.getStepHz ? host.getStepHz() : 500,
            seed: host.getSeed ? host.getSeed() : 0,
            format,
            compression,
            appVersion: APP_VERSION,
            createdAt: new Date().toISOString(),
          });
          assertActiveOperation(opIoEpoch, preHostEpoch);
        }

        await saveResultToDisk(result, download);
        if (!disposed && opIoEpoch === ioEpoch) {
          host.showToast(`已导出 ${result.suggestedFileName}`, 2400);
        }
        return result;
      } finally {
        ioInFlight = false;
        setBusyIo(false);
      }
    },

    async importReplayFile(
      input: ArrayBuffer | Uint8Array | File,
      fileName?: string,
    ): Promise<ReplayImportResult> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Replay I/O controller has been disposed');
      }
      if (ioInFlight || busyIo()) {
        throw new ProtocolException('E_BUSY', 'Another replay I/O operation is already in progress');
      }
      ioInFlight = true;
      setBusyIo(true);
      const opIoEpoch = ++ioEpoch;
      try {
        return await importReplayFileUnlocked(input, fileName, opIoEpoch);
      } finally {
        ioInFlight = false;
        setBusyIo(false);
      }
    },

    async openNativeReplayFile(directPath?: string): Promise<ReplayImportResult | null> {
      if (disposed) {
        throw new ProtocolException('E_DISPOSED', 'Replay I/O controller has been disposed');
      }
      if (ioInFlight || busyIo()) {
        throw new ProtocolException('E_BUSY', 'Another replay I/O operation is already in progress');
      }
      if (!host.fileSink?.openReplayFile) {
        throw new ProtocolException('E_UNSUPPORTED', 'Native replay file dialog is unavailable');
      }
      ioInFlight = true;
      setBusyIo(true);
      const opIoEpoch = ++ioEpoch;
      const preHostEpoch = host.getEpisodeEpoch ? host.getEpisodeEpoch() : undefined;
      try {
        const opened = await host.fileSink.openReplayFile(directPath);
        assertActiveOperation(opIoEpoch, preHostEpoch);
        if (opened.cancelled || !opened.data) return null;
        return await importReplayFileUnlocked(
          opened.data,
          opened.fileName ?? 'imported.fs01replay',
          opIoEpoch,
        );
      } finally {
        ioInFlight = false;
        setBusyIo(false);
      }
    },

    returnToLive(): void {
      importedContainer = null;
      host.onExitImported();
    },

    cloneToEditable(): void {
      importedContainer = null;
      host.onCloneImportedToEditable();
    },

    dispose(): void {
      disposed = true;
      ioEpoch += 1;
      importEpoch += 1;
      importedContainer = null;
    },
  };
}
