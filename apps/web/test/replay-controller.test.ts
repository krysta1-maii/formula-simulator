import { describe, expect, it, vi } from 'vitest';
import {
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  type EpisodeBundleV2,
  type ReplayExportResult,
} from '@fs01/protocol';
import {
  FS01_REPLAY_MAGIC_BYTES,
  GZIP_MAGIC_BYTES,
} from '../../../packages/protocol/src/messages';
import {
  createReplayIoController,
  type ReplayImportResult,
  type ReplayIoHost,
} from '../src/domain/replay/controller';
import type { EpisodeSolverHost } from '../src/domain/ports/episode-solver';
import type { FileSink } from '../src/domain/ports/file-sink';

function makeMockBundle(sampleCount = 40): EpisodeBundleV2 {
  const input = createDefaultPhysicsInputV1();
  const geometrySnapshot = compileTrackGeometrySnapshot(input, { includeInputSnapshot: true });
  return {
    version: 2,
    episodeEpoch: 1,
    mode: 'dynamic',
    sourceKind: 'imported-file',
    stepHz: 500,
    sampleHz: 100,
    frameStride: 174,
    telemetryStride: 84,
    buffer: new ArrayBuffer(64),
    byteOffset: 0,
    byteLength: 64,
    tracks: [
      {
        id: 'primary',
        label: 'Baseline Run',
        sampleCount,
        terminationKind: 'settled',
        settlingTimeS: 0.4,
        activeExcitationDurationS: 0.2,
        totalDurationS: (sampleCount - 1) / 100,
        truncatedDistanceM: null,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot,
        staticFeatures: null,
        summary: null,
        framesF64: new Float64Array(sampleCount * 174),
        telemetryF64: new Float64Array(sampleCount * 84),
      },
    ],
  };
}

describe('domain/replay/controller: FS01RPL6 I/O, Baseline A pinning, and clone/exit delegation', () => {
  it('pins and clears Baseline A, exports .fs01replay/csv, imports raw/gzip FS01RPL6, and rejects malformed containers', async () => {
    const activeBundle = makeMockBundle(50);
    const importedBundles: ReplayImportResult[] = [];
    const toasts: string[] = [];
    const onExit = vi.fn();
    const onClone = vi.fn();

    const exportPayload = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 1, 2, 3, 4]).buffer;
    const solver: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: vi.fn(),
      cancel: vi.fn(),
      decodeReplay: vi.fn(async (req) => ({
        episodeEpoch: req.episodeEpoch,
        status: 'ready' as const,
        bundle: makeMockBundle(60),
      })),
      exportReplay: vi.fn(async (req): Promise<ReplayExportResult> => ({
        format: req.format,
        compression: req.compression,
        mimeType: req.format === 'csv' ? 'text/csv' : 'application/octet-stream',
        suggestedFileName: req.format === 'csv' ? 'run.csv' : 'run.fs01replay',
        byteLength: exportPayload.byteLength,
        sampleCount: 50,
        inputHash: 'a'.repeat(64),
        data: exportPayload.slice(0),
      })),
    };

    const saveBinary = vi.fn(async () => ({
      saved: true,
      path: '/tmp/run.fs01replay',
      byteLength: exportPayload.byteLength,
    }));
    const openReplayFile = vi.fn(async () => ({
      cancelled: false,
      fileName: 'opened.fs01replay',
      data: new Uint8Array([...GZIP_MAGIC_BYTES, 8, 0, 0, 0]).buffer,
    }));
    const fileSink: FileSink = {
      hasNativeDialog: true,
      saveBinary,
      openReplayFile,
    };

    const host: ReplayIoHost = {
      getSolverHost: () => solver,
      getPhysicsInput: () => createDefaultPhysicsInputV1(),
      getActiveBundle: () => activeBundle,
      getFocusTrackId: () => 'primary',
      onImportedBundle: (res) => importedBundles.push(res),
      onExitImported: onExit,
      onCloneImportedToEditable: onClone,
      showToast: (msg) => toasts.push(msg),
      fileSink,
    };

    const ctrl = createReplayIoController(host);

    const pinned = ctrl.pinBaselineA('Run A');
    expect(pinned).not.toBeNull();
    expect(pinned?.label).toBe('Run A');
    expect(pinned?.sampleCount).toBe(50);
    expect(ctrl.baselineA()?.label).toBe('Run A');

    ctrl.clearBaselineA();
    expect(ctrl.baselineA()).toBeNull();

    const exported = await ctrl.exportReplayFile('fs01replay', 'gzip', true);
    expect(exported.format).toBe('fs01replay');
    expect(saveBinary).toHaveBeenCalledTimes(1);

    const rawBytes = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 0, 1, 2, 3]);
    const imported = await ctrl.importReplayFile(rawBytes, 'demo.fs01replay');
    expect(imported.fileName).toBe('demo.fs01replay');
    expect(imported.bundle.tracks[0]?.sampleCount).toBe(60);
    expect(imported.inputSnapshot).not.toBeNull();
    expect(importedBundles).toHaveLength(1);

    const nativeImported = await ctrl.openNativeReplayFile();
    expect(nativeImported?.fileName).toBe('opened.fs01replay');

    await expect(ctrl.importReplayFile(new Uint8Array(0))).rejects.toThrow(ProtocolException);
    await expect(
      ctrl.importReplayFile(new Uint8Array([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35])),
    ).rejects.toThrow(ProtocolException);

    const fakeHuge = new Uint8Array(0);
    Object.defineProperty(fakeHuge, 'byteLength', { value: FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 1 });
    await expect(
      ctrl.importReplayFile(new ArrayBuffer(0)),
    ).rejects.toThrow(ProtocolException);

    ctrl.returnToLive();
    ctrl.cloneToEditable();
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onClone).toHaveBeenCalledTimes(1);

    ctrl.dispose();
    await expect(ctrl.exportReplayFile('csv', 'none', false)).rejects.toThrow(ProtocolException);
  });
});
