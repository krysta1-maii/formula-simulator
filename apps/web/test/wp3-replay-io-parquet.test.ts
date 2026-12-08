import { describe, expect, it, vi } from 'vitest';
import {
  CACHE_BYPASS_REQUEST_TYPES,
  EPISODE_REPLAY_MAX_SAMPLES,
  FS01_REPLAY_MAGIC_BYTES,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  GZIP_MAGIC_BYTES,
  ProtocolException,
  createDefaultPhysicsInputV1,
  detectReplayContainerFormat,
  validateEpisodeExportReplayRequest,
} from '@fs01/protocol';
import { createReplayIoController } from '../src/domain/replay/controller';
import { createSweepController } from '../src/domain/sweep/controller';
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';

describe('WP-3 domain contract: FS01RPL6 replay I/O guards & Parquet export guards', () => {
  it('enforces FS01RPL6 container detection, 6001-sample cap, and cache-bypass request types', () => {
    expect(CACHE_BYPASS_REQUEST_TYPES.has('episodeExportReplay')).toBe(true);
    expect(CACHE_BYPASS_REQUEST_TYPES.has('evaluateFeasibility')).toBe(true);
    expect(EPISODE_REPLAY_MAX_SAMPLES).toBe(6001);
    expect(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES).toBe(64 * 1024 * 1024);

    expect(detectReplayContainerFormat(new Uint8Array(FS01_REPLAY_MAGIC_BYTES))).toBe('raw');
    expect(detectReplayContainerFormat(new Uint8Array(GZIP_MAGIC_BYTES))).toBe('gzip');
    expect(detectReplayContainerFormat(new Uint8Array([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35]))).toBe(
      'unknown',
    );

    const req = validateEpisodeExportReplayRequest({
      input: createDefaultPhysicsInputV1(),
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'gzip',
      appVersion: '0.11.0',
      createdAt: '2026-12-09T00:00:00.000Z',
    });
    expect(req.format).toBe('fs01replay');
    expect(req.compression).toBe('gzip');
  });

  it('guards against concurrent replay I/O and non-native Parquet export', async () => {
    let releaseDecode!: () => void;
    const decodeBlocked = new Promise<void>((r) => {
      releaseDecode = r;
    });

    const replayCtrl = createReplayIoController({
      getSolverHost: () => ({
        backendKind: 'custom',
        solve: vi.fn(),
        cancel: vi.fn(),
        decodeReplay: vi.fn(async (req) => {
          await decodeBlocked;
          return {
            episodeEpoch: req.episodeEpoch,
            status: 'ready' as const,
            bundle: {
              version: 2 as const,
              episodeEpoch: req.episodeEpoch,
              mode: 'steady_trim' as const,
              sourceKind: 'imported-file' as const,
              stepHz: 500 as const,
              sampleHz: 100 as const,
              frameStride: 174 as const,
              telemetryStride: 84 as const,
              buffer: new ArrayBuffer(16),
              byteOffset: 0,
              byteLength: 16,
              tracks: [],
            },
          };
        }),
      }),
      getPhysicsInput: () => createDefaultPhysicsInputV1(),
      getActiveBundle: () => null,
      getFocusTrackId: () => null,
      onImportedBundle: vi.fn(),
      onExitImported: vi.fn(),
      onCloneImportedToEditable: vi.fn(),
      showToast: vi.fn(),
    });

    const payload = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 1, 2, 3, 4]);
    const p1 = replayCtrl.importReplayFile(payload, 'first.fs01replay');
    await expect(replayCtrl.importReplayFile(payload, 'second.fs01replay')).rejects.toThrow(
      ProtocolException,
    );
    releaseDecode();
    await p1;

    const nativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      startSweep: vi.fn(),
      cancelSweep: vi.fn(),
      releaseResult: vi.fn(),
      exportParquet: vi.fn(),
      dispose: vi.fn(async () => {}),
    };
    const sweepCtrl = createSweepController(
      {
        getPhysicsInput: () => createDefaultPhysicsInputV1(),
        applySetupPatch: () => {},
        showToast: vi.fn(),
      },
      { nativeSweepRunner: nativeRunner },
    );
    await expect(sweepCtrl.exportParquet()).rejects.toThrow(ProtocolException);
    await sweepCtrl.dispose();
  });
});
