import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  type DepartureKind,
  type TelemetryLockWheel,
} from '@fs01/protocol';
import { encodeTelemetrySampleFlags } from '../../protocol/src/telemetry-ring';
import {
  MultiLaneOscilloscope,
  OscilloscopeSeries,
} from '../src/index';
import {
  MULTI_LANE_MAX_LANES,
  MULTI_LANE_MIN_LANES,
} from '../src/multiLane';
import {
  DEFAULT_WORKSTATION_LANE_GROUPS,
  GRAVITY_MPS2,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  OSCILLOSCOPE_SAMPLE_DT,
  computeDeltaTraceSamples,
  createEmptySampleView,
  getCornerForcesGroupId,
} from '../src/series';
import {
  computeCaliperIntervalStats,
  computeSeriesSummary,
} from '../src/summary';
import {
  WAVEFORM_MAX_PRESETS,
  WAVEFORM_MAX_TRACES,
  WaveformRenderer,
} from '../src/waveform';

const O6 = TELEMETRY_SAMPLE_V6_OFFSETS;

interface MockWebGL2Tracker {
  readonly gl: WebGL2RenderingContext;
  readonly liveBuffers: Set<object>;
  readonly liveVaos: Set<object>;
  readonly livePrograms: Set<object>;
  readonly liveShaders: Set<object>;
  readonly liveQueries: Set<object>;
  drawInstancedCalls: number;
  drawArraysCalls: number;
  dashUniforms: Array<[number, number, number]>;
}

function createMockWebGL2(): MockWebGL2Tracker {
  const liveBuffers = new Set<object>();
  const liveVaos = new Set<object>();
  const livePrograms = new Set<object>();
  const liveShaders = new Set<object>();
  const liveQueries = new Set<object>();
  const dashUniforms: Array<[number, number, number]> = [];
  const uniformNames = new WeakMap<object, string>();
  let nextId = 1;

  const tracker: MockWebGL2Tracker = {
    gl: null as unknown as WebGL2RenderingContext,
    liveBuffers,
    liveVaos,
    livePrograms,
    liveShaders,
    liveQueries,
    drawInstancedCalls: 0,
    drawArraysCalls: 0,
    dashUniforms,
  };

  const gl: Record<string, unknown> = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    BLEND: 0x0be2,
    SCISSOR_TEST: 0x0c11,
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLE_STRIP: 0x0005,
    TRIANGLES: 0x0004,
    LINES: 0x0001,
    POINTS: 0x0000,

    createShader: () => { const s = { id: nextId++ }; liveShaders.add(s); return s; },
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: (s: object | null) => { if (s) liveShaders.delete(s); },

    createProgram: () => { const p = { id: nextId++ }; livePrograms.add(p); return p; },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: (p: object | null) => { if (p) livePrograms.delete(p); },
    useProgram: () => {},

    getUniformLocation: (_p: unknown, name: string) => {
      const loc = { id: nextId++, name };
      uniformNames.set(loc, name);
      return loc;
    },
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: (loc: object | null, x: number, y: number, z: number) => {
      if (loc && uniformNames.get(loc) === 'uDashParams') {
        dashUniforms.push([x, y, z]);
      }
    },
    uniform4f: () => {},

    createBuffer: () => { const b = { id: nextId++ }; liveBuffers.add(b); return b; },
    deleteBuffer: (b: object | null) => { if (b) liveBuffers.delete(b); },
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {},

    createVertexArray: () => { const v = { id: nextId++ }; liveVaos.add(v); return v; },
    deleteVertexArray: (v: object | null) => { if (v) liveVaos.delete(v); },
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},

    disable: () => {},
    enable: () => {},
    blendFunc: () => {},
    viewport: () => {},
    scissor: () => {},
    clearColor: () => {},
    clear: () => {},
    drawArrays: () => { tracker.drawArraysCalls += 1; },
    drawArraysInstanced: () => { tracker.drawInstancedCalls += 1; },
    getExtension: () => null,
    getParameter: () => false,
    isContextLost: () => false,
  };

  (tracker as { gl: WebGL2RenderingContext }).gl = gl as unknown as WebGL2RenderingContext;
  return tracker;
}

function createMockCanvas(gl: WebGL2RenderingContext | null): HTMLCanvasElement {
  return {
    width: 640,
    height: 160,
    getContext: (type: string) => (type === 'webgl2' ? gl : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 160 }),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
}

function buildV6Series(
  count: number,
  options: {
    stride?: typeof TELEMETRY_SAMPLE_V6_WORD_COUNT;
    excitationStartIdx?: number;
    loadOffset?: number;
    tOffset?: number;
    lockIdx?: number;
    lockWheel?: TelemetryLockWheel;
    departureIdx?: number;
    departureKind?: DepartureKind;
  } = {},
): OscilloscopeSeries {
  const stride = options.stride ?? TELEMETRY_SAMPLE_V6_WORD_COUNT;
  const words = new Float64Array(count * stride);
  const excIdx = options.excitationStartIdx ?? 0;
  const loadOffset = options.loadOffset ?? 0;
  const tOffset = options.tOffset ?? 0;

  for (let i = 0; i < count; i += 1) {
    const base = i * stride;
    const t = tOffset + i * OSCILLOSCOPE_SAMPLE_DT;
    const postT = Math.max(0, (i - excIdx) * OSCILLOSCOPE_SAMPLE_DT);
    const wave = i >= excIdx ? Math.sin(postT * 6.0) : 0;

    words[base + O6.sample_seq] = i + 1;
    words[base + O6.t] = t;
    words[base + O6.step_count] = i * 10;
    words[base + O6.flags] = encodeTelemetrySampleFlags({
      excitationActive: i >= excIdx,
      bottomed: i === excIdx + 20,
      lockWheel: options.lockIdx !== undefined && i === options.lockIdx ? (options.lockWheel ?? 'FL') : null,
      departureKind: options.departureIdx !== undefined && i >= options.departureIdx ? (options.departureKind ?? 'rear_oversteer_spin') : 'none',
    });
    words[base + O6.heave_mm] = wave * 5;
    words[base + O6.pitch_deg] = wave * 1.1;
    words[base + O6.roll_deg] = wave * 0.9;
    words[base + O6.rh_f_mm] = 28 - Math.abs(wave) * 8;
    words[base + O6.rh_r_mm] = 42 - Math.abs(wave) * 5;
    words[base + O6.speed_kph] = 200 - postT * 15;
    words[base + O6.accel_long_g] = -1.5 * Math.abs(wave);
    words[base + O6.accel_lat_g] = 1.8 * wave;
    words[base + O6.yaw_rate_deg] = 18 * wave;
    words[base + O6.understeer_deg] = 1.2 * wave;
    words[base + O6.steer_deg] = i >= excIdx ? 6.0 : 0;
    words[base + O6.downforce_n] = 5400 + wave * 400;
    words[base + O6.drag_n] = 1600 + wave * 120;

    for (let c = 0; c < 4; c += 1) {
      words[base + O6.loads + c] = 2000 + loadOffset + c * 100 + wave * 400;
      words[base + O6.road_mm + c] = i >= excIdx ? 12 * Math.sin(postT * 10 + c * 0.5) : 0;
      words[base + O6.travel_mm + c] = 8 * wave + c;
      words[base + O6.rem_gap_mm + c] = i === excIdx + 20 && c === 0 ? 0 : 14 - Math.abs(wave) * 4;
      words[base + O6.spring_f + c] = 1900 + c * 50 + wave * (250 + c * 30);
      words[base + O6.damper_f + c] = wave * (180 + c * 20);
      words[base + O6.arb_f + c] = wave * (120 + c * 15);
      words[base + O6.bump_f + c] = i === excIdx + 20 && c === 0 ? 600 : 0;
      words[base + O6.wheel_kph + c] = 200 - postT * 15 - (c === 0 && i === options.lockIdx ? 120 : 0);
      words[base + O6.tire_fx + c] = -1200 * Math.abs(wave);
      words[base + O6.tire_fy + c] = 1400 * wave;
      words[base + O6.tire_fmax + c] = 3200;
      words[base + O6.tire_usage + c] = 0.5 + 0.35 * Math.abs(wave);
    }

    if (stride === TELEMETRY_SAMPLE_V6_WORD_COUNT) {
      for (let c = 0; c < 4; c += 1) {
        words[base + O6.torsion_torque_nm + c] = 320 + c * 25 + wave * 90;
        words[base + O6.grip_scale + c] = c % 2 === 1 && i >= excIdx ? 0.65 : 1.0;
      }
      words[base + O6.arb_torque_nm + 0] = 140 * wave;
      words[base + O6.arb_torque_nm + 1] = 95 * wave;
      words[base + O6.sideslip_deg] = 4.5 * wave;
      words[base + O6.aero_balance_dyn_pct] = 46.5 + 2.5 * wave;
      words[base + O6.driver_steer_correction_deg] = -3.2 * wave;
      words[base + O6.driver_pedal_correction] = 0.22 * wave;
      words[base + O6.driver_passive_lateral_drift_m] = 0.45 * postT;
    }
  }

  const series = new OscilloscopeSeries(Math.max(count, 200), stride);
  series.loadSeries(words, count, stride);
  return series;
}

describe('v0.14.0 87-f64 channel catalog & retired stride rejection', () => {
  it('covers all 87-f64 v6 columns including 4-corner FL/FR/RL/RR forces and driver regulator channels', () => {
    expect(WAVEFORM_MAX_TRACES).toBe(16);
    expect(WAVEFORM_MAX_PRESETS).toBe(4);
    expect(DEFAULT_WORKSTATION_LANE_GROUPS).toEqual(['speed', 'gap', 'loads', 'torsion']);

    const fl = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('FL')];
    const fr = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('FR')];
    const rl = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('RL')];
    const rr = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('RR')];
    expect(fl.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 0, O6.damper_f + 0, O6.arb_f + 0, O6.bump_f + 0]);
    expect(fr.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 1, O6.damper_f + 1, O6.arb_f + 1, O6.bump_f + 1]);
    expect(rl.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 2, O6.damper_f + 2, O6.arb_f + 2, O6.bump_f + 2]);
    expect(rr.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 3, O6.damper_f + 3, O6.arb_f + 3, O6.bump_f + 3]);

    expect(OSCILLOSCOPE_CHANNEL_GROUPS.forces_all.traces).toHaveLength(16);
    expect(OSCILLOSCOPE_CHANNEL_GROUPS.driver.unit).toBe('° / ×10 / m');
    expect(OSCILLOSCOPE_CHANNEL_GROUPS.driver.traces.map((t) => [t.key, t.label, t.wordOffset, t.unit, t.scale])).toEqual([
      ['driverSteerCorrectionDeg', 'Δδ °', O6.driver_steer_correction_deg, '°', 1],
      ['driverPedalCorrection', 'ΔPedal×10', O6.driver_pedal_correction, '-', 10],
      ['driverPassiveLateralDriftM', 'Drift m', O6.driver_passive_lateral_drift_m, 'm', 1],
    ]);

    const coveredOffsets = new Set<number>();
    for (const id of OSCILLOSCOPE_CHANNEL_GROUP_IDS) {
      for (const trace of OSCILLOSCOPE_CHANNEL_GROUPS[id].traces) {
        coveredOffsets.add(trace.wordOffset);
      }
    }
    for (let col = 72; col <= 86; col += 1) {
      expect(coveredOffsets.has(col)).toBe(true);
    }
    for (let c = 0; c < 4; c += 1) {
      expect(coveredOffsets.has(O6.road_mm + c)).toBe(true);
      expect(coveredOffsets.has(O6.travel_mm + c)).toBe(true);
      expect(coveredOffsets.has(O6.rem_gap_mm + c)).toBe(true);
      expect(coveredOffsets.has(O6.loads + c)).toBe(true);
      expect(coveredOffsets.has(O6.tire_fx + c)).toBe(true);
      expect(coveredOffsets.has(O6.tire_fy + c)).toBe(true);
      expect(coveredOffsets.has(O6.tire_fmax + c)).toBe(true);
      expect(coveredOffsets.has(O6.tire_usage + c)).toBe(true);
    }
    expect(coveredOffsets.has(O6.yaw_rate_deg)).toBe(true);
    expect(coveredOffsets.has(O6.understeer_deg)).toBe(true);
    expect(coveredOffsets.has(O6.sideslip_deg)).toBe(true);
    expect(coveredOffsets.has(O6.aero_balance_dyn_pct)).toBe(true);
    expect(coveredOffsets.has(O6.driver_steer_correction_deg)).toBe(true);
    expect(coveredOffsets.has(O6.driver_pedal_correction)).toBe(true);
    expect(coveredOffsets.has(O6.driver_passive_lateral_drift_m)).toBe(true);
  });

  it('supports 87-f64 series with driver channels and rejects retired 72-f64 and 84-f64 strides', () => {
    const s87 = buildV6Series(80, {
      stride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
      excitationStartIdx: 10,
      departureIdx: 45,
      departureKind: 'rear_oversteer_spin',
    });
    expect(s87.sampleStride).toBe(87);
    expect(s87.hasV6Extension).toBe(true);

    const view = createEmptySampleView();
    expect(s87.readSampleAt(45, view)).toBe(true);
    expect(view.hasV6Extension).toBe(true);
    expect(view.departureKind).toBe('rear_oversteer_spin');
    expect(view.torsionTorqueNm[0]).toBeGreaterThan(200);
    expect(view.gripScale[1]).toBeCloseTo(0.65, 6);
    expect(view.aeroBalanceDynPct).toBeGreaterThan(40);
    expect(Math.abs(view.driverSteerCorrectionDeg)).toBeGreaterThan(0);
    expect(Math.abs(view.driverPedalCorrection)).toBeGreaterThan(0);
    expect(view.driverPassiveLateralDriftM).toBeGreaterThan(0);

    const driverReadout = s87.getChannelReadoutAt('driver', 45)!;
    const pedalTrace = OSCILLOSCOPE_CHANNEL_GROUPS.driver.traces[1]!;
    expect(driverReadout.traces).toHaveLength(3);
    expect(driverReadout.traces[0]!.valueB).toBeCloseTo(view.driverSteerCorrectionDeg, 6);
    expect(driverReadout.traces[1]!.label).toBe('ΔPedal×10');
    expect(driverReadout.traces[1]!.unit).toBe('-');
    expect(driverReadout.traces[1]!.valueB).toBeCloseTo(view.driverPedalCorrection, 6);
    expect(s87.getTracePlotValueAt(pedalTrace, 45)).toBeCloseTo(view.driverPedalCorrection * 10, 6);
    expect(s87.getTraceRawValueAt(pedalTrace, 45)).toBeCloseTo(view.driverPedalCorrection, 6);
    expect(driverReadout.traces[2]!.valueB).toBeCloseTo(view.driverPassiveLateralDriftM, 6);

    const autoUpgraded = new OscilloscopeSeries(100);
    const linear87 = s87.toLinearWords();
    autoUpgraded.loadSeries(linear87, 80);
    expect(autoUpgraded.sampleStride).toBe(87);
    expect(autoUpgraded.hasV6Extension).toBe(true);
    expect(autoUpgraded.getFieldAt(45, O6.sideslip_deg)).toBeCloseTo(view.sideslipDeg, 6);
    expect(autoUpgraded.getFieldAt(45, O6.driver_steer_correction_deg)).toBeCloseTo(view.driverSteerCorrectionDeg, 6);

    expect(() => new OscilloscopeSeries(60, 72 as never)).toThrow(RangeError);
    expect(() => new OscilloscopeSeries(60, 84 as never)).toThrow(RangeError);
    expect(() => autoUpgraded.loadSeries(new Float64Array(60 * 72), 60, 72 as never)).toThrow(RangeError);
    expect(() => autoUpgraded.loadSeries(new Float64Array(60 * 84), 60, 84 as never)).toThrow(RangeError);

    const sum87 = computeSeriesSummary(s87)!;
    expect(sum87.firstDeparture?.kind).toBe('rear_oversteer_spin');
    expect(sum87.peakSteerCorrectionDeg).toBeGreaterThan(0);
    expect(sum87.peakLateralDriftM).toBeGreaterThan(0);
  });
});

describe('MAX_TRACES=16, 4-preset overlay alignment, Delta y(t), and dual-cursor caliper', () => {
  it('renders 16 simultaneous traces (forces_all) and 4-preset overlays with distinct line styles and 0 GPU leaks', () => {
    const mock = createMockWebGL2();
    const canvas = createMockCanvas(mock.gl);
    const renderer = new WaveformRenderer(canvas, { channelGroup: 'forces_all' });
    expect(renderer.maxTraces).toBe(16);

    const s87 = buildV6Series(120, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 10 });
    renderer.setSeries(s87);
    renderer.resize(800, 220, 1);
    mock.drawInstancedCalls = 0;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(16);

    renderer.setChannelGroup('driver');
    mock.drawInstancedCalls = 0;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(3);

    const presets = [
      { id: 'p0', label: 'Base', series: buildV6Series(120, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 10, loadOffset: 0 }) },
      { id: 'p1', label: 'Stiff F', series: buildV6Series(120, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 30, loadOffset: 150 }) },
      { id: 'p2', label: 'High DF', series: buildV6Series(120, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 5, loadOffset: 300 }) },
      { id: 'p3', label: 'Wet', series: buildV6Series(120, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 20, loadOffset: -120 }) },
    ];
    renderer.setChannelGroup('loads');
    renderer.setPresetSeries(presets);
    expect(renderer.isAlignedToExcitation).toBe(true);

    mock.drawInstancedCalls = 0;
    mock.dashUniforms.length = 0;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(16);

    expect(mock.dashUniforms.some((u) => u[2] === 0)).toBe(true);
    expect(mock.dashUniforms.some((u) => u[0] === 10 && u[2] === 1)).toBe(true);
    expect(mock.dashUniforms.some((u) => u[2] === 2)).toBe(true);
    expect(mock.dashUniforms.some((u) => u[0] === 5 && u[2] === 1)).toBe(true);

    renderer.setDeltaMode(true, { presetAIndex: 0, presetBIndex: 1 });
    expect(renderer.isDeltaMode).toBe(true);
    mock.drawInstancedCalls = 0;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(4);
    const vpDelta = renderer.getViewportSnapshot();
    expect(vpDelta.deltaMode).toBe(true);
    expect(vpDelta.yMin).toBeLessThanOrEqual(0);
    expect(vpDelta.yMax).toBeGreaterThanOrEqual(150);

    renderer.setDeltaMode(false);
    renderer.setCaliperRange(0.1, 0.6);
    renderer.render();
    const caliperStats = renderer.getCaliperStats()!;
    expect(caliperStats).not.toBeNull();
    expect(caliperStats.tStart).toBeCloseTo(0.1, 2);
    expect(caliperStats.tEnd).toBeCloseTo(0.6, 2);
    expect(caliperStats.cplvN).toBeGreaterThan(0);
    expect(caliperStats.traces).toHaveLength(4);

    renderer.dispose();
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveVaos.size).toBe(0);
    expect(mock.livePrograms.size).toBe(0);
  });

  it('auto-aligns excitation trigger t = 0 across presets with different pre-rolls and computes exact Delta y(t) & caliper CPLV', () => {
    const presetA = buildV6Series(140, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 20, loadOffset: 0 });
    const presetB = buildV6Series(170, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 50, loadOffset: 250 });

    expect(presetA.getExcitationStartTime()).toBeCloseTo(0.2, 6);
    expect(presetB.getExcitationStartTime()).toBeCloseTo(0.5, 6);
    expect(presetA.getAlignedTimeAt(20)).toBeCloseTo(0, 6);
    expect(presetB.getAlignedTimeAt(50)).toBeCloseTo(0, 6);

    const flTrace = OSCILLOSCOPE_CHANNEL_GROUPS.loads.traces[0]!;
    const deltaRes = computeDeltaTraceSamples(presetA, presetB, flTrace, { aligned: true, units: 'N' });
    expect(deltaRes.validCount).toBeGreaterThan(100);
    expect(deltaRes.min).toBeCloseTo(250, 3);
    expect(deltaRes.max).toBeCloseTo(250, 3);
    expect(deltaRes.mean).toBeCloseTo(250, 3);

    const n = 40;
    const words = new Float64Array(n * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < n; i += 1) {
      const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      words[base + O6.t] = i * 0.01;
      const delta = i % 2 === 0 ? 200 : -200;
      for (let c = 0; c < 4; c += 1) {
        words[base + O6.loads + c] = 2000 + delta;
        words[base + O6.rem_gap_mm + c] = 15;
      }
      words[base + O6.rh_f_mm] = 25;
      words[base + O6.rh_r_mm] = 35;
    }
    const analytical = new OscilloscopeSeries(40, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    analytical.loadSeries(words, n, TELEMETRY_SAMPLE_V6_WORD_COUNT);

    const statsN = computeCaliperIntervalStats(analytical, 'loads', 0.1, 0.29, { units: 'N' })!;
    expect(statsN.sampleCount).toBe(20);
    expect(statsN.cplvN).toBeCloseTo(200, 6);
    expect(statsN.traces[0]!.min).toBeCloseTo(1800, 6);
    expect(statsN.traces[0]!.max).toBeCloseTo(2200, 6);
    expect(statsN.traces[0]!.mean).toBeCloseTo(2000, 6);
    expect(statsN.traces[0]!.peakToPeak).toBeCloseTo(400, 6);

    const statsKg = computeCaliperIntervalStats(analytical, 'loads', 0.1, 0.29, { units: 'kg' })!;
    expect(statsKg.traces[0]!.mean).toBeCloseTo(2000 / GRAVITY_MPS2, 4);
  });
});

describe('MultiLaneOscilloscope (1..6 vertically stacked synchronized lanes)', () => {
  it('mounts 1..6 lanes, enforces bounds, syncs [tStart, tEnd] + cursor + jumpToAnchor, and disposes with 0 leaks', () => {
    const jumped: Array<{ sampleIndex: number; simTimeSec: number; kind: string }> = [];
    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'l1', channelGroup: 'speed' },
        { id: 'l2', channelGroup: 'gap' },
        { id: 'l3', channelGroup: 'loads' },
        { id: 'l4', channelGroup: 'torsion' },
      ],
      onJumpToFrame: (sampleIndex, simTimeSec, anchor) => {
        jumped.push({ sampleIndex, simTimeSec, kind: anchor.kind });
      },
    });

    expect(stack.laneCount).toBe(4);
    expect(stack.addLane('handling', { id: 'l5' })).toBe('l5');
    expect(stack.addLane('forces_all', { id: 'l6' })).toBe('l6');
    expect(stack.laneCount).toBe(MULTI_LANE_MAX_LANES);
    expect(stack.addLane('aero')).toBeNull();

    const mocks = stack.getLaneIds().map(() => createMockWebGL2());
    const ids = stack.getLaneIds();
    for (let i = 0; i < ids.length; i += 1) {
      stack.mountLaneCanvas(ids[i]!, createMockCanvas(mocks[i]!.gl), { attachInteraction: false });
    }

    const s87 = buildV6Series(200, {
      stride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
      excitationStartIdx: 15,
      lockIdx: 60,
      lockWheel: 'FR',
      departureIdx: 95,
      departureKind: 'front_understeer_plough',
    });
    stack.setSeries(s87);
    stack.resizeAll(800, 960, 1);
    stack.renderAll();

    stack.setTimeWindow(0.25, 0.85, false);
    stack.renderAll();
    for (const id of ids) {
      const vp = stack.getLaneRenderer(id)!.getViewportSnapshot();
      expect(vp.viewStartSec).toBeCloseTo(0.25, 6);
      expect(vp.viewEndSec).toBeCloseTo(1.10, 6);
    }

    stack.getLaneRenderer('l1')!.zoomIn(0.5);
    const vp1 = stack.getLaneRenderer('l1')!.getViewportSnapshot();
    for (const id of ids.slice(1)) {
      const vpi = stack.getLaneRenderer(id)!.getViewportSnapshot();
      expect(vpi.viewStartSec).toBeCloseTo(vp1.viewStartSec, 5);
      expect(vpi.viewWindowSec).toBeCloseTo(vp1.viewWindowSec, 5);
    }

    stack.setCursorIndex(75, true);
    for (const id of ids) {
      expect(stack.getLaneRenderer(id)!.getCursorIndex()).toBe(75);
    }

    stack.resetView();
    stack.renderAll();
    const ann = stack.getLaneAnnotations('l3');
    const depAnchor = ann.anchors.find((a) => a.kind === 'departure');
    expect(depAnchor).toBeDefined();
    stack.jumpToAnchor(depAnchor!);
    expect(stack.getCursorIndex()).toBe(95);
    expect(jumped).toHaveLength(1);
    expect(jumped[0]!.sampleIndex).toBe(95);
    expect(jumped[0]!.kind).toBe('departure');

    const perf = stack.getPerfStats();
    expect(perf.mountedCount).toBe(6);
    console.info(
      `[telemetry] MultiLaneOscilloscope 6-lane (incl. 16-trace forces_all): maxLaneP95=${perf.maxLaneCpuP95Ms.toFixed(3)}ms sumLast=${perf.sumLaneCpuLastMs.toFixed(3)}ms`,
    );

    expect(stack.removeLane('l6')).toBe(true);
    expect(mocks[5]!.liveBuffers.size).toBe(0);
    expect(stack.removeLane('l5')).toBe(true);
    expect(stack.removeLane('l4')).toBe(true);
    expect(stack.removeLane('l3')).toBe(true);
    expect(stack.removeLane('l2')).toBe(true);
    expect(stack.laneCount).toBe(MULTI_LANE_MIN_LANES);
    expect(stack.removeLane('l1')).toBe(false);

    stack.dispose();
    for (const m of mocks) {
      expect(m.liveBuffers.size).toBe(0);
      expect(m.liveVaos.size).toBe(0);
      expect(m.livePrograms.size).toBe(0);
    }
  });

  it('P1-8 & P1-10: keeps excitation alignment synced on mounted lanes across preset/series switches and clears stale series on setPresetSeries([])', () => {
    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'l1', channelGroup: 'loads' },
        { id: 'l2', channelGroup: 'gap' },
      ],
    });
    const m1 = createMockWebGL2();
    const m2 = createMockWebGL2();
    stack.mountLaneCanvas('l1', createMockCanvas(m1.gl), { attachInteraction: false });
    stack.mountLaneCanvas('l2', createMockCanvas(m2.gl), { attachInteraction: false });

    const r1 = stack.getLaneRenderer('l1')!;
    const r2 = stack.getLaneRenderer('l2')!;
    expect(r1.isAlignedToExcitation).toBe(false);
    expect(r2.isAlignedToExcitation).toBe(false);

    const p0 = buildV6Series(120, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 25, loadOffset: 0 });
    const p1 = buildV6Series(140, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 45, loadOffset: 200 });
    stack.setPresetSeries([
      { id: 'p0', label: 'Base', series: p0 },
      { id: 'p1', label: 'Stiff', series: p1 },
    ]);
    stack.renderAll();

    expect(r1.isAlignedToExcitation).toBe(true);
    expect(r2.isAlignedToExcitation).toBe(true);
    const sharedVp = stack.getSharedViewport();
    expect(sharedVp.viewStartSec).toBeLessThan(0);
    expect(r1.getViewportSnapshot().alignToExcitationTrigger).toBe(true);
    expect(r1.getViewportSnapshot().viewStartSec).toBeCloseTo(sharedVp.viewStartSec, 6);
    expect(r2.getViewportSnapshot().viewStartSec).toBeCloseTo(sharedVp.viewStartSec, 6);

    stack.setSeries(p0);
    stack.renderAll();
    expect(r1.isAlignedToExcitation).toBe(false);
    expect(r2.isAlignedToExcitation).toBe(false);
    expect(r1.getViewportSnapshot().viewStartSec).toBeCloseTo(0, 6);

    stack.setAlignToExcitationTrigger(false);
    stack.setPresetSeries([
      { id: 'p0', label: 'Base', series: p0 },
      { id: 'p1', label: 'Stiff', series: p1 },
    ]);
    expect(r1.isAlignedToExcitation).toBe(false);
    expect(r2.isAlignedToExcitation).toBe(false);

    m1.drawInstancedCalls = 0;
    m2.drawInstancedCalls = 0;
    stack.setPresetSeries([{ id: 'p0', label: 'Base', series: p0, visible: false }]);
    stack.renderAll();
    expect(m1.drawInstancedCalls).toBe(0);
    expect(m2.drawInstancedCalls).toBe(0);
    expect(r1.getPresetSeries()).toHaveLength(0);
    expect(stack.getLaneAnnotations('l1').anchors).toHaveLength(0);

    stack.dispose();
  });

  it('P1-9 & P2-20: WaveformRenderer falls back to Canvas2D on webglcontextlost with event bands, t=0 line & zero line, and restores WebGL2', () => {
    const mock = createMockWebGL2();
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const fillColors: string[] = [];
    const strokeColors: string[] = [];
    const dashCalls: number[][] = [];
    const ctx2d = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      save: () => {},
      restore: () => {},
      setTransform: () => {},
      fillRect: () => { fillColors.push(String(ctx2d.fillStyle)); },
      beginPath: () => {},
      rect: () => {},
      clip: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arc: () => {},
      fill: () => {},
      stroke: () => { strokeColors.push(String(ctx2d.strokeStyle)); },
      setLineDash: (d: number[]) => { dashCalls.push([...d]); },
    };
    const canvas = {
      width: 640,
      height: 180,
      getContext: (type: string) => (type === 'webgl2' ? mock.gl : type === '2d' ? ctx2d : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 180 }),
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as HTMLCanvasElement;

    const renderer = new WaveformRenderer(canvas, { channelGroup: 'handling' });
    const s = buildV6Series(120, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 20, lockIdx: 40, departureIdx: 80 });
    renderer.setPresetSeries([{ id: 'p0', label: 'Base', series: s }]);
    renderer.resize(640, 180, 1);
    renderer.setCursorIndex(45, true);
    renderer.render();
    expect(renderer.backend).toBe('webgl2');

    mock.drawInstancedCalls = 0;
    let prevented = false;
    for (const fn of listeners.get('webglcontextlost') ?? []) {
      fn({ preventDefault: () => { prevented = true; } });
    }
    expect(prevented).toBe(true);
    expect(renderer.backend).toBe('canvas2d-fallback');
    expect(mock.drawInstancedCalls).toBe(0);
    expect(fillColors.some((c) => c.includes('255, 89, 82'))).toBe(true);
    expect(fillColors.some((c) => c.includes('255, 191, 92'))).toBe(true);
    expect(fillColors.some((c) => c.includes('255, 59, 48'))).toBe(true);
    expect(strokeColors.some((c) => c.includes('69, 217, 199'))).toBe(true);
    expect(strokeColors.some((c) => c.includes('255, 115, 115'))).toBe(true);
    expect(dashCalls.some((d) => d.length === 2 && d[0] === 4 && d[1] === 3)).toBe(true);

    const strokesBefore = strokeColors.length;
    renderer.render();
    expect(strokeColors.length).toBeGreaterThan(strokesBefore);
    expect(mock.drawInstancedCalls).toBe(0);

    for (const fn of listeners.get('webglcontextrestored') ?? []) {
      fn({});
    }
    expect(renderer.backend).toBe('webgl2');
    expect(mock.drawInstancedCalls).toBeGreaterThan(0);

    renderer.dispose();
  });

  it('P1-11, P2-11, P2-12: plots accurate Delta cursor dots by timestamp, avoids mid-frame VBO wipe on capacity growth, and filters Delta Y-range by visibleTraceKeys', () => {
    const ops: Array<{ op: 'bufferData' | 'bufferSubData'; buf: object; data?: Float32Array }> = [];
    let boundBuffer: object | null = null;
    let pointDraws = 0;
    const mock = createMockWebGL2();
    const glRec = mock.gl as unknown as Record<string, unknown>;
    glRec.bindBuffer = (_target: number, buf: object | null) => { boundBuffer = buf; };
    glRec.bufferData = () => { if (boundBuffer) ops.push({ op: 'bufferData', buf: boundBuffer }); };
    glRec.bufferSubData = (_target: number, _off: number, data: Float32Array) => {
      if (boundBuffer) ops.push({ op: 'bufferSubData', buf: boundBuffer, data: new Float32Array(data) });
    };
    glRec.drawArrays = (mode: number) => {
      mock.drawArraysCalls += 1;
      if (mode === 0x0000) pointDraws += 1;
    };

    const renderer = new WaveformRenderer(createMockCanvas(mock.gl), { capacity: 50, channelGroup: 'loads' });
    const makeConstantSeries = (cap: number, count: number, excIdx: number, flFn: (tAligned: number) => number, frVal: number) => {
      const words = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
      for (let i = 0; i < count; i += 1) {
        const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
        words[base + O6.sample_seq] = i + 1;
        words[base + O6.t] = i * 0.01;
        words[base + O6.flags] = encodeTelemetrySampleFlags({ excitationActive: i >= excIdx });
        const tAl = (i - excIdx) * 0.01;
        words[base + O6.loads + 0] = flFn(tAl);
        words[base + O6.loads + 1] = frVal;
        words[base + O6.loads + 2] = 2000;
        words[base + O6.loads + 3] = 2000;
      }
      const s = new OscilloscopeSeries(cap, TELEMETRY_SAMPLE_V6_WORD_COUNT);
      s.loadSeries(words, count, TELEMETRY_SAMPLE_V6_WORD_COUNT);
      return s;
    };

    const smallP0 = makeConstantSeries(50, 40, 10, () => 500, 2000);
    const largeP1 = makeConstantSeries(160, 150, 20, () => 2500, 2000);
    renderer.setPresetSeries([
      { id: 'small', label: 'Small', series: smallP0 },
      { id: 'large', label: 'Large', series: largeP1 },
    ]);
    renderer.resize(640, 200, 1);
    ops.length = 0;
    renderer.render();

    const firstSubIdx = ops.findIndex((o) => o.op === 'bufferSubData');
    const lastDataIdx = ops.map((o) => o.op).lastIndexOf('bufferData');
    expect(firstSubIdx).toBeGreaterThan(-1);
    expect(lastDataIdx).toBeLessThan(firstSubIdx);
    const vpGrowth = renderer.getViewportSnapshot();
    expect(vpGrowth.yMin).toBeLessThan(500);
    expect(vpGrowth.yMax).toBeGreaterThan(2500);

    const presetA = makeConstantSeries(160, 140, 20, () => 2000, 2000);
    const presetB = makeConstantSeries(160, 130, 50, (tAl) => 2000 + 1000 + 200 * tAl, 2020);
    renderer.setPresetSeries([
      { id: 'a', label: 'Preset A', series: presetA },
      { id: 'b', label: 'Preset B', series: presetB },
    ]);
    renderer.setDeltaMode(true, { presetAIndex: 0, presetBIndex: 1 });

    const flKey = OSCILLOSCOPE_CHANNEL_GROUPS.loads.traces[0]!.key;
    const frKey = OSCILLOSCOPE_CHANNEL_GROUPS.loads.traces[1]!.key;
    renderer.setVisibleTraceKeys([flKey]);
    renderer.setCursorIndex(40, true);
    ops.length = 0;
    pointDraws = 0;
    renderer.render();
    expect(pointDraws).toBe(1);
    const vpFl = renderer.getViewportSnapshot();
    const dotUpload = ops.filter((o) => o.op === 'bufferSubData' && o.data && o.data.length === 6).pop();
    expect(dotUpload).toBeDefined();
    const dotY = dotUpload!.data![1]!;
    const expectedNormY = (1040 - vpFl.yMin) / (vpFl.yMax - vpFl.yMin);
    const expectedSy = vpFl.plotRect.y + (1 - expectedNormY) * vpFl.plotRect.height;
    expect(dotY).toBeCloseTo(expectedSy, 2);

    renderer.setCursorIndex(125, true);
    pointDraws = 0;
    renderer.render();
    expect(pointDraws).toBe(0);

    renderer.setVisibleTraceKeys([frKey]);
    renderer.render();
    const vpFr = renderer.getViewportSnapshot();
    expect(vpFr.yMax).toBeLessThan(150);
    expect(vpFr.yMax).toBeGreaterThanOrEqual(20);

    renderer.dispose();
  });

  it('P2-17 & P2-18: resets _hasV6Tail on empty/clear and prevents redundant nested renders during renderAll()', () => {
    const s87 = new OscilloscopeSeries(50, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(s87.hasV6Extension).toBe(false);

    const v6Words = new Float64Array(10 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < 10; i += 1) {
      v6Words[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + O6.t] = i * 0.01;
    }
    s87.appendBatch(v6Words, 10, true, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(s87.hasV6Extension).toBe(true);
    s87.clear();
    expect(s87.hasV6Extension).toBe(false);
    s87.appendBatch(new Float64Array(0), 0, true, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(s87.hasV6Extension).toBe(false);

    const stack = new MultiLaneOscilloscope({
      capacity: 40,
      initialLanes: [
        { id: 'l1', channelGroup: 'loads' },
        { id: 'l2', channelGroup: 'gap' },
        { id: 'l3', channelGroup: 'speed' },
      ],
    });
    for (const id of stack.getLaneIds()) {
      stack.mountLaneCanvas(id, createMockCanvas(createMockWebGL2().gl), { attachInteraction: false });
    }
    const ring = new OscilloscopeSeries(40, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    const fill40 = new Float64Array(40 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < 40; i += 1) {
      fill40[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + O6.t] = i * 0.01;
      fill40[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + O6.loads] = 2000;
    }
    ring.appendBatch(fill40, 40, true, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    stack.setSeries(ring);
    stack.renderAll();

    stack.setCursorIndex(3, true);
    const extra10 = new Float64Array(10 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < 10; i += 1) {
      extra10[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + O6.t] = (40 + i) * 0.01;
      extra10[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + O6.loads] = 2100;
    }
    ring.appendBatch(extra10, 10, false, TELEMETRY_SAMPLE_V6_WORD_COUNT);

    const beforeCounts = stack.getLaneIds().map((id) => stack.getLaneRenderer(id)!.getPerfStats().renderCount);
    stack.renderAll();
    const afterCounts = stack.getLaneIds().map((id) => stack.getLaneRenderer(id)!.getPerfStats().renderCount);

    expect(stack.getCursorIndex()).toBeNull();
    for (let i = 0; i < beforeCounts.length; i += 1) {
      expect(afterCounts[i]! - beforeCounts[i]!).toBe(1);
    }

    stack.dispose();
  });

  it('OSC-01 & OSC-03: passes track.summary.brakeDistM through getFocusedTrackSummary() and keeps driver ΔPedal×10 scaled plot vs exact raw readout', () => {
    const brakingSeries = buildV6Series(60, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 10 });
    const accelSeries = buildV6Series(60, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 10 });
    const noSummarySeries = buildV6Series(60, { stride: TELEMETRY_SAMPLE_V6_WORD_COUNT, excitationStartIdx: 10 });

    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'speed', channelGroup: 'speed' },
        { id: 'driver', channelGroup: 'driver' },
      ],
    });
    stack.setEpisodeTracks(
      [
        {
          id: 'braking-track',
          label: 'Heavy Brake',
          telemetryF64: brakingSeries.toLinearWords(),
          sampleCount: 60,
          activeExcitationDurationS: 0.4,
          totalDurationS: 0.59,
          terminationKind: 'stopped_and_settled',
          settlingTimeS: 0.12,
          summary: { brakeDistM: 54.75 },
        },
        {
          id: 'accel-track',
          label: 'Pure Launch',
          telemetryF64: accelSeries.toLinearWords(),
          sampleCount: 60,
          activeExcitationDurationS: 0.4,
          totalDurationS: 0.59,
          terminationKind: 'settled',
          settlingTimeS: 0.15,
          summary: { brakeDistM: 0 },
        },
        {
          id: 'null-summary-track',
          label: 'No Summary',
          telemetryF64: noSummarySeries.toLinearWords(),
          sampleCount: 60,
          activeExcitationDurationS: 0.4,
          totalDurationS: 0.59,
          terminationKind: 'settled',
          settlingTimeS: 0.18,
          summary: null,
        },
      ],
      { focusTrackId: 'braking-track' },
    );

    const tracks = stack.getEpisodeTracks();
    expect(tracks[0]!.brakeDistM).toBeCloseTo(54.75, 6);
    expect(tracks[1]!.brakeDistM).toBeNull();
    expect(tracks[2]!.brakeDistM).toBeNull();

    const brakingSummary = stack.getFocusedTrackSummary()!;
    expect(brakingSummary.brakingDistM).toBeCloseTo(54.75, 6);

    stack.setFocusTrack('accel-track');
    const accelSummary = stack.getFocusedTrackSummary()!;
    expect(accelSummary.brakingDistM).toBeNull();

    stack.setFocusTrack('null-summary-track');
    expect(stack.getFocusedTrackSummary()!.brakingDistM).toBeNull();

    stack.setFocusTrack('braking-track');
    stack.updateEpisodeTrackProgress('braking-track', {
      solvedSampleCount: 60,
      summary: { brakeDistM: 49.25 },
    });
    expect(stack.getFocusedTrackSummary()!.brakingDistM).toBeCloseTo(49.25, 6);

    stack.updateEpisodeTrackProgress('braking-track', {
      solvedSampleCount: 60,
      summary: { brakeDistM: 0 },
    });
    expect(stack.getFocusedTrackSummary()!.brakingDistM).toBeNull();

    stack.setCursorIndex(25, true);
    const driverSnap = stack.getLaneSnapshots({ includeAnnotations: false }).find((l) => l.id === 'driver')!;
    const pedalTrace = OSCILLOSCOPE_CHANNEL_GROUPS.driver.traces[1]!;
    const pedalReadout = driverSnap.cursorReadout!.traces[1]!;
    const expectedRawPedal = brakingSeries.getFieldAt(25, O6.driver_pedal_correction);
    expect(Math.abs(expectedRawPedal)).toBeGreaterThan(0);
    expect(Math.abs(expectedRawPedal)).toBeLessThanOrEqual(1);
    expect(pedalReadout.label).toBe('ΔPedal×10');
    expect(pedalReadout.unit).toBe('-');
    expect(pedalReadout.valueB).toBeCloseTo(expectedRawPedal, 6);
    expect(brakingSeries.getTracePlotValueAt(pedalTrace, 25)).toBeCloseTo(expectedRawPedal * 10, 6);

    const caliperStats = computeCaliperIntervalStats(brakingSeries, 'driver', 0.1, 0.4)!;
    const caliperPedal = caliperStats.traces.find((t) => t.key === 'driverPedalCorrection')!;
    expect(caliperPedal.label).toBe('ΔPedal×10');
    expect(Math.abs(caliperPedal.max)).toBeLessThanOrEqual(1);
    expect(Math.abs(caliperPedal.min)).toBeLessThanOrEqual(1);

    stack.dispose();
  });
});
