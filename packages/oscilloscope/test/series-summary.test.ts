import { describe, expect, it } from 'vitest';
import { type TelemetryLockWheel } from '@fs01/protocol';
import { TELEMETRY_SAMPLE_OFFSETS } from '../../protocol/src/frame-layout';
import { encodeTelemetrySampleFlags } from '../../protocol/src/telemetry-ring';
import { OscilloscopeSeries } from '../src/index';
import {
  GRAVITY_MPS2,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_SAMPLE_DT,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  createEmptySampleView,
} from '../src/series';
import {
  computeSeriesSummary,
  computeSummaryDelta,
  isSummaryDeltaBetter,
} from '../src/summary';

const O = TELEMETRY_SAMPLE_OFFSETS;

interface SyntheticSampleOptions {
  seq?: number;
  t?: number;
  stepCount?: number;
  loads?: [number, number, number, number];
  rhF?: number;
  rhR?: number;
  heaveMm?: number;
  pitchDeg?: number;
  rollDeg?: number;
  posX?: number;
  posZ?: number;
  remGapMm?: [number, number, number, number];
  springF?: [number, number, number, number];
  damperF?: [number, number, number, number];
  arbF?: [number, number, number, number];
  bumpF?: [number, number, number, number];
  speedKph?: number;
  wheelKph?: [number, number, number, number];
  accelLongG?: number;
  accelLatG?: number;
  yawRateDeg?: number;
  understeerDeg?: number;
  steerDeg?: number;
  downforceN?: number;
  dragN?: number;
  tireFx?: [number, number, number, number];
  tireFy?: [number, number, number, number];
  tireFmax?: [number, number, number, number];
  tireUsage?: [number, number, number, number];
  bottomed?: boolean;
  lifted?: boolean;
  lockWheel?: TelemetryLockWheel;
  driverSteerCorrectionDeg?: number;
  driverPedalCorrection?: number;
  driverPassiveLateralDriftM?: number;
}

function packSamples(specs: readonly SyntheticSampleOptions[]): Float64Array {
  const out = new Float64Array(specs.length * OSCILLOSCOPE_SAMPLE_STRIDE);
  for (let i = 0; i < specs.length; i += 1) {
    const s = specs[i]!;
    const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
    out[base + O.sample_seq] = s.seq ?? i + 1;
    out[base + O.t] = s.t ?? i * OSCILLOSCOPE_SAMPLE_DT;
    out[base + O.step_count] = s.stepCount ?? i * 10;
    out[base + O.segment] = 0;
    out[base + O.flags] = encodeTelemetrySampleFlags({
      bottomed: s.bottomed ?? false,
      lifted: s.lifted ?? false,
      lockWheel: s.lockWheel ?? null,
    });
    out[base + O.heave_mm] = s.heaveMm ?? 0;
    out[base + O.pitch_deg] = s.pitchDeg ?? 0;
    out[base + O.roll_deg] = s.rollDeg ?? 0;
    out[base + O.rh_f_mm] = s.rhF ?? 28;
    out[base + O.rh_r_mm] = s.rhR ?? 42;
    out[base + O.pos_x_m] = s.posX ?? 0;
    out[base + O.pos_z_m] = s.posZ ?? 0;

    const loads = s.loads ?? [2000, 2000, 2000, 2000];
    const gaps = s.remGapMm ?? [18, 18, 22, 22];
    const springF = s.springF ?? [1900, 1900, 1900, 1900];
    const damperF = s.damperF ?? [0, 0, 0, 0];
    const arbF = s.arbF ?? [0, 0, 0, 0];
    const bumpF = s.bumpF ?? [0, 0, 0, 0];
    const wheelKph = s.wheelKph ?? [s.speedKph ?? 100, s.speedKph ?? 100, s.speedKph ?? 100, s.speedKph ?? 100];
    const fx = s.tireFx ?? [0, 0, 0, 0];
    const fy = s.tireFy ?? [0, 0, 0, 0];
    const fmax = s.tireFmax ?? [3500, 3500, 3500, 3500];
    const usage = s.tireUsage ?? [0.2, 0.2, 0.2, 0.2];
    for (let c = 0; c < 4; c += 1) {
      out[base + O.loads + c] = loads[c]!;
      out[base + O.rem_gap_mm + c] = gaps[c]!;
      out[base + O.spring_f + c] = springF[c]!;
      out[base + O.damper_f + c] = damperF[c]!;
      out[base + O.arb_f + c] = arbF[c]!;
      out[base + O.bump_f + c] = bumpF[c]!;
      out[base + O.wheel_kph + c] = wheelKph[c]!;
      out[base + O.tire_fx + c] = fx[c]!;
      out[base + O.tire_fy + c] = fy[c]!;
      out[base + O.tire_fmax + c] = fmax[c]!;
      out[base + O.tire_usage + c] = usage[c]!;
    }
    out[base + O.speed_kph] = s.speedKph ?? 100;
    out[base + O.accel_long_g] = s.accelLongG ?? 0;
    out[base + O.accel_lat_g] = s.accelLatG ?? 0;
    out[base + O.yaw_rate_deg] = s.yawRateDeg ?? 0;
    out[base + O.understeer_deg] = s.understeerDeg ?? 0;
    out[base + O.steer_deg] = s.steerDeg ?? 0;
    out[base + O.downforce_n] = s.downforceN ?? 3000;
    out[base + O.drag_n] = s.dragN ?? 900;
    out[base + O.driver_steer_correction_deg] = s.driverSteerCorrectionDeg ?? 0;
    out[base + O.driver_pedal_correction] = s.driverPedalCorrection ?? 0;
    out[base + O.driver_passive_lateral_drift_m] = s.driverPassiveLateralDriftM ?? 0;
  }
  return out;
}

describe('OscilloscopeSeries', () => {
  it('appends 6,000 samples without drops and wraps cleanly past capacity', () => {
    const series = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
    const batchSize = 200;
    const scratch = new Float64Array(batchSize * OSCILLOSCOPE_SAMPLE_STRIDE);

    for (let b = 0; b < 30; b += 1) {
      for (let i = 0; i < batchSize; i += 1) {
        const idx = b * batchSize + i;
        const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
        scratch[base + O.sample_seq] = idx + 1;
        scratch[base + O.t] = idx * OSCILLOSCOPE_SAMPLE_DT;
        scratch[base + O.loads] = 1500 + idx;
      }
      series.appendBatch(scratch, batchSize);
    }

    expect(series.count).toBe(6000);
    expect(series.head).toBe(0);
    expect(series.droppedCount).toBe(0);
    expect(series.firstTime).toBeCloseTo(0, 9);
    expect(series.lastTime).toBeCloseTo(59.99, 6);
    expect(series.durationSec).toBeCloseTo(59.99, 6);

    const extra = new Float64Array(250 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 250; i += 1) {
      const idx = 6000 + i;
      const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
      extra[base + O.sample_seq] = idx + 1;
      extra[base + O.t] = idx * OSCILLOSCOPE_SAMPLE_DT;
      extra[base + O.loads] = 1500 + idx;
    }
    series.appendBatch(extra, 250);

    expect(series.count).toBe(6000);
    expect(series.head).toBe(250);
    expect(series.droppedCount).toBe(250);
    expect(series.firstTime).toBeCloseTo(2.5, 6);
    expect(series.lastTime).toBeCloseTo(62.49, 6);
    expect(series.getFieldAt(0, O.sample_seq)).toBe(251);
    expect(series.getFieldAt(5999, O.sample_seq)).toBe(6250);

    const pinA = series.cloneSnapshot();
    expect(pinA.count).toBe(6000);
    expect(pinA.head).toBe(0);
    expect(pinA.getFieldAt(0, O.sample_seq)).toBe(251);
    expect(pinA.getFieldAt(5999, O.sample_seq)).toBe(6250);

    const linear = series.toLinearWords();
    expect(linear.length).toBe(6000 * OSCILLOSCOPE_SAMPLE_STRIDE);
    expect(linear[O.sample_seq]).toBe(251);
    expect(linear[5999 * OSCILLOSCOPE_SAMPLE_STRIDE + O.sample_seq]).toBe(6250);

    series.clear();
    expect(series.count).toBe(0);
    expect(pinA.count).toBe(6000);
    expect(pinA.getFieldAt(0, O.sample_seq)).toBe(251);
  });

  it('performs exact O(log N) binary search across wrapped ring timestamps', () => {
    const series = new OscilloscopeSeries(100);
    const batch1: SyntheticSampleOptions[] = [];
    for (let i = 0; i < 100; i += 1) {
      batch1.push({ seq: i + 1, t: i * 0.01 });
    }
    const batch2: SyntheticSampleOptions[] = [];
    for (let i = 100; i < 140; i += 1) {
      batch2.push({ seq: i + 1, t: i * 0.01 });
    }
    series.appendBatch(packSamples(batch1));
    series.appendBatch(packSamples(batch2));

    expect(series.count).toBe(100);
    expect(series.head).toBe(40);
    expect(series.findNearestIndexByTime(0.0)).toBe(0);
    expect(series.findNearestIndexByTime(0.4)).toBe(0);
    expect(series.findNearestIndexByTime(0.754)).toBe(35);
    expect(series.findNearestIndexByTime(0.756)).toBe(36);
    expect(series.findNearestIndexByTime(9.99)).toBe(99);
    expect(series.findNearestIndexByRelTime(0.5)).toBe(50);

    const [sIdx, eIdx] = series.findIndexRangeByRelTime(0.2, 0.4);
    expect(sIdx).toBe(19);
    expect(eIdx).toBe(41);

    const oversized = new OscilloscopeSeries(100);
    oversized.appendBatch(packSamples([...batch1, ...batch2]));
    expect(oversized.count).toBe(100);
    expect(oversized.head).toBe(0);
    expect(oversized.droppedCount).toBe(40);
    expect(oversized.firstTime).toBeCloseTo(0.4, 6);
    expect(oversized.lastTime).toBeCloseTo(1.39, 6);
  });

  it('supports zero-alloc readSampleAt and channel group metadata + A/B readout', () => {
    expect(OSCILLOSCOPE_CHANNEL_GROUP_IDS.slice(0, 6)).toEqual(['loads', 'ride', 'forces', 'speed', 'aero', 'tires']);
    for (const id of OSCILLOSCOPE_CHANNEL_GROUP_IDS) {
      const def = OSCILLOSCOPE_CHANNEL_GROUPS[id];
      expect(def.traces.length).toBeGreaterThanOrEqual(3);
    }

    const baseWords = packSamples([
      { t: 10.0, loads: [2000, 2100, 1900, 1800], springF: [1800, 1800, 1800, 1800], pitchDeg: 0.5, rollDeg: -0.2 },
      { t: 10.01, loads: [2200, 2300, 1700, 1600], springF: [2050, 1800, 1800, 1800], pitchDeg: 1.2, rollDeg: 0.4 },
    ]);
    const liveWords = packSamples([
      { t: 20.0, loads: [2000, 2100, 1900, 1800], springF: [1800, 1800, 1800, 1800], pitchDeg: 0.5, rollDeg: -0.2 },
      { t: 20.01, loads: [2400, 2500, 1600, 1500], springF: [2200, 1800, 1800, 1800], pitchDeg: 1.5, rollDeg: 0.6 },
    ]);

    const seriesA = new OscilloscopeSeries();
    const seriesB = new OscilloscopeSeries();
    seriesA.loadSeries(baseWords);
    seriesB.loadSeries(liveWords);

    const view = createEmptySampleView();
    expect(seriesB.readSampleAt(1, view)).toBe(true);
    expect(view.t).toBeCloseTo(20.01, 6);
    expect(view.tRel).toBeCloseTo(0.01, 6);
    expect(view.loads[0]).toBe(2400);

    const readoutForces = seriesB.getChannelReadoutAt('forces', 1, 'N', seriesA);
    expect(readoutForces).not.toBeNull();
    expect(readoutForces!.traces[0]!.valueB).toBeCloseTo(400, 6);
    expect(readoutForces!.traces[0]!.valueA).toBeCloseTo(250, 6);
    expect(readoutForces!.traces[0]!.delta).toBeCloseTo(150, 6);

    const readoutKg = seriesB.getChannelReadoutAt('loads', 1, 'kg', seriesA);
    expect(readoutKg!.traces[0]!.unit).toBe('kg');
    expect(readoutKg!.traces[0]!.valueB).toBeCloseTo(2400 / GRAVITY_MPS2, 4);
    expect(readoutKg!.traces[0]!.delta).toBeCloseTo(200 / GRAVITY_MPS2, 4);
  });
});

describe('computeSeriesSummary & computeSummaryDelta', () => {
  it('computes exact KPI metrics matching 32-oscilloscope.js & Rust telemetry.rs', () => {
    const empty = new OscilloscopeSeries();
    expect(computeSeriesSummary(empty)).toBeNull();

    const specs: SyntheticSampleOptions[] = [
      {
        t: 0.0,
        loads: [2200, 2200, 2200, 2200],
        rhF: 26, rhR: 40, heaveMm: 0, pitchDeg: 0, rollDeg: 0,
        remGapMm: [15, 16, 20, 20],
        speedKph: 200, accelLongG: 0, accelLatG: 0, posX: 0, posZ: 0,
      },
      {
        t: 0.01,
        loads: [1800, 1800, 1800, 1800],
        rhF: 18, rhR: 35, heaveMm: -6, pitchDeg: 1.5, rollDeg: -0.8,
        remGapMm: [4, 5, 12, 12],
        speedKph: 180, accelLongG: -2.0, accelLatG: 1.2, posX: 0.55, posZ: 0,
        steerDeg: 4.0, yawRateDeg: 4.0, understeerDeg: 0.8,
        bottomed: true,
      },
      {
        t: 0.02,
        loads: [2200, 2200, 2200, 2200],
        rhF: 12, rhR: 30, heaveMm: -10, pitchDeg: 2.2, rollDeg: -1.4,
        remGapMm: [0, 3, 10, 10],
        bumpF: [800, 0, 0, 0],
        speedKph: 160, accelLongG: -3.5, accelLatG: 2.4, posX: 1.05, posZ: 0,
        steerDeg: 6.0, yawRateDeg: 20.0, understeerDeg: 1.2,
        bottomed: true, lockWheel: 'FL',
      },
      {
        t: 0.03,
        loads: [1800, 1800, 1800, 1800],
        rhF: 22, rhR: 38, heaveMm: -2, pitchDeg: 0.8, rollDeg: 0.2,
        remGapMm: [10, 10, 18, 18],
        speedKph: 140, accelLongG: 0.5, accelLatG: 0.2, posX: 1.45, posZ: 0,
        steerDeg: 6.0, yawRateDeg: 10.0,
        lifted: true,
      },
    ];

    const seriesA = new OscilloscopeSeries(4);
    seriesA.loadSeries(packSamples(specs));
    const sumABare = computeSeriesSummary(seriesA)!;
    const sumA = computeSeriesSummary(seriesA, {
      brakeStates: [
        [false, false],
        [true, true],
        [true, true],
        [false, false],
      ],
    })!;

    expect(sumABare.brakingDistM).toBeNull();
    expect(sumABare.brakingDistProxyM).toBeCloseTo(0.5, 6);
    expect(sumA.sampleCount).toBe(4);
    expect(sumA.durationSec).toBeCloseTo(0.03, 6);
    expect(sumA.cplvN).toBeCloseTo(200, 6);
    expect(sumA.bottomMs).toBeCloseTo(20, 6);
    expect(sumA.liftMs).toBeCloseTo(10, 6);
    expect(sumA.lockMs).toBeCloseTo(10, 6);
    expect(sumA.minGapMm).toBeCloseTo(0, 6);
    expect(sumA.minRhFrontMm).toBeCloseTo(12, 6);
    expect(sumA.minRhRearMm).toBeCloseTo(30, 6);
    expect(sumA.minRideHeightMm).toBeCloseTo(12, 6);
    expect(sumA.peakHeaveMm).toBeCloseTo(10, 6);
    expect(sumA.peakPitchDeg).toBeCloseTo(2.2, 6);
    expect(sumA.peakRollDeg).toBeCloseTo(1.4, 6);
    expect(sumA.peakLoadN).toBeCloseTo(2200, 6);
    expect(sumA.maxBumpN).toBeCloseTo(800, 6);
    expect(sumA.brakingDistM).toBeCloseTo(0.5, 6);
    expect(sumA.maxSpeedKph).toBeCloseTo(200, 6);
    expect(sumA.minSpeedKph).toBeCloseTo(140, 6);
    expect(sumA.peakLongG).toBeCloseTo(3.5, 6);
    expect(sumA.peakDecelG).toBeCloseTo(3.5, 6);
    expect(sumA.peakAccelG).toBeCloseTo(0.5, 6);
    expect(sumA.peakLatG).toBeCloseTo(2.4, 6);
    expect(sumA.firstLockup).toEqual({ wheel: 'FL', speedKph: 160, tRel: 0.02, sampleIndex: 2 });
    expect(sumA.yawDelayMs).toBeCloseTo(10, 6);
    expect(sumA.steadyUndersteerDeg).toBeCloseTo(1.0, 6);

    const specsB = specs.map((s) => ({
      ...s,
      loads: [2050, 2050, 2050, 2050] as [number, number, number, number],
      bottomed: false,
      rhF: (s.rhF ?? 26) + 5,
    }));
    const seriesB = new OscilloscopeSeries();
    seriesB.loadSeries(packSamples(specsB));
    const sumB = computeSeriesSummary(seriesB)!;

    const delta = computeSummaryDelta(sumA, sumB);
    expect(delta.cplvN).toBeCloseTo(-200, 6);
    expect(delta.bottomMs).toBeCloseTo(-20, 6);
    expect(delta.minRhFrontMm).toBeCloseTo(5, 6);
    expect(isSummaryDeltaBetter('cplvN', delta.cplvN)).toBe(true);
    expect(isSummaryDeltaBetter('bottomMs', delta.bottomMs)).toBe(true);
    expect(isSummaryDeltaBetter('minRhFrontMm', delta.minRhFrontMm)).toBe(true);
    expect(isSummaryDeltaBetter('cplvN', 50)).toBe(false);
    expect(isSummaryDeltaBetter('cplvN', 0)).toBeNull();
  });

  it('SIM-04: stops accumulating brakingDistM after brake release during free coasting and handles re-braking', () => {
    const buildBrakingPlusCoast = (coastSamples: number): SyntheticSampleOptions[] => {
      const out: SyntheticSampleOptions[] = [];
      let x = 0;
      out.push({
        t: 0,
        loads: [2500, 2500, 2500, 2500],
        tireFx: [-30, -30, 150, 150],
        dragN: 1400,
        downforceN: 3500,
        speedKph: 180,
        accelLongG: 0.0,
        posX: x,
      });
      for (let i = 1; i <= 50; i += 1) {
        const v = 50 - i * 0.2;
        x += v * 0.01;
        out.push({
          t: i * 0.01,
          loads: [3200, 3200, 1800, 1800],
          tireFx: [-5500, -5500, -3500, -3500],
          dragN: 1100,
          downforceN: 2800,
          speedKph: v * 3.6,
          accelLongG: -2.4,
          posX: x,
        });
      }
      for (let j = 1; j <= coastSamples; j += 1) {
        const v = 40 - j * 0.015;
        x += v * 0.01;
        out.push({
          t: (50 + j) * 0.01,
          loads: [2400, 2400, 2400, 2400],
          tireFx: [-20, -20, -20, -20],
          dragN: 950,
          downforceN: 2400,
          speedKph: v * 3.6,
          accelLongG: -0.15,
          posX: x,
        });
      }
      return out;
    };

    const s0 = new OscilloscopeSeries();
    const brake0Specs = buildBrakingPlusCoast(0);
    s0.loadSeries(packSamples(brake0Specs));
    const brake0States = brake0Specs.map((_, idx): readonly [boolean, boolean] => [idx >= 1 && idx <= 50, idx >= 1 && idx <= 50]);

    const s1 = new OscilloscopeSeries();
    const brake1Specs = buildBrakingPlusCoast(100);
    s1.loadSeries(packSamples(brake1Specs));
    const brake1States = brake1Specs.map((_, idx): readonly [boolean, boolean] => [idx >= 1 && idx <= 50, idx >= 1 && idx <= 50]);

    const sum0 = computeSeriesSummary(s0, { brakeStates: brake0States })!;
    const sum1 = computeSeriesSummary(s1, { brakeStates: brake1States })!;
    expect(sum0.brakingDistM).not.toBeNull();
    expect(sum0.brakingDistM!).toBeGreaterThan(20);
    expect(sum1.brakingDistM!).toBeCloseTo(sum0.brakingDistM!, 6);
    expect(computeSeriesSummary(s0)!.brakingDistM).toBeNull();
    expect(computeSeriesSummary(s0)!.brakingDistProxyM!).toBeCloseTo(sum0.brakingDistM!, 6);

    const highAeroCoast: SyntheticSampleOptions[] = [];
    for (let i = 0; i < 40; i += 1) {
      highAeroCoast.push({
        t: i * 0.01,
        loads: [5500, 5500, 6000, 6000],
        tireFx: [-30, -30, -35, -35],
        dragN: 4600,
        downforceN: 15000,
        speedKph: 300 - i * 0.2,
        accelLongG: -0.60,
        posX: i * 0.82,
      });
    }
    const sCoast = new OscilloscopeSeries();
    sCoast.loadSeries(packSamples(highAeroCoast));
    const coastBare = computeSeriesSummary(sCoast)!;
    const coastWithStates = computeSeriesSummary(sCoast, {
      brakeStates: highAeroCoast.map((): readonly [boolean, boolean] => [false, false]),
    })!;
    expect(coastBare.brakingDistM).toBeNull();
    expect(coastBare.brakingDistProxyM).toBeNull();
    expect(coastWithStates.brakingDistM).toBeNull();

    const doubleBrake = buildBrakingPlusCoast(40);
    let x2 = doubleBrake[doubleBrake.length - 1]!.posX!;
    const tBase = doubleBrake.length * 0.01;
    const secondBrakeStart = doubleBrake.length;
    for (let k = 0; k < 20; k += 1) {
      x2 += 0.35;
      doubleBrake.push({
        t: tBase + k * 0.01,
        loads: [3000, 3000, 2000, 2000],
        tireFx: [-4500, -4500, -3000, -3000],
        dragN: 800,
        downforceN: 2000,
        speedKph: 120 - k * 0.5,
        accelLongG: -1.8,
        posX: x2,
      });
    }
    const secondBrakeEnd = doubleBrake.length;
    for (let k = 0; k < 30; k += 1) {
      x2 += 0.30;
      doubleBrake.push({
        t: tBase + (20 + k) * 0.01,
        loads: [2200, 2200, 2200, 2200],
        tireFx: [-15, -15, -15, -15],
        dragN: 600,
        downforceN: 1500,
        speedKph: 100,
        accelLongG: -0.10,
        posX: x2,
      });
    }
    const sDouble = new OscilloscopeSeries();
    sDouble.loadSeries(packSamples(doubleBrake));
    const doubleStates = doubleBrake.map((_, idx): readonly [boolean, boolean] => {
      const active = (idx >= 1 && idx <= 50) || (idx >= secondBrakeStart && idx < secondBrakeEnd);
      return [active, active];
    });
    const sumDouble = computeSeriesSummary(sDouble, { brakeStates: doubleStates })!;
    expect(sumDouble.brakingDistM!).toBeCloseTo(sum0.brakingDistM! + 19 * 0.35, 6);
  });

  it('C6: never accumulates pure throttle launch driving distance into official brakingDistM without real active braking', () => {
    const launchSpecs: SyntheticSampleOptions[] = [];
    let posX = 0;
    for (let i = 0; i < 120; i += 1) {
      const vMs = Math.min(60, i * 0.45);
      posX += vMs * 0.01;
      launchSpecs.push({
        t: i * 0.01,
        loads: [1300, 1300, 3500, 3500],
        tireFx: [-220, -220, 4800, 4800],
        dragN: 120 + i * 6,
        downforceN: 250 + i * 20,
        speedKph: vMs * 3.6,
        accelLongG: 1.15,
        posX,
      });
    }
    const launchSeries = new OscilloscopeSeries();
    launchSeries.loadSeries(packSamples(launchSpecs));

    const bareLaunch = computeSeriesSummary(launchSeries)!;
    expect(bareLaunch.brakingDistM).toBeNull();
    expect(bareLaunch.brakingDistProxyM).toBeNull();

    const noBrakeLaunch = computeSeriesSummary(launchSeries, {
      brakeStates: launchSpecs.map((): readonly [boolean, boolean] => [false, false]),
    })!;
    expect(noBrakeLaunch.brakingDistM).toBeNull();

    const brakeSpecs: SyntheticSampleOptions[] = [];
    let bx = 0;
    for (let i = 0; i < 40; i += 1) {
      const vMs = 55 - i * 0.35;
      bx += vMs * 0.01;
      brakeSpecs.push({
        t: i * 0.01,
        loads: [3600, 3600, 1400, 1400],
        tireFx: [-6200, -6200, -2800, -2800],
        dragN: 1400,
        downforceN: 4200,
        speedKph: vMs * 3.6,
        accelLongG: -3.2,
        posX: bx,
      });
    }
    const brakeSeries = new OscilloscopeSeries();
    brakeSeries.loadSeries(packSamples(brakeSpecs));
    const brakeSummaryA = computeSeriesSummary(brakeSeries, {
      brakeStates: brakeSpecs.map((_, i): readonly [boolean, boolean] => [i >= 5, i >= 5]),
    })!;
    const brakeSummaryB = computeSeriesSummary(brakeSeries, {
      brakeStates: brakeSpecs.map((_, i): readonly [boolean, boolean] => [i >= 15, i >= 15]),
    })!;
    expect(brakeSummaryA.brakingDistM).not.toBeNull();
    expect(brakeSummaryA.brakingDistM!).toBeGreaterThan(10);
    expect(brakeSummaryB.brakingDistM!).toBeGreaterThan(5);
    expect(brakeSummaryB.brakingDistM!).toBeLessThan(brakeSummaryA.brakingDistM!);

    const nullDelta = computeSummaryDelta(bareLaunch, brakeSummaryA);
    expect(nullDelta.brakingDistM).toBeNull();
    expect(isSummaryDeltaBetter('brakingDistM', nullDelta.brakingDistM)).toBeNull();

    const validDelta = computeSummaryDelta(brakeSummaryA, brakeSummaryB);
    expect(validDelta.brakingDistM).not.toBeNull();
    expect(validDelta.brakingDistM!).toBeLessThan(0);
    expect(isSummaryDeltaBetter('brakingDistM', validDelta.brakingDistM)).toBe(true);
  });

  it('extracts driver regulator channels (words 84..86) and summarizes peakSteerCorrectionDeg & peakLateralDriftM', () => {
    const runA = new OscilloscopeSeries();
    runA.loadSeries(packSamples([
      { t: 0.0, driverSteerCorrectionDeg: 0, driverPedalCorrection: 0, driverPassiveLateralDriftM: 0 },
      { t: 0.01, driverSteerCorrectionDeg: -6.4, driverPedalCorrection: -0.35, driverPassiveLateralDriftM: 0.28 },
      { t: 0.02, driverSteerCorrectionDeg: 4.1, driverPedalCorrection: 0.15, driverPassiveLateralDriftM: -0.72 },
    ]));
    const runB = new OscilloscopeSeries();
    runB.loadSeries(packSamples([
      { t: 0.0, driverSteerCorrectionDeg: 0, driverPedalCorrection: 0, driverPassiveLateralDriftM: 0 },
      { t: 0.01, driverSteerCorrectionDeg: -2.5, driverPedalCorrection: -0.1, driverPassiveLateralDriftM: 0.12 },
      { t: 0.02, driverSteerCorrectionDeg: 1.8, driverPedalCorrection: 0.05, driverPassiveLateralDriftM: -0.25 },
    ]));

    const view = createEmptySampleView();
    expect(runA.readSampleAt(1, view)).toBe(true);
    expect(view.driverSteerCorrectionDeg).toBeCloseTo(-6.4, 6);
    expect(view.driverPedalCorrection).toBeCloseTo(-0.35, 6);
    expect(view.driverPassiveLateralDriftM).toBeCloseTo(0.28, 6);

    const readout = runA.getChannelReadoutAt('driver', 2)!;
    expect(OSCILLOSCOPE_CHANNEL_GROUPS.driver.unit).toBe('° / ×10 / m');
    const pedalTrace = OSCILLOSCOPE_CHANNEL_GROUPS.driver.traces[1]!;
    expect(pedalTrace.label).toBe('ΔPedal×10');
    expect(pedalTrace.scale).toBe(10);
    expect(runA.getTracePlotValueAt(pedalTrace, 2)).toBeCloseTo(1.5, 6);
    expect(runA.getTraceRawValueAt(pedalTrace, 2)).toBeCloseTo(0.15, 6);
    expect(readout.traces.map((t) => [t.key, t.label, t.unit, t.valueB])).toEqual([
      ['driverSteerCorrectionDeg', 'Δδ °', '°', 4.1],
      ['driverPedalCorrection', 'ΔPedal×10', '-', 0.15],
      ['driverPassiveLateralDriftM', 'Drift m', 'm', -0.72],
    ]);

    const sumA = computeSeriesSummary(runA)!;
    const sumB = computeSeriesSummary(runB)!;
    expect(sumA.peakSteerCorrectionDeg).toBeCloseTo(6.4, 6);
    expect(sumA.peakLateralDriftM).toBeCloseTo(0.72, 6);
    expect(sumB.peakSteerCorrectionDeg).toBeCloseTo(2.5, 6);
    expect(sumB.peakLateralDriftM).toBeCloseTo(0.25, 6);

    const delta = computeSummaryDelta(sumA, sumB);
    expect(delta.peakSteerCorrectionDeg).toBeCloseTo(-3.9, 6);
    expect(delta.peakLateralDriftM).toBeCloseTo(-0.47, 6);
    expect(isSummaryDeltaBetter('peakSteerCorrectionDeg', delta.peakSteerCorrectionDeg)).toBe(true);
    expect(isSummaryDeltaBetter('peakLateralDriftM', delta.peakLateralDriftM)).toBe(true);
  });

  it('OSC-01: respects authoritativeBrakingDistM (> 0 returns value, <= 0 or non-finite returns null)', () => {
    const s = new OscilloscopeSeries();
    s.loadSeries(packSamples([
      { t: 0.0, speedKph: 180, accelLongG: -2.0, posX: 0 },
      { t: 0.01, speedKph: 170, accelLongG: -2.0, posX: 0.5 },
      { t: 0.02, speedKph: 160, accelLongG: -2.0, posX: 1.0 },
    ]));

    expect(computeSeriesSummary(s, { authoritativeBrakingDistM: 47.85 })!.brakingDistM).toBeCloseTo(47.85, 6);
    expect(computeSeriesSummary(s, { authoritativeBrakingDistM: 0 })!.brakingDistM).toBeNull();
    expect(computeSeriesSummary(s, { authoritativeBrakingDistM: -2.5 })!.brakingDistM).toBeNull();
    expect(computeSeriesSummary(s, { authoritativeBrakingDistM: Number.NaN })!.brakingDistM).toBeNull();
    expect(computeSeriesSummary(s, { authoritativeBrakingDistM: Number.POSITIVE_INFINITY })!.brakingDistM).toBeNull();
    expect(computeSeriesSummary(s, { authoritativeBrakingDistM: null })!.brakingDistM).toBeNull();
    expect(
      computeSeriesSummary(s, {
        authoritativeBrakingDistM: 0,
        brakeStates: [[true, true], [true, true], [true, true]],
      })!.brakingDistM,
    ).toBeNull();
    expect(
      computeSeriesSummary(s, {
        authoritativeBrakingDistM: 51.2,
        brakeStates: [[true, true], [true, true], [true, true]],
      })!.brakingDistM,
    ).toBeCloseTo(51.2, 6);
  });
});
