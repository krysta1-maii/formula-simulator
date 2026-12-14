import { describe, expect, it } from 'vitest';
import {
  AERO_FRONT_BIAS_THRESHOLD_PCT,
  AERO_REAR_STABLE_THRESHOLD_PCT,
  AXLE_LOAD_TOTAL_EPS,
  CORNER_DEFAULT_LAT_G,
  CORNER_DEFAULT_SPEED_KPH,
  CORNER_MIN_LAT_G,
  CORNER_MIN_SPEED_KPH,
  CRUISE_DEFAULT_SPEED_KPH,
  CRUISE_MIN_SPEED_KPH,
  MECHANICAL_OVERSTEER_THRESHOLD_PCT,
  MECHANICAL_UNDERSTEER_THRESHOLD_PCT,
  PLAYBACK_RATE_MATCH_EPS,
  SWEEP_FORWARD_SPEED_MIN_KPH,
  TARGET_LAT_G_ACTIVE_EPS,
  classifyBoundaryCondition,
  computeFrontAxleShare,
  computeFrontAxleShareOrFallback,
  computeLeftSideShare,
  computeLeftSideShareOrFallback,
  computeTotalNormalLoad,
  evaluateBalanceVerdict,
  formatFrontAxleSharePct,
  isPlaybackRateActive,
  needsSweepForwardSpeedWarning,
  normalizeBoundaryCondition,
  resolveMotionPresetPatch,
  resolveSpeedInputPatch,
  resolveTargetLatGInputPatch,
  stepPlaybackRate,
  summarizeBalanceVerdict,
} from '../src/domain/rules';
import { PLAYBACK_RATES } from '../src/domain/persistence/defaults';
import { SWEEP_MANEUVER_BY_ID } from '../src/domain/sweep/catalog';

describe('domain/rules: boundary classification & motion preset patches', () => {
  it('classifies static, cruise, and corner conditions purely from (speedKph, targetLatG)', () => {
    expect(
      classifyBoundaryCondition({
        speedKph: 0,
        targetLatG: 0,
        slopeDeg: 0,
        bankDeg: 0,
        surfaceGrip: 1.75,
        speedHold: false,
      }),
    ).toBe('static');
    expect(
      classifyBoundaryCondition({
        speedKph: 200,
        targetLatG: 0,
        slopeDeg: 0,
        bankDeg: 0,
        surfaceGrip: 1.75,
        speedHold: true,
      }),
    ).toBe('cruise');
    expect(
      classifyBoundaryCondition({
        speedKph: 180,
        targetLatG: 1.8,
        slopeDeg: 0,
        bankDeg: 0,
        surfaceGrip: 1.75,
        speedHold: true,
      }),
    ).toBe('corner');

    expect(
      normalizeBoundaryCondition({
        speedKph: 0,
        targetLatG: 2.0,
        slopeDeg: 3,
        bankDeg: -2,
        surfaceGrip: 1.75,
        speedHold: true,
      }),
    ).toEqual({
      speedKph: 0,
      targetLatG: 0,
      slopeDeg: 3,
      bankDeg: -2,
      surfaceGrip: 1.75,
      speedHold: false,
    });
  });

  it('resolves motion preset patches with speed and lateral-G floor defaults and B1 angle auto-zeroing', () => {
    const cruiseFromStatic = resolveMotionPresetPatch('cruise', { speedKph: 0, targetLatG: 1.8 });
    expect(cruiseFromStatic).toEqual({
      speedKph: CRUISE_DEFAULT_SPEED_KPH,
      targetLatG: 0,
      bankDeg: 0,
    });
    expect('slopeDeg' in cruiseFromStatic).toBe(false);
    expect(resolveMotionPresetPatch('cruise', { speedKph: CRUISE_MIN_SPEED_KPH, targetLatG: 2 })).toEqual({
      speedKph: 20,
      targetLatG: 0,
      bankDeg: 0,
    });
    expect(resolveMotionPresetPatch('corner', { speedKph: 10, targetLatG: 0 })).toEqual({
      speedKph: CORNER_DEFAULT_SPEED_KPH,
      targetLatG: CORNER_DEFAULT_LAT_G,
      slopeDeg: 0,
      bankDeg: 0,
    });
    expect(
      resolveMotionPresetPatch('corner', { speedKph: CORNER_MIN_SPEED_KPH, targetLatG: -CORNER_MIN_LAT_G }),
    ).toEqual({
      speedKph: 40,
      targetLatG: -0.2,
      slopeDeg: 0,
      bankDeg: 0,
    });
    const staticPatch = resolveMotionPresetPatch('static', { speedKph: 200, targetLatG: 1.5 });
    expect(staticPatch).toEqual({
      speedKph: 0,
      targetLatG: 0,
      speedHold: false,
    });
    expect('slopeDeg' in staticPatch).toBe(false);
    expect('bankDeg' in staticPatch).toBe(false);
  });

  it('links speedKph and targetLatG inputs consistently and auto-zeroes disallowed road angles (WEB-07 B1)', () => {
    const zeroSpeedPatch = resolveSpeedInputPatch(0, { targetLatG: 1.5, speedHold: true });
    expect(zeroSpeedPatch).toEqual({
      speedKph: 0,
      targetLatG: 0,
      speedHold: false,
    });
    expect('slopeDeg' in zeroSpeedPatch).toBe(false);
    expect('bankDeg' in zeroSpeedPatch).toBe(false);

    const straightSpeedPatch = resolveSpeedInputPatch(200, { targetLatG: 0, speedHold: true });
    expect(straightSpeedPatch).toEqual({
      speedKph: 200,
      targetLatG: 0,
      speedHold: true,
      bankDeg: 0,
    });
    expect('slopeDeg' in straightSpeedPatch).toBe(false);

    expect(resolveSpeedInputPatch(160, { targetLatG: 1.2, speedHold: true })).toEqual({
      speedKph: 160,
      targetLatG: 1.2,
      speedHold: true,
      slopeDeg: 0,
      bankDeg: 0,
    });
    expect(resolveSpeedInputPatch(180, { targetLatG: 1e-5, speedHold: false })).toEqual({
      speedKph: 180,
      targetLatG: 1e-5,
      speedHold: false,
      slopeDeg: 0,
      bankDeg: 0,
    });

    expect(resolveTargetLatGInputPatch(1.4, { speedKph: 0 })).toEqual({
      targetLatG: 1.4,
      speedKph: CORNER_DEFAULT_SPEED_KPH,
      slopeDeg: 0,
      bankDeg: 0,
    });
    const staticLatGPatch = resolveTargetLatGInputPatch(TARGET_LAT_G_ACTIVE_EPS, { speedKph: 0 });
    expect(staticLatGPatch).toEqual({
      speedKph: 0,
      targetLatG: 0,
      speedHold: false,
    });
    expect('slopeDeg' in staticLatGPatch).toBe(false);
    expect('bankDeg' in staticLatGPatch).toBe(false);

    expect(resolveTargetLatGInputPatch(0.8, { speedKph: 220 })).toEqual({
      targetLatG: 0.8,
      speedKph: 220,
      slopeDeg: 0,
      bankDeg: 0,
    });
    const backToStraightPatch = resolveTargetLatGInputPatch(0, { speedKph: 220 });
    expect(backToStraightPatch).toEqual({
      targetLatG: 0,
      speedKph: 220,
      bankDeg: 0,
    });
    expect('slopeDeg' in backToStraightPatch).toBe(false);
  });
});

describe('domain/rules: balance verdict & axle load shares', () => {
  it('evaluates mechanical and aero balance verdicts across thresholds', () => {
    expect(evaluateBalanceVerdict(null)).toBeNull();
    expect(summarizeBalanceVerdict(null)).toEqual({ text: '等待内核…', oversteer: false });

    const under = evaluateBalanceVerdict({
      frontWeightPct: 45,
      frontRollStiffnessPct: 45 + MECHANICAL_UNDERSTEER_THRESHOLD_PCT + 0.5,
      aeroBalancePct: 45 + AERO_FRONT_BIAS_THRESHOLD_PCT + 0.5,
    });
    expect(under?.mechanicalKind).toBe('understeer');
    expect(under?.aeroKind).toBe('frontBias');
    expect(under?.oversteer).toBe(false);

    const over = evaluateBalanceVerdict({
      frontWeightPct: 46,
      frontRollStiffnessPct: 46 + MECHANICAL_OVERSTEER_THRESHOLD_PCT - 0.5,
      aeroBalancePct: 46 + AERO_REAR_STABLE_THRESHOLD_PCT - 0.5,
    });
    expect(over?.mechanicalKind).toBe('oversteer');
    expect(over?.aeroKind).toBe('rearStable');
    expect(over?.oversteer).toBe(true);
  });

  it('computes front axle and left side load shares safely', () => {
    expect(computeTotalNormalLoad(2000, 2000, 2500, 2500)).toBe(9000);
    expect(computeFrontAxleShare(2000, 2000, 2000, 2000)).toBeCloseTo(0.5, 6);
    expect(computeFrontAxleShare(0, 0, 0, AXLE_LOAD_TOTAL_EPS * 0.5)).toBeNull();
    expect(computeFrontAxleShareOrFallback(0, 0, 0, 0, 0.45)).toBe(0.45);
    expect(formatFrontAxleSharePct(2250, 2250, 2750, 2750, 1)).toBe('45.0%');
    expect(formatFrontAxleSharePct(0, 0, 0, 0)).toBe('—');
    expect(computeLeftSideShare(3000, 1000, 3000, 1000)).toBeCloseTo(0.75, 6);
    expect(computeLeftSideShareOrFallback(0, 0, 0, 0, 0.5)).toBe(0.5);
  });
});

describe('domain/rules: playback rate and sweep speed warning', () => {
  it('supports v0.11.0 5-step playback rates (0.1x..2x) and stepping without blind cycling', () => {
    expect(PLAYBACK_RATES).toEqual([0.1, 0.25, 0.5, 1, 2]);
    expect(isPlaybackRateActive(0.5, 0.5 + PLAYBACK_RATE_MATCH_EPS * 0.5)).toBe(true);
    expect(stepPlaybackRate(PLAYBACK_RATES, 0.5, 1)).toBe(1);
    expect(stepPlaybackRate(PLAYBACK_RATES, 2, 1)).toBe(2);
    expect(stepPlaybackRate(PLAYBACK_RATES, 0.1, -1)).toBe(0.1);
  });

  it('detects forward speed requirement purely from boundary.speedKph', () => {
    expect(needsSweepForwardSpeedWarning(SWEEP_MANEUVER_BY_ID.kerbStrike, { speedKph: 0 })).toBe(
      false,
    );
    expect(
      needsSweepForwardSpeedWarning(SWEEP_MANEUVER_BY_ID.heavyBrake, {
        speedKph: SWEEP_FORWARD_SPEED_MIN_KPH - 1,
      }),
    ).toBe(true);
    expect(
      needsSweepForwardSpeedWarning(SWEEP_MANEUVER_BY_ID.heavyBrake, {
        speedKph: SWEEP_FORWARD_SPEED_MIN_KPH,
      }),
    ).toBe(false);
  });
});
