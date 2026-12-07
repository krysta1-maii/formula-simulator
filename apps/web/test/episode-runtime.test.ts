import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  WORKER_PROTOCOL,
  createEmptyExcitationProgram,
  createLinearPiecewiseCurve,
  decodeEpisodeBundle,
  evaluateEpisodeFrameAtTime,
  validateEpisodeProgressChunk,
  validateSelfTestReport,
  validateStaticFeatures,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type ReplayExportResult,
  type SelfTestReport,
  type WorkerEndpoint,
  type WorkerRequest,
  type WorkerRequestType,
} from '@fs01/protocol';
import { makeInit, makeReady } from '../../../packages/protocol/test/fixtures';
import {
  createEpisodeWorkerClient,
  solveEpisodeBundle,
  solveEpisodeBundleDesktop,
  solveEpisodeBundleWasm,
} from '../src/runtime/episode-client';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

const baseConfig = makeReady('transferable').config;

function makeDynamicRoadProgram(spanS = 1.0, tailS = 0.2) {
  const prog = createEmptyExcitationProgram('time_t', spanS);
  prog.startTime = 0;
  prog.tailDurationS = tailS;
  const bump = {
    keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 22 }],
    clampOutside: false,
  };
  prog.road = {
    dispatchMode: 'left',
    corners: [bump, null, bump, null],
  };
  return prog;
}

function makeEpisodeRequest(overrides: Partial<EpisodeSolveRequest> = {}): EpisodeSolveRequest {
  return {
    episodeEpoch: 1,
    tracks: [
      {
        id: 'baseline',
        label: 'Baseline',
        spec: { ...baseConfig.spec },
        setup: { ...baseConfig.setup },
      },
    ],
    condition: {
      ...baseConfig.condition,
      venue: 'provingGround',
      regime: 'cruise',
      speedKph: 160,
      speedHold: true,
    },
    program: null,
    input: null,
    durationS: null,
    stepHz: 500,
    seed: 0,
    chunkSamples: 50,
    ...overrides,
  };
}

function createConnectedEpisodeWorker() {
  const channel = new MessageChannel();
  const workerHost: WorkerHost = {
    onmessage: null,
    postMessage(message, transfer = []) {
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

  return { adapter, runtime, client, cleanup };
}

describe('M1 EpisodeBundle solver, FS02 protocol compatibility, and Worker preemption', () => {
  it('solves SteadyTrim N=1 cleanly, decodes via @fs01/protocol, and handles empty channel wrappers', async () => {
    const bindings = await bindingsPromise;
    const emptyWrappers = createEmptyExcitationProgram('time_t', 4.0);
    emptyWrappers.road = { dispatchMode: 'all', corners: [null, null, null, null] };
    emptyWrappers.grip = { dispatchMode: 'all', corners: [null, null, null, null] };
    emptyWrappers.aero = { clScale: null, copDeltaPct: null };
    emptyWrappers.driver = { steerDeg: null, throttle: null, brake: null };

    const req = makeEpisodeRequest({
      episodeEpoch: 7,
      program: emptyWrappers,
    });
    const started = performance.now();
    const bundle = await solveEpisodeBundleWasm(req, bindings);
    const elapsedMs = performance.now() - started;

    expect(bundle.version).toBe(1);
    expect(bundle.episodeEpoch).toBe(7);
    expect(bundle.mode).toBe('steady_trim');
    expect(bundle.sourceKind).toBe('live-experiment');
    expect(bundle.stepHz).toBe(500);
    expect(bundle.sampleHz).toBe(100);
    expect(bundle.frameStride).toBe(174);
    expect(bundle.telemetryStride).toBe(84);
    expect(bundle.tracks).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(250);

    const track = bundle.tracks[0]!;
    expect(track.sampleCount).toBe(1);
    expect(track.activeDurationS).toBe(0);
    expect(track.totalDurationS).toBe(0);
    expect(track.truncatedByStop).toBe(false);
    expect(track.truncatedDistanceM).toBeNull();
    expect(track.divergedAtSample).toBeNull();
    expect(track.failureReason).toBeNull();
    expect(track.framesF64).toHaveLength(FRAME_PAIR_WORD_COUNT);
    expect(track.telemetryF64).toHaveLength(TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(track.framesF64[0]).toBe(1);
    expect(track.framesF64[1]).toBe(0);
    expect(track.geometrySnapshot.spec.wheelbase).toBe(baseConfig.spec.wheelbase);
    expect(track.geometrySnapshot.setup.tireCompound).toBe(baseConfig.setup.tireCompound);
    expect(track.geometrySnapshot.venue).toBe('provingGround');
    expect(track.staticFeatures).not.toBeNull();
    validateStaticFeatures(track.staticFeatures, 'steadyTrim.staticFeatures');
    expect(track.summary).not.toBeNull();
    expect(track.summary!.samples).toBe(1);

    // Frame evaluator from @fs01/protocol works directly on Rust-generated FS02 frames.
    const outCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const outExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    evaluateEpisodeFrameAtTime(track.framesF64, track.sampleCount, 100, 0, true, outCore, outExt);
    expect(outCore[0]).toBe(1);
    expect(outCore[1]).toBe(0);
  });

  it('produces bit-for-bit identical frames and telemetry between chunked stepping and single-shot batch', async () => {
    const bindings = await bindingsPromise;
    const prog = makeDynamicRoadProgram(0.6, 0.2);
    const tracks = [
      { id: 'soft', label: 'Soft', spec: { ...baseConfig.spec }, setup: { ...baseConfig.setup, wheelRateF: 105 } },
      { id: 'stiff', label: 'Stiff', spec: { ...baseConfig.spec }, setup: { ...baseConfig.setup, wheelRateF: 230 } },
    ];

    const streamedFrames = [new Map<number, Float64Array>(), new Map<number, Float64Array>()];
    const streamedTel = [new Map<number, Float64Array>(), new Map<number, Float64Array>()];
    const chunks: EpisodeProgressChunk[] = [];

    const chunked = await solveEpisodeBundleWasm(
      makeEpisodeRequest({ episodeEpoch: 10, tracks, program: prog, chunkSamples: 19 }),
      bindings,
      (chunk) => {
        validateEpisodeProgressChunk(chunk);
        chunks.push(chunk);
        if (chunk.framesBuffer) {
          streamedFrames[chunk.trackIndex]!.set(chunk.startSampleIndex, new Float64Array(chunk.framesBuffer));
        }
        if (chunk.telemetryBuffer) {
          streamedTel[chunk.trackIndex]!.set(chunk.startSampleIndex, new Float64Array(chunk.telemetryBuffer));
        }
      },
    );

    const singleShot = await solveEpisodeBundleWasm(
      makeEpisodeRequest({ episodeEpoch: 10, tracks, program: prog, chunkSamples: 6001 }),
      bindings,
    );

    expect(chunks.length).toBeGreaterThanOrEqual(8);
    expect(chunked.mode).toBe('dynamic');
    expect(chunked.tracks).toHaveLength(2);
    expect(singleShot.tracks).toHaveLength(2);

    for (let t = 0; t < 2; t += 1) {
      const a = chunked.tracks[t]!;
      const b = singleShot.tracks[t]!;
      expect(a.sampleCount).toBe(81);
      expect(a.sampleCount).toBe(b.sampleCount);
      expect(a.activeDurationS).toBeCloseTo(0.6, 12);
      expect(a.totalDurationS).toBeCloseTo(0.8, 12);

      // Bit-for-bit equality between chunked FS02 and single-shot FS02.
      const aFrameBits = new BigUint64Array(a.framesF64.buffer, a.framesF64.byteOffset, a.framesF64.length);
      const bFrameBits = new BigUint64Array(b.framesF64.buffer, b.framesF64.byteOffset, b.framesF64.length);
      expect(aFrameBits).toEqual(bFrameBits);

      const aTelBits = new BigUint64Array(a.telemetryF64.buffer, a.telemetryF64.byteOffset, a.telemetryF64.length);
      const bTelBits = new BigUint64Array(b.telemetryF64.buffer, b.telemetryF64.byteOffset, b.telemetryF64.length);
      expect(aTelBits).toEqual(bTelBits);

      // Streaming incremental buffers match final FS02 payload bit-for-bit.
      let coveredSamples = 0;
      for (const [startIdx, slice] of streamedFrames[t]!.entries()) {
        const count = slice.length / FRAME_PAIR_WORD_COUNT;
        coveredSamples += count;
        const expected = a.framesF64.subarray(
          startIdx * FRAME_PAIR_WORD_COUNT,
          (startIdx + count) * FRAME_PAIR_WORD_COUNT,
        );
        expect(new BigUint64Array(slice.buffer, slice.byteOffset, slice.length)).toEqual(
          new BigUint64Array(expected.buffer, expected.byteOffset, expected.length),
        );
      }
      expect(coveredSamples).toBe(a.sampleCount);
      for (const [startIdx, slice] of streamedTel[t]!.entries()) {
        const count = slice.length / TELEMETRY_SAMPLE_V6_WORD_COUNT;
        const expected = a.telemetryF64.subarray(
          startIdx * TELEMETRY_SAMPLE_V6_WORD_COUNT,
          (startIdx + count) * TELEMETRY_SAMPLE_V6_WORD_COUNT,
        );
        expect(new BigUint64Array(slice.buffer, slice.byteOffset, slice.length)).toEqual(
          new BigUint64Array(expected.buffer, expected.byteOffset, expected.length),
        );
      }
    }
  });

  it('populates truncatedByStop and truncatedDistanceM for distance-domain braking', async () => {
    const bindings = await bindingsPromise;
    const prog = createEmptyExcitationProgram('distance_x', 500);
    prog.startTime = 0;
    prog.tailDurationS = 0.2;
    prog.driver = {
      steerDeg: null,
      throttle: null,
      brake: createLinearPiecewiseCurve(0, 0.9, 500, 0.9, 'linear'),
    };
    const bundle = await solveEpisodeBundleWasm(
      makeEpisodeRequest({
        episodeEpoch: 11,
        condition: {
          ...baseConfig.condition,
          venue: 'provingGround',
          regime: 'cruise',
          speedKph: 100,
          speedHold: false,
        },
        program: prog,
      }),
      bindings,
    );
    const track = bundle.tracks[0]!;
    expect(track.truncatedByStop).toBe(true);
    expect(track.truncatedDistanceM).not.toBeNull();
    expect(track.truncatedDistanceM!).toBeGreaterThan(1);
    expect(track.truncatedDistanceM!).toBeLessThan(500);
    expect(track.activeDurationS).toBeLessThanOrEqual(track.totalDurationS + 1e-12);
  });

  it('preempts an in-flight dynamic solve when a newer episodeEpoch arrives and supports explicit cancel', async () => {
    const { runtime, client, cleanup } = createConnectedEpisodeWorker();
    try {
      const longProgram = makeDynamicRoadProgram(10.0, 1.0); // 1101 samples
      const shortProgram = makeDynamicRoadProgram(0.3, 0.1); // 41 samples

      let epoch1ProgressCount = 0;
      let epoch2Promise: ReturnType<typeof client.solve> | null = null;

      const epoch1Promise = client.solve(
        makeEpisodeRequest({
          episodeEpoch: 1,
          program: longProgram,
          chunkSamples: 50,
        }),
        {
          onProgress: () => {
            epoch1ProgressCount += 1;
            if (epoch1ProgressCount === 1 && !epoch2Promise) {
              // Preempt epoch 1 immediately with epoch 2 while epoch 1 is yielding between chunks!
              epoch2Promise = client.solve(
                makeEpisodeRequest({
                  episodeEpoch: 2,
                  program: shortProgram,
                  chunkSamples: 20,
                }),
              );
            }
          },
        },
      );

      const res1 = await epoch1Promise;
      expect(res1.cancelled).toBe(true);
      expect(res1.episodeEpoch).toBe(1);
      expect(epoch1ProgressCount).toBeGreaterThanOrEqual(1);
      expect(epoch1ProgressCount).toBeLessThan(15);

      expect(epoch2Promise).not.toBeNull();
      const res2 = await epoch2Promise!;
      expect(res2.cancelled).toBe(false);
      if (!res2.cancelled) {
        expect(res2.status).toBe('ready');
        expect(res2.bundle.episodeEpoch).toBe(2);
        expect(res2.bundle.tracks[0]!.sampleCount).toBe(41);
      }

      // Now test explicit episodeCancel mid-solve.
      let epoch3Chunks = 0;
      let cancelPromise: ReturnType<typeof client.cancel> | null = null;
      const epoch3Promise = client.solve(
        makeEpisodeRequest({
          episodeEpoch: 3,
          program: longProgram,
          chunkSamples: 50,
        }),
        {
          onProgress: () => {
            epoch3Chunks += 1;
            if (epoch3Chunks === 1 && !cancelPromise) {
              cancelPromise = client.cancel(3);
            }
          },
        },
      );

      const [res3, cancelAck] = await Promise.all([
        epoch3Promise,
        new Promise<Awaited<ReturnType<typeof client.cancel>>>((resolve, reject) => {
          const check = () => {
            if (cancelPromise) cancelPromise.then(resolve, reject);
            else setTimeout(check, 2);
          };
          check();
        }),
      ]);
      expect(res3.cancelled).toBe(true);
      expect(cancelAck).toEqual({ episodeEpoch: 3, cancelled: true });
      expect(epoch3Chunks).toBeLessThan(15);

      // Episode solves carry Transferable payloads and must bypass response cache.
      expect(runtime.cachedResponseCount).toBeLessThanOrEqual(4);
    } finally {
      await cleanup();
    }
  }, 20_000);

  it('round-trips raw and gzip .fs01replay directly into read-only FS02 EpisodeBundle with configSnapshot', async () => {
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
    let seq = 0;
    const req = (type: WorkerRequestType, payload: unknown): WorkerRequest => ({
      protocol: WORKER_PROTOCOL,
      sessionId: 'replay-src',
      seq: ++seq,
      requestId: `src-${seq}`,
      epoch: 1,
      type,
      payload,
    });
    const init = makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    });
    init.config.setup.wheelRateF = 185;
    init.config.setup.arbFront = 72;
    init.config.condition.venue = 'provingGround';
    init.config.condition.regime = 'cruise';
    init.config.condition.speedKph = 150;
    init.config.condition.speedHold = true;
    await adapter.initialize(init);
    // Advance five 10ms intervals cleanly (5 * 5 = 25 substeps -> 6 total 100Hz samples).
    for (let k = 0; k < 5; k += 1) {
      expect(adapter.advance(0.01)).toBe(5);
    }

    const rawExport = await adapter.execute(req('replayExport', {
      format: 'fs01replay',
      compression: 'none',
      source: 'live-ring',
    })) as ReplayExportResult;
    const gzipExport = await adapter.execute(req('replayExport', {
      format: 'fs01replay',
      compression: 'gzip',
      source: 'live-ring',
    })) as ReplayExportResult;
    adapter.dispose();

    const { client, cleanup } = createConnectedEpisodeWorker();
    try {
      const decodedRaw = await client.decodeReplay({
        episodeEpoch: 41,
        data: rawExport.data,
        fileName: 'monza-raw.fs01replay',
      });
      expect(decodedRaw.status).toBe('ready');
      expect(decodedRaw.bundle.episodeEpoch).toBe(41);
      expect(decodedRaw.bundle.sourceKind).toBe('imported-file');
      expect(decodedRaw.bundle.mode).toBe('dynamic');
      const trRaw = decodedRaw.bundle.tracks[0]!;
      expect(trRaw.label).toBe('monza-raw.fs01replay');
      expect(trRaw.sampleCount).toBe(6);
      expect(trRaw.geometrySnapshot.setup.arbFront).toBe(72);
      expect(trRaw.geometrySnapshot.configSnapshot?.setup.wheelRateF).toBe(185);
      expect(trRaw.staticFeatures).not.toBeNull();
      expect(trRaw.summary).not.toBeNull();
      // Replay bit (1 << 9) is set in solver_flags on imported replay frames.
      expect((trRaw.framesF64[4]! & (1 << 9))).not.toBe(0);

      const decodedGzip = await client.decodeReplay({
        episodeEpoch: 42,
        data: gzipExport.data,
        fileName: 'monza-gz.fs01replay',
      });
      expect(decodedGzip.bundle.sourceKind).toBe('imported-file');
      expect(decodedGzip.bundle.tracks[0]!.sampleCount).toBe(6);
      expect(decodedGzip.bundle.tracks[0]!.framesF64).toEqual(trRaw.framesF64);
      expect(decodedGzip.bundle.tracks[0]!.telemetryF64).toEqual(trRaw.telemetryF64);

      // Invalid replay magic rejects with E_REPLAY_INCOMPATIBLE.
      await expect(client.decodeReplay({
        episodeEpoch: 43,
        data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer,
        fileName: 'corrupt.fs01replay',
      })).rejects.toMatchObject({ code: 'E_REPLAY_INCOMPATIBLE' });
    } finally {
      await cleanup();
    }
  });

  it('runs 30 self-tests lock-free on explicit config snapshot even when legacy replay lock is active', async () => {
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
    let seq = 0;
    const req = (type: WorkerRequestType, payload: unknown): WorkerRequest => ({
      protocol: WORKER_PROTOCOL,
      sessionId: 'st-lock',
      seq: ++seq,
      requestId: `st-${seq}`,
      epoch: 1,
      type,
      payload,
    });
    await adapter.initialize(makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    }));
    // Open legacy replay lock so mutating commands return E_BUSY.
    adapter.execute(req('replayOpen', { source: 'live-ring', initialSampleIndex: null }));
    expect(() => adapter.execute(req('input', { throttle: 0.3 }))).toThrowError(
      expect.objectContaining({ code: 'E_BUSY' }),
    );

    const report = adapter.execute(req('selfTests', {
      expected: null,
      config: {
        spec: { ...baseConfig.spec, wheelbase: 3.55 },
        setup: { ...baseConfig.setup, wheelRateF: 195 },
      },
    })) as SelfTestReport;
    validateSelfTestReport(report);
    expect(report.total).toBe(30);
    expect(report.passed).toBe(30);
    expect(report.allPass).toBe(true);
    adapter.dispose();

    // Also verify through EpisodeWorkerClient.
    const { client, cleanup } = createConnectedEpisodeWorker();
    try {
      const workerReport = await client.runSelfTests({
        spec: { ...baseConfig.spec, wheelbase: 3.5 },
        setup: { ...baseConfig.setup, wheelRateF: 175 },
      });
      validateSelfTestReport(workerReport);
      expect(workerReport.allPass).toBe(true);
    } finally {
      await cleanup();
    }
  });

  it('routes desktop Tauri fs01_solve_episode_bundle raw bytes through decodeEpisodeBundle', async () => {
    const bindings = await bindingsPromise;
    const req = makeEpisodeRequest({ episodeEpoch: 88, program: null });
    const jobId = bindings.create_episode_job(JSON.stringify(req));
    bindings.step_episode_job(jobId, 1, null, null);
    const fs02Bytes = bindings.finish_episode_job(jobId).slice();

    const g = globalThis as Record<string, unknown>;
    const prevTauri = g.__TAURI_INTERNALS__;
    let capturedCmd = '';
    g.__TAURI_INTERNALS__ = {
      invoke: async (cmd: string) => {
        capturedCmd = cmd;
        return fs02Bytes.buffer;
      },
    };
    try {
      const desktopBundle = await solveEpisodeBundleDesktop(req);
      expect(capturedCmd).toBe('fs01_solve_episode_bundle');
      expect(desktopBundle.episodeEpoch).toBe(88);
      expect(desktopBundle.mode).toBe('steady_trim');
      expect(desktopBundle.tracks[0]!.sampleCount).toBe(1);

      const unified = await solveEpisodeBundle(req, { preferBackend: 'tauri' });
      expect(unified.cancelled).toBe(false);
      if (!unified.cancelled) {
        expect(unified.bundle.episodeEpoch).toBe(88);
      }
      // Verify raw decodeEpisodeBundle also accepts Uint8Array directly.
      expect(decodeEpisodeBundle(fs02Bytes).episodeEpoch).toBe(88);
    } finally {
      if (prevTauri === undefined) delete g.__TAURI_INTERNALS__;
      else g.__TAURI_INTERNALS__ = prevTauri;
    }
  });
});
