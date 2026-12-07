import { describe, expect, it, vi } from 'vitest';
import {
  CORE_FRAME_BYTE_LENGTH, FRAME_EXTENSION_BYTE_LENGTH, createTransferableBufferPairs,
  isSharedTransportAvailable, validateExportReplayOptions, validateInput, validateInputPatch,
  validatePhysicsInit, validatePlaybackRate, validateReplayExportResult, validateReplaySeriesData,
  validateSelfTestReport, validateStaticFeatures, validateSweepCellApplyRequest,
  validateSweepRequest, validateSweepResult, validateTelemetrySamplesPayload,
  validateTelemetrySnapshot, validateTransportInit, validateTrimResponse, validateWorkerEnvelope,
  writeFrameHeader,
} from '../src';
import {
  HASH_A, HASH_B, makeInit, makeReplayExportResult, makeReplaySeriesData, makeSelfTestReport,
  makeStaticFeatures, makeSweepRequest, makeSweepResult, makeTelemetrySampleWords,
} from './fixtures';

describe('protocol runtime validation', () => {
  it('validates complete init and rejects epoch/version drift', () => {
    const pairs = createTransferableBufferPairs();
    const init = makeInit({ mode: 'transferable', core: pairs.core, extension: pairs.extension });
    expect(validatePhysicsInit(init)).toBe(init);
    expect(validatePhysicsInit({ ...init, autoStartClock: false }).autoStartClock).toBe(false);
    expect(validatePhysicsInit({ ...init, autoStartClock: true }).autoStartClock).toBe(true);
    expect(() => validatePhysicsInit({ ...init, autoStartClock: 'false' })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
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

  it('guards isSharedTransportAvailable against SAB/BigInt64Array construction errors (P2-3)', () => {
    expect(isSharedTransportAvailable(false)).toBe(false);
    expect(isSharedTransportAvailable(true)).toBe(true);

    const sabSpy = vi.spyOn(globalThis, 'SharedArrayBuffer').mockImplementation(function () {
      throw new RangeError('SAB blocked');
    } as unknown as typeof SharedArrayBuffer);
    try {
      expect(isSharedTransportAvailable(true)).toBe(false);
    } finally {
      sabSpy.mockRestore();
    }

    const bigIntSpy = vi.spyOn(globalThis, 'BigInt64Array').mockImplementation(function () {
      throw new TypeError('BigInt64Array blocked');
    } as unknown as typeof BigInt64Array);
    try {
      expect(isSharedTransportAvailable(true)).toBe(false);
    } finally {
      bigIntSpy.mockRestore();
    }
  });

  it('rejects duplicate ArrayBuffers in validateTransportInit (P2-4)', () => {
    const pairs = createTransferableBufferPairs();
    expect(validateTransportInit({ mode: 'transferable', core: pairs.core, extension: pairs.extension })).toBeTruthy();

    expect(() => validateTransportInit({
      mode: 'transferable',
      core: [pairs.core[0], pairs.core[0]],
      extension: pairs.extension,
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    expect(() => validateTransportInit({
      mode: 'transferable',
      core: pairs.core,
      extension: [pairs.extension[0], pairs.extension[0]],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });

  it('rejects negative and -Infinity TrimResult residuals while accepting >= 0 and +Infinity (P2-6)', () => {
    const makeTrim = (residual: number) => ({
      requestId: 'req-trim-1',
      result: {
        regime: 'corner' as const,
        feasible: Number.isFinite(residual),
        reason: null,
        limitAxle: null,
        limitLabel: '',
        speedKph: 180,
        targetLatG: 2.0,
        achievedLatG: 2.0,
        maxLatG: 2.4,
        turnRadiusM: 127.5,
        u0: { steerDeg: 3.1, throttle: 0.4, brake: 0, rackShift: 0.01 },
        x0: {
          heave: 0, pitch: 0, roll: 0, betaRad: 0, betaDeg: 0, yawRate: 0,
          wheelOmega: [140, 140, 140, 140], kappa: [0, 0, 0, 0], sigmaY: [0, 0, 0, 0],
        },
        aero: { downforceN: 3500, dragN: 1000, downforceFrontEqN: 1540, downforceRearEqN: 1960, xCoP: -0.2 },
        rideHeightMm: { front: 26, rear: 41 },
        bottomed: false,
        residual,
        iterations: 12,
      },
      revisions: { geometryRevision: 0, setupRevision: 0 },
      physicsConfigHash: HASH_A,
      experimentConfigHash: HASH_B,
      effectiveStep: 0,
    });

    expect(validateTrimResponse(makeTrim(0), 'req-trim-1')).toBeTruthy();
    expect(validateTrimResponse(makeTrim(1e-7), 'req-trim-1')).toBeTruthy();
    expect(validateTrimResponse(makeTrim(Number.POSITIVE_INFINITY), 'req-trim-1')).toBeTruthy();

    for (const bad of [-0.001, -1, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(() => validateTrimResponse(makeTrim(bad), 'req-trim-1')).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
    }
  });

  it('rejects malformed SweepResult axes, metrics, completedCount, and status/error invariants (P2-6)', () => {
    expect(validateSweepResult(makeSweepResult('completed'))).toBeTruthy();
    expect(validateSweepResult(makeSweepResult('failed'))).toBeTruthy();

    // Unknown axis path (not in SETUP_NUMERIC_RANGES)
    const badAxisPath = makeSweepResult('completed');
    (badAxisPath.axes[0] as { path: string }).path = 'setup.tireCompound';
    expect(() => validateSweepResult(badAxisPath)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    // Duplicate axis paths
    const dupAxes = makeSweepResult('completed');
    dupAxes.axes[1] = { ...dupAxes.axes[0] };
    expect(() => validateSweepResult(dupAxes)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    // Empty metrics
    const emptyMetrics = makeSweepResult('completed');
    emptyMetrics.metrics = [];
    expect(() => validateSweepResult(emptyMetrics)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    // Duplicate metrics
    const dupMetrics = makeSweepResult('completed');
    dupMetrics.metrics.push({ metric: 'cplvN', values: new Float64Array(256).fill(1) });
    expect(() => validateSweepResult(dupMetrics)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    // completedCount > cells
    const overCompleted = makeSweepResult('completed');
    overCompleted.completedCount = 257;
    expect(() => validateSweepResult(overCompleted)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    // completed with non-null error
    const completedWithErr = makeSweepResult('completed');
    completedWithErr.error = {
      code: 'E_INTERNAL', sessionId: 'session-1', requestId: null, fatal: false, message: 'err', details: null,
    };
    expect(() => validateSweepResult(completedWithErr)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    // failed with null error
    const failedWithoutErr = makeSweepResult('failed');
    failedWithoutErr.error = null;
    expect(() => validateSweepResult(failedWithoutErr)).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
  });

  it('validates TelemetrySnapshot diagnostics array lengths and element types and rejects invalid solver_flags (P2-5/P2-6)', () => {
    const makeSnapshot = (overrides?: {
      solverFlags?: number;
      diagnostics?: Record<string, unknown>;
    }) => {
      const core = new ArrayBuffer(CORE_FRAME_BYTE_LENGTH);
      const extension = new ArrayBuffer(FRAME_EXTENSION_BYTE_LENGTH);
      const coreView = new Float64Array(core);
      writeFrameHeader(coreView, {
        frameSeq: 1, simTime: 0.01, revisions: { geometryRevision: 0, setupRevision: 0 }, solverFlags: 64,
      });
      if (overrides?.solverFlags !== undefined) coreView[4] = overrides.solverFlags;
      return {
        replay: {},
        frame: { frameSeq: 1, core, extension },
        diagnostics: {
          fallbackReason: [null, 'geom-limit', null, null],
          motionRatioState: ['ok', 'unavailable', 'ok', 'ok'],
          rockerFeasible: [true, false, true, true],
          solverOk: true,
          ...overrides?.diagnostics,
        },
        summary: null,
        warnings: [],
      };
    };

    expect(validateTelemetrySnapshot(makeSnapshot())).toBeTruthy();

    // Invalid solver_flags inside snapshot frame core
    expect(() => validateTelemetrySnapshot(makeSnapshot({ solverFlags: 3 }))).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

    const invalidDiagnostics: Array<Record<string, unknown>> = [
      { fallbackReason: [null, null, null] },
      { fallbackReason: [null, 123, null, null] },
      { motionRatioState: ['ok', 'ok', 'ok'] },
      { motionRatioState: ['ok', 'broken', 'ok', 'ok'] },
      { rockerFeasible: [true, true, true] },
      { rockerFeasible: [true, 'true', true, true] },
    ];
    for (const badDiag of invalidDiagnostics) {
      expect(() => validateTelemetrySnapshot(makeSnapshot({ diagnostics: badDiag }))).toThrowError(
        expect.objectContaining({ code: 'E_SNAPSHOT_INVALID' }),
      );
    }
  });
});
