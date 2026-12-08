import { describe, expect, it } from 'vitest';
import type { StaticFeatures } from '@fs01/protocol';
import {
  baselineDeltaTone,
  captureGlobalBaselineSnapshot,
  computeBaselineTotalNormalLoad,
  formatBaselineDelta,
  formatBaselineLoadDelta,
  getBaselineCornerLoad,
  type GlobalBaselineLiveScalars,
} from '../src/domain/rules/global-baseline';

const SAMPLE_STATIC_FEATURES: StaticFeatures = {
  frontWeightPct: 45.5,
  frontRollStiffnessPct: 52.3,
  aeroBalancePct: 44.0,
  aeroLevel: 70,
  aeroClA: 3.1,
  aeroCdA: 0.95,
  downforceAt300N: 12950,
  dragAt300N: 3920,
  frequencies: { heave: 4.1, roll: 5.2, pitch: 4.6 },
  heaveDampingRatio: 0.65,
  dampingRatio: { front: 0.62, rear: 0.68 },
  wheelRateNPerMm: { front: 140, rear: 160 },
  motionRatio: { front: 0.92, rear: 0.88 },
  rideHeightStaticMm: { front: 28, rear: 42 },
  bumpStopGapMm: { front: 20, rear: 24 },
  staticCamberDeg: { front: -3.2, rear: -1.8 },
  staticToeDeg: { front: -0.08, rear: 0.12 },
  levelLoads: [3900, 3900, 4600, 4600],
  suspKinematicsSweep: { front: [], rear: [] },
};

const SAMPLE_SCALARS: GlobalBaselineLiveScalars = {
  heave: -4.2,
  roll: 0.62,
  pitch: -0.35,
  yawRate: 4.8,
  rhF: 27.4,
  rhR: 41.2,
  loadFL: 4120,
  loadFR: 4080,
  loadRL: 4890,
  loadRR: 4910,
  speedKph: 250.0,
  aeroDown: 11240,
  aeroDrag: 2860,
};

describe('P4-F global baseline snapshot & delta helpers', () => {
  it('captures immutable static features and all 13 live scalars', () => {
    const snap = captureGlobalBaselineSnapshot({
      staticFeatures: SAMPLE_STATIC_FEATURES,
      scalars: SAMPLE_SCALARS,
      simTimeSec: 1.25,
      capturedAtMs: 1700000000000,
    });

    expect(snap.label).toBe('基准 A');
    expect(snap.capturedAtMs).toBe(1700000000000);
    expect(snap.simTimeSec).toBe(1.25);
    expect(snap.staticFeatures).toEqual({
      frontWeightPct: 45.5,
      frontRollStiffnessPct: 52.3,
      aeroBalancePct: 44.0,
      downforceAt300N: 12950,
      dragAt300N: 3920,
    });
    expect(snap.scalars).toEqual(SAMPLE_SCALARS);
    expect(snap.scalars).not.toBe(SAMPLE_SCALARS);
    expect(computeBaselineTotalNormalLoad(snap.scalars)).toBe(18000);
    expect(getBaselineCornerLoad(snap.scalars, 0)).toBe(4120);
    expect(getBaselineCornerLoad(snap.scalars, 1)).toBe(4080);
    expect(getBaselineCornerLoad(snap.scalars, 2)).toBe(4890);
    expect(getBaselineCornerLoad(snap.scalars, 3)).toBe(4910);
  });

  it('handles null staticFeatures cleanly during early boot capture', () => {
    const snap = captureGlobalBaselineSnapshot({
      staticFeatures: null,
      scalars: SAMPLE_SCALARS,
      simTimeSec: 0,
      capturedAtMs: 42,
      label: '自定义基准',
    });

    expect(snap.label).toBe('自定义基准');
    expect(snap.staticFeatures).toBeNull();
    expect(snap.scalars.speedKph).toBe(250.0);
  });

  it('formats signed scalar deltas with zero deadband and typographic minus', () => {
    expect(formatBaselineDelta(250.02, 250.0, 1)).toBe('0');
    expect(formatBaselineDelta(255.4, 250.0, 1)).toBe('+5.4');
    expect(formatBaselineDelta(246.2, 250.0, 1)).toBe('\u22123.8');
    expect(formatBaselineDelta(46.7, 45.5, 1, '%')).toBe('+1.2%');
    expect(formatBaselineDelta(Number.NaN, 10, 1)).toBe('—');
  });

  it('formats load deltas in N and kg and classifies delta tones', () => {
    expect(formatBaselineLoadDelta(4120.2, 4120, 'N')).toBe('0');
    expect(formatBaselineLoadDelta(4520, 4120, 'N')).toBe('+400');
    expect(formatBaselineLoadDelta(3760, 4080, 'N')).toBe('\u2212320');
    expect(formatBaselineLoadDelta(4120 + 98.0665, 4120, 'kg')).toBe('+10.0');

    expect(baselineDeltaTone(10.00001, 10, 0.01)).toBe('flat');
    expect(baselineDeltaTone(12, 10, 0.01)).toBe('up');
    expect(baselineDeltaTone(8, 10, 0.01)).toBe('down');
    expect(baselineDeltaTone(Number.NaN, 10, 0.01)).toBe('flat');
  });
});
