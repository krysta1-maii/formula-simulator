import { describe, expect, it } from 'vitest';
import {
  createTransferableBufferPairs, validateExportReplayOptions, validateInputPatch,
  validatePhysicsInit, validatePlaybackRate, validateReplayExportResult, validateReplaySeriesData,
  validateSelfTestReport, validateStaticFeatures, validateSweepCellApplyRequest,
  validateSweepRequest, validateTelemetrySamplesPayload, validateWorkerEnvelope,
} from '../src';
import {
  HASH_A, HASH_B, makeInit, makeReplayExportResult, makeReplaySeriesData, makeSelfTestReport,
  makeStaticFeatures, makeSweepRequest, makeTelemetrySampleWords,
} from './fixtures';

describe('protocol runtime validation', () => {
  it('validates complete init and rejects epoch/version drift', () => {
    const pairs = createTransferableBufferPairs();
    const init = makeInit({ mode: 'transferable', core: pairs.core, extension: pairs.extension });
    expect(validatePhysicsInit(init)).toBe(init);
    expect(() => validatePhysicsInit({ ...init, protocolVersion: 4 })).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }));
    expect(() => validatePhysicsInit({ ...init, epoch: 0 })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => validateWorkerEnvelope({
      protocol: 'fs01.worker.v5', sessionId: 's', epoch: 1, seq: 0, requestId: null,
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });

  it('forbids clients from supplying derived impulseKind', () => {
    expect(() => validateInputPatch({
      excitation: {
        kind: 'impulseHeave', params: { impulseKind: 'roll' },
      },
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));
  });

  it('accepts descending sweep axes but rejects clamping and fractional sample steps', () => {
    const request = makeSweepRequest();
    request.axes[0].start = 115;
    request.axes[0].end = 100;
    expect(validateSweepRequest(request)).toBe(request);
    expect(() => validateSweepRequest({
      ...request, axes: [{ ...request.axes[0], start: 1 }, request.axes[1]],
    })).toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
    expect(() => validateSweepRequest({ ...request, durationS: 0.021 })).toThrowError(
      expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
  });

  it('validates v5.3 decoupled sweepApply precondition, playbackRate, staticFeatures, selfTests, replay export/series and 100 Hz samples', () => {
    // Decoupled sweepApply precondition requires only revisions + physicsConfigHash
    const minimalApply = {
      runId: 'sweep-1',
      cellIndex: 0,
      expected: {
        revisions: { geometryRevision: 0, setupRevision: 0 },
        physicsConfigHash: HASH_A,
      },
    };
    expect(validateSweepCellApplyRequest(minimalApply)).toBe(minimalApply);

    expect(validatePlaybackRate(0.05)).toBe(0.05);
    expect(validatePlaybackRate(2.0)).toBe(2.0);
    expect(() => validatePlaybackRate(0.04)).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));
    expect(() => validatePlaybackRate(2.5)).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));

    const features = makeStaticFeatures();
    expect(validateStaticFeatures(features)).toBe(features);
    expect(() => validateStaticFeatures({ ...features, levelLoads: [1, 2, 3] })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    expect(validateExportReplayOptions(undefined)).toEqual({});
    expect(() => validateExportReplayOptions({ source: 'active-replay' })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    const exported = makeReplayExportResult('fs01replay', 'gzip');
    expect(validateReplayExportResult(exported)).toBe(exported);
    expect(() => validateReplayExportResult({ ...exported, format: 'csv', compression: 'gzip' }))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    const series = makeReplaySeriesData(3);
    expect(validateReplaySeriesData(series)).toBe(series);
    expect(() => validateReplaySeriesData({ ...series, stride: 64 }))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    const report = makeSelfTestReport(30);
    expect(validateSelfTestReport(report)).toBe(report);
    expect(() => validateSelfTestReport({ ...report, passed: 29, allPass: true }))
      .toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    const samples = {
      experimentConfigHash: HASH_B,
      segment: 0,
      sampleCount: 2,
      reset: false,
      words: makeTelemetrySampleWords(2),
    };
    expect(validateTelemetrySamplesPayload(samples)).toBe(samples);
    expect(() => validateTelemetrySamplesPayload({ ...samples, sampleCount: 3 }))
      .toThrowError(expect.objectContaining({ code: 'E_BUFFER_DETACHED' }));
  });
});
