import { describe, expect, expectTypeOf, it } from 'vitest';
import { EXCITATION_FUNCTIONS_V1_FIELDS, type ExcitationFunctionsV1 } from '../src/excitation';
import {
  AXLE_MECHANISM_SPEC_V1_FIELDS,
  BOUNDARY_CONDITION_V1_FIELDS,
  DEFAULT_BOUNDARY_CONDITION_V1,
  DEFAULT_DRIVER_SPEC_V1,
  DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
  DEFAULT_VEHICLE_SPEC_V1,
  DRIVER_REGULATOR_MODES,
  DRIVER_REGULATOR_PARAMS_V1_FIELDS,
  DRIVER_REGULATOR_PARAM_RANGES,
  DRIVER_SPEC_V1_FIELDS,
  F1_2026_DEFAULT_MECHANISM,
  INBOARD_CARTRIDGE_SPEC_V1_FIELDS,
  PHYSICS_INPUT_V1_FIELDS,
  SETUP_V1_FIELDS,
  VEHICLE_SPEC_V1_FIELDS,
  classifyBoundaryCondition,
  createDefaultBoundaryConditionV1,
  createDefaultDriverSpecV1,
  createDefaultPhysicsInputV1,
  createDefaultVehicleSpecV1,
  deriveAxleAssemblyPose,
  deriveVehicleDimensions,
  deriveWheelbase,
  normalizeBoundaryCondition,
  normalizeDriverSpec,
  type AxleMechanismSpecV1,
  type BoundaryConditionV1,
  type DriverRegulatorParamsV1,
  type DriverSpecV1,
  type InboardCartridgeSpecV1,
  type PhysicsInputV1,
  type SetupV1,
  type VehicleSpecV1,
} from '../src/schema';

describe('public protocol type coverage and first-principles derivation', () => {
  it('keeps every canonical PhysicsInputV1 key represented by its runtime field manifest', () => {
    expectTypeOf<keyof InboardCartridgeSpecV1>().toEqualTypeOf<(typeof INBOARD_CARTRIDGE_SPEC_V1_FIELDS)[number]>();
    expectTypeOf<keyof AxleMechanismSpecV1>().toEqualTypeOf<(typeof AXLE_MECHANISM_SPEC_V1_FIELDS)[number]>();
    expectTypeOf<keyof VehicleSpecV1>().toEqualTypeOf<(typeof VEHICLE_SPEC_V1_FIELDS)[number]>();
    expectTypeOf<keyof SetupV1>().toEqualTypeOf<(typeof SETUP_V1_FIELDS)[number]>();
    expectTypeOf<keyof BoundaryConditionV1>().toEqualTypeOf<(typeof BOUNDARY_CONDITION_V1_FIELDS)[number]>();
    expectTypeOf<keyof ExcitationFunctionsV1>().toEqualTypeOf<(typeof EXCITATION_FUNCTIONS_V1_FIELDS)[number]>();
    expectTypeOf<keyof DriverRegulatorParamsV1>().toEqualTypeOf<(typeof DRIVER_REGULATOR_PARAMS_V1_FIELDS)[number]>();
    expectTypeOf<keyof DriverSpecV1>().toEqualTypeOf<(typeof DRIVER_SPEC_V1_FIELDS)[number]>();
    expectTypeOf<keyof PhysicsInputV1>().toEqualTypeOf<(typeof PHYSICS_INPUT_V1_FIELDS)[number]>();
  });

  it('derives exact 2026 F1 wheelbase, front/rear track, and camber purely from F1_2026_DEFAULT_MECHANISM', () => {
    const spec = createDefaultVehicleSpecV1();
    const frontPose = deriveAxleAssemblyPose(F1_2026_DEFAULT_MECHANISM.front, spec.wheelRadius);
    const rearPose = deriveAxleAssemblyPose(F1_2026_DEFAULT_MECHANISM.rear, spec.wheelRadius);

    expect(frontPose).not.toBeNull();
    expect(rearPose).not.toBeNull();
    const frontCos = Math.cos((frontPose!.staticCamberDeg * Math.PI) / 180);
    const rearCos = Math.cos((rearPose!.staticCamberDeg * Math.PI) / 180);
    expect(frontPose!.hubCenter[0]).toBeCloseTo(1.7, 4);
    expect(frontPose!.hubCenter[1]).toBeCloseTo(spec.wheelRadius * frontCos, 10);
    expect(frontPose!.hubCenter[2]).toBeCloseTo(0.8, 4);
    expect(frontPose!.staticCamberDeg).toBeCloseTo(-1.15, 2);
    expect(frontPose!.staticToeDeg).toBeCloseTo(0, 3);

    expect(rearPose!.hubCenter[0]).toBeCloseTo(-1.7, 4);
    expect(rearPose!.hubCenter[1]).toBeCloseTo(spec.wheelRadius * rearCos, 10);
    expect(rearPose!.hubCenter[2]).toBeCloseTo(0.755, 4);
    expect(rearPose!.staticCamberDeg).toBeCloseTo(-0.8, 2);
    expect(rearPose!.staticToeDeg).toBeCloseTo(0, 3);

    const dims = deriveVehicleDimensions(DEFAULT_VEHICLE_SPEC_V1);
    expect(dims).not.toBeNull();
    expect(dims!.wheelbase).toBeCloseTo(frontPose!.hubCenter[0] - rearPose!.hubCenter[0], 12);
    expect(dims!.trackFront).toBeCloseTo(frontPose!.hubCenter[2] * 2, 12);
    expect(dims!.trackRear).toBeCloseTo(rearPose!.hubCenter[2] * 2, 12);
    expect(dims!.wheelbase).toBeCloseTo(3.4, 4);
    expect(dims!.trackFront).toBeCloseTo(1.6, 4);
    expect(dims!.trackRear).toBeCloseTo(1.51, 4);
    expect(deriveWheelbase(spec)).toBeCloseTo(dims!.wheelbase, 12);
    expect(spec.frontSuspension.cartridge.actuationMode).toBe('pushrod');
    expect(spec.rearSuspension.cartridge.actuationMode).toBe('pullrod');
  });

  it('returns null when wishbone spheres fail to intersect', () => {
    const broken = createDefaultVehicleSpecV1();
    broken.frontSuspension.lowerFrontLen = 0.05;
    expect(deriveAxleAssemblyPose(broken.frontSuspension, broken.wheelRadius)).toBeNull();
    expect(deriveVehicleDimensions(broken)).toBeNull();
    expect(deriveWheelbase(broken)).toBeNull();
  });

  it('derives motion classification purely and enforces canonical zero-speed normalization', () => {
    const base = createDefaultBoundaryConditionV1();
    expect(classifyBoundaryCondition(base)).toBe('static');

    const zeroSpeedDirty: BoundaryConditionV1 = {
      speedKph: 0,
      targetLatG: 2.5,
      slopeDeg: 3,
      bankDeg: -2,
      surfaceGrip: 1.2,
      speedHold: true,
    };
    const normalized = normalizeBoundaryCondition(zeroSpeedDirty);
    expect(normalized).toEqual({
      speedKph: 0,
      targetLatG: 0,
      slopeDeg: 3,
      bankDeg: -2,
      surfaceGrip: 1.2,
      speedHold: false,
    });
    expect(classifyBoundaryCondition(normalized)).toBe('static');

    const cruise: BoundaryConditionV1 = { ...base, speedKph: 240, targetLatG: 0, speedHold: true };
    expect(classifyBoundaryCondition(cruise)).toBe('cruise');
    expect(normalizeBoundaryCondition(cruise)).toEqual(cruise);

    const corner: BoundaryConditionV1 = { ...base, speedKph: 180, targetLatG: 2.1, speedHold: true };
    expect(classifyBoundaryCondition(corner)).toBe('corner');

    const input = createDefaultPhysicsInputV1();
    expect(input.excitation).toBeNull();
    expect(input.driver).toEqual({
      mode: 'open_loop_hold',
      params: {
        previewTimeS: 0.25,
        yawDampingRatio: 0.85,
        actuatorLagS: 0.025,
        maxSteerRateDegS: 800,
        speedTimeConstantS: 0.60,
      },
    });
    expect(DRIVER_REGULATOR_MODES).toEqual(['open_loop_hold', 'f1_benchmark', 'custom']);
    expect(DEFAULT_DRIVER_SPEC_V1.params).toBe(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS);
    expect(createDefaultDriverSpecV1()).toEqual(DEFAULT_DRIVER_SPEC_V1);
    expect(DRIVER_REGULATOR_PARAM_RANGES).toEqual({
      previewTimeS: [0.05, 1.50],
      yawDampingRatio: [0.20, 2.50],
      actuatorLagS: [0.005, 0.300],
      maxSteerRateDegS: [120, 1800],
      speedTimeConstantS: [0.15, 4.00],
    });
    expect(DEFAULT_BOUNDARY_CONDITION_V1.surfaceGrip).toBe(1.75);
    expect(input.boundary.surfaceGrip).toBe(1.75);
    expect(input.setup.torsionRateF).toBe(1453.9448099993863);
    expect(input.setup.torsionRateR).toBe(1732.251503009199);
    expect(input.setup.damperRateF).toBe(2412.1709361161275);
    expect(input.setup.damperRateR).toBe(17963.410389863555);
    expect(input.setup.arbRateF).toBe(446.7438641913031);
    expect(input.setup.arbRateR).toBe(566.6439660800547);
  });

  it('aligns normalizeBoundaryCondition and classifyBoundaryCondition tolerances with Rust config.rs', () => {
    const base = createDefaultBoundaryConditionV1();

    const nearZeroSpeed = normalizeBoundaryCondition({
      ...base,
      speedKph: 5e-10,
      targetLatG: 1.5,
      slopeDeg: 2,
      bankDeg: -1,
      speedHold: true,
    });
    expect(nearZeroSpeed).toEqual({
      speedKph: 0,
      targetLatG: 0,
      slopeDeg: 2,
      bankDeg: -1,
      surfaceGrip: base.surfaceGrip,
      speedHold: false,
    });

    const slightlyMoving = normalizeBoundaryCondition({
      ...base,
      speedKph: 1e-6,
      targetLatG: 1.5,
      speedHold: true,
    });
    expect(slightlyMoving.speedKph).toBe(1e-6);
    expect(slightlyMoving.targetLatG).toBe(1.5);
    expect(slightlyMoving.speedHold).toBe(true);

    expect(classifyBoundaryCondition({ ...base, speedKph: 180, targetLatG: 5e-5 })).toBe('cruise');
    expect(classifyBoundaryCondition({ ...base, speedKph: 180, targetLatG: -1e-4 })).toBe('cruise');
    expect(classifyBoundaryCondition({ ...base, speedKph: 180, targetLatG: 2e-4 })).toBe('corner');
    expect(classifyBoundaryCondition({ ...base, speedKph: Number.NaN, targetLatG: 2.0 })).toBe('static');
    expect(classifyBoundaryCondition({ ...base, speedKph: 180, targetLatG: Number.NaN })).toBe('cruise');
  });

  it('normalizes non-custom DriverSpecV1 params to cloned F1 benchmark defaults while preserving custom params (WEB-09)', () => {
    const dirtyParams: DriverRegulatorParamsV1 = Object.freeze({
      previewTimeS: 0.72,
      yawDampingRatio: 1.45,
      actuatorLagS: 0.11,
      maxSteerRateDegS: 420,
      speedTimeConstantS: 1.85,
    });

    const openLoopDirty: DriverSpecV1 = Object.freeze({
      mode: 'open_loop_hold',
      params: dirtyParams,
    });
    const normOpen = normalizeDriverSpec(openLoopDirty);
    expect(normOpen).toEqual({
      mode: 'open_loop_hold',
      params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
    });
    expect(normOpen.params).not.toBe(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS);
    expect(normOpen.params).not.toBe(dirtyParams);

    const f1Dirty: DriverSpecV1 = Object.freeze({
      mode: 'f1_benchmark',
      params: dirtyParams,
    });
    const normF1 = normalizeDriverSpec(f1Dirty);
    expect(normF1).toEqual({
      mode: 'f1_benchmark',
      params: DEFAULT_F1_BENCHMARK_DRIVER_PARAMS,
    });
    expect(normF1.params).not.toBe(DEFAULT_F1_BENCHMARK_DRIVER_PARAMS);
    expect(normF1.params).not.toBe(normOpen.params);

    const customSpec: DriverSpecV1 = Object.freeze({
      mode: 'custom',
      params: dirtyParams,
    });
    const normCustom = normalizeDriverSpec(customSpec);
    expect(normCustom).toEqual({
      mode: 'custom',
      params: dirtyParams,
    });
    expect(normCustom.params).not.toBe(dirtyParams);
  });
});
