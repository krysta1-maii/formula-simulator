import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_WORD_COUNT,
  FRAME_EXTENSION_WORD_COUNT,
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createEmptyExcitationFunctions,
  decodeEpisodeBundle,
  decodeReplayContainer,
  evaluateEpisodeFrameAtTime,
  validateEpisodeProgressChunk,
  validateFeasibilityReport,
  validateReplayExportResult,
  validateSelfTestReport,
  validateStaticFeatures,
  type EpisodeProgressChunk,
  type EpisodeSolveRequest,
  type WorkerEndpoint,
} from '@fs01/protocol';
import { makePhysicsInput } from '../../../packages/protocol/test/fixtures';
import {
  createEpisodeWorkerClient,
  decodeEpisodeReplayWasm,
  evaluateFeasibilityWasm,
  exportEpisodeReplayWasm,
  solveEpisodeBundleWasm,
} from '../src/runtime/episode-client';
import {
  PRESET_COMPARE_VERSION,
  runPresetComparisonWasm,
} from '../src/runtime/preset-compare';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';
import { decodeReplayContainerBytes } from '../src/runtime/wasm/replay-codec';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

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
  const client = createEpisodeWorkerClient({ endpoint: clientEndpoint });

  const cleanup = async () => {
    await client.dispose();
    await runtime.dispose();
    channel.port1.close();
    channel.port2.close();
  };

  return { adapter, runtime, client, cleanup };
}

describe('v0.11.0 EpisodeBundleV2 solver, FS02 v2, FS01RPL6, and Worker preemption', () => {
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

    expect(bundle.version).toBe(2);
    expect(bundle.episodeEpoch).toBe(7);
    expect(bundle.mode).toBe('steady_trim');
    expect(bundle.sourceKind).toBe('live-experiment');
    expect(bundle.stepHz).toBe(500);
    expect(bundle.sampleHz).toBe(100);
    expect(bundle.frameStride).toBe(174);
    expect(bundle.telemetryStride).toBe(84);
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
        validateEpisodeProgressChunk(chunk);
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

  it('roundtrips FS01RPL6 export & decode with embedded PhysicsInputV1 and supports Worker evaluateFeasibility/preemption', async () => {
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

    const cmp = await runPresetComparisonWasm({
      presets: [
        { id: 'soft', label: 'Soft', input: { setup: { ...base.setup, torsionRateF: 1100 } } },
        { id: 'stiff', label: 'Stiff', input: { setup: { ...base.setup, torsionRateF: 2200 } } },
      ],
      boundary: base.boundary,
      excitation: base.excitation,
      stepHz: 500,
    }, bindings);
    expect(cmp.version).toBe(PRESET_COMPARE_VERSION);
    expect(cmp.items).toHaveLength(2);
    expect(cmp.items[0]!.sampleCount).toBeGreaterThan(50);

    const worker = createConnectedEpisodeWorker();
    try {
      const workerFeas = await worker.client.evaluateFeasibility({
        input: base,
        parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
      });
      expect(workerFeas.feasible).toBe(true);

      const p1 = worker.client.solve(makeEpisodeRequest({
        episodeEpoch: 20,
        excitation: makeDynamicRoadExcitation(1.2),
        chunkSamples: 12,
      }));
      const p2 = worker.client.solve(makeEpisodeRequest({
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

      const selfTests = await worker.client.runSelfTests(base);
      validateSelfTestReport(selfTests);
      expect(selfTests.allPass).toBe(true);

      const exportedWorker = await worker.client.exportReplay({
        input: base,
        stepHz: 500,
        seed: 0,
        format: 'fs01replay',
        compression: 'none',
      });
      validateReplayExportResult(exportedWorker);
      const decodedWorker = await worker.client.decodeReplay({
        episodeEpoch: 22,
        data: exportedWorker.data.slice(0),
        fileName: 'worker.fs01replay',
      });
      expect(decodedWorker.bundle.tracks[0]!.label).toBe('worker.fs01replay');
      expect(decodeEpisodeBundle(exportedWorker.data.slice(
        new DataView(exportedWorker.data).getUint32(12, true),
      )).tracks[0]!.sampleCount).toBe(exportedWorker.sampleCount);
    } finally {
      await worker.cleanup();
    }
  }, 30_000);
});
