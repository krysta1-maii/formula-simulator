import { describe, expect, it } from 'vitest';
import {
  CAMERA_ANCHOR_IDS,
  CAMERA_ANCHOR_SPECS,
  CAMERA_BOUNDS,
  CAMERA_PROJECTION_MODES,
  DEFAULT_DISPLAY_PREFERENCES,
  DEFAULT_PLAYBACK_STATE,
  DEFAULT_SCENE_OVERLAYS,
  PLAYBACK_RATES,
  PROTOCOL_VERSION,
  SCENE_OVERLAY_FIELDS,
  WORKER_PROTOCOL,
  createDefaultCameraPoseSnapshot,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createDefaultPlaybackState,
  createDefaultSceneOverlays,
  createEmptyExcitationFunctions,
  createLinearPiecewiseCurve,
  createTransferableBufferPairs,
  isParameterValueInSlice,
  validateBoundaryCondition,
  validateCameraAnchorId,
  validateCameraPose,
  validateCameraPoseSnapshot,
  validateDisplayPreferences,
  validateEpisodeCancelAck,
  validateEpisodeCancelRequest,
  validateEpisodeDecodeReplayRequest,
  validateEpisodeExportReplayRequest,
  validateEpisodeProgressChunk,
  validateEpisodeSolveComplete,
  validateEpisodeSolveRequest,
  validateExcitationFunctions,
  validateFeasibilityEvalRequest,
  validateFeasibilityReport,
  validatePhysicsInit,
  validatePhysicsInput,
  validatePiecewiseCurve,
  validatePlaybackRate,
  validatePlaybackState,
  validateReplayExportResult,
  validateReplayHeader,
  validateSceneOverlays,
  validateSelfTestReport,
  validateSetup,
  validateStaticFeatures,
  validateSweepRequest,
  validateSweepResult,
  validateTelemetrySamplesPayload,
  validateTransportInit,
  validateTrimResult,
  validateVehicleSpec,
  validateWorkerEnvelope,
} from '../src';
import {
  HASH_A,
  makeFeasibilityReport,
  makeInit,
  makePhysicsInput,
  makeReplayExportResult,
  makeReplayHeader,
  makeSelfTestReport,
  makeStaticFeatures,
  makeSweepRequest,
  makeSweepResult,
  makeTelemetrySampleWords,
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

  it('validates camera pose snapshots, 14 anchor IDs, playback state, and 9 boolean scene overlays', () => {
    expect(CAMERA_PROJECTION_MODES).toEqual(['perspective', 'orthographic']);
    expect(CAMERA_ANCHOR_IDS).toHaveLength(14);
    for (const id of CAMERA_ANCHOR_IDS) {
      expect(validateCameraAnchorId(id)).toBe(id);
      const spec = CAMERA_ANCHOR_SPECS[id];
      expect(spec.phi).toBeGreaterThanOrEqual(CAMERA_BOUNDS.phiMinRad);
      expect(spec.phi).toBeLessThanOrEqual(CAMERA_BOUNDS.phiMaxRad);
    }
    expect(() => validateCameraAnchorId('portrait')).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );

    const snapshot = createDefaultCameraPoseSnapshot();
    expect(validateCameraPoseSnapshot(snapshot)).toBe(snapshot);
    const bottomPose = {
      theta: Math.PI / 2,
      phi: Math.PI - 0.002,
      zoom: 6,
      target: [0, 0.55, 0] as [number, number, number],
      projection: 'orthographic' as const,
    };
    expect(validateCameraPose(bottomPose)).toBe(bottomPose);
    expect(() => validateCameraPose({ ...bottomPose, phi: 0 })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );
    expect(() => validateCameraPose({ ...bottomPose, phi: Math.PI })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );
    expect(() => validateCameraPose({ ...bottomPose, zoom: 0 })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );

    expect(PLAYBACK_RATES).toEqual([0.1, 0.25, 0.5, 1, 2]);
    for (const rate of PLAYBACK_RATES) {
      expect(validatePlaybackRate(rate)).toBe(rate);
    }
    expect(() => validatePlaybackRate(0.05)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );
    expect(() => validatePlaybackRate(1.5)).toThrowError(
      expect.objectContaining({ code: 'E_BAD_CONFIG' }),
    );

    const playback = createDefaultPlaybackState();
    expect(validatePlaybackState(playback)).toEqual(DEFAULT_PLAYBACK_STATE);
    expect(() => validatePlaybackState({ ...playback, rate: 0.05 })).toThrowError(
      expect.objectContaining({ code: 'E_BAD_MESSAGE' }),
    );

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

  it('validates init, worker envelope, episode RPC, replay header, sweep, trim, and self-test payloads', () => {
    const pairs = createTransferableBufferPairs();
    const init = makeInit({ mode: 'transferable', core: pairs.core, extension: pairs.extension });
    expect(validatePhysicsInit(init)).toBe(init);
    expect(validateTransportInit(init.transport!, 1)).toBe(init.transport);
    expect(() => validatePhysicsInit({ ...init, protocolVersion: 5 })).toThrowError(
      expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }),
    );
    expect(() => validateWorkerEnvelope({
      protocol: 'fs01.worker.v5',
      sessionId: 's',
      epoch: 1,
      seq: 1,
      requestId: null,
    })).toThrowError(expect.objectContaining({ code: 'E_PROTOCOL_VERSION' }));
    expect(validateWorkerEnvelope({
      protocol: WORKER_PROTOCOL,
      sessionId: 's',
      epoch: 1,
      seq: 1,
      requestId: null,
    }).protocol).toBe(WORKER_PROTOCOL);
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
    expect(validateEpisodeCancelRequest({ episodeEpoch: 3 })).toEqual({ episodeEpoch: 3 });
    expect(validateEpisodeCancelAck({ episodeEpoch: 3, cancelled: true })).toEqual({
      episodeEpoch: 3,
      cancelled: true,
    });
    expect(validateEpisodeProgressChunk({
      episodeEpoch: 3,
      trackIndex: 0,
      trackId: 'base',
      startSampleIndex: 0,
      chunkSampleCount: 10,
      solvedSampleCount: 10,
      totalSampleCount: 50,
      progress: 0.2,
    }).progress).toBe(0.2);
    expect(validateEpisodeSolveComplete({
      episodeEpoch: 3,
      status: 'ready',
      bundleBuffer: new ArrayBuffer(64),
      solveDurationMs: 4.5,
    }).status).toBe('ready');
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

    const header = makeReplayHeader(15);
    expect(validateReplayHeader(header)).toBe(header);
    expect(validateReplayExportResult(makeReplayExportResult())).toMatchObject({ format: 'fs01replay' });
    expect(validateStaticFeatures(makeStaticFeatures())).toMatchObject({ frontWeightPct: 45.5 });
    expect(validateTrimResult(makeTrimResult())).toMatchObject({ classification: 'static' });
    expect(validateSelfTestReport(makeSelfTestReport(30))).toMatchObject({ allPass: true });

    const sweepReq = makeSweepRequest();
    expect(validateSweepRequest(sweepReq)).toBe(sweepReq);
    expect(() => validateSweepRequest({
      ...sweepReq,
      axes: [sweepReq.axes[0], { ...sweepReq.axes[0] }],
    })).toThrowError(expect.objectContaining({ code: 'E_SWEEP_INVALID' }));
    expect(validateSweepResult(makeSweepResult('completed'))).toMatchObject({ status: 'completed' });

    expect(validateTelemetrySamplesPayload({
      experimentConfigHash: HASH_A,
      segment: 0,
      sampleCount: 2,
      reset: false,
      words: makeTelemetrySampleWords(2),
    })).toMatchObject({ sampleCount: 2 });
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
});
