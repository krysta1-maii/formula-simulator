import { describe, expect, it } from 'vitest';
import type { StaticFeatures } from '@fs01/protocol';
import { PARAM_SLIDER_METADATA, type ParamSliderId } from '../src/ui/components/param-metadata';
import {
  STATIC_READOUT_PARAM_IDS,
  buildRightPanelExplanation,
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
    wheelRateNPerMm: { front: 138, rear: 162 },
    motionRatio: { front: 0.96, rear: 0.97 },
    rideHeightStaticMm: { front: 30, rear: 45 },
    bumpStopGapMm: { front: 50, rear: 55 },
    staticCamberDeg: { front: -3.2, rear: -1.8 },
    staticToeDeg: { front: -0.1, rear: 0.25 },
    levelLoads: [1780, 1780, 2133, 2133],
    suspKinematicsSweep: { front: [], rear: [] },
    ...overrides,
  };
}

const EXPECTED_NON_STATIC_IDS: readonly ParamSliderId[] = [
  'brakeBias',
  'cgHeight',
  'wheelRadius',
  'tireWidthF',
  'tireWidthR',
  'maxDriveTorque',
  'maxBrakeTorque',
  'speedKph',
  'targetLatG',
  'slopeDeg',
  'bankDeg',
  'surfaceGrip',
];

describe('panel-readouts (canonical v0.11.0 static response pairing)', () => {
  it('audits all 35 canonical ParamSliderIds into 23 static-paired + 12 dynamic-only without overlap', () => {
    const allIds = PARAM_SLIDER_METADATA.map((m) => m.id);
    expect(allIds).toHaveLength(35);
    expect(STATIC_READOUT_PARAM_IDS).toHaveLength(23);
    expect(EXPECTED_NON_STATIC_IDS).toHaveLength(12);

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

  it('pairs torsionRateF with emergent wheelRateNPerMm, frontRollStiffnessPct, and heave frequency', () => {
    const base = makeStaticFeatures({ frontWeightPct: 45.5, frontRollStiffnessPct: 48.4 });
    const changedWeightOnly = makeStaticFeatures({ frontWeightPct: 50.0, frontRollStiffnessPct: 48.4 });
    const changedStiffness = makeStaticFeatures({
      frontWeightPct: 45.5,
      frontRollStiffnessPct: 53.2,
      wheelRateNPerMm: { front: 175, rear: 162 },
      frequencies: { heave: 4.85, roll: 6.45, pitch: 5.4 },
    });

    const rBase = resolveStaticParamReadout('torsionRateF', base, 'N');
    const rWeight = resolveStaticParamReadout('torsionRateF', changedWeightOnly, 'N');
    const rStiff = resolveStaticParamReadout('torsionRateF', changedStiffness, 'N');

    expect(rBase).toEqual(rWeight);
    expect(rStiff!.value).toContain('175 N/mm');
    expect(rStiff!.value).toContain('53.2%');
    expect(rStiff!.value).toContain('4.85 Hz');
  });

  it('pairs turnbuckle/shim deltas with emergent static ride height, toe, and camber readouts', () => {
    const sf = makeStaticFeatures();
    const frontN = resolveStaticParamReadout('frontWeightPct', sf, 'N');
    const frontKg = resolveStaticParamReadout('frontWeightPct', sf, 'kg');
    expect(frontN!.value).toBe('3560 / 4266 N');
    expect(frontKg!.value).toContain('kg');

    const rodF = resolveStaticParamReadout('rodLengthDeltaMmF', sf, 'N');
    expect(rodF!.value).toContain('30.0 mm');
    expect(rodF!.value).toContain('+15 mm');

    const toeF = resolveStaticParamReadout('tieRodDeltaMmF', sf, 'N');
    expect(toeF!.value).toContain('−0.10°');

    const camberF = resolveStaticParamReadout('camberShimDegF', sf, 'N');
    expect(camberF!.value).toContain('−3.20°');

    const aeroBal = resolveStaticParamReadout('aeroBalance', sf, 'N');
    expect(aeroBal!.value).toContain('气动中性');
    expect(aeroBal!.value).toContain('−1.5%');

    const aeroLvl = resolveStaticParamReadout('aeroLevel', sf, 'N');
    expect(aeroLvl!.value).toBe('9.95 / 3.94 kN');
  });
});

describe('buildRightPanelVerdict (one-line conclusion)', () => {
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

describe('guidance layer (35 canonical slider descriptions & expandable verdict explanation)', () => {
  it('provides a non-empty Chinese physical desc for every single one of the 35 canonical sliders', () => {
    expect(PARAM_SLIDER_METADATA).toHaveLength(35);
    const missing: string[] = [];
    for (const meta of PARAM_SLIDER_METADATA) {
      const desc = meta.desc.trim();
      if (desc.length < 10 || !/[\u4e00-\u9fff]/.test(desc)) {
        missing.push(meta.id);
      }
    }
    expect(missing).toEqual([]);
  });

  it('produces accurate plain-language explanations across understeer, oversteer, neutral & aero regimes', () => {
    const waiting = buildRightPanelExplanation(null);
    expect(waiting).toContain('等待');

    const understeerRearStable = buildRightPanelExplanation(
      makeStaticFeatures({
        frontWeightPct: 45.5,
        frontRollStiffnessPct: 50.5,
        aeroBalancePct: 42.0,
        downforceAt300N: 10500,
      }),
    );
    expect(understeerRearStable).toContain('机械推头');
    expect(understeerRearStable).toContain('偏后');
    expect(understeerRearStable).toContain('10.50 kN');

    const oversteerFrontBias = buildRightPanelExplanation(
      makeStaticFeatures({
        frontWeightPct: 46.0,
        frontRollStiffnessPct: 42.0,
        aeroBalancePct: 49.0,
        downforceAt300N: 12000,
      }),
    );
    expect(oversteerFrontBias).toContain('机械甩尾');
    expect(oversteerFrontBias).toContain('前移');
    expect(oversteerFrontBias).toContain('12.00 kN');

    const neutral = buildRightPanelExplanation(
      makeStaticFeatures({
        frontWeightPct: 45.5,
        frontRollStiffnessPct: 46.0,
        aeroBalancePct: 45.0,
        rideHeightStaticMm: { front: 30, rear: 45 },
      }),
    );
    expect(neutral).toContain('机械平衡中性');
    expect(neutral).toContain('平衡偏移较小');
    expect(neutral).toContain('+15 mm');
  });
});
