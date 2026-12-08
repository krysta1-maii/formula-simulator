import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  PROTOCOL_VERSION,
  WORKER_PROTOCOL,
  decodeEpisodeBundle,
  validateFeasibilityReport,
  validateReplayExportResult,
  validateSelfTestReport,
  validateSweepCancelAck,
  validateSweepResult,
  type EpisodeSolveComplete,
  type EpisodeSolveRequest,
  type FeasibilityReportV1,
  type ReplayExportResult,
  type SelfTestReport,
  type SweepCancelAck,
  type SweepResult,
  type WorkerRequest,
  type WorkerRequestType,
} from '@fs01/protocol';
import { makeInit, makePhysicsInput, makeSweepRequest } from '../../../packages/protocol/test/fixtures';
import {
  createWasmPhysicsAdapter,
  instantiateWasmBindings,
} from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
)));
const bindings = instantiateWasmBindings(wasmBytes);
let requestSequence = 0;

function makeRequest(type: WorkerRequestType, payload: unknown): WorkerRequest {
  const seq = ++requestSequence;
  return {
    protocol: WORKER_PROTOCOL,
    sessionId: 'session-1',
    seq,
    requestId: `real-${seq}`,
    epoch: 1,
    type,
    payload,
  };
}

describe('production WASM adapter with real generated fs01-wasm (v0.11.0)', () => {
  it('exercises all v0.11.0 WASM exports cleanly without mock physics', async () => {
    const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindings });
    const ready = await adapter.initialize(makeInit());
    expect(ready).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      backend: 'wasm-worker',
      sessionId: 'session-1',
      epoch: 1,
    });

    const baseInput = makePhysicsInput();
    const inputHash = adapter.computeInputHash(baseInput, 500, 0);
    expect(inputHash).toMatch(/^[0-9a-f]{64}$/);

    const feasibleReport = adapter.execute(makeRequest('evaluateFeasibility', {
      input: baseInput,
      parameterRanges: [
        { path: 'setup.torsionRateF', min: 600, max: 3200 },
        { path: 'boundary.targetLatG', min: -3.5, max: 3.5 },
      ],
    })) as FeasibilityReportV1;
    validateFeasibilityReport(feasibleReport);
    expect(feasibleReport.feasible).toBe(true);
    expect(feasibleReport.violations).toEqual([]);
    expect(feasibleReport.slices).toHaveLength(2);

    const infeasibleInput = makePhysicsInput();
    infeasibleInput.boundary.speedKph = 180;
    infeasibleInput.boundary.targetLatG = 6.0;
    const infeasibleReport = adapter.execute(makeRequest('evaluateFeasibility', {
      input: infeasibleInput,
      parameterRanges: [
        { path: 'boundary.targetLatG', min: -6.0, max: 6.0 },
      ],
    })) as FeasibilityReportV1;
    validateFeasibilityReport(infeasibleReport);
    expect(infeasibleReport.feasible).toBe(false);
    expect(infeasibleReport.violations.length).toBeGreaterThan(0);

    const sweepRequest = {
      ...makeSweepRequest(),
      axes: [
        { path: 'setup.torsionRateF' as const, start: 1100, end: 1800, count: 3 },
        { path: 'setup.torsionRateR' as const, start: 1300, end: 2100, count: 3 },
      ] as [
        { path: 'setup.torsionRateF'; start: number; end: number; count: number },
        { path: 'setup.torsionRateR'; start: number; end: number; count: number },
      ],
      metrics: ['cplvN' as const, 'minGapMm' as const, 'settlingTimeS' as const],
    };

    const templateResult = adapter.sweepTemplate(sweepRequest, inputHash);
    validateSweepResult(templateResult);
    expect(templateResult.status).toBe('cancelled');
    expect(templateResult.completedCount).toBe(0);
    expect(templateResult.inputHash).toBe(inputHash);
    expect(templateResult.metrics[0]?.values.every(Number.isNaN)).toBe(true);

    const swept = await adapter.execute(makeRequest('sweepStart', sweepRequest)) as SweepResult;
    validateSweepResult(swept);
    expect(swept.status).toBe('completed');
    expect(swept.completedCount).toBe(9);
    expect(swept.inputHash).toBe(inputHash);
    expect(swept.metrics).toHaveLength(3);
    expect(swept.cellStatus).toBeInstanceOf(Uint16Array);

    const prepared = adapter.execute(makeRequest('sweepGridPrepare', {
      request: sweepRequest,
      inputHash,
    })) as { gridId: string };
    expect(prepared.gridId).toBeTruthy();

    const fastCell = adapter.execute(makeRequest('sweepCellFast', {
      gridId: prepared.gridId,
      cellIndex: 4,
    })) as { cellIndex: number; words: ArrayBuffer };
    const fastWords = new Float64Array(fastCell.words);
    expect(fastCell.cellIndex).toBe(4);
    expect(fastWords.length).toBe(7);
    expect(fastWords[0]).toBe(swept.cellStatus[4]);
    expect(fastWords[4]).toBe(swept.metrics[0]!.values[4]);
    expect(fastWords[5]).toBe(swept.metrics[1]!.values[4]);

    expect(adapter.execute(makeRequest('sweepGridDispose', { gridId: prepared.gridId }))).toBeNull();
    expect(() => adapter.execute(makeRequest('sweepCellFast', {
      gridId: prepared.gridId,
      cellIndex: 0,
    }))).toThrowError(expect.objectContaining({ code: 'E_NOT_READY' }));

    const preCancelAck = adapter.execute(
      makeRequest('sweepCancel', { runId: 'real-precancel' }),
    ) as SweepCancelAck;
    validateSweepCancelAck(preCancelAck);
    expect(preCancelAck).toEqual({ runId: 'real-precancel', cancelled: true });

    const cancelled = await adapter.execute(makeRequest('sweepStart', {
      ...sweepRequest,
      runId: 'real-precancel',
    })) as SweepResult;
    validateSweepResult(cancelled);
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.completedCount).toBe(0);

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
    const episodeRes = await adapter.execute(makeRequest('episodeSolve', solveReq)) as EpisodeSolveComplete;
    const bundle = decodeEpisodeBundle(episodeRes.bundleBuffer);
    expect(bundle.version).toBe(2);
    expect(bundle.mode).toBe('steady_trim');
    expect(bundle.tracks[0]!.terminationKind).toBe('steady_point');
    expect(bundle.tracks[0]!.sampleCount).toBe(1);

    const exported = await adapter.execute(makeRequest('episodeExportReplay', {
      input: baseInput,
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'gzip',
    })) as ReplayExportResult;
    validateReplayExportResult(exported);
    expect(exported.inputHash).toBe(inputHash);
    expect(exported.sampleCount).toBe(1);

    const decoded = await adapter.execute(makeRequest('episodeDecodeReplay', {
      episodeEpoch: 2,
      data: exported.data.slice(0),
      fileName: 'imported.fs01replay',
    })) as EpisodeSolveComplete;
    const decodedBundle = decodeEpisodeBundle(decoded.bundleBuffer);
    expect(decodedBundle.episodeEpoch).toBe(2);
    expect(decodedBundle.sourceKind).toBe('imported-file');
    expect(decodedBundle.tracks[0]!.label).toBe('imported.fs01replay');

    const csvExport = await adapter.execute(makeRequest('episodeExportReplay', {
      input: baseInput,
      stepHz: 500,
      seed: 0,
      format: 'csv',
      compression: 'none',
    })) as ReplayExportResult;
    validateReplayExportResult(csvExport);
    const csvText = new TextDecoder().decode(csvExport.data);
    expect(csvText.split('\n').length).toBeGreaterThanOrEqual(2);

    const selfTests = adapter.execute(makeRequest('selfTests', { input: baseInput })) as SelfTestReport;
    validateSelfTestReport(selfTests);
    expect(selfTests.allPass).toBe(true);
    expect(selfTests.total).toBe(30);
    expect(selfTests.inputHash).toBe(inputHash);

    adapter.dispose();
    adapter.dispose();
    expect(() => adapter.computeInputHash(baseInput)).toThrowError(expect.objectContaining({
      code: 'E_NOT_READY',
    }));
  }, 30_000);
});
