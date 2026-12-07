import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_V5_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  encodeTelemetrySampleFlags,
  type DepartureKind,
  type TelemetryLockWheel,
} from '@fs01/protocol';
import {
  DEFAULT_WORKSTATION_LANE_GROUPS,
  GRAVITY_MPS2,
  MULTI_LANE_MAX_LANES,
  MULTI_LANE_MIN_LANES,
  MultiLaneOscilloscope,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  OSCILLOSCOPE_SAMPLE_DT,
  OscilloscopeSeries,
  WAVEFORM_MAX_PRESETS,
  WAVEFORM_MAX_TRACES,
  WaveformRenderer,
  computeCaliperIntervalStats,
  computeDeltaTraceSamples,
  computeSeriesSummary,
  createEmptySampleView,
  getCornerForcesGroupId,
} from '../src/index';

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
    stride?: 72 | 84;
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
    }
  }

  const series = new OscilloscopeSeries(Math.max(count, 200), stride);
  series.loadSeries(words, count, stride);
  return series;
}

describe('v0.9.0 84-f64 channel catalog & 72-f64 backward compatibility', () => {
  it('covers all 84-f64 v6 columns including 4-corner FL/FR/RL/RR force breakdown', () => {
    expect(WAVEFORM_MAX_TRACES).toBe(16);
    expect(WAVEFORM_MAX_PRESETS).toBe(4);
    expect(DEFAULT_WORKSTATION_LANE_GROUPS).toEqual(['speed', 'gap', 'loads', 'torsion']);

    // Verify independent 4-corner force breakdown fixes FL-only limitation
    const fl = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('FL')];
    const fr = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('FR')];
    const rl = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('RL')];
    const rr = OSCILLOSCOPE_CHANNEL_GROUPS[getCornerForcesGroupId('RR')];
    expect(fl.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 0, O6.damper_f + 0, O6.arb_f + 0, O6.bump_f + 0]);
    expect(fr.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 1, O6.damper_f + 1, O6.arb_f + 1, O6.bump_f + 1]);
    expect(rl.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 2, O6.damper_f + 2, O6.arb_f + 2, O6.bump_f + 2]);
    expect(rr.traces.map((t) => t.wordOffset)).toEqual([O6.spring_f + 3, O6.damper_f + 3, O6.arb_f + 3, O6.bump_f + 3]);

    // 4-corner combined force breakdown exercises full MAX_TRACES = 16
    expect(OSCILLOSCOPE_CHANNEL_GROUPS.forces_all.traces).toHaveLength(16);

    // Collect every wordOffset referenced across all channel groups
    const coveredOffsets = new Set<number>();
    for (const id of OSCILLOSCOPE_CHANNEL_GROUP_IDS) {
      for (const trace of OSCILLOSCOPE_CHANNEL_GROUPS[id].traces) {
        coveredOffsets.add(trace.wordOffset);
      }
    }
    // Verify all v6 tail columns 72..83 are covered
    for (let col = 72; col <= 83; col += 1) {
      expect(coveredOffsets.has(col)).toBe(true);
    }
    // Verify all 4-wheel road inputs, gaps, travel, forces, tire forces, yaw/understeer/steer are covered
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
  });

  it('supports 84-f64 series, auto-upgrade from default stride, and 72-f64 legacy replays seamlessly', () => {
    const s84 = buildV6Series(80, {
      stride: 84,
      excitationStartIdx: 10,
      departureIdx: 45,
      departureKind: 'rear_oversteer_spin',
    });
    expect(s84.sampleStride).toBe(84);
    expect(s84.hasV6Extension).toBe(true);

    const view = createEmptySampleView();
    expect(s84.readSampleAt(45, view)).toBe(true);
    expect(view.hasV6Extension).toBe(true);
    expect(view.departureKind).toBe('rear_oversteer_spin');
    expect(view.torsionTorqueNm[0]).toBeGreaterThan(200);
    expect(view.gripScale[1]).toBeCloseTo(0.65, 6);
    expect(view.aeroBalanceDynPct).toBeGreaterThan(40);

    // Loading 84-word buffer into a default OscilloscopeSeries (even when default stride is 72) auto-upgrades cleanly
    const autoUpgraded = new OscilloscopeSeries(100);
    const linear84 = s84.toLinearWords();
    autoUpgraded.loadSeries(linear84, 80);
    expect(autoUpgraded.sampleStride).toBe(84);
    expect(autoUpgraded.hasV6Extension).toBe(true);
    expect(autoUpgraded.getFieldAt(45, O6.sideslip_deg)).toBeCloseTo(view.sideslipDeg, 6);

    // Loading legacy 72-word replay into an 84-stride series preserves 0..71 and marks 72..83 as NaN (no bogus zeros)
    const s72 = buildV6Series(60, { stride: TELEMETRY_SAMPLE_V5_WORD_COUNT, excitationStartIdx: 5 });
    expect(s72.sampleStride).toBe(72);
    expect(s72.hasV6Extension).toBe(false);
    expect(Number.isNaN(s72.getFieldAt(10, O6.torsion_torque_nm))).toBe(true);

    const v84WithLegacy = new OscilloscopeSeries(100, 84);
    v84WithLegacy.loadSeries(s72.toLinearWords(), 60, 72);
    expect(v84WithLegacy.count).toBe(60);
    expect(v84WithLegacy.hasV6Extension).toBe(false);
    expect(v84WithLegacy.getFieldAt(10, O6.loads + 0)).toBeCloseTo(s72.getFieldAt(10, O6.loads + 0), 6);
    expect(Number.isNaN(v84WithLegacy.getFieldAt(10, O6.torsion_torque_nm))).toBe(true);

    const legacyView = createEmptySampleView();
    expect(v84WithLegacy.readSampleAt(10, legacyView)).toBe(true);
    expect(legacyView.hasV6Extension).toBe(false);
    expect(legacyView.gripScale).toEqual([1, 1, 1, 1]);

    // Summary works identically on both 72 and 84 stride
    const sum84 = computeSeriesSummary(s84)!;
    const sum72 = computeSeriesSummary(s72)!;
    expect(sum84.firstDeparture?.kind).toBe('rear_oversteer_spin');
    expect(sum72.sampleCount).toBe(60);
  });
});

describe('MAX_TRACES=16, 4-preset overlay alignment, Delta y(t), and dual-cursor caliper', () => {
  it('renders 16 simultaneous traces (forces_all) and 4-preset overlays with distinct line styles and 0 GPU leaks', () => {
    const mock = createMockWebGL2();
    const canvas = createMockCanvas(mock.gl);
    const renderer = new WaveformRenderer(canvas, { channelGroup: 'forces_all' });
    expect(renderer.maxTraces).toBe(16);

    const s84 = buildV6Series(120, { stride: 84, excitationStartIdx: 10 });
    renderer.setSeries(s84);
    renderer.resize(800, 220, 1);
    mock.drawInstancedCalls = 0;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(16); // all 16 traces rendered in one lane!

    // Switch to loads (4 traces) with 4 tuning presets -> 4 x 4 = 16 traces with solid, long-dash, dash-dot, short-dash
    const presets = [
      { id: 'p0', label: 'Base', series: buildV6Series(120, { stride: 84, excitationStartIdx: 10, loadOffset: 0 }) },
      { id: 'p1', label: 'Stiff F', series: buildV6Series(120, { stride: 84, excitationStartIdx: 30, loadOffset: 150 }) },
      { id: 'p2', label: 'High DF', series: buildV6Series(120, { stride: 84, excitationStartIdx: 5, loadOffset: 300 }) },
      { id: 'p3', label: 'Wet', series: buildV6Series(120, { stride: 84, excitationStartIdx: 20, loadOffset: -120 }) },
    ];
    renderer.setChannelGroup('loads');
    renderer.setPresetSeries(presets);
    expect(renderer.isAlignedToExcitation).toBe(true);

    mock.drawInstancedCalls = 0;
    mock.dashUniforms.length = 0;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(16); // 4 presets x 4 corners

    // Check that all 4 preset dash patterns were sent (solid=0, long-dash=[10,5,1], dash-dot=[10,4,2], short-dash=[5,3.5,1])
    expect(mock.dashUniforms.some((u) => u[2] === 0)).toBe(true);
    expect(mock.dashUniforms.some((u) => u[0] === 10 && u[2] === 1)).toBe(true);
    expect(mock.dashUniforms.some((u) => u[2] === 2)).toBe(true);
    expect(mock.dashUniforms.some((u) => u[0] === 5 && u[2] === 1)).toBe(true);

    // Enable Delta y(t) = Preset B - Preset A mode
    renderer.setDeltaMode(true, { presetAIndex: 0, presetBIndex: 1 });
    expect(renderer.isDeltaMode).toBe(true);
    mock.drawInstancedCalls = 0;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(4); // 4 delta traces (FL/FR/RL/RR)
    const vpDelta = renderer.getViewportSnapshot();
    expect(vpDelta.deltaMode).toBe(true);
    expect(vpDelta.yMin).toBeLessThanOrEqual(0);
    expect(vpDelta.yMax).toBeGreaterThanOrEqual(150);

    // Dual-cursor caliper [t1, t2] rendering & stats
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
    // Preset A triggers at index 20 (t = 0.20 s); Preset B triggers at index 50 (t = 0.50 s) with exact +250 N load shift
    const presetA = buildV6Series(140, { stride: 84, excitationStartIdx: 20, loadOffset: 0 });
    const presetB = buildV6Series(170, { stride: 84, excitationStartIdx: 50, loadOffset: 250 });

    expect(presetA.getExcitationStartTime()).toBeCloseTo(0.2, 6);
    expect(presetB.getExcitationStartTime()).toBeCloseTo(0.5, 6);
    expect(presetA.getAlignedTimeAt(20)).toBeCloseTo(0, 6);
    expect(presetB.getAlignedTimeAt(50)).toBeCloseTo(0, 6);

    const flTrace = OSCILLOSCOPE_CHANNEL_GROUPS.loads.traces[0]!;
    const deltaRes = computeDeltaTraceSamples(presetA, presetB, flTrace, { aligned: true, units: 'N' });
    // Inside aligned overlap [-0.20 .. 1.19], wave(t_aligned) cancels out -> exact constant +250 N!
    expect(deltaRes.validCount).toBeGreaterThan(100);
    expect(deltaRes.min).toBeCloseTo(250, 3);
    expect(deltaRes.max).toBeCloseTo(250, 3);
    expect(deltaRes.mean).toBeCloseTo(250, 3);

    // Analytical caliper interval test: alternating +200 / -200 N around 2000 N inside [0.10, 0.29]
    const n = 40;
    const words = new Float64Array(n * 84);
    for (let i = 0; i < n; i += 1) {
      const base = i * 84;
      words[base + O6.t] = i * 0.01;
      const delta = i % 2 === 0 ? 200 : -200;
      for (let c = 0; c < 4; c += 1) {
        words[base + O6.loads + c] = 2000 + delta;
        words[base + O6.rem_gap_mm + c] = 15;
      }
      words[base + O6.rh_f_mm] = 25;
      words[base + O6.rh_r_mm] = 35;
    }
    const analytical = new OscilloscopeSeries(40, 84);
    analytical.loadSeries(words, n, 84);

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
    // 7th lane rejected cleanly
    expect(stack.addLane('aero')).toBeNull();

    const mocks = stack.getLaneIds().map(() => createMockWebGL2());
    const ids = stack.getLaneIds();
    for (let i = 0; i < ids.length; i += 1) {
      stack.mountLaneCanvas(ids[i]!, createMockCanvas(mocks[i]!.gl), { attachInteraction: false });
    }

    const s84 = buildV6Series(200, {
      stride: 84,
      excitationStartIdx: 15,
      lockIdx: 60,
      lockWheel: 'FR',
      departureIdx: 95,
      departureKind: 'front_understeer_plough',
    });
    stack.setSeries(s84);
    stack.resizeAll(800, 960, 1);
    stack.renderAll();

    // Zoom & pan synchronize exact [tStart, tEnd] across all 6 mounted lanes
    stack.setTimeWindow(0.25, 0.85, false);
    stack.renderAll();
    for (const id of ids) {
      const vp = stack.getLaneRenderer(id)!.getViewportSnapshot();
      expect(vp.viewStartSec).toBeCloseTo(0.25, 6);
      expect(vp.viewEndSec).toBeCloseTo(1.10, 6);
    }

    // Triggering zoom directly on lane 1 broadcasts to lanes 2..6
    stack.getLaneRenderer('l1')!.zoomIn(0.5);
    const vp1 = stack.getLaneRenderer('l1')!.getViewportSnapshot();
    for (const id of ids.slice(1)) {
      const vpi = stack.getLaneRenderer(id)!.getViewportSnapshot();
      expect(vpi.viewStartSec).toBeCloseTo(vp1.viewStartSec, 5);
      expect(vpi.viewWindowSec).toBeCloseTo(vp1.viewWindowSec, 5);
    }

    // Single continuous cursor sync across all 6 lanes
    stack.setCursorIndex(75, true);
    for (const id of ids) {
      expect(stack.getLaneRenderer(id)!.getCursorIndex()).toBe(75);
    }

    // Jump to departure anchor -> snaps cursor across all lanes and triggers onJumpToFrame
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

    // Log 6-lane full-load perf as non-blocking telemetry
    const perf = stack.getPerfStats();
    expect(perf.mountedCount).toBe(6);
    console.info(
      `[telemetry] MultiLaneOscilloscope 6-lane (incl. 16-trace forces_all): maxLaneP95=${perf.maxLaneCpuP95Ms.toFixed(3)}ms sumLast=${perf.sumLaneCpuLastMs.toFixed(3)}ms`,
    );

    // Dynamic remove down to 1 lane, cannot remove last lane
    expect(stack.removeLane('l6')).toBe(true);
    expect(mocks[5]!.liveBuffers.size).toBe(0); // removed lane cleaned up immediately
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

    // Mount in default mode, then switch to preset mode -> mounted lanes MUST auto-align to t = 0
    const p0 = buildV6Series(120, { stride: 84, excitationStartIdx: 25, loadOffset: 0 });
    const p1 = buildV6Series(140, { stride: 84, excitationStartIdx: 45, loadOffset: 200 });
    stack.setPresetSeries([
      { id: 'p0', label: 'Base', series: p0 },
      { id: 'p1', label: 'Stiff', series: p1 },
    ]);
    stack.renderAll();

    expect(r1.isAlignedToExcitation).toBe(true);
    expect(r2.isAlignedToExcitation).toBe(true);
    const sharedVp = stack.getSharedViewport();
    expect(sharedVp.viewStartSec).toBeLessThan(0); // negative pre-roll (-0.45s)
    expect(r1.getViewportSnapshot().alignToExcitationTrigger).toBe(true);
    expect(r1.getViewportSnapshot().viewStartSec).toBeCloseTo(sharedVp.viewStartSec, 6);
    expect(r2.getViewportSnapshot().viewStartSec).toBeCloseTo(sharedVp.viewStartSec, 6);

    // Switch back to single-series mode -> mounted lanes MUST flip back to unaligned tRel
    stack.setSeries(p0);
    stack.renderAll();
    expect(r1.isAlignedToExcitation).toBe(false);
    expect(r2.isAlignedToExcitation).toBe(false);
    expect(r1.getViewportSnapshot().viewStartSec).toBeCloseTo(0, 6);

    // Explicit preference is still respected across mode switches
    stack.setAlignToExcitationTrigger(false);
    stack.setPresetSeries([
      { id: 'p0', label: 'Base', series: p0 },
      { id: 'p1', label: 'Stiff', series: p1 },
    ]);
    expect(r1.isAlignedToExcitation).toBe(false);
    expect(r2.isAlignedToExcitation).toBe(false);

    // P1-10: Hiding/clearing all presets clears stale seriesB/seriesA so hidden presets are not redrawn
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

    const renderer = new WaveformRenderer(canvas, { channelGroup: 'handling' }); // handling has zeroLine = 0
    const s = buildV6Series(120, { stride: 84, excitationStartIdx: 20, lockIdx: 40, departureIdx: 80 });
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
    // Event bands drawn (bottoming/lockup/departure rgba fills)
    expect(fillColors.some((c) => c.includes('255, 89, 82'))).toBe(true); // bottoming band
    expect(fillColors.some((c) => c.includes('255, 191, 92'))).toBe(true); // lockup band
    expect(fillColors.some((c) => c.includes('255, 59, 48'))).toBe(true); // departure band
    // t = 0 excitation vertical line drawn
    expect(strokeColors.some((c) => c.includes('69, 217, 199'))).toBe(true);
    // Dashed zero reference line drawn
    expect(strokeColors.some((c) => c.includes('255, 115, 115'))).toBe(true);
    expect(dashCalls.some((d) => d.length === 2 && d[0] === 4 && d[1] === 3)).toBe(true);

    // Subsequent render() while lost still paints Canvas2D without touching lost WebGL2
    const strokesBefore = strokeColors.length;
    renderer.render();
    expect(strokeColors.length).toBeGreaterThan(strokesBefore);
    expect(mock.drawInstancedCalls).toBe(0);

    // Restore WebGL2 -> resumes WebGL2 rendering
    for (const fn of listeners.get('webglcontextrestored') ?? []) {
      fn({});
    }
    expect(renderer.backend).toBe('webgl2');
    expect(mock.drawInstancedCalls).toBeGreaterThan(0);

    renderer.dispose();
  });

  it('P1-11, P2-11, P2-12: plots accurate Delta cursor dots by timestamp, avoids mid-frame VBO wipe on capacity growth, and filters Delta Y-range by visibleTraceKeys', () => {
    // Custom mock capturing bufferData/bufferSubData sequence and dot uploads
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
      if (mode === 0x0000) pointDraws += 1; // gl.POINTS
    };

    // P2-11: Preset 0 has capacity 50 (loads ~500 N), Preset 1 has capacity 160 (loads ~2500 N)
    const renderer = new WaveformRenderer(createMockCanvas(mock.gl), { capacity: 50, channelGroup: 'loads' });
    const makeConstantSeries = (cap: number, count: number, excIdx: number, flFn: (tAligned: number) => number, frVal: number) => {
      const words = new Float64Array(count * 84);
      for (let i = 0; i < count; i += 1) {
        const base = i * 84;
        words[base + O6.sample_seq] = i + 1;
        words[base + O6.t] = i * 0.01;
        words[base + O6.flags] = encodeTelemetrySampleFlags({ excitationActive: i >= excIdx });
        const tAl = (i - excIdx) * 0.01;
        words[base + O6.loads + 0] = flFn(tAl);
        words[base + O6.loads + 1] = frVal;
        words[base + O6.loads + 2] = 2000;
        words[base + O6.loads + 3] = 2000;
      }
      const s = new OscilloscopeSeries(cap, 84);
      s.loadSeries(words, count, 84);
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

    // Every bufferData resize must occur BEFORE the first bufferSubData upload (no mid-frame wipe!)
    const firstSubIdx = ops.findIndex((o) => o.op === 'bufferSubData');
    const lastDataIdx = ops.map((o) => o.op).lastIndexOf('bufferData');
    expect(firstSubIdx).toBeGreaterThan(-1);
    expect(lastDataIdx).toBeLessThan(firstSubIdx);
    // And Preset 0's 500 N bound must NOT have been wiped from computeYRange
    const vpGrowth = renderer.getViewportSnapshot();
    expect(vpGrowth.yMin).toBeLessThan(500);
    expect(vpGrowth.yMax).toBeGreaterThan(2500);

    // P1-11 & P2-12: Delta mode with mismatched pre-rolls (Preset A excIdx=20, Preset B excIdx=50)
    // FL delta(t) = 1000 + 200*t (large!), FR delta(t) = +20 (small!)
    // Preset A tAligned in [-0.20, +1.19] (count 140); Preset B tAligned in [-0.50, +0.79] (count 130)
    const presetA = makeConstantSeries(160, 140, 20, () => 2000, 2000);
    const presetB = makeConstantSeries(160, 130, 50, (tAl) => 2000 + 1000 + 200 * tAl, 2020);
    renderer.setPresetSeries([
      { id: 'a', label: 'Preset A', series: presetA },
      { id: 'b', label: 'Preset B', series: presetB },
    ]);
    renderer.setDeltaMode(true, { presetAIndex: 0, presetBIndex: 1 });

    // Cursor at Preset A index 40 -> tAligned = +0.20s -> FL delta = 1000 + 200*0.20 = 1040 N
    // (Buggy index-40 lookup into Preset B would read tAligned = -0.10s -> 980 N!)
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

    // Cursor at Preset A index 125 -> tAligned = +1.05s (OUTSIDE Preset B's max +0.79s overlap!)
    // Must skip dot cleanly (0 POINTS draws) rather than falling back to raw ~2000 N!
    renderer.setCursorIndex(125, true);
    pointDraws = 0;
    renderer.render();
    expect(pointDraws).toBe(0);

    // P2-12: Filtering visibleTraceKeys to [frKey] autoscales Delta Y-axis to ~20 N, ignoring hidden 1000+ N FL trace
    renderer.setVisibleTraceKeys([frKey]);
    renderer.render();
    const vpFr = renderer.getViewportSnapshot();
    expect(vpFr.yMax).toBeLessThan(150);
    expect(vpFr.yMax).toBeGreaterThanOrEqual(20);

    renderer.dispose();
  });

  it('P2-17 & P2-18: resets _hasV6Tail on empty/clear/v5 append and prevents redundant nested renders during renderAll()', () => {
    // P2-17: _hasV6Tail lifecycle
    const s84 = new OscilloscopeSeries(50, 84);
    expect(s84.hasV6Extension).toBe(false);

    const v5Words = new Float64Array(10 * TELEMETRY_SAMPLE_V5_WORD_COUNT);
    for (let i = 0; i < 10; i += 1) {
      v5Words[i * TELEMETRY_SAMPLE_V5_WORD_COUNT + O6.t] = i * 0.01;
    }
    // Non-reset v5 append into empty 84-stride ring must keep hasV6Extension = false
    s84.appendBatch(v5Words, 10, false, TELEMETRY_SAMPLE_V5_WORD_COUNT);
    expect(s84.count).toBe(10);
    expect(s84.hasV6Extension).toBe(false);

    // Loading v6 words sets hasV6Extension = true; clear() resets it to false
    const v6Words = new Float64Array(10 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    for (let i = 0; i < 10; i += 1) {
      v6Words[i * TELEMETRY_SAMPLE_V6_WORD_COUNT + O6.t] = i * 0.01;
    }
    s84.appendBatch(v6Words, 10, true, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    expect(s84.hasV6Extension).toBe(true);
    s84.clear();
    expect(s84.hasV6Extension).toBe(false);

    // Non-reset v5 append after clear() must also keep hasV6Extension = false
    s84.appendBatch(v5Words, 10, false, TELEMETRY_SAMPLE_V5_WORD_COUNT);
    expect(s84.hasV6Extension).toBe(false);

    // P2-18: MultiLaneOscilloscope.renderAll() re-entrancy guard prevents double-rendering sibling lanes on cursor eviction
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
    const ring = new OscilloscopeSeries(40, 84);
    const fill40 = new Float64Array(40 * 84);
    for (let i = 0; i < 40; i += 1) {
      fill40[i * 84 + O6.t] = i * 0.01;
      fill40[i * 84 + O6.loads] = 2000;
    }
    ring.appendBatch(fill40, 40, true, 84);
    stack.setSeries(ring);
    stack.renderAll();

    // Pin cursor at sample 3, then append 10 samples -> sample 3 evicted on next renderAll()
    stack.setCursorIndex(3, true);
    const extra10 = new Float64Array(10 * 84);
    for (let i = 0; i < 10; i += 1) {
      extra10[i * 84 + O6.t] = (40 + i) * 0.01;
      extra10[i * 84 + O6.loads] = 2100;
    }
    ring.appendBatch(extra10, 10, false, 84);

    const beforeCounts = stack.getLaneIds().map((id) => stack.getLaneRenderer(id)!.getPerfStats().renderCount);
    stack.renderAll();
    const afterCounts = stack.getLaneIds().map((id) => stack.getLaneRenderer(id)!.getPerfStats().renderCount);

    expect(stack.getCursorIndex()).toBeNull();
    // Every lane must render EXACTLY once during renderAll() (no redundant nested re-render of lanes 2 & 3)
    for (let i = 0; i < beforeCounts.length; i += 1) {
      expect(afterCounts[i]! - beforeCounts[i]!).toBe(1);
    }

    stack.dispose();
  });
});
