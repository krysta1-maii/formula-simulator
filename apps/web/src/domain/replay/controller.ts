import { createSignal, type Accessor } from 'solid-js';
import {
  EPISODE_BUNDLE_MAGIC_BYTES,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  TELEMETRY_SAMPLE_LAYOUT,
  assertReplayWithinUncompressedLimit,
  compressDeterministicGzip,
  decodeReplayContainerBytes,
  decompressGzipBounded,
  detectReplayContainerFormat,
  encodeReplayContainer,
  formatTelemetrySeriesCsv,
  hasActiveExcitation,
  readReplayHeaderMeta,
  type EpisodeBundleV2,
  type EpisodeSourceKind,
  type EpisodeStatus,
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

export interface ReplayIoHost<TExit = void, TClone = void> {
  readonly getSolverHost: () => EpisodeSolverHost | null;
  readonly getPhysicsInput: () => PhysicsInputV1;
  readonly getActiveBundle: () => EpisodeBundleV2 | null;
  readonly getFocusTrackId: () => string | null;
  readonly getSourceKind?: () => EpisodeSourceKind;
  readonly getEpisodeStatus?: () => EpisodeStatus;
  readonly getCommittedFocusInput?: () => PhysicsInputV1 | null;
  readonly getActiveFocusInput?: () => PhysicsInputV1;
  readonly getEpisodeEpoch?: () => number;
  readonly computeInputHash?: (input: PhysicsInputV1) => string;
  readonly getStepHz?: () => StepHz;
  readonly getSeed?: () => number;
  readonly getCommittedSeed?: () => number;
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

function toOwnedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function deepEqualNormalized(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return Number.isNaN(a) && Number.isNaN(b);
  }
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualNormalized(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  let countA = 0;
  for (const key in recA) {
    if (!Object.prototype.hasOwnProperty.call(recA, key)) continue;
    const valA = recA[key];
    if (valA === undefined) continue;
    countA += 1;
    if (!Object.prototype.hasOwnProperty.call(recB, key)) return false;
    if (!deepEqualNormalized(valA, recB[key])) return false;
  }
  let countB = 0;
  for (const key in recB) {
    if (!Object.prototype.hasOwnProperty.call(recB, key)) continue;
    if (recB[key] !== undefined) countB += 1;
  }
  return countA === countB;
}

function csvScenarioInputsEqual(
  a: Readonly<PhysicsInputV1>,
  b: Readonly<PhysicsInputV1>,
): boolean {
  if (a === b) return true;
  if (
    !deepEqualNormalized(a.vehicle, b.vehicle)
    || !deepEqualNormalized(a.setup, b.setup)
    || !deepEqualNormalized(a.boundary, b.boundary)
  ) {
    return false;
  }
  const excA = hasActiveExcitation(a.excitation) ? a.excitation : null;
  const excB = hasActiveExcitation(b.excitation) ? b.excitation : null;
  return deepEqualNormalized(excA, excB);
}

function tryReadRawReplayInputHash(rawBytes: Uint8Array): string | null {
  try {
    const meta = readReplayHeaderMeta(rawBytes);
    return /^[0-9a-f]{64}$/.test(meta.inputHash) ? meta.inputHash : null;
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

interface CachedTrackHashRecord {
  readonly bundleRef: EpisodeBundleV2;
  readonly trackId: string;
  readonly input: PhysicsInputV1;
  readonly inputHash: string;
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
  let cachedTrackHash: CachedTrackHashRecord | null = null;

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
      return /^[0-9a-f]{64}$/.test(computed) ? computed : null;
    } catch {
      return null;
    }
  };

  const resolveCommittedInputHash = (
    bundle: EpisodeBundleV2,
    trackId: string,
    input: PhysicsInputV1 | null,
  ): string | null => {
    if (!input) return null;
    if (
      cachedTrackHash !== null
      && cachedTrackHash.bundleRef === bundle
      && cachedTrackHash.trackId === trackId
      && csvScenarioInputsEqual(cachedTrackHash.input, input)
    ) {
      return cachedTrackHash.inputHash;
    }
    const computed = tryComputeValidHash(input);
    if (computed !== null) {
      cachedTrackHash = {
        bundleRef: bundle,
        trackId,
        input,
        inputHash: computed,
      };
    }
    return computed;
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
    let rawHash = tryReadRawReplayInputHash(rawBytes);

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

    const inputSnapshot = decoded.bundle.tracks[0]?.geometrySnapshot.inputSnapshot ?? null;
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
      const requestedStepHz: StepHz = host.getStepHz ? host.getStepHz() : 500;
      const requestedSeed = host.getSeed ? host.getSeed() : 0;
      const committedSeed = host.getCommittedSeed ? host.getCommittedSeed() : 0;
      const episodeStatus = host.getEpisodeStatus ? host.getEpisodeStatus() : null;
      const hasCommittedStatus =
        episodeStatus === null
        || episodeStatus === 'ready'
        || episodeStatus === 'partial_diverged';
      const activeFocusInput = host.getActiveFocusInput
        ? host.getActiveFocusInput()
        : host.getPhysicsInput();
      const committedFocusInput = focusTrack
        ? (focusTrack.geometrySnapshot.inputSnapshot ?? host.getCommittedFocusInput?.() ?? null)
        : null;

      const matchedImportedCache =
        isImported
        && importedContainer !== null
        && activeBundle !== null
        && importedContainer.bundleRef === activeBundle
          ? importedContainer
          : null;

      let csvDirectInputHash: string | null = null;
      let canExportCsvDirect = false;
      if (
        format === 'csv'
        && hasCommittedStatus
        && activeBundle !== null
        && focusTrack !== null
        && focusTrack.sampleCount > 0
        && focusTrack.telemetryF64.length >= focusTrack.sampleCount * TELEMETRY_SAMPLE_LAYOUT.wordCount
      ) {
        if (isImported) {
          if (activeBundle.sourceKind === 'imported-file') {
            canExportCsvDirect = true;
            csvDirectInputHash =
              matchedImportedCache?.inputHash
              ?? resolveCommittedInputHash(activeBundle, focusTrack.id, committedFocusInput);
          }
        } else if (
          activeBundle.sourceKind === 'live-experiment'
          && activeBundle.stepHz === requestedStepHz
          && committedSeed === requestedSeed
          && committedFocusInput !== null
          && csvScenarioInputsEqual(committedFocusInput, activeFocusInput)
        ) {
          canExportCsvDirect = true;
          csvDirectInputHash = resolveCommittedInputHash(
            activeBundle,
            focusTrack.id,
            committedFocusInput,
          );
        }
      }

      if (
        format === 'fs01replay'
        && isImported
        && matchedImportedCache === null
        && activeBundle !== null
        && activeBundle.tracks.length > 1
      ) {
        throw new ProtocolException(
          'E_REPLAY_INCOMPATIBLE',
          'Uncached multi-track imported bundle cannot be re-exported as a single-track FS01RPL6 replay container',
        );
      }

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
          const data = formatTelemetrySeriesCsv(focusTrack.telemetryF64, focusTrack.sampleCount);
          result = {
            format: 'csv',
            compression: 'none',
            mimeType: 'text/csv;charset=utf-8',
            suggestedFileName: 'fs01-replay.csv',
            byteLength: data.byteLength,
            sampleCount: focusTrack.sampleCount,
            inputHash: csvDirectInputHash ?? '0'.repeat(64),
            data,
          };
        } else if (format === 'fs01replay' && matchedImportedCache !== null && focusTrack !== null) {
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
            const committedInput =
              focusTrack.geometrySnapshot.inputSnapshot
              ?? host.getCommittedFocusInput?.()
              ?? null;
            inputHash = tryComputeValidHash(committedInput);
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
            inputHash: inputHash ?? '0'.repeat(64),
            data: outData,
          };
        } else if (canExportImportedFs02Direct && activeBundle && focusTrack) {
          const committedInput =
            focusTrack.geometrySnapshot.inputSnapshot
            ?? host.getCommittedFocusInput?.()
            ?? host.getPhysicsInput();
          const inputHash = tryComputeValidHash(committedInput) ?? '0'.repeat(64);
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
          assertReplayWithinUncompressedLimit(rawContainer);
          const outData = compression === 'gzip'
            ? await compressDeterministicGzip(rawContainer)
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
          const exportInput = format === 'csv'
            ? activeFocusInput
            : (
                host.getCommittedFocusInput?.()
                ?? focusTrack?.geometrySnapshot.inputSnapshot
                ?? activeFocusInput
              );
          result = await solver!.exportReplay!({
            input: exportInput,
            stepHz: requestedStepHz,
            seed: requestedSeed,
            format,
            compression,
            appVersion: APP_VERSION,
            createdAt: new Date().toISOString(),
          });
          assertActiveOperation(opIoEpoch, preHostEpoch);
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
      cachedTrackHash = null;
      return host.onExitImported();
    },

    cloneToEditable(): TClone {
      const result = host.onCloneImportedToEditable();
      const stillImported = host.getSourceKind
        ? host.getSourceKind() === 'imported-file'
        : host.getActiveBundle()?.sourceKind === 'imported-file';
      if (!stillImported || result !== null) {
        importedContainer = null;
        cachedTrackHash = null;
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
      cachedTrackHash = null;
    },
  };
}
