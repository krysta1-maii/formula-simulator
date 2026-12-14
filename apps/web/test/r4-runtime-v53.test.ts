import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  compressDeterministicGzip,
  createEmptyExcitationFunctions,
  decompressGzipBounded,
  detectReplayContainerFormat,
  validateFeasibilityReport,
  validateSelfTestReport,
} from '@fs01/protocol';
import {
  FS01_REPLAY_MAGIC_BYTES,
  GZIP_MAGIC_BYTES,
} from '../../../packages/protocol/src/messages';
import {
  validateReplayExportResult,
  validateStaticFeatures,
} from '../../../packages/protocol/src/validation';
import { makePhysicsInput } from '../../../packages/protocol/test/fixtures';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import { exportEpisodeReplayWasm } from '../src/runtime/episode-client';
import { instantiateWasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

describe('Direct WASM EpisodeSolverHost & real fs01-wasm end-to-end integration', () => {
  it('computes StaticFeatures inside EpisodeBundleV2 and updates with setup changes', async () => {
    const bindings = await bindingsPromise;
    expect(bindings.init()).toBe(PROTOCOL_VERSION);
    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings,
    });
    try {
      const inputA = makePhysicsInput();
      const resA = await host.solve({
        episodeEpoch: 1,
        tracks: [{ id: 'a', label: 'A', vehicle: inputA.vehicle, setup: inputA.setup }],
        boundary: inputA.boundary,
        excitation: null,
        stepHz: 500,
        seed: 7,
      });
      expect(resA.cancelled).toBe(false);
      if (resA.cancelled) throw new Error('Expected resA to complete');
      const sfA = validateStaticFeatures(resA.bundle.tracks[0]!.staticFeatures);
      expect(sfA.levelLoads).toHaveLength(4);
      expect(sfA.levelLoads.every((v) => v > 500)).toBe(true);
      expect(sfA.frequencies.heave).toBeGreaterThan(0.5);
      expect(sfA.suspKinematicsSweep.front.every((p) => p.ok)).toBe(true);

      const inputB = makePhysicsInput();
      inputB.setup.torsionRateF *= 1.4;
      inputB.setup.arbRateF *= 1.5;
      const resB = await host.solve({
        episodeEpoch: 2,
        tracks: [{ id: 'b', label: 'B', vehicle: inputB.vehicle, setup: inputB.setup }],
        boundary: inputB.boundary,
        excitation: null,
        stepHz: 500,
        seed: 7,
      });
      expect(resB.cancelled).toBe(false);
      if (resB.cancelled) throw new Error('Expected resB to complete');
      const sfB = validateStaticFeatures(resB.bundle.tracks[0]!.staticFeatures);
      expect(sfB.frequencies.heave).toBeGreaterThan(sfA.frequencies.heave);
      expect(sfB.frontRollStiffnessPct).toBeGreaterThan(sfA.frontRollStiffnessPct);
    } finally {
      await host.dispose?.();
    }
  }, 30_000);

  it('runs all 31 physics self-tests via direct WASM and exports FS01RPL6 gzip deterministically', async () => {
    const bindings = await bindingsPromise;
    const host = createWorkstationEpisodeSolverHost({
      preferBackend: 'wasm',
      bindings,
    });
    try {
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

      const report = await host.runSelfTests!(input);
      validateSelfTestReport(report);
      expect(report.total).toBe(31);
      expect(report.staticCount).toBe(14);
      expect(report.dynamicCount).toBe(17);
      expect(report.passed).toBe(31);
      expect(report.allPass).toBe(true);

      const feas = await host.evaluateFeasibility!({
        input,
        parameterRanges: [
          { path: 'setup.torsionRateF', min: 600, max: 3200 },
          { path: 'setup.damperRateF', min: 5000, max: 50000 },
        ],
      });
      validateFeasibilityReport(feas);
      expect(feas.feasible).toBe(true);

      const fixedTimestamp = '2026-12-09T00:00:00.000Z';
      const gz1 = await exportEpisodeReplayWasm(
        {
          input,
          stepHz: 500,
          seed: 11,
          format: 'fs01replay',
          compression: 'gzip',
          createdAt: fixedTimestamp,
        },
        bindings,
      );
      const gz2 = await exportEpisodeReplayWasm(
        {
          input,
          stepHz: 500,
          seed: 11,
          format: 'fs01replay',
          compression: 'gzip',
          createdAt: fixedTimestamp,
        },
        bindings,
      );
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
    } finally {
      await host.dispose?.();
    }
  }, 30_000);
});
