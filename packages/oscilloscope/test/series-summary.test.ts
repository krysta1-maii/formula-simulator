import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_OFFSETS,
  encodeTelemetrySampleFlags,
  type TelemetryLockWheel,
} from '@fs01/protocol';
import {
  GRAVITY_MPS2,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_SAMPLE_DT,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  OscilloscopeSeries,
  computeSeriesSummary,
  computeSummaryDelta,
  createEmptySampleView,
  isSummaryDeltaBetter,
} from '../src/index';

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
  }
  return out;
}

describe('OscilloscopeSeries', () => {
  it('appends 6,000 samples without drops and wraps cleanly past capacity', () => {
    const series = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
    const batchSize = 200;
    const scratch = new Float64Array(batchSize * OSCILLOSCOPE_SAMPLE_STRIDE);

    // Fill exact 6,000 samples across 30 batches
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

    // Append 250 more samples -> ring wraps, oldest 250 evicted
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

    // Verify cloneSnapshot linearizes cleanly and stays isolated from live mutations
    const pinA = series.cloneSnapshot();
    expect(pinA.count).toBe(6000);
    expect(pinA.head).toBe(0);
    expect(pinA.getFieldAt(0, O.sample_seq)).toBe(251);
    expect(pinA.getFieldAt(5999, O.sample_seq)).toBe(6250);

    const linear = series.toLinearWords();
    expect(linear.length).toBe(6000 * OSCILLOSCOPE_SAMPLE_STRIDE);
    expect(linear[O.sample_seq]).toBe(251);
    expect(linear[5999 * OSCILLOSCOPE_SAMPLE_STRIDE + O.sample_seq]).toBe(6250);

    // Mutate live series; Pin A remains untouched
    series.clear();
    expect(series.count).toBe(0);
    expect(pinA.count).toBe(6000);
    expect(pinA.getFieldAt(0, O.sample_seq)).toBe(251);
  });

  it('performs exact O(log N) binary search across wrapped ring timestamps', () => {
    const series = new OscilloscopeSeries(100);
    // Append 100 samples then 40 more so ring wraps with head = 40, t spans [0.40 .. 1.39]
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
    expect(sIdx).toBe(19); // padded by 1 sample left
    expect(eIdx).toBe(41); // padded by 1 sample right

    // Single oversized batch (> capacity) keeps latest 100 linearized at head = 0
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

    // Forces ΔFs(FL) subtracts first sample's springF[0]
    const readoutForces = seriesB.getChannelReadoutAt('forces', 1, 'N', seriesA);
    expect(readoutForces).not.toBeNull();
    expect(readoutForces!.traces[0]!.valueB).toBeCloseTo(400, 6); // 2200 - 1800
    expect(readoutForces!.traces[0]!.valueA).toBeCloseTo(250, 6); // 2050 - 1800
    expect(readoutForces!.traces[0]!.delta).toBeCloseTo(150, 6);

    // Loads in kg divides by GRAVITY_MPS2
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

    // 4 samples with analytical CPLV: loads alternate +200 / -200 around 2000 -> RMS = 200 N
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
    const sumA = computeSeriesSummary(seriesA)!;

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
    // Braking starts at idx=1 (axG=-2.0 < -0.25); integrates idx 2 (0.50m) and stops at idx 3 (axG=+0.5, accelerating).
    expect(sumA.brakingDistM).toBeCloseTo(0.5, 6);
    expect(sumA.maxSpeedKph).toBeCloseTo(200, 6);
    expect(sumA.minSpeedKph).toBeCloseTo(140, 6);
    expect(sumA.peakLongG).toBeCloseTo(3.5, 6);
    expect(sumA.peakDecelG).toBeCloseTo(3.5, 6);
    expect(sumA.peakAccelG).toBeCloseTo(0.5, 6);
    expect(sumA.peakLatG).toBeCloseTo(2.4, 6);
    expect(sumA.firstLockup).toEqual({ wheel: 'FL', speedKph: 160, tRel: 0.02, sampleIndex: 2 });
    // Steer starts at t=0.01, peak yaw=20 -> 50%=10 reached at t=0.02 -> 10 ms
    expect(sumA.yawDelayMs).toBeCloseTo(10, 6);
    expect(sumA.steadyUndersteerDeg).toBeCloseTo(1.0, 6);

    // Compare against improved B series (lower CPLV, no bottoming)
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
    // 1. Physics telemetry profile (with loads, tireFx, dragN): 50 braking samples then 0 vs 100 free-coasting samples.
    const buildBrakingPlusCoast = (coastSamples: number): SyntheticSampleOptions[] => {
      const out: SyntheticSampleOptions[] = [];
      let x = 0;
      // Sample 0: cruise before brake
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
      // Samples 1..=50: active braking (large negative tireFx)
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
      // Post-release free coasting tail: only tiny rolling resistance on tireFx, despite aero drag decel.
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
    s0.loadSeries(packSamples(buildBrakingPlusCoast(0)));
    const s1 = new OscilloscopeSeries();
    s1.loadSeries(packSamples(buildBrakingPlusCoast(100)));

    const sum0 = computeSeriesSummary(s0)!;
    const sum1 = computeSeriesSummary(s1)!;
    expect(sum0.brakingDistM).toBeGreaterThan(20);
    expect(sum1.brakingDistM).toBeCloseTo(sum0.brakingDistM, 6);

    // 2. Pure high-aero 300 km/h coasting (axG = -0.60 g from drag alone, tireFx = rolling resistance only) -> 0 m.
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
    expect(computeSeriesSummary(sCoast)!.brakingDistM).toBe(0);

    // 3. Second braking event after coasting gap: accumulates both braking windows, excludes coasting gap.
    const doubleBrake = buildBrakingPlusCoast(40);
    let x2 = doubleBrake[doubleBrake.length - 1]!.posX!;
    const tBase = doubleBrake.length * 0.01;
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
    // Trailing coast after second brake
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
    const sumDouble = computeSeriesSummary(sDouble)!;
    // Second braking window adds 19 intervals * 0.35 m = 6.65 m (first sample re-triggers braking).
    expect(sumDouble.brakingDistM).toBeCloseTo(sum0.brakingDistM + 19 * 0.35, 6);
  });
});
