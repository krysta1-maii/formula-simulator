import { describe, expect, it } from 'vitest';
import type { ConditionV3, ExcitationProgramV1 } from '@fs01/protocol';
import { RIG_DEFAULTS } from '../src/domain/persistence/defaults';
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

describe('premapper-preview: SIM-01 effective initial speed & SIM-07 60s cutoff', () => {
  it('SIM-01: enforces v0 = 0 and disables speedHold in static regime despite residual speedKph', () => {
    const staleStatic: ConditionV3 = {
      ...RIG_DEFAULTS.condition,
      venue: 'rig',
      regime: 'static',
      speedKph: 108,
      speedHold: true,
    };

    expect(effectiveInitialSpeedKph(staleStatic)).toBe(0);
    expect(effectiveSpeedHold(staleStatic)).toBe(false);
    expect(effectiveInitialSpeedKph({ regime: 'cruise', speedKph: Number.NaN })).toBe(0);
    expect(effectiveInitialSpeedKph({ regime: 'cruise', speedKph: 0.1 })).toBe(0);
    expect(effectiveInitialSpeedKph({ regime: 'cruise', speedKph: 108 })).toBe(108);
    expect(effectiveSpeedHold({ regime: 'cruise', speedKph: 108, speedHold: true })).toBe(true);

    const kerb = makeBumpCurve(4, 8, 10);
    const roadOnlyProgram: ExcitationProgramV1 = {
      version: 1,
      domain: 'distance_x',
      startTime: 0,
      span: 30,
      tailDurationS: 0.6,
      road: { dispatchMode: 'all', corners: [kerb, kerb, kerb, kerb] },
      grip: null,
      aero: null,
      driver: null,
    };

    // Static regime with stale 108 kph and no throttle must stay stationary and never reach the kerb.
    const noThrottle = estimateExcitationPreview(
      roadOnlyProgram,
      staleStatic,
      RIG_DEFAULTS.spec,
      RIG_DEFAULTS.setup,
    );
    expect(noThrottle.startSpeedKph).toBe(0);
    expect(noThrottle.endSpeedKph).toBe(0);
    expect(noThrottle.termination).toBe('truncated_by_stop');
    expect(noThrottle.truncatedByStop).toBe(true);
    expect(noThrottle.truncatedByTimeLimit).toBe(false);
    expect(noThrottle.activeDurationS).toBe(0);
    expect(noThrottle.reachedDistanceM).toBe(0);
    expect(noThrottle.coveredSpanM).toBe(0);
    expect(noThrottle.uncoveredSpanStartM).toBe(0);
    expect(noThrottle.timeAtDistance(4)).toBeNull();
    expect(noThrottle.rearDelayAtStartS).toBeNull();

    // Static regime with throttle launches from 0 km/h rather than jumping to residual 108 km/h.
    const launchProgram: ExcitationProgramV1 = {
      ...roadOnlyProgram,
      driver: {
        steerDeg: null,
        throttle: makeLinearCurve(0, 0.6, 30, 0.6),
        brake: null,
      },
    };
    const withThrottle = estimateExcitationPreview(
      launchProgram,
      staleStatic,
      RIG_DEFAULTS.spec,
      RIG_DEFAULTS.setup,
    );
    expect(withThrottle.startSpeedKph).toBe(0);
    expect(withThrottle.termination).toBe('reached_target');
    expect(withThrottle.truncatedByStop).toBe(false);
    expect(withThrottle.truncatedByTimeLimit).toBe(false);
    expect(withThrottle.uncoveredSpanStartM).toBeNull();
    // Launching from rest takes > 1.0 s to cover 10 m (at 30 m/s it would be 0.33 s).
    const t10 = withThrottle.timeAtDistance(10);
    expect(t10).not.toBeNull();
    expect(t10!).toBeGreaterThan(1.0);
    expect(withThrottle.endSpeedKph).toBeGreaterThan(40);
  });

  it('SIM-07: distinguishes 60s time-limit truncation, returns null past reached distance, and caps totalDurationS to 60s', () => {
    const slowCruise: ConditionV3 = {
      ...RIG_DEFAULTS.condition,
      venue: 'provingGround',
      regime: 'cruise',
      speedKph: 10,
      speedHold: true,
    };
    const distance300m: ExcitationProgramV1 = {
      version: 1,
      domain: 'distance_x',
      startTime: 0,
      span: 300,
      tailDurationS: 0.6,
      road: null,
      grip: null,
      aero: null,
      driver: null,
    };

    const slowEst = estimateExcitationPreview(
      distance300m,
      slowCruise,
      RIG_DEFAULTS.spec,
      RIG_DEFAULTS.setup,
    );
    expect(slowEst.termination).toBe('truncated_by_time_limit');
    expect(slowEst.truncatedByStop).toBe(false);
    expect(slowEst.truncatedByTimeLimit).toBe(true);
    expect(slowEst.activeDurationS).toBeCloseTo(60, 4);
    // Tail duration must not push preview totalDurationS past the 60.0 s episode cap.
    expect(slowEst.totalDurationS).toBeCloseTo(60, 6);
    expect(slowEst.effectiveTailDurationS).toBeCloseTo(0, 6);
    // 10 km/h = 2.77778 m/s over 60 s -> ~166.67 m covered out of 300 m.
    expect(slowEst.reachedDistanceM).toBeGreaterThan(160);
    expect(slowEst.reachedDistanceM).toBeLessThan(175);
    expect(slowEst.coveredSpanM).toBeCloseTo(slowEst.reachedDistanceM, 6);
    expect(slowEst.uncoveredSpanStartM).toBeCloseTo(slowEst.reachedDistanceM, 6);
    expect(slowEst.endSpeedKph).toBeGreaterThan(9);

    // Reachable distance returns valid time; unreachable distance past reachedDistanceM returns null (never 60 s).
    const t100 = slowEst.timeAtDistance(100);
    expect(t100).not.toBeNull();
    expect(t100!).toBeGreaterThan(30);
    expect(t100!).toBeLessThan(40);
    expect(slowEst.timeAtDistance(250)).toBeNull();
    expect(slowEst.timeAtDistance(300)).toBeNull();

    // 30 km/h covers 300 m in ~36 s -> ReachedTarget with full tail preserved.
    const fastEst = estimateExcitationPreview(
      distance300m,
      { ...slowCruise, speedKph: 30 },
      RIG_DEFAULTS.spec,
      RIG_DEFAULTS.setup,
    );
    expect(fastEst.termination).toBe('reached_target');
    expect(fastEst.truncatedByStop).toBe(false);
    expect(fastEst.truncatedByTimeLimit).toBe(false);
    expect(fastEst.reachedDistanceM).toBeCloseTo(300, 4);
    expect(fastEst.coveredSpanM).toBeCloseTo(300, 4);
    expect(fastEst.uncoveredSpanStartM).toBeNull();
    expect(fastEst.effectiveTailDurationS).toBeCloseTo(0.6, 6);
    expect(fastEst.totalDurationS).toBeCloseTo(fastEst.activeDurationS + 0.6, 6);
    const t250 = fastEst.timeAtDistance(250);
    expect(t250).not.toBeNull();
    expect(t250!).toBeGreaterThan(28);
    expect(t250!).toBeLessThan(32);
    expect(fastEst.timeAtDistance(300.5)).toBeNull();
  });
});
