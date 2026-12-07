import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it, vi } from 'vitest';
import {
  CACHE_BYPASS_REQUEST_TYPES,
  EPISODE_REPLAY_MAX_SAMPLES,
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createEmptyExcitationProgram,
  detectReplayContainerFormat,
  validateEpisodeExportReplayRequest,
  validateReplayExportResult,
  type EpisodeSolveRequest,
  type PhysicsWorkerClient,
  type SweepResultV1,
  type WorkerEndpoint,
} from '@fs01/protocol';
import { makeReady } from '../../../packages/protocol/test/fixtures';
import { createWorkstationStore } from '../src/app/composition/workstation';
import { createDefaultRigConfig } from '../src/domain/persistence/defaults';
import { createSweepController } from '../src/domain/sweep/controller';
import type { NativeSweepRunner } from '../src/domain/ports/native-sweep';
import { createEpisodeWorkerClient } from '../src/runtime/episode-client';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';
import {
  assertReplayWithinUncompressedLimit,
  decodeReplayContainerBytes,
  formatTelemetrySeriesCsv,
  readReplayHeaderMeta,
} from '../src/runtime/wasm/replay-codec';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

const HERE = dirname(fileURLToPath(import.meta.url));
const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);
const baseConfig = makeReady('transferable').config;

function createConnectedEpisodeWorker() {
  const channel = new MessageChannel();
  const transfers: Transferable[][] = [];
  const workerHost: WorkerHost = {
    onmessage: null,
    postMessage(message, transfer = []) {
      transfers.push([...transfer]);
      channel.port2.postMessage(message, transfer as ArrayBuffer[]);
    },
  };
  const clientEndpoint: WorkerEndpoint = {
    onmessage: null,
    onerror: null,
    onmessageerror: null,
    postMessage(message, transfer = []) {
      channel.port1.postMessage(message, transfer as ArrayBuffer[]);
    },
    terminate() {},
  };
  channel.port1.on('message', (data) => {
    clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>);
  });
  channel.port2.on('message', (data) => {
    workerHost.onmessage?.({ data } as MessageEvent<unknown>);
  });
  channel.port1.start();
  channel.port2.start();

  const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
  const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
  const client = createEpisodeWorkerClient({ endpoint: clientEndpoint, initConfig: baseConfig });

  const cleanup = async () => {
    await client.dispose();
    await runtime.dispose();
    channel.port1.close();
    channel.port2.close();
  };

  return { adapter, runtime, client, transfers, cleanup };
}

function make64KeypointProgram(spanS: number, tailS = 0) {
  const makeCurve = (yVal: number) => ({
    keyframes: Array.from({ length: 64 }, (_, i) => ({
      x: (i * spanS) / 63,
      y: yVal,
    })),
    segments: Array.from({ length: 63 }, () => ({ kind: 'linear' as const })),
    clampOutside: true,
  });
  const prog = createEmptyExcitationProgram('time_t', spanS);
  prog.startTime = 0;
  prog.tailDurationS = tailS;
  const road = makeCurve(0);
  const grip = makeCurve(1);
  prog.road = { dispatchMode: 'independent', corners: [road, road, road, road] };
  prog.grip = { dispatchMode: 'independent', corners: [grip, grip, grip, grip] };
  return prog;
}

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

describe('WP-3: IO-01 FS01RPL5 v1.1 dedup, IO-02 6001-frame archive, IO-06 Worker export, HOST-04 Parquet guard', () => {
  it('IO-01 & IO-06: 20s 8x64 keypoint experiment exports raw & gzip off-thread via Transferable well under 64 MiB and round-trips cleanly', async () => {
    expect(CACHE_BYPASS_REQUEST_TYPES.has('episodeExportReplay')).toBe(true);
    expect(EPISODE_REPLAY_MAX_SAMPLES).toBe(6001);

    // Export budget guard rejects buffers exceeding 64 MiB before delivery.
    const fakeOversized = { byteLength: FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 1 } as Uint8Array;
    expect(() => assertReplayWithinUncompressedLimit(fakeOversized)).toThrowError(ProtocolException);

    const { client, runtime, transfers, cleanup } = createConnectedEpisodeWorker();
    try {
      const program = make64KeypointProgram(20.0, 0.0);
      const exportCfg = {
        ...baseConfig,
        condition: {
          ...baseConfig.condition,
          venue: 'rig' as const,
          regime: 'cruise' as const,
          speedKph: 144,
          speedHold: true,
          surfaceGrip: 1.4,
        },
        input: {
          ...baseConfig.input,
          program,
        },
      };

      const req = validateEpisodeExportReplayRequest({
        config: exportCfg,
        stepHz: 500,
        seed: 0,
        sampleCount: 2001,
        compression: 'none',
        appVersion: '0.10.1',
        createdAt: '2026-12-07T00:00:00.000Z',
      });

      const transferIdxBefore = transfers.length;

      const rawResult = await client.exportReplay(req);
      validateReplayExportResult(rawResult);
      expect(rawResult.sampleCount).toBe(2001);
      expect(rawResult.compression).toBe('none');
      expect(rawResult.byteLength).toBeLessThan(10 * 1024 * 1024);
      expect(rawResult.byteLength).toBeLessThan(FS01_REPLAY_MAX_UNCOMPRESSED_BYTES);

      // Verify response bypassed response cache (only lazy `init` may be cached) and transferred ArrayBuffer.
      const cacheAfterFirstExport = runtime.cachedResponseCount;
      expect(cacheAfterFirstExport).toBeLessThanOrEqual(1);
      const exportTransfers = transfers.slice(transferIdxBefore);
      expect(exportTransfers.some((list) => list.length === 1 && list[0] instanceof ArrayBuffer)).toBe(true);

      const rawBytes = new Uint8Array(rawResult.data);
      expect(detectReplayContainerFormat(rawBytes)).toBe('raw');
      const header = readReplayHeaderMeta(rawBytes);
      expect(header.formatMajor).toBe(1);
      expect(header.formatMinor).toBe(1);
      expect(header.sampleCount).toBe(2001);
      expect(header.physicsConfigHash).toBe(rawResult.physicsConfigHash);
      expect(header.experimentConfigHash).toBe(rawResult.experimentConfigHash);

      // Gzip export off-thread via Worker + deterministic round-trip verification + cache bypass check.
      const gzipResult = await client.exportReplay({ ...req, compression: 'gzip' });
      expect(runtime.cachedResponseCount).toBe(cacheAfterFirstExport);
      expect(gzipResult.sampleCount).toBe(2001);
      expect(gzipResult.compression).toBe('gzip');
      expect(gzipResult.byteLength).toBeLessThan(rawResult.byteLength);
      expect(detectReplayContainerFormat(new Uint8Array(gzipResult.data))).toBe('gzip');
      const decompressed = await decodeReplayContainerBytes(gzipResult.data.slice(0));
      expect(decompressed.byteLength).toBe(rawBytes.byteLength);

      // Re-import BOTH raw and gzip containers via EpisodeWorkerClient.decodeReplay.
      const decodedRaw = await client.decodeReplay({
        episodeEpoch: 101,
        data: rawResult.data.slice(0),
        fileName: '20s-8x64-raw.fs01replay',
      });
      const decodedGzip = await client.decodeReplay({
        episodeEpoch: 102,
        data: gzipResult.data.slice(0),
        fileName: '20s-8x64-gzip.fs01replay',
      });

      const trackRaw = decodedRaw.bundle.tracks[0]!;
      const trackGzip = decodedGzip.bundle.tracks[0]!;
      expect(trackRaw.sampleCount).toBe(2001);
      expect(trackGzip.sampleCount).toBe(2001);
      expect(trackRaw.totalDurationS).toBeCloseTo(20.0, 6);
      expect(trackGzip.totalDurationS).toBeCloseTo(20.0, 6);
      expect(trackRaw.telemetryF64[1]).toBe(0);
      expect(trackRaw.telemetryF64[2000 * TELEMETRY_SAMPLE_V6_WORD_COUNT + 1]).toBeCloseTo(20.0, 6);
      expect(trackRaw.summary).toEqual(trackGzip.summary);
      expect(Buffer.from(trackRaw.telemetryF64.buffer, trackRaw.telemetryF64.byteOffset, trackRaw.telemetryF64.byteLength))
        .toEqual(Buffer.from(trackGzip.telemetryF64.buffer, trackGzip.telemetryF64.byteOffset, trackGzip.telemetryF64.byteLength));
    } finally {
      await cleanup();
    }
  }, 30_000);

  it('IO-02: 60.00 s (6,001 frames) and 59.99 s (6,000 frames) round-trip via Worker retain t=0 and match CSV frame-for-frame', async () => {
    const { client, cleanup } = createConnectedEpisodeWorker();
    try {
      const prog = createEmptyExcitationProgram('time_t', 59.6);
      prog.startTime = 0;
      prog.tailDurationS = 0.4;
      const flatCurve = {
        keyframes: [{ x: 0, y: 0 }, { x: 59.6, y: 0 }],
        segments: [{ kind: 'linear' as const }],
        clampOutside: true,
      };
      prog.road = { dispatchMode: 'all', corners: [flatCurve, flatCurve, flatCurve, flatCurve] };

      const condition = {
        ...baseConfig.condition,
        venue: 'rig' as const,
        regime: 'static' as const,
        speedKph: 0,
        speedHold: false,
      };

      for (const [durationS, expectedSamples] of [[59.99, 6000], [60.0, 6001]] as const) {
        const solveReq: EpisodeSolveRequest = {
          episodeEpoch: expectedSamples,
          tracks: [{ id: 'main', label: 'Main', spec: { ...baseConfig.spec }, setup: { ...baseConfig.setup } }],
          condition,
          program: prog,
          input: null,
          durationS,
          stepHz: 500,
          seed: 0,
          chunkSamples: 2000,
        };
        const solved = await client.solve(solveReq);
        expect(solved.cancelled).toBe(false);
        if (solved.cancelled) continue;
        const solvedTrack = solved.bundle.tracks[0]!;
        expect(solvedTrack.sampleCount).toBe(expectedSamples);

        const exported = await client.exportReplay({
          config: {
            ...baseConfig,
            condition,
            input: { ...baseConfig.input, program: prog },
          },
          stepHz: 500,
          seed: 0,
          sampleCount: expectedSamples,
          compression: durationS === 60.0 ? 'gzip' : 'none',
        });
        expect(exported.sampleCount).toBe(expectedSamples);

        const csvBuf = formatTelemetrySeriesCsv(solvedTrack.telemetryF64, solvedTrack.sampleCount);
        const csvLines = new TextDecoder().decode(csvBuf).trim().split('\n');
        expect(csvLines.length).toBe(expectedSamples + 1); // header + exact sampleCount rows

        const imported = await client.decodeReplay({
          episodeEpoch: expectedSamples + 100,
          data: exported.data.slice(0),
          fileName: `episode-${durationS}.fs01replay`,
        });
        const impTrack = imported.bundle.tracks[0]!;
        expect(impTrack.sampleCount).toBe(expectedSamples);
        expect(impTrack.totalDurationS).toBeCloseTo(durationS, 6);
        expect(impTrack.telemetryF64[1]).toBe(0);
        expect(impTrack.telemetryF64[(expectedSamples - 1) * TELEMETRY_SAMPLE_V6_WORD_COUNT + 1]).toBeCloseTo(durationS, 6);

        // Bit-exact match across every 84-f64 telemetry word between CSV source & decoded FS01RPL5.
        expect(impTrack.telemetryF64.length).toBe(solvedTrack.telemetryF64.length);
        const aView = new BigUint64Array(
          solvedTrack.telemetryF64.buffer,
          solvedTrack.telemetryF64.byteOffset,
          solvedTrack.telemetryF64.length,
        );
        const bView = new BigUint64Array(
          impTrack.telemetryF64.buffer,
          impTrack.telemetryF64.byteOffset,
          impTrack.telemetryF64.length,
        );
        for (let i = 0; i < aView.length; i += 1) {
          if (aView[i] !== bView[i]) {
            throw new Error(
              `duration=${durationS} mismatch at sample=${Math.floor(i / TELEMETRY_SAMPLE_V6_WORD_COUNT)} col=${i % TELEMETRY_SAMPLE_V6_WORD_COUNT}`,
            );
          }
        }
      }
    } finally {
      await cleanup();
    }
  }, 60_000);

  it('IO-06: workstation.exportReplayFile delegates to background EpisodeWorkerClient without main-thread WASM re-integration', async () => {
    const { client, cleanup } = createConnectedEpisodeWorker();
    const exportSpy = vi.spyOn(client, 'exportReplay');
    const store = createWorkstationStore({
      storage: new MemoryStorage(),
      episodeWorkerClient: client,
      dynamicDebounceMs: 10,
    });
    try {
      store.excitationTabs.openDimension('road');
      store.excitationTabs.setSpan(0.3);
      store.excitationTabs.setTailDuration(0.1);
      store.excitationTabs.setCurve(
        { dimension: 'road', corner: 0 },
        {
          keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }],
          segments: [{ kind: 'bump', amplitude: 15 }],
          clampOutside: false,
        },
      );
      await store.physicsEpisode.solveNow({ resetCursor: true });

      const exported = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'gzip', false);
      expect(exportSpy).toHaveBeenCalledTimes(1);
      expect(exported.sampleCount).toBe(41);
      expect(detectReplayContainerFormat(new Uint8Array(exported.data))).toBe('gzip');

      await store.oscilloscopeStack.importReplayFile(exported.data, 'worker-export.fs01replay');
      expect(store.physicsEpisode.sourceKind()).toBe('imported-file');
      expect(store.transport.durationS()).toBeCloseTo(0.4, 6);
    } finally {
      await store.dispose();
      await cleanup();
    }
  }, 30_000);

  it('HOST-04: disables Parquet export on Web with clear desktop-required notice and handles desktop success/cancel/write-error without unhandled rejections', async () => {
    // 1. Structural verification of TopInstrumentBar.tsx Parquet capability gating & async error catch
    const topBarSrc = readFileSync(
      resolve(HERE, '../src/ui/components/TopInstrumentBar.tsx'),
      'utf8',
    );
    expect(topBarSrc).toContain('id="btnExportParquet"');
    expect(topBarSrc).toContain('disabled={!parquetSupported()}');
    expect(topBarSrc).toContain('仅桌面端');
    expect(topBarSrc).toContain('await store.sweep.exportParquet()');

    const cfg = createDefaultRigConfig();
    const fakeLiveClient = {
      isReady: true,
      async registerSweepResult() {},
    } as unknown as PhysicsWorkerClient;

    // 2. Web host (no native runner): canExportParquet=false, exportParquet resolves null + toast, zero unhandled rejection.
    const webToasts: string[] = [];
    const webCtrl = createSweepController({
      getClient: () => fakeLiveClient,
      getSpec: () => cfg.spec,
      getSetup: () => cfg.setup,
      getCondition: () => cfg.condition,
      getView: () => cfg.view,
      getRevisions: () => ({ geometryRevision: 1, setupRevision: 1 }),
      getPhysicsConfigHash: () => 'a'.repeat(64),
      getInputEventSeq: () => 0,
      onSweepApplied: () => undefined,
      showToast: (msg) => { webToasts.push(msg); },
    });
    expect(webCtrl.isNativeBackend()).toBe(false);
    expect(webCtrl.canExportParquet()).toBe(false);
    const webExport = await webCtrl.exportParquet();
    expect(webExport).toBeNull();
    expect(webToasts.some((m) => m.includes('桌面端'))).toBe(true);
    expect(webCtrl.lastError()).toContain('桌面端');
    await webCtrl.dispose();

    // 3. Desktop host: cover success, cancel, and write-error paths cleanly.
    const desktopToasts: string[] = [];
    let nextExportBehavior: 'success' | 'cancel' | 'error' = 'success';
    const mockNativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      async startSweep(req): Promise<SweepResultV1> {
        const total = req.axes[0].count * req.axes[1].count;
        return {
          runId: req.runId,
          status: 'completed',
          axes: [
            { ...req.axes[0], values: Array.from({ length: req.axes[0].count }, (_, i) => req.axes[0].start + i) },
            { ...req.axes[1], values: Array.from({ length: req.axes[1].count }, (_, i) => req.axes[1].start + i) },
          ],
          metrics: req.metrics.map((metric) => ({ metric, values: new Float64Array(total) })),
          cellStatus: new Uint16Array(total),
          cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 1.5, limitAxle: null })),
          physicsConfigHash: 'a'.repeat(64),
          experimentConfigHash: 'b'.repeat(64),
          sweepRequestHash: 'c'.repeat(64),
          durationS: req.durationS,
          stepHz: req.stepHz,
          seed: req.seed,
          totalSteps: 100,
          activeSteps: 0,
          tailSteps: 0,
          sampleStride: 5,
          completedCount: total,
          error: null,
          baseRevisions: req.baseRevisions,
          baseInputEventSeq: req.baseInputEventSeq,
        };
      },
      async cancelSweep() {},
      async releaseResult() {},
      async exportParquet() {
        if (nextExportBehavior === 'success') {
          return { saved: true, path: '/tmp/ok.parquet', byteLength: 2048 };
        }
        if (nextExportBehavior === 'cancel') {
          return { saved: false, path: null, byteLength: 0 };
        }
        throw new ProtocolException('E_IO', 'disk full (ENOSPC)');
      },
      async dispose() {},
    };

    const desktopCtrl = createSweepController(
      {
        getClient: () => fakeLiveClient,
        getSpec: () => cfg.spec,
        getSetup: () => cfg.setup,
        getCondition: () => cfg.condition,
        getView: () => cfg.view,
        getRevisions: () => ({ geometryRevision: 1, setupRevision: 1 }),
        getPhysicsConfigHash: () => 'a'.repeat(64),
        getInputEventSeq: () => 0,
        onSweepApplied: () => undefined,
        showToast: (msg) => { desktopToasts.push(msg); },
      },
      { nativeSweepRunner: mockNativeRunner },
    );

    expect(desktopCtrl.isNativeBackend()).toBe(true);
    expect(desktopCtrl.canExportParquet()).toBe(true);
    desktopCtrl.setGridSize('16x16');
    const res = await desktopCtrl.startSweep({ durationS: 0.2 });
    expect(res?.status).toBe('completed');

    // (a) Success
    nextExportBehavior = 'success';
    const okRes = await desktopCtrl.exportParquet();
    expect(okRes).toEqual({ saved: true, path: '/tmp/ok.parquet', byteLength: 2048 });
    expect(desktopToasts.at(-1)).toContain('已导出 Parquet');
    expect(desktopCtrl.lastError()).toBeNull();

    // (b) User cancelled save dialog
    nextExportBehavior = 'cancel';
    const cancelRes = await desktopCtrl.exportParquet();
    expect(cancelRes).toEqual({ saved: false, path: null, byteLength: 0 });
    expect(desktopToasts.at(-1)).toContain('已取消 Parquet');
    expect(desktopCtrl.lastError()).toBeNull();

    // (c) Native write error -> caught, toasted, recorded in lastError, resolves null (no unhandled rejection!)
    nextExportBehavior = 'error';
    const errRes = await desktopCtrl.exportParquet();
    expect(errRes).toBeNull();
    expect(desktopToasts.at(-1)).toContain('Parquet 导出失败');
    expect(desktopToasts.at(-1)).toContain('ENOSPC');
    expect(desktopCtrl.lastError()).toContain('ENOSPC');

    await desktopCtrl.dispose();
  });
});
