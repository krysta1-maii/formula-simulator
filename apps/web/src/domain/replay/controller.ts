import { createSignal, type Accessor } from 'solid-js';
import {
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  detectReplayContainerFormat,
  type EpisodeBundleV2,
  type PhysicsInputV1,
  type ReplayCompression,
  type ReplayExportFormat,
  type ReplayExportResult,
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

export function createReplayIoController(host: ReplayIoHost): ReplayIoController {
  const [baselineA, setBaselineA] = createSignal<PinnedBaselineTrack | null>(null);
  const [busyIo, setBusyIo] = createSignal(false);
  let importEpoch = 1;
  let disposed = false;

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
      if (busyIo()) {
        throw new ProtocolException('E_BUSY', 'Another replay I/O operation is already in progress');
      }
      const solver = host.getSolverHost();
      if (!solver?.exportReplay) {
        throw new ProtocolException('E_UNSUPPORTED', 'Active solver host does not support replay export');
      }
      setBusyIo(true);
      try {
        const result = await solver.exportReplay({
          input: host.getPhysicsInput(),
          stepHz: host.getStepHz ? host.getStepHz() : 500,
          seed: host.getSeed ? host.getSeed() : 0,
          format,
          compression,
          appVersion: APP_VERSION,
          createdAt: new Date().toISOString(),
        });
        await saveResultToDisk(result, download);
        host.showToast(`已导出 ${result.suggestedFileName}`, 2400);
        return result;
      } finally {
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
      if (busyIo()) {
        throw new ProtocolException('E_BUSY', 'Another replay I/O operation is already in progress');
      }
      const solver = host.getSolverHost();
      if (!solver) {
        throw new ProtocolException('E_NOT_READY', 'Episode solver host is not ready');
      }
      setBusyIo(true);
      try {
        const normalized = await normalizeReplayInputBytes(input, fileName);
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

        importEpoch += 1;
        const decoded = await solver.decodeReplay({
          episodeEpoch: importEpoch,
          data: normalized.bytes.buffer as ArrayBuffer,
          fileName: normalized.fileName,
        });
        const inputSnapshot = decoded.bundle.tracks[0]?.geometrySnapshot.inputSnapshot ?? null;
        const result: ReplayImportResult = {
          fileName: normalized.fileName,
          bundle: decoded.bundle,
          inputSnapshot,
        };
        host.onImportedBundle(result);
        host.showToast(`已加载回放文件 ${normalized.fileName}`, 2400);
        return result;
      } finally {
        setBusyIo(false);
      }
    },

    async openNativeReplayFile(directPath?: string): Promise<ReplayImportResult | null> {
      if (!host.fileSink?.openReplayFile) {
        throw new ProtocolException('E_UNSUPPORTED', 'Native replay file dialog is unavailable');
      }
      const opened = await host.fileSink.openReplayFile(directPath);
      if (opened.cancelled || !opened.data) return null;
      return this.importReplayFile(opened.data, opened.fileName ?? 'imported.fs01replay');
    },

    returnToLive(): void {
      host.onExitImported();
    },

    cloneToEditable(): void {
      host.onCloneImportedToEditable();
    },

    dispose(): void {
      disposed = true;
    },
  };
}
