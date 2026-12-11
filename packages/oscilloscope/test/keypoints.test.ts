import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  type DepartureKind,
  type TelemetryLockWheel,
} from '@fs01/protocol';
import { encodeTelemetrySampleFlags } from '../../protocol/src/telemetry-ring';
import { OscilloscopeSeries } from '../src/index';
import {
  MAX_KEYPOINT_ANCHORS,
  analyzeStepResponse,
  detectKeypointsAndBands,
  formatDepartureReason,
} from '../src/keypoints';
import {
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_SAMPLE_DT,
} from '../src/series';

const O = TELEMETRY_SAMPLE_V6_OFFSETS;

function createEventSeries(
  count: number,
  configure: (i: number, base: number, words: Float64Array) => {
    bottomed?: boolean;
    lifted?: boolean;
    excitationActive?: boolean;
    lockWheel?: TelemetryLockWheel;
    departureKind?: DepartureKind;
  } | void,
): OscilloscopeSeries {
  const words = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  for (let i = 0; i < count; i += 1) {
    const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = i * OSCILLOSCOPE_SAMPLE_DT;
    words[base + O.step_count] = i * 10;
    words[base + O.rh_f_mm] = 28;
    words[base + O.rh_r_mm] = 40;
    words[base + O.speed_kph] = 180;
    for (let c = 0; c < 4; c += 1) {
      words[base + O.loads + c] = 2000;
      words[base + O.rem_gap_mm + c] = 15;
      words[base + O.grip_scale + c] = 1.0;
    }
    const flagSpec = configure(i, base, words);
    if (flagSpec) {
      words[base + O.flags] = encodeTelemetrySampleFlags(flagSpec);
    }
  }
  const s = new OscilloscopeSeries(count, TELEMETRY_SAMPLE_V6_WORD_COUNT);
  s.loadSeries(words, count, TELEMETRY_SAMPLE_V6_WORD_COUNT);
  return s;
}

describe('keypoints.ts — state bands, step response, departure flags & <= 5 non-overlapping anchors', () => {
  it('outputs shaded state bands for bottoming (remGapMm=0), wheel lifted, lockup, and departure', () => {
    const series = createEventSeries(120, (i, base, w) => {
      if (i >= 15 && i <= 25) {
        w[base + O.rem_gap_mm + 0] = 0;
      }
      if (i >= 40 && i <= 48) {
        w[base + O.loads + 3] = 0;
        return { lifted: true };
      }
      if (i >= 65 && i <= 72) {
        return { lockWheel: 'FL' };
      }
      if (i >= 90 && i <= 105) {
        return { departureKind: 'rear_oversteer_spin' };
      }
      return {};
    });

    const res = detectKeypointsAndBands(series, {
      channelGroupId: 'loads',
      viewport: {
        viewStartSec: 0,
        viewWindowSec: 1.19,
        yMin: 0,
        yMax: 4000,
        plotRect: { x: 40, y: 10, width: 600, height: 180 },
      },
    });

    expect(res.departureDetected).toBe(true);
    expect(res.primaryDepartureKind).toBe('rear_oversteer_spin');

    const bottomBand = res.stateBands.find((b) => b.kind === 'bottoming');
    const liftBand = res.stateBands.find((b) => b.kind === 'lifted');
    const lockBand = res.stateBands.find((b) => b.kind === 'lockup');
    const depBand = res.stateBands.find((b) => b.kind === 'departure');

    expect(bottomBand).toBeDefined();
    expect(bottomBand!.startIndex).toBe(15);
    expect(bottomBand!.endIndex).toBe(25);
    expect(bottomBand!.screenX1).toBeGreaterThan(bottomBand!.screenX0);

    expect(liftBand).toBeDefined();
    expect(liftBand!.startIndex).toBe(40);
    expect(liftBand!.endIndex).toBe(48);

    expect(lockBand).toBeDefined();
    expect(lockBand!.startIndex).toBe(65);
    expect(lockBand!.detail).toBe('FL');

    expect(depBand).toBeDefined();
    expect(depBand!.startIndex).toBe(90);
    expect(depBand!.endIndex).toBe(105);
  });

  it('decodes all departure kinds via decodeTelemetrySampleDepartureKind with clear reasons', () => {
    const kinds: Array<Exclude<DepartureKind, 'none'>> = [
      'wheel_lockup',
      'rear_oversteer_spin',
      'front_understeer_plough',
      'bottoming_instability',
    ];
    for (const kind of kinds) {
      const s = createEventSeries(50, (i) => ({
        departureKind: i >= 25 ? kind : 'none',
        lockWheel: kind === 'wheel_lockup' && i >= 25 ? 'RL' : null,
      }));
      const res = detectKeypointsAndBands(s, { channelGroupId: 'handling' });
      expect(res.departureDetected).toBe(true);
      expect(res.primaryDepartureKind).toBe(kind);
      const depAnchor = res.anchors.find((a) => a.kind === 'departure');
      expect(depAnchor).toBeDefined();
      expect(depAnchor!.sampleIndex).toBe(25);
      expect(depAnchor!.departureKind).toBe(kind);
      expect(depAnchor!.label).toContain('⚠ Departed');
      expect(formatDepartureReason(kind, 'RL').length).toBeGreaterThan(5);
    }
  });

  it('computes accurate step-response delay, overshoot %, and settling time on steering yaw step', () => {
    const steady = 20;
    const zeta = 0.4;
    const wn = 20;
    const wd = wn * Math.sqrt(1 - zeta * zeta);
    const phi = Math.acos(zeta);

    const series = createEventSeries(200, (i, base, w) => {
      if (i < 20) {
        w[base + O.steer_deg] = 0;
        w[base + O.yaw_rate_deg] = 0;
        return {};
      }
      const tau = (i - 20) * OSCILLOSCOPE_SAMPLE_DT;
      w[base + O.steer_deg] = 8.0;
      const y = steady * (1 - (Math.exp(-zeta * wn * tau) / Math.sqrt(1 - zeta * zeta)) * Math.sin(wd * tau + phi));
      w[base + O.yaw_rate_deg] = y;
      return { excitationActive: true };
    });

    const step = analyzeStepResponse(series);
    expect(step).not.toBeNull();
    expect(step!.signal).toBe('yaw_rate');
    expect(step!.stepStartIndex).toBe(20);
    expect(step!.steadyValue).toBeCloseTo(20, 0);
    expect(step!.delayMs).toBeGreaterThan(30);
    expect(step!.delayMs).toBeLessThan(120);
    expect(step!.overshootPct).toBeGreaterThan(20);
    expect(step!.overshootPct).toBeLessThan(32);
    expect(step!.settlingMs).toBeGreaterThan(step!.delayMs);
    expect(step!.settlingMs).toBeLessThan(800);
  });

  it('strictly caps output to <= 5 non-overlapping highest-priority screen anchors', () => {
    const series = createEventSeries(300, (i, base, w) => {
      if (i >= 30) {
        const tau = (i - 30) * OSCILLOSCOPE_SAMPLE_DT;
        w[base + O.steer_deg] = 6.0;
        w[base + O.yaw_rate_deg] = 18 * (1 - Math.exp(-6 * tau) * Math.cos(14 * tau));
      }
      if (i === 100) {
        w[base + O.rh_f_mm] = 8.5;
      }
      if (i === 105) {
        w[base + O.loads + 1] = 4850;
      }
      if (i === 170) {
        w[base + O.speed_kph] = 142;
        return { lockWheel: 'FR', excitationActive: true };
      }
      if (i >= 240) {
        return { departureKind: 'rear_oversteer_spin', excitationActive: true };
      }
      return { excitationActive: i >= 30 };
    });

    const minGapPx = 72;
    const res = detectKeypointsAndBands(series, {
      channelGroupId: 'loads',
      minHorizontalGapPx: minGapPx,
      viewport: {
        viewStartSec: 0,
        viewWindowSec: 2.99,
        yMin: 0,
        yMax: 5200,
        plotRect: { x: 44, y: 10, width: 560, height: 180 },
      },
    });

    expect(res.anchors.length).toBeGreaterThanOrEqual(3);
    expect(res.anchors.length).toBeLessThanOrEqual(MAX_KEYPOINT_ANCHORS);

    expect(res.anchors.some((a) => a.kind === 'departure')).toBe(true);
    expect(res.anchors.some((a) => a.kind === 'first_lockup')).toBe(true);

    expect(res.anchors.some((a) => a.kind === 'min_ride_height')).toBe(true);
    expect(res.anchors.some((a) => a.kind === 'peak_load')).toBe(false);

    for (let i = 1; i < res.anchors.length; i += 1) {
      const gap = res.anchors[i]!.screenX - res.anchors[i - 1]!.screenX;
      expect(gap).toBeGreaterThanOrEqual(minGapPx - 1e-6);
    }

    for (const a of res.anchors) {
      expect(a.sampleIndex).toBeGreaterThanOrEqual(0);
      expect(a.sampleIndex).toBeLessThan(300);
      expect(Number.isFinite(a.screenX)).toBe(true);
      expect(Number.isFinite(a.screenY)).toBe(true);
      expect(Number.isFinite(a.simTimeSec)).toBe(true);
    }
  });

  it('P2-13..P2-16: tracks per-band departure wheel, attaches channel_peak to peaking trace, staggers rows after X sort, scans all 4 road corners, and omits unsettled settling', () => {
    const departSeries = createEventSeries(90, (i) => {
      if (i >= 15 && i <= 25) {
        return { departureKind: 'wheel_lockup', lockWheel: 'RL' };
      }
      if (i >= 55) {
        return { departureKind: 'wheel_lockup', lockWheel: 'FR' };
      }
      return {};
    });
    const depRes = detectKeypointsAndBands(departSeries, { channelGroupId: 'handling' });
    const depBands = depRes.stateBands.filter((b) => b.kind === 'departure');
    expect(depBands).toHaveLength(2);
    expect(depBands[0]!.detail).toContain('RL');
    expect(depBands[1]!.detail).toContain('FR');

    const peakSeries = createEventSeries(60, (i, base, w) => {
      for (let c = 0; c < 4; c += 1) {
        w[base + O.loads + c] = 1500;
      }
      if (i === 30) {
        w[base + O.loads + 2] = 4500;
      }
      return {};
    });
    const peakRes = detectKeypointsAndBands(peakSeries, {
      channelGroupId: 'loads',
      minHorizontalGapPx: 16,
      viewport: {
        viewStartSec: 0,
        viewWindowSec: 0.59,
        yMin: 0,
        yMax: 5000,
        plotRect: { x: 40, y: 10, width: 600, height: 200 },
      },
    });
    const torsionSeries = createEventSeries(60, (i, base, w) => {
      for (let c = 0; c < 4; c += 1) {
        w[base + O.torsion_torque_nm + c] = 100;
      }
      if (i === 35) {
        w[base + O.torsion_torque_nm + 2] = 600;
      }
      return {};
    });
    const torsionRes = detectKeypointsAndBands(torsionSeries, {
      channelGroupId: 'torsion',
      viewport: {
        viewStartSec: 0,
        viewWindowSec: 0.59,
        yMin: 0,
        yMax: 800,
        plotRect: { x: 40, y: 10, width: 600, height: 200 },
      },
    });
    const chanPeak = torsionRes.anchors.find((a) => a.kind === 'channel_peak');
    expect(chanPeak).toBeDefined();
    expect(chanPeak!.sampleIndex).toBe(35);
    expect(chanPeak!.value).toBeCloseTo(600, 6);
    expect(chanPeak!.screenY).toBeCloseTo(60, 2);
    expect(chanPeak!.color).toBe(OSCILLOSCOPE_CHANNEL_GROUPS.torsion.traces[2]!.color);
    expect(chanPeak!.color).not.toBe(OSCILLOSCOPE_CHANNEL_GROUPS.torsion.traces[0]!.color);
    expect(peakRes.anchors.some((a) => a.kind === 'peak_load')).toBe(true);

    const staggerSeries = createEventSeries(300, (i, base, w) => {
      if (i === 40) return { lockWheel: 'FL' };
      if (i === 140) w[base + O.rh_f_mm] = 5.0;
      if (i === 200) w[base + O.loads + 1] = 4800;
      if (i >= 250) return { departureKind: 'rear_oversteer_spin' };
      return {};
    });
    const staggerRes = detectKeypointsAndBands(staggerSeries, {
      channelGroupId: 'loads',
      minHorizontalGapPx: 40,
      viewport: {
        viewStartSec: 0,
        viewWindowSec: 2.99,
        yMin: 0,
        yMax: 5200,
        plotRect: { x: 40, y: 12, width: 600, height: 180 },
      },
    });
    expect(staggerRes.anchors.length).toBeGreaterThanOrEqual(4);
    for (let idx = 0; idx < staggerRes.anchors.length; idx += 1) {
      const a = staggerRes.anchors[idx]!;
      expect(a.calloutRow).toBe(idx % 2);
      expect(a.calloutY).toBe(12 + 8 + (idx % 2) * 18);
      if (idx > 0) {
        expect(a.screenX).toBeGreaterThan(staggerRes.anchors[idx - 1]!.screenX);
      }
    }

    const rrStepSeries = createEventSeries(120, (i, base, w) => {
      w[base + O.road_mm + 3] = i >= 20 ? 15.0 : 0;
      if (i < 20) {
        w[base + O.heave_mm] = 0;
      } else {
        const tau = (i - 20) * OSCILLOSCOPE_SAMPLE_DT;
        w[base + O.heave_mm] = 8.0 * (1 - Math.exp(-10 * tau));
      }
      return { excitationActive: true };
    });
    const rrStep = analyzeStepResponse(rrStepSeries);
    expect(rrStep).not.toBeNull();
    expect(rrStep!.signal).toBe('heave');
    expect(rrStep!.stepStartIndex).toBe(20);
    expect(rrStep!.settled).toBe(true);
    expect(rrStep!.settlingIndex).not.toBeNull();

    const unsettledSeries = createEventSeries(100, (i, base, w) => {
      if (i < 15) {
        w[base + O.steer_deg] = 0;
        w[base + O.yaw_rate_deg] = 0;
        return {};
      }
      w[base + O.steer_deg] = 6.0;
      w[base + O.yaw_rate_deg] = 20 + 6 * Math.sin((i - 15) * 0.65);
      return { excitationActive: true };
    });
    const unsettledStep = analyzeStepResponse(unsettledSeries);
    expect(unsettledStep).not.toBeNull();
    expect(unsettledStep!.settled).toBe(false);
    expect(unsettledStep!.settlingIndex).toBeNull();
    expect(unsettledStep!.settlingMs).toBeNull();
    expect(unsettledStep!.settlingTimeSec).toBeNull();
    const unsettledAnn = detectKeypointsAndBands(unsettledSeries, { channelGroupId: 'handling' });
    expect(unsettledAnn.anchors.some((a) => a.kind === 'step_settling')).toBe(false);
  });
});
