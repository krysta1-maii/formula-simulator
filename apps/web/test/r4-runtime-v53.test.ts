import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  FS01_REPLAY_MAGIC_BYTES,
  GZIP_MAGIC_BYTES,
  PROTOCOL_VERSION,
  PhysicsWorkerClient,
  createEmptyExcitationFunctions,
  decodeEpisodeBundle,
  detectReplayContainerFormat,
  validateFeasibilityReport,
  validateReplayExportResult,
  validateSelfTestReport,
  validateStaticFeatures,
  type EpisodeSolveComplete,
  type WorkerEndpoint,
  type WorkerResponse,
} from '@fs01/protocol';
import { makePhysicsInput } from '../../../packages/protocol/test/fixtures';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { compressDeterministicGzip, decompressGzipBounded } from '../src/runtime/wasm/replay-codec';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

interface Harness {
  client: PhysicsWorkerClient;
  runtime: PhysicsWorkerRuntime;
  adapter: ReturnType<typeof createWasmPhysicsAdapter>;
  workerTransfers: Array<{ type: WorkerResponse['type']; transferCount: number }>;
  cleanup(): Promise<void>;
}

async function createRealHarness(): Promise<Harness> {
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
      }
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

describe('v0.11.0 Worker runtime & real WASM end-to-end integration', () => {
  it('computes StaticFeatures inside EpisodeBundleV2 and updates with setup changes', async () => {
    const h = await createRealHarness();
    try {
      const ready = await h.client.init({
        protocolVersion: PROTOCOL_VERSION,
        sessionId: 'v6-static-features',
        epoch: 1,
        stepHz: 500,
        seed: 7,
      });
      expect(ready.protocolVersion).toBe(PROTOCOL_VERSION);

      const inputA = makePhysicsInput();
      const resA = await h.client.solveEpisode({
        episodeEpoch: 1,
        tracks: [{ id: 'a', label: 'A', vehicle: inputA.vehicle, setup: inputA.setup }],
        boundary: inputA.boundary,
        excitation: null,
        stepHz: 500,
        seed: 7,
      }) as EpisodeSolveComplete;
      const bundleA = decodeEpisodeBundle(resA.bundleBuffer);
      const sfA = validateStaticFeatures(bundleA.tracks[0]!.staticFeatures);
      expect(sfA.levelLoads).toHaveLength(4);
      expect(sfA.levelLoads.every((v) => v > 500)).toBe(true);
      expect(sfA.frequencies.heave).toBeGreaterThan(0.5);
      expect(sfA.suspKinematicsSweep.front.every((p) => p.ok)).toBe(true);

      const inputB = makePhysicsInput();
      inputB.setup.torsionRateF *= 1.4;
      inputB.setup.arbRateF *= 1.5;
      const resB = await h.client.solveEpisode({
        episodeEpoch: 2,
        tracks: [{ id: 'b', label: 'B', vehicle: inputB.vehicle, setup: inputB.setup }],
        boundary: inputB.boundary,
        excitation: null,
        stepHz: 500,
        seed: 7,
      }) as EpisodeSolveComplete;
      const bundleB = decodeEpisodeBundle(resB.bundleBuffer);
      const sfB = validateStaticFeatures(bundleB.tracks[0]!.staticFeatures);
      expect(sfB.frequencies.heave).toBeGreaterThan(sfA.frequencies.heave);
      expect(sfB.frontRollStiffnessPct).toBeGreaterThan(sfA.frontRollStiffnessPct);
    } finally {
      await h.cleanup();
    }
  }, 30_000);

  it('runs all 30 physics self-tests via Worker and transfers FS01RPL6 gzip deterministically', async () => {
    const h = await createRealHarness();
    try {
      await h.client.init({
        protocolVersion: PROTOCOL_VERSION,
        sessionId: 'v6-selftests-replay',
        epoch: 1,
        stepHz: 500,
        seed: 11,
      });

      const input = makePhysicsInput();
      input.boundary.speedKph = 140;
      input.boundary.speedHold = true;
      const exc = createEmptyExcitationFunctions('time_t', 0.4);
      const bump = {
        keyframes: [{ x: 0.05, y: 0 }, { x: 0.25, y: 0 }],
        segments: [{ kind: 'bump' as const, amplitude: 18 }],
        clampOutside: false,
      };
      exc.road = { dispatchMode: 'all', corners: [bump, bump, bump, bump] };
      input.excitation = exc;

      const report = await h.client.runSelfTests(input);
      validateSelfTestReport(report);
      expect(report.total).toBe(30);
      expect(report.staticCount).toBe(14);
      expect(report.dynamicCount).toBe(16);
      expect(report.passed).toBe(30);
      expect(report.allPass).toBe(true);

      const feas = await h.client.evaluateFeasibility({
        input,
        parameterRanges: [
          { path: 'setup.torsionRateF', min: 600, max: 3200 },
          { path: 'setup.damperRateF', min: 5000, max: 50000 },
        ],
      });
      validateFeasibilityReport(feas);
      expect(feas.feasible).toBe(true);

      const fixedTimestamp = '2026-12-09T00:00:00.000Z';
      const gz1 = await h.client.exportReplay({
        input,
        stepHz: 500,
        seed: 11,
        format: 'fs01replay',
        compression: 'gzip',
        createdAt: fixedTimestamp,
      });
      const gz2 = await h.client.exportReplay({
        input,
        stepHz: 500,
        seed: 11,
        format: 'fs01replay',
        compression: 'gzip',
        createdAt: fixedTimestamp,
      });
      validateReplayExportResult(gz1);
      validateReplayExportResult(gz2);
      const b1 = new Uint8Array(gz1.data);
      const b2 = new Uint8Array(gz2.data);
      expect(Array.from(b1.subarray(0, 2))).toEqual(Array.from(GZIP_MAGIC_BYTES));
      expect(detectReplayContainerFormat(b1)).toBe('gzip');
      expect(b1).toEqual(b2);

      const raw = await decompressGzipBounded(b1);
      expect(Array.from(raw.subarray(0, 8))).toEqual(Array.from(FS01_REPLAY_MAGIC_BYTES));
      expect(detectReplayContainerFormat(raw)).toBe('raw');

      const recompressed = new Uint8Array(await compressDeterministicGzip(raw));
      expect(recompressed).toEqual(b1);

      expect(h.workerTransfers.some((t) => t.type === 'replayExported' && t.transferCount === 1)).toBe(true);
    } finally {
      await h.cleanup();
    }
  }, 30_000);
});
