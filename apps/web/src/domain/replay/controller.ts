import { createSignal, type Accessor } from 'solid-js';
import {
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  TELEMETRY_SAMPLE_LAYOUT,
  assertReplayWithinUncompressedLimit,
  compressDeterministicGzip,
  decodeReplayContainerBytes,
  decompressGzipBounded,
  detectReplayContainerFormat,
  formatTelemetrySeriesCsv,
  packSolvedTrackToReplayContainer,
  readReplayHeaderMeta,
  type EpisodeBundleV2,
  type EpisodeSourceKind,
  type EpisodeStatus,
  type PhysicsInputV1,
  type ReplayCompression,
  type ReplayExportFormat,
  type ReplayExportResult,
  type ReplayHeaderV2,
  type SolvedEpisodeSnapshot,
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
  readonly replayHeader?: ReplayHeaderV2 | null;
}

export interface ReplayIoHost<TExit = void, TClone = void> {
  readonly getSolverHost: () => EpisodeSolverHost | null;
  readonly getPhysicsInput: () => PhysicsInputV1;
  readonly getSolvedSnapshot?: () => SolvedEpisodeSnapshot | null;
  readonly getActiveBundle?: () => EpisodeBundleV2 | null;
  readonly getFocusTrackId: () => string | null;
  readonly getSourceKind?: () => EpisodeSourceKind;
  readonly getEpisodeStatus?: () => EpisodeStatus;
  readonly getSuspended?: () => boolean;
  readonly getEpisodeEpoch?: () => number;
  readonly computeInputHash?: (input: PhysicsInputV1) => string;
  readonly getStepHz?: () => StepHz;
  readonly getSeed?: () => number;
  readonly onImportedBundle: (result: ReplayImportResult) => void;
  readonly onExitImported: () => TExit;
  readonly onCloneImportedToEditable: () => TClone;
  readonly showToast: (message: string, durationMs?: number) => void;
  readonly fileSink?: FileSink;
}

export interface ReplayIoController<TExit = void, TClone = void> {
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
  returnToLive(): TExit;
  cloneToEditable(): TClone;
  getImportedContainerByteLength(): number;
  dispose(): void;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function tryReadRawReplayHeader(rawBytes: Uint8Array): ReplayHeaderV2 | null {
  try {
    return readReplayHeaderMeta(rawBytes);
  } catch {
    return null;
  }
}

function tryReadRawReplayInputHash(rawBytes: Uint8Array): string | null {
  const meta = tryReadRawReplayHeader(rawBytes);
  return meta && SHA256_HEX_RE.test(meta.inputHash) ? meta.inputHash : null;
}

function resolveSnapshotTrackHash(
  snapshot: SolvedEpisodeSnapshot,
  trackId: string,
  importedHash: string | null,
): string {
  if (importedHash && SHA256_HEX_RE.test(importedHash)) {
    return importedHash;
  }
  const headerHash = snapshot.trackHeaders[trackId]?.inputHash;
  if (headerHash && SHA256_HEX_RE.test(headerHash)) {
    return headerHash;
  }
  if (SHA256_HEX_RE.test(snapshot.inputHash)) {
    return snapshot.inputHash;
  }
  return '0'.repeat(64);
}

async function normalizeReplayInputBytes(
  input: ArrayBuffer | Uint8Array | File,
  fallbackName?: string,
): Promise<{ readonly bytes: Uint8Array; readonly fileName: string }> {
  if (input instanceof ArrayBuffer) {
    const candidate = input as ArrayBuffer & { detached?: boolean };
    if (candidate.detached || input.byteLength === 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay file is empty');
    }
    if (input.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        `Replay file exceeds ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} byte limit`,
      );
    }
    return {
      bytes: new Uint8Array(input.slice(0)),
      fileName: fallbackName ?? 'imported.fs01replay',
    };
  }
  if (input instanceof Uint8Array) {
    const backing = input.buffer as ArrayBuffer & { detached?: boolean };
    if (backing.detached || input.byteLength === 0) {
      throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay file is empty');
    }
    if (input.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        `Replay file exceeds ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} byte limit`,
      );
    }
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    return {
      bytes: copy,
      fileName: fallbackName ?? 'imported.fs01replay',
    };
  }
  if (!Number.isFinite(input.size) || input.size <= 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay file is empty');
  }
  if (input.size > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `Replay file exceeds ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} byte limit`,
    );
  }
  const buffer = await input.arrayBuffer();
  if (buffer.byteLength === 0) {
    throw new ProtocolException('E_REPLAY_INCOMPATIBLE', 'Replay file is empty');
  }
  if (buffer.byteLength > FS01_REPLAY_MAX_UNCOMPRESSED_BYTES) {
    throw new ProtocolException(
      'E_REPLAY_INCOMPATIBLE',
      `Replay file exceeds ${FS01_REPLAY_MAX_UNCOMPRESSED_BYTES} byte limit`,
    );
  }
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
  inputHash: string | null;
}

export function createReplayIoController<TExit = void, TClone = void>(
  host: ReplayIoHost<TExit, TClone>,
): ReplayIoController<TExit, TClone> {
  const [baselineA, setBaselineA] = createSignal<PinnedBaselineTrack | null>(null);
  const [busyIo, setBusyIo] = createSignal(false);
  let ioInFlight = false;
  let ioEpoch = 0;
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

  const tryComputeValidHash = (input: PhysicsInputV1 | null): string | null => {
    if (!input || !host.computeInputHash) return null;
    try {
      const computed = host.computeInputHash(input);
      return SHA256_HEX_RE.test(computed) ? computed : null;
    } catch {
      return null;
    }
  };

  async function saveResultToDisk(
    result: ReplayExportResult,
    download: boolean,
  ): Promise<boolean> {
    if (!download) return true;
    if (host.fileSink?.hasNativeDialog) {
      const format = result.format === 'csv' ? 'csv' : 'fs01replay';
      const saveRes = await host.fileSink.saveBinary(format, result.data, result.suggestedFileName);
      return Boolean(saveRes.saved);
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
    return true;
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

    const format = detectReplayContainerFormat(normalized.bytes);
    if (format === 'unknown') {
      throw new ProtocolException(
        'E_REPLAY_INCOMPATIBLE',
        'Unsupported replay file format (expected FS01RPL6 raw or gzip)',
      );
    }

    const preservedBytes = normalized.bytes;
    const rawBytes = await decodeReplayContainerBytes(preservedBytes);
    assertActiveOperation(opIoEpoch, preHostEpoch);
    const replayHeader = tryReadRawReplayHeader(rawBytes);
    let rawHash =
      replayHeader && SHA256_HEX_RE.test(replayHeader.inputHash) ? replayHeader.inputHash : null;

    const decodeBuffer =
      rawBytes.buffer instanceof ArrayBuffer
      && rawBytes.buffer !== preservedBytes.buffer
      && rawBytes.byteOffset === 0
      && rawBytes.byteLength === rawBytes.buffer.byteLength
        ? rawBytes.buffer
        : toOwnedArrayBuffer(rawBytes);

    const targetEpisodeEpoch = preHostEpoch !== undefined ? preHostEpoch + 1 : opIoEpoch;
    const decoded = await solver.decodeReplay({
      episodeEpoch: targetEpisodeEpoch,
      data: decodeBuffer,
      fileName: normalized.fileName,
    });
    assertActiveOperation(opIoEpoch, preHostEpoch);

    const inputSnapshot =
      decoded.bundle.tracks[0]?.geometrySnapshot.inputSnapshot
      ?? replayHeader?.input
      ?? null;
    if (!rawHash) {
      rawHash = tryComputeValidHash(inputSnapshot);
    }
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
      replayHeader,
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
      const bundle = host.getSolvedSnapshot?.()?.bundle ?? host.getActiveBundle?.() ?? null;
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
      const snapshot = host.getSolvedSnapshot ? host.getSolvedSnapshot() : null;
      const episodeStatus = host.getEpisodeStatus ? host.getEpisodeStatus() : null;
      const isImported = host.getSourceKind
        ? host.getSourceKind() === 'imported-file'
        : snapshot?.bundle.sourceKind === 'imported-file';

      if (!isImported && (episodeStatus === 'infeasible' || host.getSuspended?.())) {
        throw new ProtocolException(
          'E_INFEASIBLE',
          '物理未闭合挂起态禁止导出轨迹或遥测数据，请先修复冲突参数',
        );
      }
      if (episodeStatus === 'solving') {
        throw new ProtocolException('E_NOT_READY', '当前轨迹正在求解，请等待求解完成后再导出');
      }
      if (episodeStatus === 'error') {
        throw new ProtocolException('E_NOT_READY', '当前轨迹求解失败，尚无可导出的已求解快照');
      }
      if (snapshot === null || snapshot.bundle.tracks.length === 0) {
        throw new ProtocolException('E_NOT_READY', '尚无已求解轨迹快照，请等待求解完成后再导出');
      }

      const focusId = host.getFocusTrackId();
      const focusTrack =
        (focusId ? snapshot.bundle.tracks.find((t) => t.id === focusId) : null)
        ?? snapshot.bundle.tracks[0]
        ?? null;
      if (!focusTrack || focusTrack.sampleCount <= 0) {
        throw new ProtocolException('E_NOT_READY', '当前聚焦轨尚无有效遥测样本，无法导出');
      }

      const matchedImportedCache =
        isImported
        && importedContainer !== null
        && importedContainer.bundleRef === snapshot.bundle
          ? importedContainer
          : null;

      if (
        format === 'fs01replay'
        && isImported
        && matchedImportedCache === null
        && snapshot.bundle.tracks.length > 1
      ) {
        throw new ProtocolException(
          'E_REPLAY_INCOMPATIBLE',
          'Uncached multi-track imported bundle cannot be re-exported as a single-track FS01RPL6 replay container',
        );
      }

      if (
        format === 'csv'
        && focusTrack.telemetryF64.length < focusTrack.sampleCount * TELEMETRY_SAMPLE_LAYOUT.wordCount
      ) {
        throw new ProtocolException('E_INTERNAL', 'Insufficient telemetry words for CSV export');
      }

      ioInFlight = true;
      setBusyIo(true);
      const opIoEpoch = ++ioEpoch;
      const preHostEpoch = host.getEpisodeEpoch ? host.getEpisodeEpoch() : undefined;
      try {
        let result: ReplayExportResult;
        if (format === 'csv') {
          const data = formatTelemetrySeriesCsv(focusTrack.telemetryF64, focusTrack.sampleCount);
          const inputHash = resolveSnapshotTrackHash(
            snapshot,
            focusTrack.id,
            matchedImportedCache?.inputHash ?? null,
          );
          result = {
            format: 'csv',
            compression: 'none',
            mimeType: 'text/csv;charset=utf-8',
            suggestedFileName: 'fs01-replay.csv',
            byteLength: data.byteLength,
            sampleCount: focusTrack.sampleCount,
            inputHash,
            data,
          };
        } else if (matchedImportedCache !== null) {
          let outData: ArrayBuffer;
          let inputHash = matchedImportedCache.inputHash;
          if (compression === 'gzip') {
            if (matchedImportedCache.format === 'gzip') {
              if (!inputHash) {
                try {
                  const decompressed = await decompressGzipBounded(
                    matchedImportedCache.bytes,
                    FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
                  );
                  inputHash = tryReadRawReplayInputHash(decompressed);
                } catch {
                  inputHash = null;
                }
              }
              outData = toOwnedArrayBuffer(matchedImportedCache.bytes);
            } else {
              assertReplayWithinUncompressedLimit(matchedImportedCache.bytes);
              outData = await compressDeterministicGzip(matchedImportedCache.bytes);
            }
          } else {
            if (matchedImportedCache.format === 'raw') {
              outData = toOwnedArrayBuffer(matchedImportedCache.bytes);
            } else {
              const rawBytes = await decompressGzipBounded(
                matchedImportedCache.bytes,
                FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
              );
              inputHash = inputHash ?? tryReadRawReplayInputHash(rawBytes);
              outData = toOwnedArrayBuffer(rawBytes);
            }
          }
          if (!inputHash) {
            inputHash = resolveSnapshotTrackHash(snapshot, focusTrack.id, null);
          }
          if (inputHash && !matchedImportedCache.inputHash) {
            matchedImportedCache.inputHash = inputHash;
          }
          assertActiveOperation(opIoEpoch, preHostEpoch);
          result = {
            format: 'fs01replay',
            compression,
            mimeType: 'application/octet-stream',
            suggestedFileName: matchedImportedCache.fileName || 'fs01-replay.fs01replay',
            byteLength: outData.byteLength,
            sampleCount: focusTrack.sampleCount,
            inputHash,
            data: outData,
          };
        } else {
          const existingHeader = snapshot.trackHeaders[focusTrack.id];
          const exportSnapshot: SolvedEpisodeSnapshot =
            existingHeader && existingHeader.appVersion.length === 0
              ? {
                  ...snapshot,
                  trackHeaders: {
                    ...snapshot.trackHeaders,
                    [focusTrack.id]: {
                      ...existingHeader,
                      appVersion: APP_VERSION,
                    },
                  },
                }
              : snapshot;
          const rawContainer = packSolvedTrackToReplayContainer(exportSnapshot, focusTrack.id, 'none');
          assertReplayWithinUncompressedLimit(rawContainer);
          const outData = compression === 'gzip'
            ? await compressDeterministicGzip(rawContainer)
            : toOwnedArrayBuffer(rawContainer);
          assertActiveOperation(opIoEpoch, preHostEpoch);
          const inputHash = resolveSnapshotTrackHash(snapshot, focusTrack.id, null);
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
        }

        const saved = await saveResultToDisk(result, download);
        if (saved && !disposed && opIoEpoch === ioEpoch) {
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

    returnToLive(): TExit {
      importedContainer = null;
      return host.onExitImported();
    },

    cloneToEditable(): TClone {
      const result = host.onCloneImportedToEditable();
      const stillImported = host.getSourceKind
        ? host.getSourceKind() === 'imported-file'
        : (host.getSolvedSnapshot?.()?.bundle.sourceKind ?? host.getActiveBundle?.()?.sourceKind) === 'imported-file';
      if (!stillImported || result !== null) {
        importedContainer = null;
      }
      return result;
    },

    getImportedContainerByteLength(): number {
      return importedContainer?.bytes.byteLength ?? 0;
    },

    dispose(): void {
      disposed = true;
      ioEpoch += 1;
      importedContainer = null;
    },
  };
}
