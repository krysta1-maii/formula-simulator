import { describe, expect, it } from 'vitest';
import {
  createTransferableBufferPairs, validateExportReplayOptions, validateInput, validateInputPatch,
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

  it('validates all ExcitationSpecInput fields, params, unknown keys, and sweepDuration bounds', () => {
    const validPatch = {
      excitation: {
        kind: 'kerbStrike' as const,
        startTime: 0,
        duration: 1.8,
        loop: false,
        loopMode: 'continuous' as const,
        cycleCount: 1,
        params: {
          amplitudeMm: 25,
          side: 'left' as const,
          speedHold: false,
          cycles: 4,
          sweepDuration: 1.2,
        },
      },
    };
    expect(validateInputPatch(validPatch)).toBe(validPatch);

    const nullablePatch = {
      excitation: {
        kind: 'heavyBrake' as const,
        startTime: null,
        duration: null,
        loop: null,
        loopMode: null,
        cycleCount: null,
        params: {},
      },
    };
    expect(validateInputPatch(nullablePatch)).toBe(nullablePatch);

    const invalidPatches: unknown[] = [
      { excitation: { ...validPatch.excitation, startTime: -0.1 } },
      { excitation: { ...validPatch.excitation, startTime: Number.NaN } },
      { excitation: { ...validPatch.excitation, startTime: '0' } },
      { excitation: { ...validPatch.excitation, duration: 0.04 } },
      { excitation: { ...validPatch.excitation, duration: Number.POSITIVE_INFINITY } },
      { excitation: { ...validPatch.excitation, loop: 'true' } },
      { excitation: { ...validPatch.excitation, loopMode: 'once' } },
      { excitation: { ...validPatch.excitation, cycleCount: 0 } },
      { excitation: { ...validPatch.excitation, cycleCount: 1.5 } },
      { excitation: { ...validPatch.excitation, extraKey: true } },
      { excitation: { ...validPatch.excitation, params: { side: 'center' } } },
      { excitation: { ...validPatch.excitation, params: { speedHold: 1 } } },
      { excitation: { ...validPatch.excitation, params: { cycles: 2.5 } } },
      { excitation: { ...validPatch.excitation, params: { cycles: 0 } } },
      { excitation: { ...validPatch.excitation, params: { cycles: 17 } } },
      { excitation: { ...validPatch.excitation, params: { unknownParam: 1 } } },
      { excitation: { ...validPatch.excitation, duration: 1.0, params: { sweepDuration: 1.5 } } },
    ];
    for (const bad of invalidPatches) {
      expect(() => validateInputPatch(bad)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
    }

    const baseParams = {
      amplitudeMm: 10,
      speedKph: 120,
      side: 'left' as const,
      pulseLengthM: 2.2,
      freqHz: 8,
      cycles: 6,
      fStartHz: 1,
      fEndHz: 8,
      sweepDuration: 1.0,
      scale: 1,
      steerDeg: 0,
      throttlePeak: 0,
      brakePeak: 0,
      speedHold: false,
      impulseKind: null as 'heave' | 'roll' | 'pitch' | null,
    };
    const validInput = {
      steerDeg: 0,
      steerHold: true,
      throttle: 0,
      brake: 0,
      excitationLoop: false,
      excitation: {
        kind: 'heaveSweep' as const,
        startTime: 0,
        duration: 1.0,
        loop: false,
        loopMode: 'continuous' as const,
        cycleCount: 1,
        params: baseParams,
      },
    };
    expect(validateInput(validInput)).toBe(validInput);
    expect(() => validateInput({
      ...validInput,
      excitation: {
        ...validInput.excitation,
        duration: 1.0,
        params: { ...baseParams, sweepDuration: 1.2 },
      },
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));

    // Impulse presets have duration 0.12s (< 0.2s) and normalized sweepDuration 0.2s.
    const validImpulse = {
      ...validInput,
      excitation: {
        ...validInput.excitation,
        kind: 'impulseHeave' as const,
        duration: 0.12,
        params: { ...baseParams, sweepDuration: 0.2, impulseKind: 'heave' as const },
      },
    };
    expect(validateInput(validImpulse)).toBe(validImpulse);
    expect(() => validateInput({
      ...validImpulse,
      excitation: {
        ...validImpulse.excitation,
        params: { ...validImpulse.excitation.params, sweepDuration: 0.3 },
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
