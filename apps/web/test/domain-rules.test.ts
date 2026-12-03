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
  computeFrontAxleShare,
  computeFrontAxleShareOrFallback,
  computeLeftSideShare,
  computeLeftSideShareOrFallback,
  computeTotalNormalLoad,
  cyclePlaybackRate,
  evaluateBalanceVerdict,
  formatFrontAxleSharePct,
  isPlaybackRateActive,
  needsSweepForwardSpeedWarning,
  resolveRegimeSwitchPatch,
  resolveSpeedInputPatch,
  resolveTargetLatGInputPatch,
  resolveVenueSwitchPatch,
  stepPlaybackRate,
  summarizeBalanceVerdict,
} from '../src/domain/rules';
import { PLAYBACK_RATES } from '../src/persistence/defaults';
import { SWEEP_MANEUVER_BY_ID } from '../src/sweep/catalog';

describe('W1-2 domain/rules: condition & trim linkage', () => {
  it('switches venues with exact rig and provingGround patches', () => {
    expect(resolveVenueSwitchPatch('rig')).toEqual({
      venue: 'rig',
      regime: 'static',
      speedKph: 0,
      speedHold: false,
    });
    expect(resolveVenueSwitchPatch('provingGround')).toEqual({
      venue: 'provingGround',
      slope: 0,
      bank: 0,
    });
  });

  it('switches regimes with speed and lateral-G floor defaults', () => {
    // cruise below threshold defaults to 240 km/h
    expect(resolveRegimeSwitchPatch('cruise', { speedKph: 0, targetLatG: 1.8 })).toEqual({
      venue: 'provingGround',
      regime: 'cruise',
      speedKph: CRUISE_DEFAULT_SPEED_KPH,
      targetLatG: 0,
    });
    expect(resolveRegimeSwitchPatch('cruise', { speedKph: CRUISE_MIN_SPEED_KPH - 0.1, targetLatG: 0 })).toEqual({
      venue: 'provingGround',
      regime: 'cruise',
      speedKph: 240,
      targetLatG: 0,
    });
    // cruise at or above threshold preserves current speed
    expect(resolveRegimeSwitchPatch('cruise', { speedKph: CRUISE_MIN_SPEED_KPH, targetLatG: 2 })).toEqual({
      venue: 'provingGround',
      regime: 'cruise',
      speedKph: 20,
      targetLatG: 0,
    });
    expect(resolveRegimeSwitchPatch('cruise', { speedKph: 295, targetLatG: -1.5 })).toEqual({
      venue: 'provingGround',
      regime: 'cruise',
      speedKph: 295,
      targetLatG: 0,
    });

    // corner below thresholds defaults to 180 km/h and +1.6 G
    expect(resolveRegimeSwitchPatch('corner', { speedKph: 10, targetLatG: 0 })).toEqual({
      venue: 'provingGround',
      regime: 'corner',
      speedKph: CORNER_DEFAULT_SPEED_KPH,
      targetLatG: CORNER_DEFAULT_LAT_G,
    });
    expect(
      resolveRegimeSwitchPatch('corner', {
        speedKph: CORNER_MIN_SPEED_KPH - 1,
        targetLatG: -(CORNER_MIN_LAT_G - 0.01),
      }),
    ).toEqual({
      venue: 'provingGround',
      regime: 'corner',
      speedKph: 180,
      targetLatG: 1.6,
    });
    // corner at or above thresholds preserves speed & signed targetLatG (including left turn)
    expect(
      resolveRegimeSwitchPatch('corner', {
        speedKph: CORNER_MIN_SPEED_KPH,
        targetLatG: -CORNER_MIN_LAT_G,
      }),
    ).toEqual({
      venue: 'provingGround',
      regime: 'corner',
      speedKph: 40,
      targetLatG: -0.2,
    });
    expect(resolveRegimeSwitchPatch('corner', { speedKph: 210, targetLatG: -2.4 })).toEqual({
      venue: 'provingGround',
      regime: 'corner',
      speedKph: 210,
      targetLatG: -2.4,
    });

    // static resets speed, targetLatG, and speedHold without overriding venue
    expect(resolveRegimeSwitchPatch('static', { speedKph: 200, targetLatG: 1.5 })).toEqual({
      regime: 'static',
      speedKph: 0,
      targetLatG: 0,
      speedHold: false,
    });
  });

  it('links speedKph slider input with venue, regime, and speedHold', () => {
    // Non-zero speed on rig switches to provingGround + cruise
    expect(resolveSpeedInputPatch(120, { venue: 'rig', regime: 'static' })).toEqual({
      speedKph: 120,
      regime: 'cruise',
      venue: 'provingGround',
    });
    // Non-zero speed while already in corner keeps corner regime
    expect(resolveSpeedInputPatch(160, { venue: 'provingGround', regime: 'corner' })).toEqual({
      speedKph: 160,
      regime: 'corner',
      venue: 'provingGround',
    });
    // Zero speed returns to static, disables speedHold, and preserves current venue
    expect(resolveSpeedInputPatch(0, { venue: 'provingGround', regime: 'cruise' })).toEqual({
      speedKph: 0,
      regime: 'static',
      venue: 'provingGround',
      speedHold: false,
    });
    expect(resolveSpeedInputPatch(0, { venue: 'rig', regime: 'static' })).toEqual({
      speedKph: 0,
      regime: 'static',
      venue: 'rig',
      speedHold: false,
    });
  });

  it('links targetLatG slider input with speed floor, corner/cruise/static regime, and venue', () => {
    // Active positive or negative lat G (<40 kph) promotes to provingGround, 180 kph, corner
    expect(resolveTargetLatGInputPatch(1.4, { venue: 'rig', speedKph: 0 })).toEqual({
      targetLatG: 1.4,
      speedKph: 180,
      regime: 'corner',
      venue: 'provingGround',
    });
    expect(resolveTargetLatGInputPatch(-2.0, { venue: 'provingGround', speedKph: 35 })).toEqual({
      targetLatG: -2.0,
      speedKph: 180,
      regime: 'corner',
      venue: 'provingGround',
    });
    // Active lat G with speed >= 40 keeps current speed
    expect(resolveTargetLatGInputPatch(0.8, { venue: 'provingGround', speedKph: 220 })).toEqual({
      targetLatG: 0.8,
      speedKph: 220,
      regime: 'corner',
      venue: 'provingGround',
    });
    // Boundary: |targetLatG| === 0.05 is NOT active
    expect(resolveTargetLatGInputPatch(TARGET_LAT_G_ACTIVE_EPS, { venue: 'provingGround', speedKph: 200 })).toEqual({
      targetLatG: 0.05,
      speedKph: 200,
      regime: 'cruise',
      venue: 'provingGround',
    });
    expect(resolveTargetLatGInputPatch(-TARGET_LAT_G_ACTIVE_EPS, { venue: 'rig', speedKph: 0 })).toEqual({
      targetLatG: -0.05,
      speedKph: 0,
      regime: 'static',
      venue: 'rig',
    });
    // Inactive lat G with speed > 0 settles to cruise; speed === 0 settles to static
    expect(resolveTargetLatGInputPatch(0, { venue: 'provingGround', speedKph: 150 })).toEqual({
      targetLatG: 0,
      speedKph: 150,
      regime: 'cruise',
      venue: 'provingGround',
    });
    expect(resolveTargetLatGInputPatch(0, { venue: 'rig', speedKph: 0 })).toEqual({
      targetLatG: 0,
      speedKph: 0,
      regime: 'static',
      venue: 'rig',
    });
  });
});

describe('W1-2 domain/rules: mechanical & aero balance verdict', () => {
  it('returns null verdict and waiting placeholder when staticFeatures are absent', () => {
    expect(evaluateBalanceVerdict(null)).toBeNull();
    expect(evaluateBalanceVerdict(undefined)).toBeNull();
    expect(summarizeBalanceVerdict(null)).toEqual({ text: '等待内核…', oversteer: false });
  });

  it('classifies mechanical understeer, neutral, and oversteer with exact boundary thresholds', () => {
    const baseWeight = 45.5;

    // Strictly above +2.5 -> understeer
    const under = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight + MECHANICAL_UNDERSTEER_THRESHOLD_PCT + 0.1,
      aeroBalancePct: baseWeight,
    });
    expect(under?.mechanicalKind).toBe('understeer');
    expect(under?.mechanicalLabel).toBe('机械推头');
    expect(under?.oversteer).toBe(false);

    // Exactly +2.5 -> neutral
    const boundaryPos = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight + MECHANICAL_UNDERSTEER_THRESHOLD_PCT,
      aeroBalancePct: baseWeight,
    });
    expect(boundaryPos?.mechanicalKind).toBe('neutral');
    expect(boundaryPos?.mechanicalLabel).toBe('机械中性');

    // Exactly -1.5 -> neutral, not oversteer
    const boundaryNeg = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight + MECHANICAL_OVERSTEER_THRESHOLD_PCT,
      aeroBalancePct: baseWeight,
    });
    expect(boundaryNeg?.mechanicalKind).toBe('neutral');
    expect(boundaryNeg?.oversteer).toBe(false);

    // Strictly below -1.5 -> oversteer
    const over = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight + MECHANICAL_OVERSTEER_THRESHOLD_PCT - 0.1,
      aeroBalancePct: baseWeight,
    });
    expect(over?.mechanicalKind).toBe('oversteer');
    expect(over?.mechanicalLabel).toBe('机械甩尾');
    expect(over?.oversteer).toBe(true);
  });

  it('classifies aero frontBias, neutral, and rearStable and formats summary string', () => {
    const baseWeight = 45.5;

    const frontBias = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight,
      aeroBalancePct: baseWeight + AERO_FRONT_BIAS_THRESHOLD_PCT + 0.2,
    });
    expect(frontBias?.aeroKind).toBe('frontBias');
    expect(frontBias?.aeroLabel).toBe('气动前偏');

    const aeroBoundaryPos = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight,
      aeroBalancePct: baseWeight + AERO_FRONT_BIAS_THRESHOLD_PCT,
    });
    expect(aeroBoundaryPos?.aeroKind).toBe('neutral');

    const aeroBoundaryNeg = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight,
      aeroBalancePct: baseWeight + AERO_REAR_STABLE_THRESHOLD_PCT,
    });
    expect(aeroBoundaryNeg?.aeroKind).toBe('neutral');

    const rearStable = evaluateBalanceVerdict({
      frontWeightPct: baseWeight,
      frontRollStiffnessPct: baseWeight - 2.0,
      aeroBalancePct: baseWeight + AERO_REAR_STABLE_THRESHOLD_PCT - 0.5,
    });
    expect(rearStable?.aeroKind).toBe('rearStable');
    expect(rearStable?.aeroLabel).toBe('气动后稳');

    const summary = summarizeBalanceVerdict({
      frontWeightPct: 45.5,
      frontRollStiffnessPct: 43.5,
      aeroBalancePct: 43.5,
    });
    expect(summary).toEqual({
      text: '机械甩尾 −2.0% · 气动后稳 −2.0%',
      oversteer: true,
    });

    // Supports custom formatSigned injection
    const customSummary = summarizeBalanceVerdict(
      { frontWeightPct: 45.5, frontRollStiffnessPct: 49.0, aeroBalancePct: 45.5 },
      (v, d = 1) => `fmt(${v.toFixed(d)})`,
    );
    expect(customSummary).toEqual({
      text: '机械推头 fmt(3.5)% · 气动中性 fmt(0.0)%',
      oversteer: false,
    });
  });
});

describe('W1-2 domain/rules: front axle & left/right load shares', () => {
  it('computes total load, front axle share, and left side share accurately', () => {
    expect(computeTotalNormalLoad(1800, 1800, 2200, 2200)).toBe(8000);
    expect(computeFrontAxleShare(1800, 1800, 2200, 2200)).toBeCloseTo(0.45, 8);
    expect(formatFrontAxleSharePct(1800, 1800, 2200, 2200)).toBe('45.0%');
    expect(computeFrontAxleShareOrFallback(1800, 1800, 2200, 2200)).toBeCloseTo(0.45, 8);

    // Asymmetric corner loads: FL=2500, FR=1500, RL=3000, RR=1000 -> total=8000, front=4000 (50%), left=5500 (68.75%)
    expect(computeFrontAxleShare(2500, 1500, 3000, 1000)).toBeCloseTo(0.5, 8);
    expect(computeLeftSideShare(2500, 1500, 3000, 1000)).toBeCloseTo(0.6875, 8);
    expect(computeLeftSideShareOrFallback(2500, 1500, 3000, 1000)).toBeCloseTo(0.6875, 8);
  });

  it('handles zero, sub-epsilon, non-finite, and clamped out-of-range loads safely', () => {
    expect(computeFrontAxleShare(0, 0, 0, 0)).toBeNull();
    expect(computeFrontAxleShare(AXLE_LOAD_TOTAL_EPS * 0.2, 0, 0, 0)).toBeNull();
    expect(formatFrontAxleSharePct(0, 0, 0, 0)).toBe('—');
    expect(computeFrontAxleShareOrFallback(0, 0, 0, 0)).toBe(0.5);
    expect(computeLeftSideShare(0, 0, 0, 0)).toBeNull();
    expect(computeLeftSideShareOrFallback(0, 0, 0, 0)).toBe(0.5);

    expect(computeFrontAxleShare(Number.NaN, 1000, 1000, 1000)).toBeNull();
    expect(formatFrontAxleSharePct(Number.POSITIVE_INFINITY, 1000, 1000, 1000)).toBe('—');

    // Clamp to [0, 1] when a numeric glitch produces negative corner load
    expect(computeFrontAxleShare(-100, 0, 1000, 1000)).toBe(0);
    expect(computeFrontAxleShare(1500, 1500, -500, 0)).toBe(1);
    expect(computeLeftSideShare(-200, 1000, 0, 1000)).toBe(0);
  });
});

describe('W1-2 domain/rules: playback rate stepping & cycling', () => {
  it('steps within bounds and clamps at endpoints', () => {
    expect(stepPlaybackRate(PLAYBACK_RATES, 0.05, -1)).toBe(0.05);
    expect(stepPlaybackRate(PLAYBACK_RATES, 0.05, 1)).toBe(0.1);
    expect(stepPlaybackRate(PLAYBACK_RATES, 0.5, 1)).toBe(1);
    expect(stepPlaybackRate(PLAYBACK_RATES, 1, -1)).toBe(0.5);
    expect(stepPlaybackRate(PLAYBACK_RATES, 2, 1)).toBe(2);
    expect(stepPlaybackRate(PLAYBACK_RATES, 2, -1)).toBe(1);
  });

  it('falls back to 1x index when stepping from an unknown playback rate', () => {
    expect(stepPlaybackRate(PLAYBACK_RATES, 0.75, 1)).toBe(2);
    expect(stepPlaybackRate(PLAYBACK_RATES, 0.75, -1)).toBe(0.5);
    // Custom list without 1x falls back to index 0
    expect(stepPlaybackRate([0.25, 0.5, 4] as const, 99, 1)).toBe(0.5);
    expect(stepPlaybackRate([0.25, 0.5, 4] as const, 99, -1)).toBe(0.25);
  });

  it('cycles through all rates with wrap-around and resets unknown rates to first entry', () => {
    expect(cyclePlaybackRate(PLAYBACK_RATES, 0.05)).toBe(0.1);
    expect(cyclePlaybackRate(PLAYBACK_RATES, 1)).toBe(2);
    expect(cyclePlaybackRate(PLAYBACK_RATES, 2)).toBe(0.05);
    expect(cyclePlaybackRate(PLAYBACK_RATES, 0.75)).toBe(0.05);
  });

  it('matches active rate within epsilon tolerance', () => {
    expect(isPlaybackRateActive(0.25, 0.25)).toBe(true);
    expect(isPlaybackRateActive(0.25 + PLAYBACK_RATE_MATCH_EPS * 0.5, 0.25)).toBe(true);
    expect(isPlaybackRateActive(0.25 + PLAYBACK_RATE_MATCH_EPS * 2, 0.25)).toBe(false);
    expect(stepPlaybackRate(PLAYBACK_RATES, 1 + 0.0005, 1)).toBe(2);
  });
});

describe('W1-2 domain/rules: sweep forward-speed warning', () => {
  it('returns false when maneuver does not require forward speed or is missing', () => {
    expect(needsSweepForwardSpeedWarning(null, { venue: 'rig', speedKph: 0 })).toBe(false);
    expect(needsSweepForwardSpeedWarning(undefined, { venue: 'rig', speedKph: 0 })).toBe(false);
    expect(
      needsSweepForwardSpeedWarning(SWEEP_MANEUVER_BY_ID.kerbStrike, { venue: 'rig', speedKph: 0 }),
    ).toBe(false);
    expect(
      needsSweepForwardSpeedWarning({ requiresForwardSpeed: false }, { venue: 'rig', speedKph: 0 }),
    ).toBe(false);
  });

  it('warns on rig venue or provingGround speed below 10 km/h when maneuver requires forward speed', () => {
    const req = { requiresForwardSpeed: true };
    // Rig always warns even if speedKph were >= 10
    expect(needsSweepForwardSpeedWarning(req, { venue: 'rig', speedKph: 0 })).toBe(true);
    expect(needsSweepForwardSpeedWarning(req, { venue: 'rig', speedKph: 150 })).toBe(true);
    // Proving ground warns strictly below 10 km/h
    expect(needsSweepForwardSpeedWarning(req, { venue: 'provingGround', speedKph: 0 })).toBe(true);
    expect(
      needsSweepForwardSpeedWarning(req, {
        venue: 'provingGround',
        speedKph: SWEEP_FORWARD_SPEED_MIN_KPH - 0.1,
      }),
    ).toBe(true);
    // Proving ground at or above 10 km/h does not warn
    expect(
      needsSweepForwardSpeedWarning(req, {
        venue: 'provingGround',
        speedKph: SWEEP_FORWARD_SPEED_MIN_KPH,
      }),
    ).toBe(false);
    expect(needsSweepForwardSpeedWarning(req, { venue: 'provingGround', speedKph: 200 })).toBe(false);

    // Check against real catalog maneuver requiring forward speed (if present)
    const forwardManeuver = Object.values(SWEEP_MANEUVER_BY_ID).find((m) => m.requiresForwardSpeed);
    if (forwardManeuver) {
      expect(needsSweepForwardSpeedWarning(forwardManeuver, { venue: 'rig', speedKph: 0 })).toBe(true);
      expect(needsSweepForwardSpeedWarning(forwardManeuver, { venue: 'provingGround', speedKph: 120 })).toBe(false);
    }
  });
});
