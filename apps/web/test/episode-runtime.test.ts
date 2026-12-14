import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createEmptyExcitationFunctions,
  decodeEpisodeBundle,
  decodeReplayContainer,
  decodeReplayContainerBytes,
  evaluateEpisodeFrameAtTime,
  validateFeasibilityReport,
  validateSelfTestReport,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
} from '@fs01/protocol';
import {
  validateReplayExportResult,
  validateStaticFeatures,
} from '../../../packages/protocol/src/validation';
import { makePhysicsInput } from '../../../packages/protocol/test/fixtures';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import {
  computeAdaptiveWasmChunkSamples,
  decodeEpisodeReplayWasm,
  evaluateFeasibilityWasm,
  exportEpisodeReplayWasm,
  solveEpisodeBundleWasm,
} from '../src/runtime/episode-client';
import { instantiateWasmBindings, type WasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

function wrapBindings(base: WasmBindings, overrides: Partial<WasmBindings>): WasmBindings {
  return {
    memory: overrides.memory ?? base.memory,
    init: overrides.init ?? ((...args) => base.init(...args)),
    evaluate_feasibility_and_slices:
      overrides.evaluate_feasibility_and_slices ?? ((...args) => base.evaluate_feasibility_and_slices(...args)),
    evaluate_excitation_preview:
      overrides.evaluate_excitation_preview ?? ((...args) => base.evaluate_excitation_preview(...args)),
    compute_input_hash: overrides.compute_input_hash ?? ((...args) => base.compute_input_hash(...args)),
    create_episode_job: overrides.create_episode_job ?? ((...args) => base.create_episode_job(...args)),
    step_episode_job: overrides.step_episode_job ?? ((...args) => base.step_episode_job(...args)),
    finish_episode_job: overrides.finish_episode_job ?? ((...args) => base.finish_episode_job(...args)),
    cancel_episode_job: overrides.cancel_episode_job ?? ((...args) => base.cancel_episode_job(...args)),
    export_episode_replay: overrides.export_episode_replay ?? ((...args) => base.export_episode_replay(...args)),
    decode_replay_to_episode_bundle:
      overrides.decode_replay_to_episode_bundle ?? ((...args) => base.decode_replay_to_episode_bundle(...args)),
    run_self_tests: overrides.run_self_tests ?? ((...args) => base.run_self_tests(...args)),
  };
}

function makeDynamicRoadExcitation(spanS = 0.8) {
  const exc = createEmptyExcitationFunctions('time_t', spanS);
  const bump = {
    keyframes: [{ x: 0.1, y: 0 }, { x: 0.4, y: 0 }],
    segments: [{ kind: 'bump' as const, amplitude: 22 }],
    clampOutside: false,
  };
  exc.road = {
    dispatchMode: 'left',
    corners: [bump, null, bump, null],
  };
  return exc;
}

function makeEpisodeRequest(overrides: Partial<EpisodeSolveRequest> = {}): EpisodeSolveRequest {
  const base = makePhysicsInput();
  return {
    episodeEpoch: 1,
    tracks: [
      {
        id: 'baseline',
        label: 'Baseline',
        vehicle: base.vehicle,
        setup: base.setup,
      },
    ],
    boundary: {
      ...base.boundary,
      speedKph: 160,
      speedHold: true,
    },
    excitation: null,
    stepHz: 500,
    seed: 0,
    chunkSamples: 50,
    ...overrides,
  };
}

describe('EpisodeBundleV2 solver, FS02 v2, FS01RPL6, and direct WASM host preemption', () => {
  it('solves SteadyPoint N=1 cleanly, decodes via @fs01/protocol, and handles empty channel wrappers', async () => {
    const bindings = await bindingsPromise;
    const emptyWrappers = createEmptyExcitationFunctions('time_t', 4.0);
    emptyWrappers.road = { dispatchMode: 'all', corners: [null, null, null, null] };
    emptyWrappers.grip = { dispatchMode: 'all', corners: [null, null, null, null] };
    emptyWrappers.aero = { clScale: null, copDeltaPct: null };
    emptyWrappers.driver = { steerDeg: null, throttle: null, brake: null };

    const req = makeEpisodeRequest({
      episodeEpoch: 7,
      excitation: emptyWrappers,
    });
    const started = performance.now();
    const bundle = await solveEpisodeBundleWasm(req, bindings);
    const elapsedMs = performance.now() - started;

    expect(bundle.version).toBe(3);
    expect(bundle.episodeEpoch).toBe(7);
    expect(bundle.mode).toBe('steady_trim');
    expect(bundle.sourceKind).toBe('live-experiment');
    expect(bundle.stepHz).toBe(500);
    expect(bundle.sampleHz).toBe(100);
    expect(bundle.frameStride).toBe(174);
    expect(bundle.telemetryStride).toBe(TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(bundle.tracks).toHaveLength(1);
    expect(elapsedMs).toBeLessThan(500);

    const track = bundle.tracks[0]!;
    expect(track.sampleCount).toBe(1);
    expect(track.terminationKind).toBe('steady_point');
    expect(track.settlingTimeS).toBeNull();
    expect(track.activeExcitationDurationS).toBe(0);
    expect(track.totalDurationS).toBe(0);
    expect(track.truncatedDistanceM).toBeNull();
    expect(track.divergedAtSample).toBeNull();
    expect(track.failureReason).toBeNull();
    expect(track.framesF64).toHaveLength(FRAME_PAIR_WORD_COUNT);
    expect(track.telemetryF64).toHaveLength(TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(track.framesF64[0]).toBe(1);
    expect(track.framesF64[1]).toBe(0);
    expect(track.geometrySnapshot.corners).toHaveLength(4);
    expect(track.geometrySnapshot.cartridges).toHaveLength(2);
    expect(track.staticFeatures).not.toBeNull();
    validateStaticFeatures(track.staticFeatures, 'steadyTrim.staticFeatures');
    expect(track.summary).not.toBeNull();
    expect(track.summary!.samples).toBe(1);

    const outCore = new Float64Array(CORE_FRAME_WORD_COUNT);
    const outExt = new Float64Array(FRAME_EXTENSION_WORD_COUNT);
    evaluateEpisodeFrameAtTime(track.framesF64, track.sampleCount, 100, 0, true, outCore, outExt);
    expect(outCore[0]).toBe(1);
    expect(outCore[1]).toBe(0);
  });

  it('produces bit-for-bit identical frames and telemetry between chunked stepping and single-shot batch with endogenous T(u)', async () => {
    const bindings = await bindingsPromise;
    const base = makePhysicsInput();
    const exc = makeDynamicRoadExcitation(0.6);
    const tracks = [
      { id: 'soft', label: 'Soft', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 1050 } },
      { id: 'stiff', label: 'Stiff', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 2300 } },
    ];

    const streamedFrames = [new Map<number, Float64Array>(), new Map<number, Float64Array>()];
    const streamedTel = [new Map<number, Float64Array>(), new Map<number, Float64Array>()];
    const chunks: EpisodeProgressChunk[] = [];

    const chunked = await solveEpisodeBundleWasm(
      makeEpisodeRequest({ episodeEpoch: 10, tracks, excitation: exc, chunkSamples: 19 }),
      bindings,
      (chunk) => {
        expect(chunk.chunkSampleCount).toBeGreaterThan(0);
        chunks.push(chunk);
        const fView = new Float64Array(chunk.framesBuffer!);
        const tView = new Float64Array(chunk.telemetryBuffer!);
        for (let i = 0; i < chunk.chunkSampleCount; i += 1) {
          streamedFrames[chunk.trackIndex]!.set(
            chunk.startSampleIndex + i,
            fView.slice(i * FRAME_PAIR_WORD_COUNT, (i + 1) * FRAME_PAIR_WORD_COUNT),
          );
          streamedTel[chunk.trackIndex]!.set(
            chunk.startSampleIndex + i,
            tView.slice(i * TELEMETRY_SAMPLE_V6_WORD_COUNT, (i + 1) * TELEMETRY_SAMPLE_V6_WORD_COUNT),
          );
        }
      },
    );

    const singleShot = await solveEpisodeBundleWasm(
      makeEpisodeRequest({ episodeEpoch: 10, tracks, excitation: exc, chunkSamples: 6000 }),
      bindings,
    );

    expect(chunks.length).toBeGreaterThan(2);
    expect(chunked.mode).toBe('dynamic');
    expect(chunked.tracks).toHaveLength(2);
    expect(chunked.tracks[0]!.sampleCount).toBe(chunked.tracks[1]!.sampleCount);
    expect(chunked.tracks[0]!.sampleCount).toBeGreaterThan(60);

    for (let tIdx = 0; tIdx < 2; tIdx += 1) {
      const a = chunked.tracks[tIdx]!;
      const b = singleShot.tracks[tIdx]!;
      expect(a.sampleCount).toBe(b.sampleCount);
      expect(a.terminationKind).toBe(b.terminationKind);
      expect(a.settlingTimeS).toBe(b.settlingTimeS);
      expect(new Uint8Array(a.framesF64.buffer, a.framesF64.byteOffset, a.framesF64.byteLength))
        .toEqual(new Uint8Array(b.framesF64.buffer, b.framesF64.byteOffset, b.framesF64.byteLength));
      expect(new Uint8Array(a.telemetryF64.buffer, a.telemetryF64.byteOffset, a.telemetryF64.byteLength))
        .toEqual(new Uint8Array(b.telemetryF64.buffer, b.telemetryF64.byteOffset, b.telemetryF64.byteLength));
    }
  }, 30_000);

  it('roundtrips FS01RPL6 export & decode with embedded PhysicsInputV1 and supports direct EpisodeSolverHost evaluateFeasibility/preemption', async () => {
    const bindings = await bindingsPromise;
    const base = makePhysicsInput();
    base.boundary.speedKph = 160;
    base.boundary.speedHold = true;
    base.excitation = makeDynamicRoadExcitation(0.5);

    const exported = await exportEpisodeReplayWasm({
      input: base,
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'gzip',
    }, bindings);
    validateReplayExportResult(exported);
    expect(exported.sampleCount).toBeGreaterThan(50);

    const rawBytes = await decodeReplayContainerBytes(exported.data.slice(0));
    const container = decodeReplayContainer(rawBytes.slice().buffer);
    expect(container.header.input.boundary.speedKph).toBe(160);
    expect(container.header.input.setup.torsionRateF).toBe(base.setup.torsionRateF);

    const decoded = await decodeEpisodeReplayWasm({
      episodeEpoch: 99,
      data: exported.data.slice(0),
      fileName: 'track-day.fs01replay',
    }, bindings);
    expect(decoded.episodeEpoch).toBe(99);
    expect(decoded.bundle.sourceKind).toBe('imported-file');
    expect(decoded.bundle.tracks[0]!.label).toBe('track-day.fs01replay');
    expect(decoded.bundle.tracks[0]!.geometrySnapshot.inputSnapshot?.boundary.speedKph).toBe(160);

    const feas = await evaluateFeasibilityWasm({
      input: base,
      parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
    }, bindings);
    validateFeasibilityReport(feas);
    expect(feas.feasible).toBe(true);

    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings,
    });
    try {
      const hostFeas = await host.evaluateFeasibility!({
        input: base,
        parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
      });
      expect(hostFeas.feasible).toBe(true);

      const p1 = host.solve(makeEpisodeRequest({
        episodeEpoch: 20,
        excitation: makeDynamicRoadExcitation(1.2),
        chunkSamples: 12,
      }));
      const p2 = host.solve(makeEpisodeRequest({
        episodeEpoch: 21,
        excitation: null,
      }));
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.cancelled).toBe(true);
      expect(r2.cancelled).toBe(false);
      if (!r2.cancelled) {
        expect(r2.episodeEpoch).toBe(21);
        expect(r2.bundle.mode).toBe('steady_trim');
      }

      const selfTests = await host.runSelfTests!(base);
      validateSelfTestReport(selfTests);
      expect(selfTests.allPass).toBe(true);
      expect('exportReplay' in host).toBe(false);

      const exportedRaw = await exportEpisodeReplayWasm({
        input: base,
        stepHz: 500,
        seed: 0,
        format: 'fs01replay',
        compression: 'none',
      }, bindings);
      validateReplayExportResult(exportedRaw);
      const decodedHost = await host.decodeReplay({
        episodeEpoch: 22,
        data: exportedRaw.data.slice(0),
        fileName: 'direct.fs01replay',
      });
      expect(decodedHost.bundle.tracks[0]!.label).toBe('direct.fs01replay');
      expect(decodeEpisodeBundle(exportedRaw.data.slice(
        new DataView(exportedRaw.data).getUint32(12, true),
      )).tracks[0]!.sampleCount).toBe(exportedRaw.sampleCount);
    } finally {
      await host.dispose?.();
    }
  }, 30_000);

  it('WEB-06: passes (input, stepHz, seed) through computeInputHashSync and reuses cached production WASM bindings before first solve', async () => {
    const bindings = await bindingsPromise;
    const base = makePhysicsInput();

    const defaultHost = createWorkstationEpisodeSolverHost({ preferBackend: 'wasm' });
    try {
      const hashFn = defaultHost.computeInputHashSync as (
        input: ReturnType<typeof makePhysicsInput>,
        stepHz?: 500 | 1000 | 2000,
        seed?: number,
      ) => string;
      const hash500 = hashFn(base, 500, 0);
      const hash1000 = hashFn(base, 1000, 0);
      const hashSeed7 = hashFn(base, 500, 7);

      expect(hash500).toBe(bindings.compute_input_hash(JSON.stringify(base), 500, 0));
      expect(hash1000).toBe(bindings.compute_input_hash(JSON.stringify(base), 1000, 0));
      expect(hashSeed7).toBe(bindings.compute_input_hash(JSON.stringify(base), 500, 7));
      expect(hash500).not.toBe(hash1000);
      expect(hash500).not.toBe(hashSeed7);
    } finally {
      await defaultHost.dispose?.();
    }
  });

  it('scales computeAdaptiveWasmChunkSamples by trackCount and stepHz, enforces [4, 64] bounds, and adapts dynamically to lastStepDurationMs', () => {
    expect(computeAdaptiveWasmChunkSamples(64, 1, 500)).toBe(64);
    expect(computeAdaptiveWasmChunkSamples(64, 1, 1000)).toBe(32);
    expect(computeAdaptiveWasmChunkSamples(64, 1, 2000)).toBe(16);
    expect(computeAdaptiveWasmChunkSamples(64, 4, 500)).toBe(32);
    expect(computeAdaptiveWasmChunkSamples(64, 4, 1000)).toBe(16);
    expect(computeAdaptiveWasmChunkSamples(64, 4, 2000)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(undefined, 4, 2000)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(64, 4, 2000, null)).toBe(8);

    expect(computeAdaptiveWasmChunkSamples(1, 1, 500)).toBe(4);
    expect(computeAdaptiveWasmChunkSamples(16, 4, 2000)).toBe(4);
    expect(computeAdaptiveWasmChunkSamples(6000, 1, 500)).toBe(64);
    expect(computeAdaptiveWasmChunkSamples(6000, 4, 2000)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(Number.NaN, 4, 2000)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(64, 0, 0)).toBe(64);

    expect(computeAdaptiveWasmChunkSamples(8, 4, 2000, 16)).toBe(4);
    expect(computeAdaptiveWasmChunkSamples(8, 4, 2000, 11)).toBe(5);
    expect(computeAdaptiveWasmChunkSamples(64, 4, 2000, 12)).toBe(5);
    expect(computeAdaptiveWasmChunkSamples(16, 1, 2000, 15)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(4, 4, 2000, 30)).toBe(4);

    expect(computeAdaptiveWasmChunkSamples(8, 4, 2000, 6)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(5, 4, 2000, 7)).toBe(5);
    expect(computeAdaptiveWasmChunkSamples(4, 4, 2000, 8)).toBe(4);

    expect(computeAdaptiveWasmChunkSamples(4, 4, 2000, 1.5)).toBe(5);
    expect(computeAdaptiveWasmChunkSamples(6, 4, 2000, 1.5)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(8, 4, 2000, 1.5)).toBe(8);
    expect(computeAdaptiveWasmChunkSamples(32, 1, 500, 1.0)).toBe(40);
    expect(computeAdaptiveWasmChunkSamples(64, 1, 500, 0.5)).toBe(64);
  });

  it('solves 4-track 2000 Hz dynamically with adaptive chunking starting at 8 samples and byte-identical FS02 output vs fixed 64-sample batch', async () => {
    const bindings = await bindingsPromise;
    const base = makePhysicsInput();
    const exc = makeDynamicRoadExcitation(0.5);
    const tracks = [
      { id: 't0', label: 'T0', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 1050 } },
      { id: 't1', label: 'T1', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 1450 } },
      { id: 't2', label: 'T2', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 1850 } },
      { id: 't3', label: 'T3', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 2300 } },
    ];
    const baseReq = makeEpisodeRequest({
      episodeEpoch: 31,
      tracks,
      excitation: exc,
      stepHz: 2000,
    });
    const req: EpisodeSolveRequest = {
      episodeEpoch: baseReq.episodeEpoch,
      tracks: baseReq.tracks,
      boundary: baseReq.boundary,
      excitation: baseReq.excitation,
      stepHz: baseReq.stepHz,
      seed: baseReq.seed,
    };

    const recordedChunkSizes: number[] = [];
    const instrumentedBindings = wrapBindings(bindings, {
      step_episode_job(jobId, chunkSamples, outFrames, outTelemetry) {
        recordedChunkSizes.push(chunkSamples);
        return bindings.step_episode_job(jobId, chunkSamples, outFrames, outTelemetry);
      },
    });

    const adaptiveBundle = await solveEpisodeBundleWasm(req, instrumentedBindings, () => {});

    expect(recordedChunkSizes.length).toBeGreaterThan(8);
    expect(recordedChunkSizes[0]).toBe(8);
    expect(Math.min(...recordedChunkSizes)).toBeGreaterThanOrEqual(4);
    expect(Math.max(...recordedChunkSizes)).toBeLessThanOrEqual(8);
    expect(adaptiveBundle.tracks).toHaveLength(4);
    expect(adaptiveBundle.stepHz).toBe(2000);

    const rawJobId = bindings.create_episode_job(JSON.stringify({ ...req, chunkSamples: 64 }));
    let done = false;
    while (!done) {
      const step = JSON.parse(bindings.step_episode_job(rawJobId, 64, null, null)) as { done: boolean };
      done = step.done;
    }
    const fixedBundle = decodeEpisodeBundle(bindings.finish_episode_job(rawJobId).slice().buffer);

    for (let i = 0; i < 4; i += 1) {
      const a = adaptiveBundle.tracks[i]!;
      const b = fixedBundle.tracks[i]!;
      expect(a.sampleCount).toBe(b.sampleCount);
      expect(a.terminationKind).toBe(b.terminationKind);
      expect(a.settlingTimeS).toBe(b.settlingTimeS);
      expect(new Uint8Array(a.framesF64.buffer, a.framesF64.byteOffset, a.framesF64.byteLength))
        .toEqual(new Uint8Array(b.framesF64.buffer, b.framesF64.byteOffset, b.framesF64.byteLength));
      expect(new Uint8Array(a.telemetryF64.buffer, a.telemetryF64.byteOffset, a.telemetryF64.byteLength))
        .toEqual(new Uint8Array(b.telemetryF64.buffer, b.telemetryF64.byteOffset, b.telemetryF64.byteLength));
    }
  }, 30_000);

  it('dynamically adjusts chunkSamples during solveEpisodeBundleWasm loop and yields between finish_episode_job and decodeEpisodeBundle as well as before gzip compression', async () => {
    const bindings = await bindingsPromise;
    const base = makePhysicsInput();
    const exc = makeDynamicRoadExcitation(0.5);
    const tracks = [
      { id: 't0', label: 'T0', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 1050 } },
      { id: 't1', label: 'T1', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 1450 } },
      { id: 't2', label: 'T2', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 1850 } },
      { id: 't3', label: 'T3', vehicle: base.vehicle, setup: { ...base.setup, torsionRateF: 2300 } },
    ];

    const simulatedStepDurationsMs = [16, 7, 1, 6];
    let fakeNowMs = 1000;
    let stepIndex = 0;
    const observedChunks: number[] = [];
    const finishYieldEvents: string[] = [];
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNowMs);

    try {
      const mockBindings = wrapBindings(bindings, {
        create_episode_job: () => 42,
        step_episode_job: (_jobId, chunkSamples) => {
          observedChunks.push(chunkSamples);
          const dt = simulatedStepDurationsMs[stepIndex] ?? 6;
          fakeNowMs += dt;
          stepIndex += 1;
          const done = stepIndex >= simulatedStepDurationsMs.length;
          return JSON.stringify({
            episodeEpoch: 41,
            trackIndex: 0,
            trackId: 't0',
            startSampleIndex: (stepIndex - 1) * chunkSamples,
            chunkSampleCount: chunkSamples,
            solvedSampleCount: stepIndex * chunkSamples,
            totalSampleCount: 32,
            progress: stepIndex / simulatedStepDurationsMs.length,
            done,
          });
        },
        finish_episode_job: () => {
          finishYieldEvents.push('finish_episode_job');
          setTimeout(() => {
            finishYieldEvents.push('yield_before_decode');
          }, 0);
          return new Uint8Array([0, 1, 2, 3]);
        },
        cancel_episode_job: () => true,
      });

      const baseDynamicReq = makeEpisodeRequest({
        episodeEpoch: 41,
        tracks,
        excitation: exc,
        stepHz: 2000,
      });
      await expect(
        solveEpisodeBundleWasm(
          {
            episodeEpoch: baseDynamicReq.episodeEpoch,
            tracks: baseDynamicReq.tracks,
            boundary: baseDynamicReq.boundary,
            excitation: baseDynamicReq.excitation,
            stepHz: baseDynamicReq.stepHz,
            seed: baseDynamicReq.seed,
          },
          mockBindings,
        ),
      ).rejects.toMatchObject({ code: 'E_BAD_MESSAGE' });

      expect(observedChunks).toEqual([8, 4, 4, 5]);
      expect(finishYieldEvents).toEqual(['finish_episode_job', 'yield_before_decode']);

      const controller = new AbortController();
      let cancelCalls = 0;
      const abortBindings = wrapBindings(mockBindings, {
        step_episode_job: () => JSON.stringify({ done: true }),
        finish_episode_job: () => {
          setTimeout(() => {
            controller.abort();
          }, 0);
          return new Uint8Array([0, 1, 2, 3]);
        },
        cancel_episode_job: () => {
          cancelCalls += 1;
          return true;
        },
      });

      await expect(
        solveEpisodeBundleWasm(
          makeEpisodeRequest({ episodeEpoch: 42, excitation: null }),
          abortBindings,
          undefined,
          controller.signal,
        ),
      ).rejects.toMatchObject({ code: 'E_CANCELLED' });
      expect(cancelCalls).toBe(0);
    } finally {
      nowSpy.mockRestore();
    }

    const exportEvents: string[] = [];
    const OriginalCompressionStream = globalThis.CompressionStream;
    const SpyCompressionStream = class extends OriginalCompressionStream {
      constructor(format: CompressionFormat) {
        exportEvents.push('compress_gzip_start');
        super(format);
      }
    };
    const exportBindings = wrapBindings(bindings, {
      export_episode_replay(requestJson) {
        const result = bindings.export_episode_replay(requestJson);
        exportEvents.push('wasm_export_done');
        setTimeout(() => {
          exportEvents.push('yield_before_gzip');
        }, 0);
        return result;
      },
    });

    const replayInput = makePhysicsInput();
    replayInput.boundary.speedKph = 160;
    replayInput.boundary.speedHold = true;
    replayInput.excitation = makeDynamicRoadExcitation(0.4);

    vi.stubGlobal('CompressionStream', SpyCompressionStream);
    try {
      const exported = await exportEpisodeReplayWasm({
        input: replayInput,
        stepHz: 500,
        seed: 0,
        format: 'fs01replay',
        compression: 'gzip',
        createdAt: '2026-12-11T00:00:00.000Z',
      }, exportBindings);
      validateReplayExportResult(exported);
      expect(exportEvents).toEqual([
        'wasm_export_done',
        'yield_before_gzip',
        'compress_gzip_start',
      ]);

      const directExport = await exportEpisodeReplayWasm({
        input: replayInput,
        stepHz: 500,
        seed: 0,
        format: 'fs01replay',
        compression: 'gzip',
        createdAt: '2026-12-11T00:00:00.000Z',
      }, bindings);
      expect(new Uint8Array(exported.data)).toEqual(new Uint8Array(directExport.data));
    } finally {
      vi.unstubAllGlobals();
    }
  }, 30_000);
});
