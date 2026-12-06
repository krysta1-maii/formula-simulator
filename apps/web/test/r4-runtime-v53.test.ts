import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  FS01_REPLAY_MAGIC_BYTES, GZIP_MAGIC_BYTES, PhysicsWorkerClient,
  TELEMETRY_SAMPLE_OFFSETS, TELEMETRY_SAMPLE_WORD_COUNT, detectReplayContainerFormat,
  validateReplayExportResult, validateReplaySeriesData, validateSelfTestReport,
  validateStaticFeatures,
  type TransportPreference, type WorkerEndpoint, type WorkerResponse,
} from '@fs01/protocol';
import { makeConfig } from '../../../packages/protocol/test/fixtures';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { registerPooledSweepResult } from '../src/runtime/worker-client';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { compressDeterministicGzip, decompressGzipBounded } from '../src/runtime/wasm/replay-codec';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

async function waitUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for condition');
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

interface Harness {
  client: PhysicsWorkerClient;
  runtime: PhysicsWorkerRuntime;
  adapter: ReturnType<typeof createWasmPhysicsAdapter>;
  workerTransfers: Array<{ type: WorkerResponse['type']; transferCount: number }>;
  cleanup(): Promise<void>;
}

async function createRealHarness(transport: TransportPreference = 'transferable'): Promise<Harness> {
  const channel = new MessageChannel();
  const workerTransfers: Array<{ type: WorkerResponse['type']; transferCount: number }> = [];
  const workerHost: WorkerHost = {
    onmessage: null,
    postMessage(message, transfer = []) {
      const response = message as WorkerResponse;
      workerTransfers.push({ type: response.type, transferCount: transfer.length });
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
  const client = new PhysicsWorkerClient(clientEndpoint, {
    crossOriginIsolated: transport === 'shared',
    requestTimeoutMs: 15_000,
  });

  return {
    client,
    runtime,
    adapter,
    workerTransfers,
    async cleanup() {
      try {
        await client.dispose();
      } catch {
        // Ignore already-disposed cleanup errors.
      }
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe('Phase R4-0 v5.3 Worker runtime & real WASM integration', () => {
  it('populates and updates staticFeatures on BackendReady and ConfigAck', async () => {
    const h = await createRealHarness('transferable');
    try {
      const ready = await h.client.init({
        protocolVersion: 5,
        sessionId: 'v53-static-features',
        epoch: 1,
        config: makeConfig(),
        stepHz: 500,
        seed: 7,
        transport: 'transferable',
        recordReplay: true,
      });

      const sf = validateStaticFeatures(ready.staticFeatures);
      expect(sf.levelLoads).toHaveLength(4);
      const totalLoadN = sf.levelLoads.reduce((acc, v) => acc + v, 0);
      expect(sf.levelLoads.every((v) => v > 500)).toBe(true);
      expect(totalLoadN).toBeGreaterThan(5000);
      expect(sf.frequencies.heave).toBeGreaterThan(0.5);
      expect(sf.frequencies.roll).toBeGreaterThan(0.5);
      expect(sf.frequencies.pitch).toBeGreaterThan(0.5);
      expect(sf.frontRollStiffnessPct).toBeGreaterThan(0);
      expect(sf.frontRollStiffnessPct).toBeLessThan(100);
      expect(sf.downforceAt300N).toBeGreaterThan(0);
      expect(sf.dragAt300N).toBeGreaterThan(0);
      expect(sf.suspKinematicsSweep.front).toHaveLength(13);
      expect(sf.suspKinematicsSweep.rear).toHaveLength(13);
      expect(sf.suspKinematicsSweep.front[0]?.bumpMm).toBeCloseTo(-30, 6);
      expect(sf.suspKinematicsSweep.front[12]?.bumpMm).toBeCloseTo(30, 6);
      expect(sf.suspKinematicsSweep.front.every((p) => p.ok)).toBe(true);
      expect(sf.suspKinematicsSweep.rear.every((p) => p.ok)).toBe(true);

      const ack = await h.client.configure(
        { setup: { wheelRateF: ready.config.setup.wheelRateF * 1.4, arbFront: ready.config.setup.arbFront * 1.5 } },
        ready.revisions,
      );
      const sf2 = validateStaticFeatures(ack.staticFeatures);
      expect(sf2.frequencies.heave).toBeGreaterThan(sf.frequencies.heave);
      expect(sf2.frontRollStiffnessPct).toBeGreaterThan(sf.frontRollStiffnessPct);
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  it('runs all 30 self-tests (14 static + 16 dynamic) without polluting live state', async () => {
    const h = await createRealHarness('transferable');
    try {
      const ready = await h.client.init({
        protocolVersion: 5,
        sessionId: 'v53-selftests',
        epoch: 1,
        config: makeConfig(),
        stepHz: 500,
        seed: 11,
        transport: 'transferable',
        recordReplay: true,
      });
      await h.client.control('pause');
      await h.client.control('stepForward');
      const before = await h.client.captureSnapshot();

      const report = await h.client.runSelfTests({
        revisions: ready.revisions,
        physicsConfigHash: ready.physicsConfigHash,
      });
      validateSelfTestReport(report);
      expect(report.total).toBe(30);
      expect(report.staticCount).toBe(14);
      expect(report.dynamicCount).toBe(16);
      expect(report.passed).toBe(30);
      expect(report.allPass).toBe(true);
      expect(report.durationMs).toBeGreaterThanOrEqual(0);
      expect(report.tests.slice(0, 14).every((t) => t.group === 'static' && t.ok)).toBe(true);
      expect(report.tests.slice(14).every((t) => t.group === 'dynamic' && t.ok)).toBe(true);

      const after = await h.client.captureSnapshot();
      expect(after.replay).toEqual(before.replay);

      await expect(h.client.runSelfTests({
        revisions: { geometryRevision: 99, setupRevision: 99 },
      })).rejects.toMatchObject({ code: 'E_STALE_REVISION' });
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  for (const transport of ['transferable', 'shared'] as const) {
    it(`streams lossless 100 Hz telemetry at 0.05x, 0.25x, 1x, 2x over ${transport}`, async () => {
      const h = await createRealHarness(transport);
      try {
        const ready = await h.client.init({
          protocolVersion: 5,
          sessionId: `v53-telemetry-${transport}`,
          epoch: 1,
          config: makeConfig(),
          stepHz: 500,
          seed: 3,
          transport,
          recordReplay: true,
        });
        expect(ready.transport).toBe(transport);

        // Reject out-of-range playback rates.
        await expect(h.client.setPlaybackRate(0.01)).rejects.toMatchObject({ code: 'E_BAD_CONFIG' });
        await expect(h.client.setPlaybackRate(2.5)).rejects.toMatchObject({ code: 'E_BAD_CONFIG' });

        // Drain initial t=0 sample delivered right after init.
        await waitUntil(() => {
          const initial = h.client.drainTelemetrySamples();
          if (!initial) return false;
          expect(initial.droppedCount).toBe(0);
          expect(initial.sampleCount).toBe(1);
          expect(initial.words[TELEMETRY_SAMPLE_OFFSETS.sample_seq]).toBe(1);
          expect(initial.words[TELEMETRY_SAMPLE_OFFSETS.t]).toBe(0);
          return true;
        });

        let lastSampleSeq = 1;
        let lastStepCount = 0;
        const collectedCounts: Record<string, number> = {};

        const runPhase = async (rate: number, wallTicks: number): Promise<number> => {
          await h.client.setPlaybackRate(rate);
          expect(h.adapter.getPlaybackRate()).toBe(rate);
          const tickDt = 1 / 60;
          let expectedDrained = 0;
          for (let tick = 0; tick < wallTicks; tick += 1) {
            if (h.adapter.advance(tickDt) > 0) {
              h.runtime.publishLatest();
              expectedDrained += h.runtime.publishTelemetrySamples();
            }
          }
          let received = 0;
          if (expectedDrained > 0) {
            await waitUntil(() => {
              const batch = h.client.drainTelemetrySamples();
              if (!batch) return false;
              expect(batch.droppedCount).toBe(0);
              expect(batch.reset).toBe(false);
              expect(batch.experimentConfigHash).toBe(ready.experimentConfigHash);
              for (let i = 0; i < batch.sampleCount; i += 1) {
                const base = i * TELEMETRY_SAMPLE_WORD_COUNT;
                const seq = batch.words[base + TELEMETRY_SAMPLE_OFFSETS.sample_seq]!;
                const t = batch.words[base + TELEMETRY_SAMPLE_OFFSETS.t]!;
                const step = batch.words[base + TELEMETRY_SAMPLE_OFFSETS.step_count]!;
                expect(seq).toBe(lastSampleSeq + 1);
                expect(step).toBe(lastStepCount + 5);
                expect(t).toBeCloseTo(step / 500, 9);
                lastSampleSeq = seq;
                lastStepCount = step;
              }
              received += batch.sampleCount;
              return received >= expectedDrained;
            });
          }
          expect(received).toBe(expectedDrained);
          return received;
        };

        // 120 ticks at 60 Hz = 2.0 s wall time:
        // 0.05x -> ~0.10 s sim (~10 samples)
        // 0.25x -> ~0.50 s sim (~50 samples)
        // 1.0x  -> ~2.00 s sim (~200 samples)
        // 2.0x  -> ~4.00 s sim (~400 samples)
        collectedCounts['0.05x'] = await runPhase(0.05, 120);
        collectedCounts['0.25x'] = await runPhase(0.25, 120);
        collectedCounts['1x'] = await runPhase(1.0, 120);
        collectedCounts['2x'] = await runPhase(2.0, 120);

        expect(collectedCounts['0.05x']).toBeGreaterThanOrEqual(9);
        expect(collectedCounts['0.05x']).toBeLessThanOrEqual(11);
        expect(collectedCounts['0.25x']).toBeGreaterThanOrEqual(49);
        expect(collectedCounts['0.25x']).toBeLessThanOrEqual(51);
        expect(collectedCounts['1x']).toBeGreaterThanOrEqual(199);
        expect(collectedCounts['1x']).toBeLessThanOrEqual(201);
        expect(collectedCounts['2x']).toBeGreaterThanOrEqual(399);
        expect(collectedCounts['2x']).toBeLessThanOrEqual(401);

        // Verify telemetrySamples events used explicit Transferable lists.
        const telemetryMessages = h.workerTransfers.filter((m) => m.type === 'telemetrySamples');
        expect(telemetryMessages.length).toBeGreaterThan(0);
        expect(telemetryMessages.every((m) => m.transferCount === 1)).toBe(true);

        // Verify configure physics change resets the telemetry stream cleanly.
        const ack = await h.client.configure({ setup: { fuelMass: 35 } }, ready.revisions);
        await waitUntil(() => {
          const batch = h.client.drainTelemetrySamples();
          if (!batch) return false;
          expect(batch.reset).toBe(true);
          expect(batch.experimentConfigHash).toBe(ack.experimentConfigHash);
          expect(batch.sampleCount).toBe(1);
          expect(batch.words[TELEMETRY_SAMPLE_OFFSETS.sample_seq]).toBe(1);
          return true;
        });
      } finally {
        await h.cleanup();
      }
    }, 30_000);
  }

  it('round-trips raw/gzip .fs01replay & CSV with Transferable, cache bypass, and zero live pollution', async () => {
    const h = await createRealHarness('transferable');
    try {
      const ready = await h.client.init({
        protocolVersion: 5,
        sessionId: 'v53-replay-roundtrip',
        epoch: 1,
        config: makeConfig(),
        stepHz: 500,
        seed: 19,
        transport: 'transferable',
        recordReplay: true,
      });
      await h.client.control('pause');
      await h.client.setInput({ throttle: 0.35, steerDeg: 1.5 });
      for (let i = 0; i < 8; i += 1) {
        await h.client.control('stepForward');
      }

      const beforeLive = await h.client.captureSnapshot();
      const runtimeCacheBefore = h.runtime.cachedResponseCount;
      const clientCacheBefore = h.client.cachedResponseCount;

      // 1. Export raw FS01RPL5, deterministic gzip FS01RPL5, and CSV.
      const rawExport = await h.client.exportReplay({ format: 'fs01replay', compression: 'none' });
      validateReplayExportResult(rawExport);
      expect(rawExport.format).toBe('fs01replay');
      expect(rawExport.compression).toBe('none');
      expect(rawExport.sampleCount).toBe(9); // t=0 + 8 stepForward
      expect(rawExport.physicsConfigHash).toBe(ready.physicsConfigHash);
      expect(rawExport.experimentConfigHash).toBe(ready.experimentConfigHash);
      const rawBytes = new Uint8Array(rawExport.data);
      expect(detectReplayContainerFormat(rawBytes)).toBe('raw');
      expect(Array.from(rawBytes.slice(0, 8))).toEqual([...FS01_REPLAY_MAGIC_BYTES]);

      const gzipExport = await h.client.exportReplay({ format: 'fs01replay', compression: 'gzip' });
      validateReplayExportResult(gzipExport);
      expect(gzipExport.format).toBe('fs01replay');
      expect(gzipExport.compression).toBe('gzip');
      expect(gzipExport.sampleCount).toBe(9);
      expect(gzipExport.byteLength).toBeLessThan(rawExport.byteLength);
      const gzipBytes = new Uint8Array(gzipExport.data);
      expect(detectReplayContainerFormat(gzipBytes)).toBe('gzip');
      expect(gzipBytes[0]).toBe(GZIP_MAGIC_BYTES[0]);
      expect(gzipBytes[1]).toBe(GZIP_MAGIC_BYTES[1]);
      expect(gzipBytes[2]).toBe(0x08);
      expect(gzipBytes[3]).toBe(0x00);
      // Deterministic RFC 1952 header: MTIME === 0, OS === 3 (Unix)
      expect(gzipBytes[4]).toBe(0);
      expect(gzipBytes[5]).toBe(0);
      expect(gzipBytes[6]).toBe(0);
      expect(gzipBytes[7]).toBe(0);
      expect(gzipBytes[9]).toBe(3);

      // Deterministic gzip check on identical raw bytes.
      const gzipRepeat = new Uint8Array(await compressDeterministicGzip(rawBytes));
      const gzipRepeat2 = new Uint8Array(await compressDeterministicGzip(rawBytes));
      expect(gzipRepeat).toEqual(gzipRepeat2);

      // CSV export check.
      const csvExport = await h.client.exportReplay({ format: 'csv', compression: 'none' });
      validateReplayExportResult(csvExport);
      expect(csvExport.format).toBe('csv');
      expect(csvExport.compression).toBe('none');
      expect(csvExport.mimeType).toBe('text/csv;charset=utf-8');
      expect(csvExport.sampleCount).toBe(9);
      const csvText = new TextDecoder().decode(csvExport.data);
      const csvLines = csvText.trim().split('\n');
      expect(csvLines).toHaveLength(10); // header + 9 samples
      expect(csvLines[0]?.startsWith('sample_seq,t,step_count,segment,flags,')).toBe(true);

      // 2. Open live-ring and read its 100 Hz series as ground truth.
      const liveReplay = await h.client.openReplay({ source: 'live-ring', initialSampleIndex: null });
      const liveSeries = await h.client.readReplaySeries(liveReplay.replaySessionId);
      validateReplaySeriesData(liveSeries);
      expect(liveSeries.sampleCount).toBe(9);
      expect(liveSeries.stride).toBe(TELEMETRY_SAMPLE_WORD_COUNT);
      expect(liveSeries.inputEvents).toHaveLength(1);
      const liveWords = new Float64Array(liveSeries.words);
      await h.client.closeReplay(liveReplay.replaySessionId);

      // 3. Open raw FS01RPL5 via Transferable, verify buffer detached on caller, read series, seek, close.
      const rawTransferCopy = rawExport.data.slice(0);
      const rawOpened = await h.client.openReplay({
        source: 'fs01replay',
        data: rawTransferCopy,
        expectedPhysicsConfigHash: ready.physicsConfigHash,
        expectedExperimentConfigHash: ready.experimentConfigHash,
      });
      expect(rawTransferCopy.byteLength).toBe(0); // Detachment proves Transferable handoff!
      expect(rawOpened.source).toBe('fs01replay');
      expect(rawOpened.sampleCount).toBe(9);
      const rawSeries = await h.client.readReplaySeries(rawOpened.replaySessionId);
      validateReplaySeriesData(rawSeries);
      expect(Array.from(new Float64Array(rawSeries.words))).toEqual(Array.from(liveWords));
      const soughtRaw = await h.client.seekReplay(rawOpened.replaySessionId, 0);
      expect(soughtRaw.sampleIndex).toBe(0);
      expect(soughtRaw.t).toBe(0);
      await h.client.closeReplay(rawOpened.replaySessionId);

      // 4. Open gzip FS01RPL5 via Transferable, read series, verify bit-exact match, close.
      const gzipTransferCopy = gzipExport.data.slice(0);
      const gzipOpened = await h.client.openReplay({
        source: 'fs01replay',
        data: gzipTransferCopy,
        expectedPhysicsConfigHash: ready.physicsConfigHash,
        expectedExperimentConfigHash: ready.experimentConfigHash,
      });
      expect(gzipTransferCopy.byteLength).toBe(0);
      expect(gzipOpened.source).toBe('fs01replay');
      expect(gzipOpened.sampleCount).toBe(9);
      const gzipSeries = await h.client.readReplaySeries(gzipOpened.replaySessionId);
      validateReplaySeriesData(gzipSeries);
      expect(Array.from(new Float64Array(gzipSeries.words))).toEqual(Array.from(liveWords));
      await h.client.closeReplay(gzipOpened.replaySessionId);

      // 5. Verify cache bypass on BOTH Worker runtime and client!
      // Only non-bypass calls (3x closeReplay + 1x seekReplay) may enter caches;
      // NONE of replayExport (3x), replayOpen (3x), replaySeries (3x) may be cached!
      const expectedCachedAdds = 4; // 3x replayClose + 1x replaySeek
      expect(h.runtime.cachedResponseCount).toBe(runtimeCacheBefore + expectedCachedAdds);
      expect(h.client.cachedResponseCount).toBe(clientCacheBefore + expectedCachedAdds);

      // Verify Worker postMessage used explicit Transferable lists for replayExported and replaySeriesResult.
      const exportTransfers = h.workerTransfers.filter((m) => m.type === 'replayExported');
      expect(exportTransfers).toHaveLength(3);
      expect(exportTransfers.every((m) => m.transferCount === 1)).toBe(true);
      const seriesTransfers = h.workerTransfers.filter((m) => m.type === 'replaySeriesResult');
      expect(seriesTransfers).toHaveLength(3);
      expect(seriesTransfers.every((m) => m.transferCount === 1)).toBe(true);

      // 6. Verify error handling (corrupt magic, corrupt gzip, gzip with wrong inner magic, bomb cap).
      await expect(h.client.openReplay({
        source: 'fs01replay',
        data: new Uint8Array([0x01, 0x02, 0x03, 0x04]).buffer,
        expectedPhysicsConfigHash: null,
        expectedExperimentConfigHash: null,
      })).rejects.toMatchObject({ code: 'E_REPLAY_INCOMPATIBLE' });

      await expect(h.client.openReplay({
        source: 'fs01replay',
        data: new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xff]).buffer,
        expectedPhysicsConfigHash: null,
        expectedExperimentConfigHash: null,
      })).rejects.toMatchObject({ code: 'E_REPLAY_INCOMPATIBLE' });

      const nonReplayGzip = await compressDeterministicGzip(new TextEncoder().encode('NOT_A_REPLAY_PAYLOAD'));
      await expect(h.client.openReplay({
        source: 'fs01replay',
        data: nonReplayGzip,
        expectedPhysicsConfigHash: null,
        expectedExperimentConfigHash: null,
      })).rejects.toMatchObject({ code: 'E_REPLAY_INCOMPATIBLE' });

      // Bounded decompression cap check (prevents gzip bomb OOM).
      await expect(decompressGzipBounded(gzipBytes, 64)).rejects.toMatchObject({
        code: 'E_REPLAY_INCOMPATIBLE',
      });

      // 7. Verify zero live state pollution after all exports, opens, seeks, reads, and rejected files.
      const afterLive = await h.client.captureSnapshot();
      expect(afterLive.replay).toEqual(beforeLive.replay);
      expect(Array.from(new Float64Array(afterLive.frame.core).slice(1)))
        .toEqual(Array.from(new Float64Array(beforeLive.frame.core).slice(1)));
      expect(Array.from(new Float64Array(afterLive.frame.extension)))
        .toEqual(Array.from(new Float64Array(beforeLive.frame.extension)));
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  it('preserves SharedArrayBuffer frameSeq lockstep after failed replay seeks/steps (R4-F02)', async () => {
    const h = await createRealHarness('shared');
    try {
      await h.client.init({
        protocolVersion: 5,
        sessionId: 'r4-f02-sab-lockstep',
        epoch: 1,
        config: makeConfig(),
        stepHz: 500,
        seed: 1,
        transport: 'shared',
        recordReplay: true,
      });
      await h.client.control('pause');
      await h.client.control('stepForward');
      await h.client.control('stepForward');
      await h.client.control('reset');
      await h.client.control('stepForward');

      const opened = await h.client.openReplay({ source: 'live-ring', initialSampleIndex: null });
      expect(opened.sampleCount).toBeGreaterThanOrEqual(4);
      // Out-of-bounds seek and stepForward past the end must fail WITHOUT advancing frameSeq
      await expect(h.client.seekReplay(opened.replaySessionId, 99_999))
        .rejects.toMatchObject({ code: 'E_BAD_SEQUENCE' });
      await expect(h.client.control('stepForward'))
        .rejects.toMatchObject({ code: 'E_BAD_SEQUENCE' });

      // Subsequent valid seek and closeReplay MUST stay strictly locked with SAB serial!
      const sought = await h.client.seekReplay(opened.replaySessionId, 0);
      expect(sought.sampleIndex).toBe(0);
      await expect(h.client.control('stepBackward'))
        .rejects.toMatchObject({ code: 'E_BAD_SEQUENCE' });
      await h.client.closeReplay(opened.replaySessionId);
      expect(h.client.isReady).toBe(true);
      expect(h.client.isRunning).toBe(false);
      const frame = h.client.readLatestFrame();
      expect(frame).not.toBeNull();
      frame?.release();
    } finally {
      await h.cleanup();
    }
  }, 20_000);

  it('rejects malicious deep-nested CBOR with E_SNAPSHOT_INVALID instead of stack overflow (R4-F08)', async () => {
    const h = await createRealHarness('transferable');
    try {
      await h.client.init({
        protocolVersion: 5,
        sessionId: 'r4-f08-cbor-depth',
        epoch: 1,
        config: makeConfig(),
        stepHz: 500,
        seed: 2,
        transport: 'transferable',
        recordReplay: true,
      });
      await h.client.control('pause');
      await h.client.setInput({
        excitation: {
          kind: 'kerbStrike',
          startTime: null,
          duration: 1.2,
          loop: false,
          loopMode: 'reset',
          cycleCount: 1,
          params: {},
        },
      });
      await h.client.control('stepForward');
      const exported = await h.client.exportReplay({ format: 'fs01replay', compression: 'none' });
      const raw = new Uint8Array(exported.data);
      // Locate "defaultRegime" key followed by its 1-byte value (null 0xf6) and inject 30,000 nested 0x81 arrays
      const needle = new TextEncoder().encode('defaultRegime');
      let pos = -1;
      for (let i = 0; i <= raw.length - needle.length; i += 1) {
        let match = true;
        for (let j = 0; j < needle.length; j += 1) {
          if (raw[i + j] !== needle[j]) { match = false; break; }
        }
        if (match) { pos = i + needle.length; break; }
      }
      expect(pos).toBeGreaterThan(0);
      const prefix = raw.slice(0, pos);
      const suffix = raw.slice(pos + 1); // replace 1-byte null with 30,000 * 0x81 + 0xf6
      const malicious = new Uint8Array(prefix.length + 30_001 + suffix.length);
      malicious.set(prefix, 0);
      malicious.fill(0x81, prefix.length, prefix.length + 30_000);
      malicious[prefix.length + 30_000] = 0xf6;
      malicious.set(suffix, prefix.length + 30_001);

      await expect(h.client.openReplay({
        source: 'fs01replay',
        data: malicious.buffer,
        expectedPhysicsConfigHash: null,
        expectedExperimentConfigHash: null,
      })).rejects.toMatchObject({ code: 'E_SNAPSHOT_INVALID' });
      expect(h.client.isReady).toBe(true);
    } finally {
      await h.cleanup();
    }
  }, 20_000);

  it('zero memory.grow during sustained hot-path burst stepping without draining (R4-F09)', async () => {
    const h = await createRealHarness('shared');
    try {
      await h.client.init({
        protocolVersion: 5,
        sessionId: 'r4-f09-zero-grow',
        epoch: 1,
        config: makeConfig(),
        stepHz: 500,
        seed: 3,
        transport: 'shared',
        recordReplay: true,
      });
      // Advance 65+ seconds in 1/60s hot-path ticks (> 6,500 telemetry samples, past full 6,000 wraparound)
      // WITHOUT draining telemetry samples. Any memory.grow inside plan_step throws E_INTERNAL!
      let totalSubsteps = 0;
      for (let tick = 0; tick < 3950; tick += 1) {
        totalSubsteps += h.adapter.advance(1 / 60);
      }
      expect(totalSubsteps).toBeGreaterThan(32_000);
      expect(h.client.isReady).toBe(true);
      const drained = h.adapter.drainTelemetrySamples();
      expect(drained).not.toBeNull();
      expect(drained!.sampleCount).toBe(6000);
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  it('supports serialized registerSweepResult, staticFeatures on sweepApply, closeReplay revision/running sync, and live-ring CSV during file replay (R4-F07/F14/F22/F30/F32)', async () => {
    const h = await createRealHarness('transferable');
    try {
      const ready = await h.client.init({
        protocolVersion: 5,
        sessionId: 'r4-f07-f14-f22-f30-f32',
        epoch: 1,
        config: makeConfig(),
        stepHz: 500,
        seed: 5,
        transport: 'transferable',
        recordReplay: true,
      });
      expect(h.client.isRunning).toBe(true);
      await h.client.control('pause');
      expect(h.client.isRunning).toBe(false);
      await h.client.control('stepForward');
      await h.client.control('stepForward');

      // Export a file at revisions {0,0}, then configure to bump setupRevision to 1
      const fileExp = await h.client.exportReplay({ format: 'fs01replay', compression: 'none' });
      const cfgAck = await h.client.configure(
        { setup: { fuelMass: 65 } },
        ready.revisions,
      );
      expect(cfgAck.revisions.setupRevision).toBe(1);
      await h.client.control('play');
      expect(h.client.isRunning).toBe(true);

      // Open external replay (revisions {0,0}) while running=true
      const openedExt = await h.client.openReplay({
        source: 'fs01replay',
        data: fileExp.data.slice(0),
        expectedPhysicsConfigHash: null,
        expectedExperimentConfigHash: null,
      });
      expect(h.client.revisions.setupRevision).toBe(0);
      expect(h.client.isRunning).toBe(false);

      // R4-F32: live-ring CSV export MUST succeed directly even while external file replay is open!
      const liveCsv = await h.client.exportReplay({ format: 'csv', source: 'live-ring' });
      expect(liveCsv.format).toBe('csv');
      expect(liveCsv.physicsConfigHash).toBe(cfgAck.physicsConfigHash);
      expect(liveCsv.sampleCount).toBeGreaterThanOrEqual(1);

      // R4-F14 & R4-F30: closeReplay restores BOTH live revisions {0,1} AND running=true!
      await h.client.closeReplay(openedExt.replaySessionId);
      expect(h.client.revisions).toEqual(cfgAck.revisions);
      expect(h.client.isRunning).toBe(true);

      // R4-F07 & R4-F22: registerPooledSweepResult via serialized protocol + sweepApply returns refreshed staticFeatures
      const sweepReq = {
        runId: 'r4-f07-f22-run',
        base: {
          spec: cfgAck.config.spec,
          setup: cfgAck.config.setup,
          condition: cfgAck.config.condition,
          input: cfgAck.config.input,
        },
        baseRevisions: cfgAck.revisions,
        baseInputEventSeq: cfgAck.inputEventSeq,
        axes: [
          { path: 'setup.wheelRateF' as const, start: 180, end: 240, count: 16 },
          { path: 'setup.wheelRateR' as const, start: 140, end: 200, count: 16 },
        ] as [
          { path: 'setup.wheelRateF'; start: number; end: number; count: number },
          { path: 'setup.wheelRateR'; start: number; end: number; count: number },
        ],
        metrics: ['minRideHeightMm' as const],
        durationS: 0.2,
        stepHz: 500 as const,
        seed: 5,
        tailPolicy: 'preset' as const,
      };
      const template = h.adapter.sweepTemplate(sweepReq);
      // Populate cell 0 using the real detached WASM kernel so applySweepCell matches bit-exact
      const gridId = await h.client.prepareSweepGrid(
        sweepReq, cfgAck.physicsConfigHash, cfgAck.experimentConfigHash,
      );
      const words = await h.client.runSweepCellFast(gridId, 0, 1);
      await h.client.disposeSweepGrid(gridId);
      template.status = 'completed';
      template.completedCount = 256;
      template.cellStatus[0] = words[0]!;
      template.cellTrim[0] = {
        achievedLatG: words[1]!,
        maxLatG: words[2]!,
        limitAxle: words[3] === 1 ? 'front' : words[3] === 2 ? 'rear' : null,
      };
      template.metrics[0]!.values[0] = words[4]!;
      for (let i = 1; i < 256; i += 1) {
        template.cellStatus[i] = 4; // skipped
        template.cellTrim[i] = { achievedLatG: Number.NaN, maxLatG: Number.NaN, limitAxle: null };
        template.metrics[0]!.values[i] = Number.NaN;
      }

      await registerPooledSweepResult(h.client, sweepReq, template);
      const applyAck = await h.client.applySweepCell({
        runId: sweepReq.runId,
        cellIndex: 0,
        expected: {
          revisions: cfgAck.revisions,
          physicsConfigHash: cfgAck.physicsConfigHash,
        },
      });
      expect(applyAck.staticFeatures).toBeDefined();
      validateStaticFeatures(applyAck.staticFeatures!);
      expect(applyAck.staticFeatures!.frequencies.heave)
        .not.toBe(cfgAck.staticFeatures.frequencies.heave);
      expect(applyAck.metrics).toEqual([words[4]!]);
    } finally {
      await h.cleanup();
    }
  }, 30_000);
});
