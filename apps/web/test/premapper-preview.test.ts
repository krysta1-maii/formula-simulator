import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BOUNDARY_CONDITION_V1,
  createDefaultBoundaryConditionV1,
  createDefaultSetupV1,
  createDefaultVehicleSpecV1,
  type BoundaryConditionV1,
  type ExcitationFunctionsV1,
} from '@fs01/protocol';
import {
  effectiveInitialSpeedKph,
  effectiveSpeedHold,
  estimateExcitationPreview,
} from '../src/domain/workstation/premapper-preview';

function makeLinearCurve(x0: number, y0: number, x1: number, y1: number) {
  return {
    keyframes: [
      { x: x0, y: y0 },
      { x: x1, y: y1 },
    ],
    segments: [{ kind: 'linear' as const }],
    clampOutside: true,
  };
}

function makeBumpCurve(x0: number, x1: number, amplitudeMm: number) {
  return {
    keyframes: [
      { x: x0, y: 0 },
      { x: x1, y: 0 },
    ],
    segments: [{ kind: 'bump' as const, amplitude: amplitudeMm }],
    clampOutside: false,
  };
}

describe('premapper-preview: BoundaryConditionV1 initial speed & 60s cutoff without manual tailDurationS', () => {
  const defaultVehicle = createDefaultVehicleSpecV1();
  const defaultSetup = createDefaultSetupV1();

  it('derives static zero-speed and disables speedHold cleanly from BoundaryConditionV1', () => {
    const staticBoundary: BoundaryConditionV1 = {
      ...createDefaultBoundaryConditionV1(),
      speedKph: 0,
      speedHold: true,
    };

    expect(effectiveInitialSpeedKph(staticBoundary)).toBe(0);
    expect(effectiveSpeedHold(staticBoundary)).toBe(false);
    expect(effectiveInitialSpeedKph({ speedKph: Number.NaN })).toBe(0);
    expect(effectiveInitialSpeedKph({ speedKph: 0.1 })).toBe(0);
    expect(effectiveInitialSpeedKph({ speedKph: 108 })).toBe(108);
    expect(effectiveSpeedHold({ speedKph: 108, speedHold: true })).toBe(true);

    const kerb = makeBumpCurve(4, 8, 10);
    const roadOnly: ExcitationFunctionsV1 = {
      domain: 'distance_x',
      span: 30,
      road: { dispatchMode: 'all', corners: [kerb, kerb, kerb, kerb] },
      grip: null,
      aero: null,
      driver: null,
    };

    const noThrottle = estimateExcitationPreview(
      roadOnly,
      staticBoundary,
      defaultVehicle,
      defaultSetup,
    );
    expect(noThrottle.startSpeedKph).toBe(0);
    expect(noThrottle.endSpeedKph).toBe(0);
    expect(noThrottle.termination).toBe('truncated_by_stop');
    expect(noThrottle.truncatedByStop).toBe(true);
    expect(noThrottle.activeDurationS).toBe(0);
    expect(noThrottle.timeAtDistance(4)).toBeNull();

    const launchExcitation: ExcitationFunctionsV1 = {
      ...roadOnly,
      driver: {
        steerDeg: null,
        throttle: makeLinearCurve(0, 0.6, 30, 0.6),
        brake: null,
      },
    };
    const withThrottle = estimateExcitationPreview(
      launchExcitation,
      staticBoundary,
      defaultVehicle,
      defaultSetup,
    );
    expect(withThrottle.termination).toBe('reached_target');
    expect(withThrottle.uncoveredSpanStartM).toBeNull();
    expect(withThrottle.timeAtDistance(10)).toBeGreaterThan(1.0);
    expect(withThrottle.endSpeedKph).toBeGreaterThan(40);
  });

  it('caps distance-domain preview at 60s and reports endogenous 5s decay tail budget', () => {
    const slowCruise: BoundaryConditionV1 = {
      ...createDefaultBoundaryConditionV1(),
      speedKph: 10,
      speedHold: true,
    };
    const distance300m: ExcitationFunctionsV1 = {
      domain: 'distance_x',
      span: 300,
      road: null,
      grip: null,
      aero: null,
      driver: null,
    };

    const slowEst = estimateExcitationPreview(
      distance300m,
      slowCruise,
      defaultVehicle,
      defaultSetup,
    );
    expect(slowEst.termination).toBe('truncated_by_time_limit');
    expect(slowEst.truncatedByTimeLimit).toBe(true);
    expect(slowEst.activeDurationS).toBeCloseTo(60, 4);
    expect(slowEst.maxDecayTailS).toBeCloseTo(0, 6);
    expect(slowEst.maxEstimatedDurationS).toBeCloseTo(60, 6);
    expect(slowEst.timeAtDistance(250)).toBeNull();

    const fastEst = estimateExcitationPreview(
      distance300m,
      { ...slowCruise, speedKph: 30 },
      defaultVehicle,
      defaultSetup,
    );
    expect(fastEst.termination).toBe('reached_target');
    expect(fastEst.reachedDistanceM).toBeCloseTo(300, 4);
    expect(fastEst.maxDecayTailS).toBeCloseTo(5.0, 6);
    expect(fastEst.maxEstimatedDurationS).toBeCloseTo(fastEst.activeDurationS + 5.0, 6);
    expect(fastEst.timeAtDistance(250)).toBeGreaterThan(28);
  });

  it('uses calibrated F1 compound grip ordering, default surfaceGrip fallback, and 0.05 muEff floor', () => {
    const brakingExcitation: ExcitationFunctionsV1 = {
      domain: 'distance_x',
      span: 40,
      road: null,
      grip: null,
      aero: null,
      driver: {
        steerDeg: null,
        throttle: null,
        brake: makeLinearCurve(0, 1.0, 40, 1.0),
      },
    };
    const baseBoundary: BoundaryConditionV1 = {
      ...createDefaultBoundaryConditionV1(),
      speedKph: 180,
      speedHold: false,
    };

    const withDefaultGrip = estimateExcitationPreview(
      brakingExcitation,
      baseBoundary,
      defaultVehicle,
      defaultSetup,
    );
    const withNanGrip = estimateExcitationPreview(
      brakingExcitation,
      { ...baseBoundary, surfaceGrip: Number.NaN },
      defaultVehicle,
      defaultSetup,
    );
    expect(baseBoundary.surfaceGrip).toBe(DEFAULT_BOUNDARY_CONDITION_V1.surfaceGrip);
    expect(withNanGrip.stopDistanceM).toBe(withDefaultGrip.stopDistanceM);
    expect(withNanGrip.endSpeedKph).toBe(withDefaultGrip.endSpeedKph);

    const lowGripBoundary: BoundaryConditionV1 = { ...baseBoundary, speedKph: 120, surfaceGrip: 0.4 };
    const estInter = estimateExcitationPreview(
      brakingExcitation,
      lowGripBoundary,
      defaultVehicle,
      { ...defaultSetup, tireCompound: 'Inter' },
    );
    const estC1 = estimateExcitationPreview(
      brakingExcitation,
      lowGripBoundary,
      defaultVehicle,
      { ...defaultSetup, tireCompound: 'C1' },
    );
    const estC3 = estimateExcitationPreview(
      brakingExcitation,
      lowGripBoundary,
      defaultVehicle,
      { ...defaultSetup, tireCompound: 'C3' },
    );
    const estC5 = estimateExcitationPreview(
      brakingExcitation,
      lowGripBoundary,
      defaultVehicle,
      { ...defaultSetup, tireCompound: 'C5' },
    );
    expect(estC5.endSpeedKph).toBeLessThan(estC3.endSpeedKph);
    expect(estC3.endSpeedKph).toBeLessThan(estC1.endSpeedKph);
    expect(estC1.endSpeedKph).toBeLessThan(estInter.endSpeedKph);

    const estIce008 = estimateExcitationPreview(
      brakingExcitation,
      { ...baseBoundary, speedKph: 100, surfaceGrip: 0.08 },
      defaultVehicle,
      defaultSetup,
    );
    const estIce015 = estimateExcitationPreview(
      brakingExcitation,
      { ...baseBoundary, speedKph: 100, surfaceGrip: 0.15 },
      defaultVehicle,
      defaultSetup,
    );
    expect(estIce008.endSpeedKph).toBeGreaterThan(estIce015.endSpeedKph);
  });
});
