import { describe, expect, it } from 'vitest';
import type { StaticFeatures } from '@fs01/protocol';
import { PARAM_SLIDER_METADATA, type ParamSliderId } from '../src/ui/components/param-metadata';
import {
  STATIC_READOUT_PARAM_IDS,
  buildRightPanelVerdict,
  hasStaticParamReadout,
  resolveStaticParamReadout,
} from '../src/ui/components/panel-readouts';

function makeStaticFeatures(overrides: Partial<StaticFeatures> = {}): StaticFeatures {
  return {
    frontWeightPct: 45.5,
    frontRollStiffnessPct: 48.4,
    aeroBalancePct: 44.0,
    aeroLevel: 65,
    aeroClA: 2.34,
    aeroCdA: 0.93,
    downforceAt300N: 9950,
    dragAt300N: 3940,
    frequencies: { heave: 4.42, roll: 6.18, pitch: 5.15 },
    heaveDampingRatio: 0.37,
    dampingRatio: { front: 0.35, rear: 0.38 },
    rideHeightStaticMm: { front: 30, rear: 45 },
    bumpStopGapMm: { front: 50, rear: 55 },
    levelLoads: [1780, 1780, 2133, 2133],
    suspKinematicsSweep: { front: [], rear: [] },
    ...overrides,
  };
}

const EXPECTED_NON_STATIC_IDS: readonly ParamSliderId[] = [
  'brakeBias',
  'cgHeight',
  'wheelRadius',
  'maxDriveTorque',
  'maxBrakeTorque',
  'steerDeg',
  'throttle',
  'brake',
  'speedKph',
  'targetLatG',
  'slope',
  'bank',
  'surfaceGrip',
];

describe('panel-readouts (P4-B static response pairing)', () => {
  it('audits all 35 ParamSliderIds into 22 static-paired + 13 dynamic-only without overlap', () => {
    const allIds = PARAM_SLIDER_METADATA.map((m) => m.id);
    expect(allIds).toHaveLength(35);
    expect(STATIC_READOUT_PARAM_IDS).toHaveLength(22);
    expect(EXPECTED_NON_STATIC_IDS).toHaveLength(13);

    const sf = makeStaticFeatures();
    for (const id of STATIC_READOUT_PARAM_IDS) {
      expect(hasStaticParamReadout(id)).toBe(true);
      const readout = resolveStaticParamReadout(id, sf, 'N');
      expect(readout, `${id} should return a static readout`).not.toBeNull();
      expect(readout!.label.length).toBeGreaterThan(0);
      expect(readout!.value.length).toBeGreaterThan(0);
    }

    for (const id of EXPECTED_NON_STATIC_IDS) {
      expect(hasStaticParamReadout(id)).toBe(false);
      expect(resolveStaticParamReadout(id, sf, 'N')).toBeNull();
    }

    const union = new Set([...STATIC_READOUT_PARAM_IDS, ...EXPECTED_NON_STATIC_IDS]);
    expect(union.size).toBe(35);
    for (const id of allIds) {
      expect(union.has(id)).toBe(true);
    }
  });

  it('returns null for all sliders before staticFeatures arrive', () => {
    for (const meta of PARAM_SLIDER_METADATA) {
      expect(resolveStaticParamReadout(meta.id, null, 'N')).toBeNull();
    }
  });

  it('pairs wheelRateF with frontRollStiffnessPct and heave frequency, NOT frontWeightPct', () => {
    const base = makeStaticFeatures({ frontWeightPct: 45.5, frontRollStiffnessPct: 48.4 });
    const changedWeightOnly = makeStaticFeatures({ frontWeightPct: 50.0, frontRollStiffnessPct: 48.4 });
    const changedStiffness = makeStaticFeatures({
      frontWeightPct: 45.5,
      frontRollStiffnessPct: 53.2,
      frequencies: { heave: 4.85, roll: 6.45, pitch: 5.4 },
    });

    const rBase = resolveStaticParamReadout('wheelRateF', base, 'N');
    const rWeight = resolveStaticParamReadout('wheelRateF', changedWeightOnly, 'N');
    const rStiff = resolveStaticParamReadout('wheelRateF', changedStiffness, 'N');

    expect(rBase).toEqual(rWeight);
    expect(rStiff!.value).toContain('53.2%');
    expect(rStiff!.value).toContain('4.85 Hz');
  });

  it('respects N vs kg units on static load readouts and computes rake / aero bias accurately', () => {
    const sf = makeStaticFeatures();
    const frontN = resolveStaticParamReadout('frontWeightPct', sf, 'N');
    const frontKg = resolveStaticParamReadout('frontWeightPct', sf, 'kg');
    expect(frontN!.value).toBe('3560 / 4266 N');
    expect(frontKg!.value).toContain('kg');

    const rake = resolveStaticParamReadout('rideHeightF', sf, 'N');
    expect(rake!.value).toBe('+15 mm');

    const aeroBal = resolveStaticParamReadout('aeroBalance', sf, 'N');
    expect(aeroBal!.value).toContain('气动中性');
    expect(aeroBal!.value).toContain('−1.5%');

    const aeroLvl = resolveStaticParamReadout('aeroLevel', sf, 'N');
    expect(aeroLvl!.value).toBe('9.95 / 3.94 kN');
  });
});

describe('buildRightPanelVerdict (P4-C one-line conclusion)', () => {
  it('handles null staticFeatures gracefully', () => {
    const v = buildRightPanelVerdict(null);
    expect(v.headline).toContain('等待');
    expect(v.oversteer).toBe(false);
  });

  it('produces concise Chinese conclusions for understeer, oversteer, and balanced states', () => {
    const understeer = buildRightPanelVerdict(
      makeStaticFeatures({ frontWeightPct: 45.5, frontRollStiffnessPct: 50.2, aeroBalancePct: 44.0 }),
    );
    expect(understeer.headline).toBe('稳态偏转向不足');
    expect(understeer.detail).toContain('机械推头');
    expect(understeer.oversteer).toBe(false);

    const oversteer = buildRightPanelVerdict(
      makeStaticFeatures({ frontWeightPct: 46.0, frontRollStiffnessPct: 42.0, aeroBalancePct: 45.5 }),
    );
    expect(oversteer.headline).toBe('稳态偏转向过度');
    expect(oversteer.detail).toContain('机械甩尾');
    expect(oversteer.oversteer).toBe(true);

    const balanced = buildRightPanelVerdict(
      makeStaticFeatures({ frontWeightPct: 45.5, frontRollStiffnessPct: 46.0, aeroBalancePct: 45.0 }),
    );
    expect(balanced.headline).toBe('稳态机械与气动均衡');
    expect(balanced.oversteer).toBe(false);
  });
});
