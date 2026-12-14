import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  validateFeasibilityReport,
  validateSelfTestReport,
  type EpisodeSolveRequest,
} from '@fs01/protocol';
import { validateReplayExportResult } from '../../../packages/protocol/src/validation';
import { makePhysicsInput } from '../../../packages/protocol/test/fixtures';
import {
  decodeEpisodeReplayWasm,
  evaluateFeasibilityWasm,
  exportEpisodeReplayWasm,
  runSelfTestsWasm,
  solveEpisodeBundleWasm,
} from '../src/runtime/episode-client';
import {
  getCachedProductionBindings,
  instantiateWasmBindings,
  onProductionBindingsReady,
  parseWasmJson,
  toWasmProtocolException,
  type WasmBindings,
} from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

describe('production direct WASM bindings with real generated fs01-wasm (v0.13.0 slim core)', () => {
  it('exercises all 10 slim fs01-wasm exports cleanly without Worker RPC or mock physics', async () => {
    const bindings = await bindingsPromise;
    expect(bindings.init()).toBe(PROTOCOL_VERSION);
    expect(bindings.memory).toBeInstanceOf(WebAssembly.Memory);

    const recordBindings = bindings as unknown as Record<string, unknown>;
    for (const prunedExport of [
      'run_preset_comparison',
      'run_sweep',
      'sweep_template',
      'prepare_sweep_grid',
      'run_sweep_cell_into',
      'dispose_sweep_grid',
      'cancel_sweep',
    ]) {
      expect(recordBindings[prunedExport]).toBeUndefined();
    }

    const baseInput = makePhysicsInput();
    const inputHash = bindings.compute_input_hash(JSON.stringify(baseInput), 500, 0);
    expect(inputHash).toMatch(/^[0-9a-f]{64}$/);

    const feasibleReport = await evaluateFeasibilityWasm({
      input: baseInput,
      parameterRanges: [
        { path: 'setup.torsionRateF', min: 600, max: 3200 },
        { path: 'boundary.targetLatG', min: -3.5, max: 3.5 },
      ],
    }, bindings);
    validateFeasibilityReport(feasibleReport);
    expect(feasibleReport.feasible).toBe(true);
    expect(feasibleReport.violations).toEqual([]);
    expect(feasibleReport.slices).toHaveLength(2);

    const infeasibleInput = makePhysicsInput();
    infeasibleInput.boundary.speedKph = 180;
    infeasibleInput.boundary.targetLatG = 6.0;
    const infeasibleReport = await evaluateFeasibilityWasm({
      input: infeasibleInput,
      parameterRanges: [
        { path: 'boundary.targetLatG', min: -6.0, max: 6.0 },
      ],
    }, bindings);
    validateFeasibilityReport(infeasibleReport);
    expect(infeasibleReport.feasible).toBe(false);
    expect(infeasibleReport.violations.length).toBeGreaterThan(0);

    const solveReq: EpisodeSolveRequest = {
      episodeEpoch: 1,
      tracks: [
        { id: 'base', label: 'Base', vehicle: baseInput.vehicle, setup: baseInput.setup },
      ],
      boundary: baseInput.boundary,
      excitation: null,
      stepHz: 500,
      seed: 0,
    };
    const bundle = await solveEpisodeBundleWasm(solveReq, bindings);
    expect(bundle.version).toBe(3);
    expect(bundle.mode).toBe('steady_trim');
    expect(bundle.tracks[0]!.terminationKind).toBe('steady_point');
    expect(bundle.tracks[0]!.sampleCount).toBe(1);

    const exported = await exportEpisodeReplayWasm({
      input: baseInput,
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'gzip',
    }, bindings);
    validateReplayExportResult(exported);
    expect(exported.inputHash).toBe(inputHash);
    expect(exported.sampleCount).toBe(1);

    const decoded = await decodeEpisodeReplayWasm({
      episodeEpoch: 2,
      data: exported.data.slice(0),
      fileName: 'imported.fs01replay',
    }, bindings);
    expect(decoded.bundle.episodeEpoch).toBe(2);
    expect(decoded.bundle.sourceKind).toBe('imported-file');
    expect(decoded.bundle.tracks[0]!.label).toBe('imported.fs01replay');

    const csvExport = await exportEpisodeReplayWasm({
      input: baseInput,
      stepHz: 500,
      seed: 0,
      format: 'csv',
      compression: 'none',
    }, bindings);
    validateReplayExportResult(csvExport);
    const csvText = new TextDecoder().decode(csvExport.data);
    expect(csvText.split('\n').length).toBeGreaterThanOrEqual(2);

    const selfTests = await runSelfTestsWasm(baseInput, bindings, 500, 0);
    validateSelfTestReport(selfTests);
    expect(selfTests.allPass).toBe(true);
    expect(selfTests.total).toBe(31);
    expect(selfTests.inputHash).toBe(inputHash);

    const parsedSpecial = parseWasmJson<{ negZero: number; nan: number; inf: number }>(
      JSON.stringify({
        negZero: { $f64: '-0' },
        nan: { $f64: 'NaN' },
        inf: { $f64: '+Infinity' },
      }),
    );
    expect(Object.is(parsedSpecial.negZero, -0)).toBe(true);
    expect(Number.isNaN(parsedSpecial.nan)).toBe(true);
    expect(parsedSpecial.inf).toBe(Number.POSITIVE_INFINITY);

    const mapped = toWasmProtocolException(
      { code: 'E_BAD_CONFIG', message: 'invalid parameter', fatal: false },
      'E_INTERNAL',
      'unit_test',
    );
    expect(mapped.code).toBe('E_BAD_CONFIG');
    expect(mapped.message).toBe('invalid parameter');
    expect(mapped.fatal).toBe(false);
  }, 30_000);

  it('WEB-06: exposes getCachedProductionBindings and onProductionBindingsReady hook after instantiation', async () => {
    const bindings = await bindingsPromise;
    expect(getCachedProductionBindings()).toBe(bindings);

    const seen: WasmBindings[] = [];
    const unsubscribe = onProductionBindingsReady((ready) => {
      seen.push(ready);
    });
    expect(seen).toEqual([bindings]);
    expect(() => {
      unsubscribe();
      unsubscribe();
    }).not.toThrow();
  });
});
