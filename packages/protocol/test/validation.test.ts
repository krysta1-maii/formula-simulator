import { describe, expect, it } from 'vitest';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CAMERA_BOUNDS,
  DEFAULT_DISPLAY_PREFERENCES,
  DEFAULT_PLAYBACK_STATE,
  DEFAULT_SCENE_OVERLAYS,
  PLAYBACK_RATES,
  PROTOCOL_VERSION,
  SCENE_OVERLAY_FIELDS,
  createDefaultCameraPoseSnapshot,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createDefaultPlaybackState,
  createDefaultSceneOverlays,
  createEmptyExcitationFunctions,
  isCameraAnchorId,
  isParameterValueInSlice,
  isPlaybackRate,
  isValidSweepCellStatusOutcome,
  normalizeDriverSpec,
  validateBoundaryCondition,
  validateDisplayPreferences,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeExportReplayRequest,
  validateEpisodeSolveRequest,
  validateExcitationFunctions,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  validatePhysicsInput,
  validateSceneOverlays,
  validateSelfTestReport,
  validateSetup,
  validateSweepRequest,
  validateSweepResult,
  validateVehicleSpec,
} from '../src';
import { createLinearPiecewiseCurve } from '../src/excitation';
import {
  DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
  createDefaultDriverSpecV1,
} from '../src';
import {
  validateDriverSpec,
  validatePiecewiseCurve,
  validateReplayExportResult,
  validateReplayHeader,
  validateStaticFeatures,
} from '../src/validation';
import {
  makeFeasibilityReport,
  makePhysicsInput,
  makeReplayExportResult,
  makeReplayHeader,
  makeSelfTestReport,
  makeStaticFeatures,
  makeSweepRequest,
  makeSweepResult,
  makeTrimResult,
} from './fixtures';

describe('L1 mathematical and structural well-posedness validation', () => {
  it('validates canonical PhysicsInputV1 and allows values outside 2026 F1 product box envelopes', () => {
    const input = createDefaultPhysicsInputV1();
    expect(validatePhysicsInput(input)).toBe(input);

    const wideVehicle = {
      ...input.vehicle,
      dryMass: 420,
      inertiaScale: 1.85,
      wheelRadius: 0.25,
      tireWidthF: 0.18,
      tireWidthR: 0.62,
      maxDriveTorque: 9500,
      maxBrakeTorque: 35000,
      aeroRefClA: 8.5,
      aeroRefCdA: 3.1,
    };
    expect(validateVehicleSpec(wideVehicle)).toBe(wideVehicle);

    const wideSetup = {
      ...input.setup,
      fuelMass: 250,
      frontWeightPct: 28,
      cgHeight: 0.95,
      cgLateral: -0.4,
      torsionRateF: 5200,
      torsionRateR: 6100,
      damperRateF: 45000,
      damperRateR: 55000,
      arbRateF: 2500,
      arbRateR: 3000,
      bumpStopGapF: 120,
      bumpStopGapR: 140,
      rodLengthDeltaMmF: 35,
      rodLengthDeltaMmR: -35,
      tieRodDeltaMmF: 15,
      tieRodDeltaMmR: -15,
      camberShimDegF: -6.5,
      camberShimDegR: 4.5,
      brakeBias: 82,
      aeroLevel: 150,
      aeroBalance: 22,
    };
    expect(validateSetup(wideSetup)).toBe(wideSetup);

    const wideBoundary = {
      speedKph: 450,
      targetLatG: -7.5,
      slopeDeg: 25,
      bankDeg: -30,
      surfaceGrip: 3.5,
      speedHold: true,
    };
    expect(validateBoundaryCondition(wideBoundary)).toBe(wideBoundary);

    const wideExcitation = {
      domain: 'time_t' as const,
      span: 50000,
      road: {
        dispatchMode: 'independent' as const,
        corners: [
          createLinearPiecewiseCurve(-1, 250, 2, -250),
          null,
          null,
          null,
        ] as [ReturnType<typeof createLinearPiecewiseCurve>, null, null, null],
      },
      grip: null,
      aero: null,
      driver: {
        steerDeg: createLinearPiecewiseCurve(0, -45, 5, 45),
        throttle: null,
        brake: null,
      },
    };
    expect(validateExcitationFunctions(wideExcitation)).toBe(wideExcitation);
  });

  it('rejects mathematical ill-posedness, prototype pollution, and retired legacy fields', () => {
    const input = makePhysicsInput();

    for (const badVehicle of [
      { ...input.vehicle, dryMass: 0 },
      { ...input.vehicle, dryMass: -10 },
      { ...input.vehicle, dryMass: Number.NaN },
      { ...input.vehicle, inertiaScale: 0 },
      { ...input.vehicle, wheelRadius: -0.35 },
      { ...input.vehicle, maxDriveTorque: -1 },
      { ...input.vehicle, aeroRefClA: Number.POSITIVE_INFINITY },
      { ...input.vehicle, chassisPreset: 'modern' },
      { ...input.vehicle, wheelbase: 3.4 },
      {
        ...input.vehicle,
        frontSuspension: { ...input.vehicle.frontSuspension, lowerFrontLen: 0 },
      },
      {
        ...input.vehicle,
        frontSuspension: { ...input.vehicle.frontSuspension, lowerFrontInner: [1, 2] },
      },
      {
        ...input.vehicle,
        frontSuspension: {
          ...input.vehicle.frontSuspension,
          cartridge: { ...input.vehicle.frontSuspension.cartridge, boxZ: -0.05 },
        },
      },
      {
        ...input.vehicle,
        frontSuspension: {
          ...input.vehicle.frontSuspension,
          cartridge: { ...input.vehicle.frontSuspension.cartridge, actuationMode: 'coilover' },
        },
      },
      Object.assign(Object.create(null), { ...input.vehicle, ['__proto__']: {} }),
    ]) {
      expect(() => validateVehicleSpec(badVehicle)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
    }

    for (const badSetup of [
      { ...input.setup, fuelMass: -1 },
      { ...input.setup, torsionRateF: -5 },
      { ...input.setup, damperRateR: Number.NaN },
      { ...input.setup, arbRateF: -10 },
      { ...input.setup, bumpStopGapF: -0.1 },
      { ...input.setup, tireCompound: 'C2' },
      { ...input.setup, wheelRateF: 140 },
      { ...input.setup, rideHeightF: 30 },
    ]) {
      expect(() => validateSetup(badSetup)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
    }

    for (const badBoundary of [
      { ...input.boundary, speedKph: -0.01 },
      { ...input.boundary, surfaceGrip: -0.2 },
      { ...input.boundary, targetLatG: Number.NEGATIVE_INFINITY },
      { ...input.boundary, speedHold: 1 },
      { ...input.boundary, venue: 'rig' },
      { ...input.boundary, regime: 'static' },
      { ...input.boundary, turnRadiusM: 100 },
    ]) {
      expect(() => validateBoundaryCondition(badBoundary)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
    }

    expect(() => validatePhysicsInput({ ...input, view: {} })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );
  });

  it('validates L3 FeasibilityReportV1 and FeasibilityEvalRequest invariants', () => {
    const feasible = makeFeasibilityReport(true);
    expect(validateFeasibilityReport(feasible)).toBe(feasible);
    expect(isParameterValueInSlice(feasible.slices[0]!, 1453.94481)).toBe(true);
    expect(isParameterValueInSlice(feasible.slices[0]!, 400)).toBe(false);

    const infeasible = makeFeasibilityReport(false);
    expect(validateFeasibilityReport(infeasible)).toBe(infeasible);
    expect(isParameterValueInSlice(infeasible.slices[0]!, 2.15)).toBe(false);

    expect(() => validateFeasibilityReport({ ...feasible, violations: infeasible.violations })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    expect(() => validateFeasibilityReport({ ...infeasible, violations: [] })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );
    expect(() => validateFeasibilityReport({
      ...feasible,
      slices: [{ path: 'setup.cgHeight', intervals: [[0.4, 0.2]], bestApproachValue: 0.3, minViolationMargin: 0 }],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));
    expect(() => validateFeasibilityReport({
      ...feasible,
      slices: [{
        path: 'setup.cgHeight',
        intervals: [[0.2, 0.4], [0.35, 0.5]],
        bestApproachValue: 0.3,
        minViolationMargin: 0,
      }],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_MESSAGE' }));

    const evalReq = {
      input: makePhysicsInput(),
      parameterRanges: [
        { path: 'setup.torsionRateF', min: 500, max: 3500 },
        { path: 'boundary.targetLatG', min: -5.5, max: 5.5 },
        { path: 'boundary.surfaceGrip', min: 0.2, max: 2.2 },
      ],
    };
    expect(validateFeasibilityEvalRequest(evalReq)).toBe(evalReq);
    expect(() => validateFeasibilityEvalRequest({
      ...evalReq,
      parameterRanges: [{ path: 'setup.cgHeight', min: 0.6, max: 0.2 }],
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));
  });

  it('validates camera anchors, playback rates, and 10 boolean scene overlays', () => {
    expect(CAMERA_ANCHOR_IDS).toHaveLength(14);
    for (const id of CAMERA_ANCHOR_IDS) {
      expect(isCameraAnchorId(id)).toBe(true);
      const spec = CAMERA_ANCHOR_SPECS[id];
      expect(spec.phi).toBeGreaterThanOrEqual(CAMERA_BOUNDS.phiMinRad);
      expect(spec.phi).toBeLessThanOrEqual(CAMERA_BOUNDS.phiMaxRad);
    }
    expect(isCameraAnchorId('portrait')).toBe(false);

    const snapshot = createDefaultCameraPoseSnapshot();
    expect(snapshot.current.projection).toBe('perspective');
    expect(snapshot.poseRevision).toBe(0);

    expect(PLAYBACK_RATES).toEqual([0.1, 0.25, 0.5, 1, 2]);
    for (const rate of PLAYBACK_RATES) {
      expect(isPlaybackRate(rate)).toBe(true);
    }
    expect(isPlaybackRate(0.05)).toBe(false);
    expect(isPlaybackRate(1.5)).toBe(false);

    const playback = createDefaultPlaybackState();
    expect(playback).toEqual(DEFAULT_PLAYBACK_STATE);

    expect(SCENE_OVERLAY_FIELDS).toHaveLength(10);
    const overlays = createDefaultSceneOverlays();
    expect(overlays.opaqueWheels).toBe(true);
    expect(validateSceneOverlays(overlays)).toEqual(DEFAULT_SCENE_OVERLAYS);
    expect(() => validateSceneOverlays({ ...overlays, opaqueWheels: 'yes' })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );
    expect(() => validateSceneOverlays({ ...overlays, cameraPreset: 'threeQuarter' })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );

    const prefs = createDefaultDisplayPreferences();
    expect(validateDisplayPreferences(prefs)).toEqual(DEFAULT_DISPLAY_PREFERENCES);
  });

  it('validates episode requests, replay header, sweep, trim, and self-test payloads', () => {
    expect(PROTOCOL_VERSION).toBe(6);

    const input = makePhysicsInput();
    const solveReq = {
      episodeEpoch: 3,
      tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: createEmptyExcitationFunctions('time_t', 2),
      stepHz: 500 as const,
      seed: 0,
      chunkSamples: 32,
    };
    expect(validateEpisodeSolveRequest(solveReq)).toBe(solveReq);
    expect(validateEpisodeDecodeReplayRequest({
      episodeEpoch: 4,
      data: new ArrayBuffer(32),
      fileName: 'run.fs01replay',
    }).fileName).toBe('run.fs01replay');
    expect(validateEpisodeExportReplayRequest({
      input,
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'gzip',
      appVersion: '0.11.0',
    }).format).toBe('fs01replay');
    expect(() => validateEpisodeExportReplayRequest({
      input,
      stepHz: 500,
      seed: 0,
      format: 'csv',
      compression: 'gzip',
    })).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));

    const header = { ...makeReplayHeader(15), initialTrim: makeTrimResult() };
    expect(validateReplayHeader(header)).toBe(header);
    expect(validateReplayExportResult(makeReplayExportResult())).toMatchObject({ format: 'fs01replay' });
    expect(validateStaticFeatures(makeStaticFeatures())).toMatchObject({ frontWeightPct: 45.5 });
    expect(validateSelfTestReport(makeSelfTestReport(30))).toMatchObject({ allPass: true });

    const sweepReq = makeSweepRequest();
    expect(validateSweepRequest(sweepReq)).toBe(sweepReq);
    expect(() => validateSweepRequest({
      ...sweepReq,
      axes: [sweepReq.axes[0], { ...sweepReq.axes[0] }],
    })).toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
    expect(validateSweepResult(makeSweepResult('completed'))).toMatchObject({ status: 'completed' });
  });

  it('aligns TS piecewise curve L1 bounds with Rust wire.rs (max keyframes, cycles > 0..256, freq 0..100)', () => {
    const tooManyKeyframes = {
      keyframes: Array.from({ length: 65 }, (_, i) => ({ x: i, y: 0 })),
      segments: Array.from({ length: 64 }, () => ({ kind: 'linear' as const })),
    };
    expect(() => validatePiecewiseCurve(tooManyKeyframes)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );

    for (const badSeg of [
      { kind: 'sawtooth' as const, cycles: 0 },
      { kind: 'sawtooth' as const, cycles: -1 },
      { kind: 'sawtooth' as const, cycles: 257 },
      { kind: 'chirp' as const, freqStart: -0.1 },
      { kind: 'chirp' as const, freqStart: 100.1 },
      { kind: 'chirp' as const, freqEnd: 101 },
    ]) {
      expect(() =>
        validatePiecewiseCurve({
          keyframes: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
          segments: [badSeg],
        }),
      ).toThrowError(expect.objectContaining({ code: 'E_BAD_CONFIG' }));
    }

    expect(
      validatePiecewiseCurve({
        keyframes: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
        segments: [{ kind: 'sawtooth', amplitude: 5, cycles: 256 }],
      }).segments[0]?.cycles,
    ).toBe(256);

    expect(
      validatePiecewiseCurve({
        keyframes: [{ x: 0, y: 0 }, { x: 1, y: 0 }],
        segments: [{ kind: 'chirp', amplitude: 5, freqStart: 0, freqEnd: 100 }],
      }).segments[0]?.freqEnd,
    ).toBe(100);
  });

  it('validates DriverSpecV1 bounds, normalizes omitted driver on PhysicsInputV1, and validates EpisodeSolveRequest.driver', () => {
    const defaultDriver = createDefaultDriverSpecV1();
    expect(validateDriverSpec(defaultDriver)).toBe(defaultDriver);

    const customDriver = {
      mode: 'custom' as const,
      params: {
        previewTimeS: 0.5,
        yawDampingRatio: 1.1,
        actuatorLagS: 0.12,
        maxSteerRateDegS: 600,
        speedTimeConstantS: 1.2,
      },
    };
    expect(validateDriverSpec(customDriver)).toBe(customDriver);
    expect(validateDriverSpec({ mode: 'f1_benchmark', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS } }).mode)
      .toBe('f1_benchmark');

    const inputWithDriver = createDefaultPhysicsInputV1();
    expect(validatePhysicsInput(inputWithDriver)).toBe(inputWithDriver);

    const { driver: _omitted, ...legacyInput } = inputWithDriver;
    const normalized = validatePhysicsInput(legacyInput);
    expect(normalized.driver).toEqual({
      mode: 'open_loop_hold',
      params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
    });

    const solveReqWithDriver = {
      episodeEpoch: 5,
      tracks: [{ id: 'base', label: 'Base', vehicle: inputWithDriver.vehicle, setup: inputWithDriver.setup }],
      boundary: inputWithDriver.boundary,
      excitation: null,
      driver: customDriver,
      stepHz: 500 as const,
      seed: 0,
    };
    expect(validateEpisodeSolveRequest(solveReqWithDriver)).toBe(solveReqWithDriver);

    const headerWithLegacyInput = {
      ...makeReplayHeader(15),
      input: legacyInput,
    };
    const validatedHeader = validateReplayHeader(headerWithLegacyInput);
    expect(validatedHeader.input.driver).toEqual({
      mode: 'open_loop_hold',
      params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
    });

    for (const badDriver of [
      null,
      { mode: 'autopilot', params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, previewTimeS: 0.04 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, previewTimeS: 1.51 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, yawDampingRatio: 0.19 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, yawDampingRatio: 2.51 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, actuatorLagS: 0.004 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, actuatorLagS: 0.301 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, maxSteerRateDegS: 119 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, maxSteerRateDegS: 1801 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, speedTimeConstantS: 0.14 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, speedTimeConstantS: 4.01 } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, actuatorLagS: Number.NaN } },
      { mode: 'custom', params: { ...DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, extra: 1 } },
      { mode: 'custom', params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS, extra: true },
    ]) {
      expect(() => validateDriverSpec(badDriver)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
      expect(() => validatePhysicsInput({ ...inputWithDriver, driver: badDriver })).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
      expect(() => validateEpisodeSolveRequest({ ...solveReqWithDriver, driver: badDriver })).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
    }

    for (const partialDriver of [
      {},
      { mode: 'f1_benchmark' },
      { params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS },
      { mode: 'custom', params: null },
      { mode: 'custom', params: {} },
      { mode: 'custom', params: { previewTimeS: 0.25 } },
    ]) {
      expect(() => validateDriverSpec(partialDriver)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
      expect(() => validatePhysicsInput({ ...inputWithDriver, driver: partialDriver })).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
      expect(() => validateEpisodeSolveRequest({ ...solveReqWithDriver, driver: partialDriver })).toThrowError(
        expect.objectContaining({ code: 'E_BAD_CONFIG' }),
      );
    }
  });

  it('wrapper validators are pure: shallow-copy on driver backfill without mutating caller, safe on Object.freeze, and preserve identity when unchanged', () => {
    const fullInput = createDefaultPhysicsInputV1();
    const { driver: _omitted, ...legacyInputBase } = fullInput;
    const expectedDriver = createDefaultDriverSpecV1();

    const unfrozenFeasReq = {
      input: { ...legacyInputBase },
      parameterRanges: [{ path: 'setup.torsionRateF', min: 500, max: 3000 }],
    };
    const validatedUnfrozenFeas = validateFeasibilityEvalRequest(unfrozenFeasReq);
    expect(validatedUnfrozenFeas).not.toBe(unfrozenFeasReq);
    expect('driver' in unfrozenFeasReq.input).toBe(false);
    expect(validatedUnfrozenFeas.input.driver).toEqual(expectedDriver);

    const frozenFeasReq = Object.freeze({
      input: Object.freeze({ ...legacyInputBase }),
      parameterRanges: Object.freeze([{ path: 'setup.torsionRateF', min: 500, max: 3000 }]),
    });
    const validatedFrozenFeas = validateFeasibilityEvalRequest(frozenFeasReq);
    expect(validatedFrozenFeas).not.toBe(frozenFeasReq);
    expect('driver' in frozenFeasReq.input).toBe(false);
    expect(validatedFrozenFeas.input.driver).toEqual(expectedDriver);

    const unchangedFeasReq = Object.freeze({
      input: fullInput,
      parameterRanges: [{ path: 'setup.torsionRateF', min: 500, max: 3000 }],
    });
    expect(validateFeasibilityEvalRequest(unchangedFeasReq)).toBe(unchangedFeasReq);

    const baseSweep = makeSweepRequest();
    const unfrozenSweepReq = { ...baseSweep, base: { ...legacyInputBase } };
    const validatedUnfrozenSweep = validateSweepRequest(unfrozenSweepReq);
    expect(validatedUnfrozenSweep).not.toBe(unfrozenSweepReq);
    expect('driver' in unfrozenSweepReq.base).toBe(false);
    expect(validatedUnfrozenSweep.base.driver).toEqual(expectedDriver);

    const frozenSweepReq = Object.freeze({ ...baseSweep, base: Object.freeze({ ...legacyInputBase }) });
    const validatedFrozenSweep = validateSweepRequest(frozenSweepReq);
    expect(validatedFrozenSweep).not.toBe(frozenSweepReq);
    expect('driver' in frozenSweepReq.base).toBe(false);
    expect(validatedFrozenSweep.base.driver).toEqual(expectedDriver);

    const unchangedSweepReq = Object.freeze({ ...baseSweep, base: fullInput });
    expect(validateSweepRequest(unchangedSweepReq)).toBe(unchangedSweepReq);

    const unfrozenExportReq = {
      input: { ...legacyInputBase },
      stepHz: 500 as const,
      seed: 0,
      format: 'fs01replay' as const,
      compression: 'none' as const,
    };
    const validatedUnfrozenExport = validateEpisodeExportReplayRequest(unfrozenExportReq);
    expect(validatedUnfrozenExport).not.toBe(unfrozenExportReq);
    expect('driver' in unfrozenExportReq.input).toBe(false);
    expect(validatedUnfrozenExport.input.driver).toEqual(expectedDriver);

    const frozenExportReq = Object.freeze({
      input: Object.freeze({ ...legacyInputBase }),
      stepHz: 500 as const,
      seed: 0,
      format: 'fs01replay' as const,
      compression: 'none' as const,
    });
    const validatedFrozenExport = validateEpisodeExportReplayRequest(frozenExportReq);
    expect(validatedFrozenExport).not.toBe(frozenExportReq);
    expect('driver' in frozenExportReq.input).toBe(false);
    expect(validatedFrozenExport.input.driver).toEqual(expectedDriver);

    const unchangedExportReq = Object.freeze({
      input: fullInput,
      stepHz: 500 as const,
      seed: 0,
      format: 'fs01replay' as const,
      compression: 'none' as const,
    });
    expect(validateEpisodeExportReplayRequest(unchangedExportReq)).toBe(unchangedExportReq);

    const baseHeader = makeReplayHeader(15);
    const unfrozenHeader = { ...baseHeader, input: { ...legacyInputBase } };
    const validatedUnfrozenHeader = validateReplayHeader(unfrozenHeader);
    expect(validatedUnfrozenHeader).not.toBe(unfrozenHeader);
    expect('driver' in unfrozenHeader.input).toBe(false);
    expect(validatedUnfrozenHeader.input.driver).toEqual(expectedDriver);

    const frozenHeader = Object.freeze({ ...baseHeader, input: Object.freeze({ ...legacyInputBase }) });
    const validatedFrozenHeader = validateReplayHeader(frozenHeader);
    expect(validatedFrozenHeader).not.toBe(frozenHeader);
    expect('driver' in frozenHeader.input).toBe(false);
    expect(validatedFrozenHeader.input.driver).toEqual(expectedDriver);

    const unchangedHeader = Object.freeze({ ...baseHeader, input: fullInput });
    expect(validateReplayHeader(unchangedHeader)).toBe(unchangedHeader);
  });

  it('enforces PROTO-06 replay header sampleCount >= 1, timebase consistency, and immediate legacy v2 E_PROTOCOL_VERSION rejection', () => {
    const base = makeReplayHeader(15);
    expect(validateReplayHeader(base)).toBe(base);

    const withinTol = { ...base, totalDurationS: 0.14 + 5e-10 };
    expect(validateReplayHeader(withinTol)).toBe(withinTol);

    expect(() => validateReplayHeader({ ...base, sampleCount: 0, totalDurationS: 0 })).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => validateReplayHeader({ ...base, sampleCount: 15, totalDurationS: 0.5 })).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => validateReplayHeader({ ...base, sampleCount: 15, totalDurationS: 0.14 + 2e-9 })).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );
    expect(() => validateReplayHeader({ ...base, sampleCount: 1, totalDurationS: 0.01 })).toThrowError(
      expect.objectContaining({ code: 'E_REPLAY_INCOMPATIBLE' }),
    );

    expect(() =>
      validateReplayHeader({ ...base, formatMajor: 2, formatMinor: 0, contract: 'fs01.contracts.v0.11' }),
    ).toThrowError(expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }));
    expect(() => validateReplayHeader({ formatMajor: 2, formatMinor: 0 })).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );

    const normalizedFromIndex = normalizeDriverSpec({
      mode: 'f1_benchmark',
      params: {
        previewTimeS: 0.9,
        yawDampingRatio: 1.5,
        actuatorLagS: 0.1,
        maxSteerRateDegS: 500,
        speedTimeConstantS: 1.4,
      },
    });
    expect(normalizedFromIndex).toEqual({
      mode: 'f1_benchmark',
      params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
    });
  });

  it('enforces SWEEP-01 cross-field (cellStatus, cellOutcome, runStatus, isBatch) matrix in isValidSweepCellStatusOutcome and validateSweepResult', () => {
    const statuses = [-1, 0, 1, 2, 3, 4, 5, 6];
    const outcomes = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 255];
    const runStatuses: ReadonlyArray<'completed' | 'cancelled' | 'failed' | null> = [
      'completed',
      'cancelled',
      'failed',
      null,
    ];
    for (const isBatch of [true, false]) {
      for (const runStatus of runStatuses) {
        for (const cellStatus of statuses) {
          for (const cellOutcome of outcomes) {
            const expected =
              (cellStatus === 0 && cellOutcome >= 0 && cellOutcome <= 4)
              || (cellStatus === 1 && (cellOutcome === 5 || cellOutcome === 6))
              || (cellStatus === 2 && cellOutcome === 7)
              || (cellStatus === 3 && !isBatch && (runStatus === 'cancelled' || runStatus === 'failed') && cellOutcome === 255)
              || (cellStatus === 4 && (cellOutcome === 6 || (!isBatch && runStatus === 'failed' && cellOutcome === 255)))
              || (cellStatus === 5 && !isBatch && runStatus === 'failed' && cellOutcome === 255);
            expect(isValidSweepCellStatusOutcome(cellStatus, cellOutcome, runStatus, isBatch)).toBe(expected);
          }
        }
      }
    }

    const rejectCases: Array<{
      runStatus: 'completed' | 'cancelled' | 'failed';
      cellStatus: number;
      cellOutcome: number;
    }> = [
      { runStatus: 'completed', cellStatus: 0, cellOutcome: 5 },
      { runStatus: 'completed', cellStatus: 0, cellOutcome: 6 },
      { runStatus: 'completed', cellStatus: 0, cellOutcome: 7 },
      { runStatus: 'completed', cellStatus: 1, cellOutcome: 0 },
      { runStatus: 'completed', cellStatus: 1, cellOutcome: 4 },
      { runStatus: 'completed', cellStatus: 1, cellOutcome: 7 },
      { runStatus: 'completed', cellStatus: 2, cellOutcome: 0 },
      { runStatus: 'completed', cellStatus: 2, cellOutcome: 5 },
      { runStatus: 'completed', cellStatus: 2, cellOutcome: 6 },
      { runStatus: 'completed', cellStatus: 4, cellOutcome: 5 },
      { runStatus: 'completed', cellStatus: 4, cellOutcome: 255 },
      { runStatus: 'completed', cellStatus: 5, cellOutcome: 255 },
      { runStatus: 'cancelled', cellStatus: 3, cellOutcome: 0 },
      { runStatus: 'cancelled', cellStatus: 3, cellOutcome: 6 },
      { runStatus: 'cancelled', cellStatus: 4, cellOutcome: 255 },
      { runStatus: 'cancelled', cellStatus: 5, cellOutcome: 255 },
      { runStatus: 'failed', cellStatus: 3, cellOutcome: 7 },
      { runStatus: 'failed', cellStatus: 5, cellOutcome: 7 },
    ];
    for (const tc of rejectCases) {
      const res = makeSweepResult(tc.runStatus);
      res.cellStatus[0] = tc.cellStatus;
      res.cellOutcome[0] = tc.cellOutcome;
      if (tc.cellStatus !== 0) {
        for (const m of res.metrics) m.values[0] = Number.NaN;
        res.cellTrim[0] = { achievedLatG: Number.NaN, maxLatG: Number.NaN, limitAxle: null };
      }
      expect(() => validateSweepResult(res)).toThrowError(
        expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
      );
    }

    const failedPending = makeSweepResult('failed');
    for (const [idx, st] of [
      [0, 3],
      [1, 4],
      [2, 5],
    ] as const) {
      failedPending.cellStatus[idx] = st;
      failedPending.cellOutcome[idx] = 255;
      for (const m of failedPending.metrics) m.values[idx] = Number.NaN;
      failedPending.cellTrim[idx] = { achievedLatG: Number.NaN, maxLatG: Number.NaN, limitAxle: null };
    }
    expect(validateSweepResult(failedPending)).toBe(failedPending);
  });
});
