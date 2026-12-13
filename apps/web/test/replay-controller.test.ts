import { describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_OFFSETS,
  FRAME_PAIR_WORD_COUNT,
  FS01_REPLAY_CONTRACT_ID,
  FS01_REPLAY_FORMAT_MAJOR,
  FS01_REPLAY_FORMAT_MINOR,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  compileTrackGeometrySnapshot,
  compressDeterministicGzip,
  createDefaultPhysicsInputV1,
  encodeReplayContainer,
  type EpisodeBundleV2,
  type ReplayExportResult,
} from '@fs01/protocol';
import { encodeEpisodeBundle } from '../../../packages/protocol/src/episode-bundle';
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
    telemetryStride: 87,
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
        telemetryF64: new Float64Array(sampleCount * 87),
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
    const rawBytes = new Uint8Array([...FS01_REPLAY_MAGIC_BYTES, 0, 1, 2, 3]);
    const validGzipPayload = await compressDeterministicGzip(rawBytes);
    const openReplayFile = vi.fn(async () => ({
      cancelled: false,
      fileName: 'opened.fs01replay',
      data: validGzipPayload.slice(0),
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

    const imported = await ctrl.importReplayFile(rawBytes, 'demo.fs01replay');
    expect(imported.fileName).toBe('demo.fs01replay');
    expect(imported.bundle.tracks[0]?.sampleCount).toBe(60);
    expect(imported.inputSnapshot).not.toBeNull();
    expect(importedBundles).toHaveLength(1);

    const nativeImported = await ctrl.openNativeReplayFile();
    expect(nativeImported?.fileName).toBe('opened.fs01replay');
    const nativeDecodeReq = vi.mocked(solver.decodeReplay).mock.calls[1]?.[0];
    expect(new Uint8Array(nativeDecodeReq!.data)).toEqual(rawBytes);

    await expect(ctrl.importReplayFile(new Uint8Array(0))).rejects.toThrow(ProtocolException);
    await expect(
      ctrl.importReplayFile(new Uint8Array([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35])),
    ).rejects.toThrow(ProtocolException);

    const fakeHuge = new Uint8Array(0);
    Object.defineProperty(fakeHuge, 'byteLength', { value: FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 1 });
    await expect(ctrl.importReplayFile(fakeHuge)).rejects.toMatchObject({
      code: 'E_REPLAY_INCOMPATIBLE',
    });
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

  it('pre-checks File.size before File.arrayBuffer(), single-pass decodes gzip to raw FS01RPL6, preserves original bytes, and rejects corrupt/truncated inputs', async () => {
    const input = createDefaultPhysicsInputV1();
    const sampleCount = 12;
    const framesF64 = new Float64Array(sampleCount * FRAME_PAIR_WORD_COUNT);
    const telemetryF64 = new Float64Array(sampleCount * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < sampleCount; i += 1) {
      framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.frame_seq] = i + 1;
      framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.sim_time] = i * 0.01;
      framesF64[i * FRAME_PAIR_WORD_COUNT + CORE_FRAME_OFFSETS.body_quat] = 1;
      telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.sample_seq] = i + 1;
      telemetryF64[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + TELEMETRY_SAMPLE_V6_OFFSETS.t] = i * 0.01;
    }
    const geometrySnapshot = compileTrackGeometrySnapshot(input, { includeInputSnapshot: true });
    const fs02Buffer = encodeEpisodeBundle({
      episodeEpoch: 1,
      mode: 'dynamic',
      sourceKind: 'imported-file',
      stepHz: 500,
      tracks: [
        {
          id: 'primary',
          label: 'Valid Replay',
          sampleCount,
          terminationKind: 'settled',
          settlingTimeS: 0.04,
          activeExcitationDurationS: 0.06,
          totalDurationS: (sampleCount - 1) / 100,
          truncatedDistanceM: null,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot,
          staticFeatures: null,
          summary: null,
          framesF64,
          telemetryF64,
        },
      ],
    });
    const expectedHash = 'd'.repeat(64);
    const rawContainerBytes = new Uint8Array(
      encodeReplayContainer(
        {
          formatMajor: FS01_REPLAY_FORMAT_MAJOR,
          formatMinor: FS01_REPLAY_FORMAT_MINOR,
          contract: FS01_REPLAY_CONTRACT_ID,
          appVersion: '0.13.1',
          createdAt: '2026-12-13T00:00:00.000Z',
          stepHz: 500,
          sampleHz: 100,
          seed: 0,
          input,
          inputHash: expectedHash,
          terminationKind: 'settled',
          activeExcitationDurationS: 0.06,
          totalDurationS: (sampleCount - 1) / 100,
          settlingTimeS: 0.04,
          sampleCount,
          thermalModel: 'brake-disc-v1',
          initialTrim: null,
          staticFeatures: null,
          summary: null,
        },
        fs02Buffer,
      ),
    );
    const gzipContainerBuf = await compressDeterministicGzip(rawContainerBytes);
    const gzipContainerBytes = new Uint8Array(gzipContainerBuf);

    let activeBundle: EpisodeBundleV2 | null = null;
    const decodeCalls: Uint8Array[] = [];
    const decodeReplay = vi.fn(async (req) => {
      const seen = new Uint8Array(req.data);
      decodeCalls.push(seen.slice());
      seen.fill(0);
      return {
        episodeEpoch: req.episodeEpoch,
        status: 'ready' as const,
        bundle: makeMockBundle(sampleCount),
      };
    });
    const solver: EpisodeSolverHost = {
      backendKind: 'custom',
      solve: vi.fn(),
      cancel: vi.fn(),
      decodeReplay,
    };

    const ctrl = createReplayIoController({
      getSolverHost: () => solver,
      getPhysicsInput: () => input,
      getActiveBundle: () => activeBundle,
      getFocusTrackId: () => 'primary',
      getSourceKind: () => (activeBundle ? 'imported-file' : 'live-experiment'),
      onImportedBundle: (res) => {
        activeBundle = res.bundle;
      },
      onExitImported: () => {
        activeBundle = null;
      },
      onCloneImportedToEditable: () => {
        activeBundle = null;
      },
      showToast: vi.fn(),
    });

    const oversizedFile = new File(['x'], 'too-big.fs01replay', { type: 'application/octet-stream' });
    Object.defineProperty(oversizedFile, 'size', { value: FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 1 });
    const oversizedArrayBufferSpy = vi.spyOn(oversizedFile, 'arrayBuffer');
    await expect(ctrl.importReplayFile(oversizedFile)).rejects.toMatchObject({
      code: 'E_REPLAY_INCOMPATIBLE',
    });
    expect(oversizedArrayBufferSpy).not.toHaveBeenCalled();
    expect(decodeReplay).not.toHaveBeenCalled();

    const emptyFile = new File([], 'empty.fs01replay', { type: 'application/octet-stream' });
    const emptyArrayBufferSpy = vi.spyOn(emptyFile, 'arrayBuffer');
    await expect(ctrl.importReplayFile(emptyFile)).rejects.toMatchObject({
      code: 'E_REPLAY_INCOMPATIBLE',
    });
    expect(emptyArrayBufferSpy).not.toHaveBeenCalled();
    expect(decodeReplay).not.toHaveBeenCalled();

    await expect(
      ctrl.importReplayFile(new Uint8Array([...GZIP_MAGIC_BYTES, 8, 0, 0, 0]), 'truncated.fs01replay'),
    ).rejects.toMatchObject({ code: 'E_REPLAY_INCOMPATIBLE' });
    expect(decodeReplay).not.toHaveBeenCalled();

    const corruptGzip = gzipContainerBytes.slice();
    corruptGzip[corruptGzip.byteLength - 1] = (corruptGzip[corruptGzip.byteLength - 1] ?? 0) ^ 0xff;
    corruptGzip[corruptGzip.byteLength - 2] = (corruptGzip[corruptGzip.byteLength - 2] ?? 0) ^ 0xff;
    await expect(ctrl.importReplayFile(corruptGzip, 'corrupt.fs01replay')).rejects.toMatchObject({
      code: 'E_REPLAY_INCOMPATIBLE',
    });
    expect(decodeReplay).not.toHaveBeenCalled();

    const wrongInnerMagicGzip = await compressDeterministicGzip(
      new TextEncoder().encode('FS01RPL5-NOT-VALID-PAYLOAD'),
    );
    await expect(
      ctrl.importReplayFile(wrongInnerMagicGzip, 'wrong-magic.fs01replay'),
    ).rejects.toMatchObject({ code: 'E_REPLAY_INCOMPATIBLE' });
    expect(decodeReplay).not.toHaveBeenCalled();

    const gzipFile = new File([gzipContainerBytes], 'lap-gzip.fs01replay', {
      type: 'application/octet-stream',
    });
    const gzipImport = await ctrl.importReplayFile(gzipFile);
    expect(gzipImport.fileName).toBe('lap-gzip.fs01replay');
    expect(decodeReplay).toHaveBeenCalledTimes(1);
    expect(decodeCalls[0]).toEqual(rawContainerBytes);
    expect(ctrl.getImportedContainerByteLength()).toBe(gzipContainerBytes.byteLength);

    const savedGzip = await ctrl.exportReplayFile('fs01replay', 'gzip', false);
    expect(new Uint8Array(savedGzip.data)).toEqual(gzipContainerBytes);
    expect(savedGzip.inputHash).toBe(expectedHash);

    const savedRawFromGzip = await ctrl.exportReplayFile('fs01replay', 'none', false);
    expect(new Uint8Array(savedRawFromGzip.data)).toEqual(rawContainerBytes);
    expect(savedRawFromGzip.inputHash).toBe(expectedHash);

    const rawFile = new File([rawContainerBytes], 'lap-raw.fs01replay', {
      type: 'application/octet-stream',
    });
    const rawImport = await ctrl.importReplayFile(rawFile);
    expect(rawImport.fileName).toBe('lap-raw.fs01replay');
    expect(decodeReplay).toHaveBeenCalledTimes(2);
    expect(decodeCalls[1]).toEqual(rawContainerBytes);
    expect(ctrl.getImportedContainerByteLength()).toBe(rawContainerBytes.byteLength);

    const savedRaw = await ctrl.exportReplayFile('fs01replay', 'none', false);
    expect(new Uint8Array(savedRaw.data)).toEqual(rawContainerBytes);
    expect(savedRaw.inputHash).toBe(expectedHash);

    ctrl.dispose();
  });
});
