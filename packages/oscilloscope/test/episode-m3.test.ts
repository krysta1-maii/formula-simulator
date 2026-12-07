import { describe, expect, it } from 'vitest';
import {
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  createTrackGeometrySnapshot,
  decodeEpisodeBundle,
  encodeEpisodeBundle,
  encodeTelemetrySampleFlags,
  type TrackGeometrySnapshot,
} from '@fs01/protocol';
import {
  FrictionCirclesRenderer,
  GgDiagramRenderer,
  MultiLaneOscilloscope,
  OSCILLOSCOPE_SAMPLE_DT,
  OscilloscopeSeries,
  WAVEFORM_MIN_WINDOW_SEC,
  clampKeypointAnchors,
  detectKeypointsAndBands,
  normalizeKeypointAnchor,
  type KeypointAnchor,
  type MultiTrackCursorReadout,
} from '../src/index';

const O6 = TELEMETRY_SAMPLE_V6_OFFSETS;
const STRIDE = TELEMETRY_SAMPLE_V6_WORD_COUNT;

interface MockWebGL2Tracker {
  readonly gl: WebGL2RenderingContext;
  readonly liveBuffers: Set<object>;
  readonly liveVaos: Set<object>;
  readonly livePrograms: Set<object>;
  readonly liveShaders: Set<object>;
  drawArraysCalls: number;
  drawInstancedCalls: number;
  bufferSubDataCalls: number;
  lineWidths: number[];
  dashUniforms: Array<[number, number, number]>;
}

function createMockWebGL2(): MockWebGL2Tracker {
  const liveBuffers = new Set<object>();
  const liveVaos = new Set<object>();
  const livePrograms = new Set<object>();
  const liveShaders = new Set<object>();
  const uniformNames = new WeakMap<object, string>();
  let nextId = 1;

  const tracker: MockWebGL2Tracker = {
    gl: null as unknown as WebGL2RenderingContext,
    liveBuffers,
    liveVaos,
    livePrograms,
    liveShaders,
    drawArraysCalls: 0,
    drawInstancedCalls: 0,
    bufferSubDataCalls: 0,
    lineWidths: [],
    dashUniforms: [],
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
    uniform1f: (loc: object | null, v: number) => {
      if (loc && uniformNames.get(loc) === 'uLineWidthPx') {
        tracker.lineWidths.push(v);
      }
    },
    uniform2f: () => {},
    uniform3f: (loc: object | null, x: number, y: number, z: number) => {
      if (loc && uniformNames.get(loc) === 'uDashParams') {
        tracker.dashUniforms.push([x, y, z]);
      }
    },
    uniform4f: () => {},

    createBuffer: () => { const b = { id: nextId++ }; liveBuffers.add(b); return b; },
    deleteBuffer: (b: object | null) => { if (b) liveBuffers.delete(b); },
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => { tracker.bufferSubDataCalls += 1; },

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
    drawArraysInstanced: (_mode: number, _first: number, _count: number, instanceCount: number) => {
      if (instanceCount <= 0) {
        throw new Error(`Invalid drawArraysInstanced instanceCount=${instanceCount}`);
      }
      tracker.drawInstancedCalls += 1;
    },
    getExtension: () => null,
    getParameter: () => false,
    isContextLost: () => false,
  };

  (tracker as { gl: WebGL2RenderingContext }).gl = gl as unknown as WebGL2RenderingContext;
  return tracker;
}

function createMockCanvas2D(): { canvas: HTMLCanvasElement; fillRectCalls: number; strokeCalls: number; arcCalls: number } {
  const tracker = {
    canvas: null as unknown as HTMLCanvasElement,
    fillRectCalls: 0,
    strokeCalls: 0,
    arcCalls: 0,
  };
  const ctx2d = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save: () => {},
    restore: () => {},
    setTransform: () => {},
    setLineDash: () => {},
    fillRect: () => { tracker.fillRectCalls += 1; },
    beginPath: () => {},
    closePath: () => {},
    rect: () => {},
    clip: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arc: () => { tracker.arcCalls += 1; },
    stroke: () => { tracker.strokeCalls += 1; },
    fill: () => {},
    fillText: () => {},
  };
  tracker.canvas = {
    width: 640,
    height: 180,
    getContext: (type: string) => (type === '2d' ? ctx2d : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 180 }),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
  return tracker;
}

function createMockWebGLCanvas(gl: WebGL2RenderingContext): HTMLCanvasElement {
  return {
    width: 640,
    height: 180,
    getContext: (type: string) => (type === 'webgl2' ? gl : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 180 }),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
}

function writeEpisodeSample(
  words: Float64Array,
  idx: number,
  options: {
    t?: number;
    loadBias?: number;
    speedBase?: number;
    axBias?: number;
    ayBias?: number;
    fxBias?: number;
    fyBias?: number;
    rhBase?: number;
    bottomed?: boolean;
    excitationActive?: boolean;
  } = {},
): void {
  const base = idx * STRIDE;
  const t = options.t ?? idx * OSCILLOSCOPE_SAMPLE_DT;
  const wave = Math.sin(t * 4.5);
  const loadBias = options.loadBias ?? 0;
  const speedBase = options.speedBase ?? 180;
  const axBias = options.axBias ?? 0;
  const ayBias = options.ayBias ?? 0;
  const fxBias = options.fxBias ?? 0;
  const fyBias = options.fyBias ?? 0;
  const rhBase = options.rhBase ?? 28;

  words[base + O6.sample_seq] = idx + 1;
  words[base + O6.t] = t;
  words[base + O6.step_count] = idx * 10;
  words[base + O6.segment] = 0;
  words[base + O6.flags] = encodeTelemetrySampleFlags({
    excitationActive: options.excitationActive ?? true,
    bottomed: options.bottomed ?? false,
  });
  words[base + O6.heave_mm] = wave * 4;
  words[base + O6.pitch_deg] = wave * 0.8;
  words[base + O6.roll_deg] = wave * 1.2;
  words[base + O6.rh_f_mm] = rhBase - Math.abs(wave) * 4;
  words[base + O6.rh_r_mm] = rhBase + 14 - Math.abs(wave) * 3;
  words[base + O6.pos_x_m] = t * (speedBase / 3.6);
  words[base + O6.pos_z_m] = wave * 0.5;

  const baseLoads = [2100, 2050, 2350, 2300];
  for (let c = 0; c < 4; c += 1) {
    words[base + O6.loads + c] = baseLoads[c]! + loadBias + wave * (120 + c * 15);
    words[base + O6.road_mm + c] = wave * 6;
    words[base + O6.travel_mm + c] = wave * 5;
    words[base + O6.rem_gap_mm + c] = options.bottomed ? 0 : 18 - Math.abs(wave) * 5;
    words[base + O6.spring_f + c] = 1900 + loadBias + wave * 100;
    words[base + O6.damper_f + c] = wave * 90;
    words[base + O6.arb_f + c] = (c % 2 === 0 ? 1 : -1) * wave * 80;
    words[base + O6.bump_f + c] = options.bottomed ? 600 : 0;
    words[base + O6.wheel_kph + c] = Math.max(0, speedBase - t * 12);
    const fx = -800 + fxBias + wave * 250 + c * 25;
    const fy = 600 + fyBias + wave * 350 + c * 30;
    const fmax = 3600 + loadBias * 0.5;
    words[base + O6.tire_fx + c] = fx;
    words[base + O6.tire_fy + c] = fy;
    words[base + O6.tire_fmax + c] = fmax;
    words[base + O6.tire_usage + c] = Math.min(1.2, Math.hypot(fx, fy) / fmax);
    words[base + O6.torsion_torque_nm + c] = 140 + loadBias * 0.05 + wave * 20;
    words[base + O6.grip_scale + c] = 1.0;
  }

  words[base + O6.speed_kph] = Math.max(0, speedBase - t * 12);
  words[base + O6.accel_long_g] = -0.8 + axBias + 0.4 * Math.cos(t * 3.0);
  words[base + O6.accel_lat_g] = 1.1 + ayBias + 0.7 * wave;
  words[base + O6.yaw_rate_deg] = 15 * wave;
  words[base + O6.understeer_deg] = 1.1 * wave;
  words[base + O6.steer_deg] = 5.0 * wave;
  words[base + O6.downforce_n] = 3500 + loadBias;
  words[base + O6.drag_n] = 1100;
  words[base + O6.arb_torque_nm + 0] = 210 * wave;
  words[base + O6.arb_torque_nm + 1] = 180 * wave;
  words[base + O6.sideslip_deg] = 1.8 * wave;
  words[base + O6.aero_balance_dyn_pct] = 44.5 + wave * 1.5;
}

function buildFlatWords(
  count: number,
  options: {
    loadBias?: number;
    speedBase?: number;
    axBias?: number;
    ayBias?: number;
    fxBias?: number;
    fyBias?: number;
    rhBase?: number;
    bottomIdx?: number;
  } = {},
): Float64Array {
  const words = new Float64Array(count * STRIDE);
  for (let i = 0; i < count; i += 1) {
    writeEpisodeSample(words, i, {
      ...options,
      bottomed: options.bottomIdx !== undefined && i === options.bottomIdx,
    });
  }
  return words;
}

function makeTestGeometrySnapshot(): TrackGeometrySnapshot {
  return createTrackGeometrySnapshot({
    spec: {
      chassisPreset: 'modern',
      wheelbase: 3.4,
      trackFront: 1.6,
      trackRear: 1.51,
      wheelRadius: 0.355,
      tireWidthF: 0.28,
      tireWidthR: 0.375,
      dryMass: 798,
      inertiaScale: 1,
      maxDriveTorque: 4200,
      maxBrakeTorque: 14000,
      aeroRefClA: 3.6,
      aeroRefCdA: 1.1,
    },
    setup: {
      fuelMass: 0,
      frontWeightPct: 45.5,
      cgHeight: 0.3,
      cgLateral: 0,
      wheelRateF: 140,
      wheelRateR: 160,
      dampingF: 0.35,
      dampingR: 0.38,
      arbFront: 60,
      arbRear: 60,
      rideHeightF: 30,
      rideHeightR: 45,
      bumpStopGapF: 50,
      bumpStopGapR: 55,
      tireCompound: 'C3',
      brakeBias: 56,
      aeroLevel: 65,
      aeroBalance: 44,
    },
    condition: {
      venue: 'rig',
      regime: 'static',
      slope: 0,
      bank: 0,
      surfaceGrip: 1.4,
      speedKph: 180,
      targetLatG: 0,
      turnRadiusM: 0,
      speedHold: false,
    },
  });
}

describe('M3-1: OscilloscopeSeries.fromFlatWords zero-copy & O(1) lookup + progressive updates', () => {
  it('wraps flat 84-f64 words zero-copy, supports sampleCount=1 steady trim and 6001-sample O(1) access', () => {
    // 1. SteadyTrim (sampleCount = 1)
    const trimWords = buildFlatWords(1, { loadBias: 250, speedBase: 140, axBias: 0.2, ayBias: 0.3 });
    const trimSeries = OscilloscopeSeries.fromFlatWords(trimWords, 1, {
      totalSampleCount: 1,
      totalDurationS: 0,
      activeDurationS: 0,
    });

    expect(trimSeries.words).toBe(trimWords); // strict zero-copy
    expect(trimSeries.isFlatBacked).toBe(true);
    expect(trimSeries.count).toBe(1);
    expect(trimSeries.solvedSampleCount).toBe(1);
    expect(trimSeries.totalSampleCount).toBe(1);
    expect(trimSeries.isProgressive).toBe(false);
    expect(trimSeries.hasV6Extension).toBe(true);
    expect(trimSeries.durationSec).toBe(0);
    expect(trimSeries.expectedDurationSec).toBe(0);
    expect(trimSeries.findNearestIndexByTime(0)).toBe(0);
    expect(trimSeries.findNearestIndexByTime(4.2)).toBe(0);
    expect(trimSeries.findNearestIndexByTime(-1.0)).toBe(0);
    expect(trimSeries.findNearestIndexByTime(Number.NaN)).toBe(-1);

    const trimView = trimSeries.getSampleAtTime(0);
    expect(trimView).not.toBeNull();
    expect(trimView!.index).toBe(0);
    expect(trimView!.loads[0]).toBeCloseTo(2350, 6);
    expect(trimView!.speedKph).toBeCloseTo(140, 6);

    // 2. Full 60.00s dynamic episode (6,001 inclusive samples)
    const words6001 = buildFlatWords(6001, { loadBias: 100 });
    const fullSeries = OscilloscopeSeries.fromFlatWords(words6001, 6001);
    expect(fullSeries.words).toBe(words6001);
    expect(fullSeries.capacity).toBe(6001);
    expect(fullSeries.count).toBe(6001);
    expect(fullSeries.durationSec).toBeCloseTo(60.0, 6);

    // O(1) lookup by index and tSec (exact midpoint, near-sample rounding, endpoints)
    expect(fullSeries.findNearestIndexByTime(0)).toBe(0);
    expect(fullSeries.findNearestIndexByTime(30.004)).toBe(3000);
    expect(fullSeries.findNearestIndexByTime(30.006)).toBe(3001);
    expect(fullSeries.findNearestIndexByTime(60.0)).toBe(6000);
    expect(fullSeries.findNearestIndexByTime(999)).toBe(6000);
    expect(fullSeries.getFieldAt(3000, O6.t)).toBeCloseTo(30.0, 9);

    // Non-uniform timestamp fallback still produces exact nearest index
    const irregular = new Float64Array(5 * STRIDE);
    const customTimes = [0, 0.05, 0.2, 0.9, 2.5];
    for (let i = 0; i < customTimes.length; i += 1) {
      writeEpisodeSample(irregular, i, { t: customTimes[i]! });
    }
    const irrSeries = OscilloscopeSeries.fromFlatWords(irregular, 5);
    expect(irrSeries.findNearestIndexByTime(0.18)).toBe(2);
    expect(irrSeries.findNearestIndexByTime(0.85)).toBe(3);
    expect(irrSeries.findNearestIndexByTime(2.0)).toBe(4);

    // Copy-on-write safety: mutating via appendBatch must NOT mutate caller's flat Float64Array
    const originalFirstLoad = trimWords[O6.loads]!;
    const extra = buildFlatWords(1, { loadBias: 999 });
    trimSeries.appendBatch(extra, 1, true, STRIDE);
    expect(trimWords[O6.loads]).toBe(originalFirstLoad);
    expect(trimSeries.isFlatBacked).toBe(false);
  });

  it('supports zero-copy progressive setSolvedSampleCount & updateFlatWords without reallocating series', () => {
    const total = 200;
    const backing = new Float64Array(total * STRIDE);
    const series = OscilloscopeSeries.fromFlatWords(backing, 0, {
      totalSampleCount: total,
      totalDurationS: 1.99,
      activeDurationS: 1.2,
    });

    expect(series.words).toBe(backing);
    expect(series.count).toBe(0);
    expect(series.totalSampleCount).toBe(200);
    expect(series.isProgressive).toBe(true);
    expect(series.expectedDurationSec).toBeCloseTo(1.99, 6);
    const initialEpoch = series.epochGeneration;

    // Stream 0 -> 50 -> 100 -> 200 in-place
    for (const nextSolved of [50, 100, 200]) {
      for (let i = series.count; i < nextSolved; i += 1) {
        writeEpisodeSample(backing, i, { loadBias: 150 });
      }
      const updated = series.setSolvedSampleCount(nextSolved);
      expect(updated).toBe(nextSolved);
      expect(series.words).toBe(backing); // never reallocated
      expect(series.epochGeneration).toBe(initialEpoch); // preserved for incremental GPU upload
      expect(series.count).toBe(nextSolved);
      expect(series.isProgressive).toBe(nextSolved < total);
    }

    // Defensive clamp when solvedSampleCount exceeds buffer capacity
    expect(series.setSolvedSampleCount(9999)).toBe(total);

    // updateFlatWords adopts a fresh buffer zero-copy without allocating a new OscilloscopeSeries
    const freshWords = buildFlatWords(120, { loadBias: 400 });
    const prevEpoch = series.epochGeneration;
    series.updateFlatWords(freshWords, 120, 120, { totalDurationS: 1.19 });
    expect(series.words).toBe(freshWords);
    expect(series.count).toBe(120);
    expect(series.totalSampleCount).toBe(120);
    expect(series.epochGeneration).toBeGreaterThan(prevEpoch);
    expect(series.getFieldAt(119, O6.t)).toBeCloseTo(1.19, 6);
  });

  it('zero-copy loads decoded FS02 EpisodeBundleV1 tracks directly into MultiLaneOscilloscope', () => {
    const geom = makeTestGeometrySnapshot();
    const t0Words = buildFlatWords(101, { loadBias: 0, ayBias: 0.1 });
    const t1Words = buildFlatWords(101, { loadBias: 500, ayBias: 0.8 });
    const encoded = encodeEpisodeBundle({
      episodeEpoch: 7,
      mode: 'dynamic',
      sourceKind: 'live-experiment',
      stepHz: 1000,
      tracks: [
        {
          id: 'track-base',
          label: 'Baseline',
          sampleCount: 101,
          activeDurationS: 0.6,
          totalDurationS: 1.0,
          truncatedByStop: false,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot: geom,
          staticFeatures: null,
          summary: null,
          framesF64: new Float64Array(101 * FRAME_PAIR_WORD_COUNT),
          telemetryF64: t0Words,
        },
        {
          id: 'track-stiff',
          label: 'Stiff Aero',
          sampleCount: 101,
          activeDurationS: 0.6,
          totalDurationS: 1.0,
          truncatedByStop: false,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot: geom,
          staticFeatures: null,
          summary: null,
          framesF64: new Float64Array(101 * FRAME_PAIR_WORD_COUNT),
          telemetryF64: t1Words,
        },
      ],
    });
    const decoded = decodeEpisodeBundle(encoded);

    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'loads', channelGroup: 'loads' },
        { id: 'speed', channelGroup: 'speed' },
      ],
    });
    stack.setEpisodeBundle(decoded, { focusTrackId: 'track-stiff' });

    const loaded = stack.getEpisodeTracks();
    expect(loaded).toHaveLength(2);
    expect(loaded[0]!.series.words.buffer).toBe(decoded.buffer); // strict zero-copy into FS02 ArrayBuffer!
    expect(loaded[1]!.series.words.buffer).toBe(decoded.buffer);
    expect(stack.getFocusTrackId()).toBe('track-stiff');

    const readout = stack.setCursorTime(0.5);
    expect(readout).not.toBeNull();
    expect(readout!.sampleIndex).toBe(50);
    expect(readout!.focusTrackId).toBe('track-stiff');
    expect(readout!.primary!.trackId).toBe('track-stiff');
    expect(readout!.tracks).toHaveLength(2);
    expect(readout!.primary!.laneReadouts.loads!.traces[0]!.valueB).toBeCloseTo(
      readout!.tracks[0]!.laneReadouts.loads!.traces[0]!.valueB + 500,
      6,
    );

    stack.dispose();
  });
});

describe('M3-2: MultiLaneOscilloscope 1..4 tracks, dynamic focusTrackId switching & companion renderer sync', () => {
  it('supports single-vehicle 1 track + Baseline A overlay with delta readout and G-G/friction sync', () => {
    const mockGl = createMockWebGL2();
    const friction = new FrictionCirclesRenderer(createMockWebGLCanvas(createMockWebGL2().gl));
    const gg = new GgDiagramRenderer(createMockWebGLCanvas(createMockWebGL2().gl));

    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      frictionCirclesRenderer: friction,
      ggDiagramRenderer: gg,
    });
    stack.mountLaneCanvas('loads', createMockWebGLCanvas(mockGl.gl), { attachInteraction: false });

    const primaryWords = buildFlatWords(151, { loadBias: 300, fxBias: -400, fyBias: 500, axBias: -0.4, ayBias: 0.6 });
    const baseWords = buildFlatWords(151, { loadBias: 0, fxBias: 0, fyBias: 0 });
    const baseSeries = OscilloscopeSeries.fromFlatWords(baseWords, 151);

    stack.setEpisodeTracks(
      [
        {
          id: 'single-car',
          label: 'Active Setup',
          telemetryF64: primaryWords,
          sampleCount: 151,
          activeDurationS: 1.0,
          totalDurationS: 1.5,
        },
      ],
      { baselineA: baseSeries },
    );
    stack.renderAll();

    const ro = stack.setCursorTime(0.75);
    expect(ro).not.toBeNull();
    expect(ro!.focusTrackId).toBe('single-car');
    expect(ro!.sampleIndex).toBe(75);
    expect(ro!.primary!.laneReadouts.loads!.traces[0]!.delta).toBeCloseTo(300, 6);
    expect(ro!.frictionCorners).not.toBeNull();
    expect(ro!.ggPoint).not.toBeNull();

    // Attached FrictionCirclesRenderer & GgDiagramRenderer synchronized at sample 75
    const fSnap = friction.getStateSnapshot();
    expect(fSnap.corners[0].fx).toBeCloseTo(ro!.frictionCorners![0].fx, 6);
    expect(fSnap.simTime).toBeCloseTo(0.75, 6);

    const gSnap = gg.getSnapshot();
    expect(gSnap.presets).toHaveLength(2); // Active + Baseline A
    expect(gSnap.focusTrackId).toBe('single-car');
    expect(gSnap.cursorPoint).not.toBeNull();
    expect(gSnap.cursorPoint!.sampleIndex).toBe(75);
    expect(gSnap.cursorPoint!.ayG).toBeCloseTo(ro!.ggPoint!.ayG, 6);

    stack.dispose();
    friction.dispose();
    gg.dispose();
  });

  it('loads 2..4 tracks, outputs synchronized multi-track readouts at t, and dynamically switches focusTrackId', () => {
    const laneGl = createMockWebGL2();
    const friction = new FrictionCirclesRenderer(createMockWebGLCanvas(createMockWebGL2().gl));
    const gg = new GgDiagramRenderer(createMockWebGLCanvas(createMockWebGL2().gl));

    const readoutEvents: Array<MultiTrackCursorReadout | null> = [];
    const focusEvents: Array<string | null> = [];

    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'loads', channelGroup: 'loads' },
        { id: 'speed', channelGroup: 'speed' },
      ],
      frictionCirclesRenderer: friction,
      ggDiagramRenderer: gg,
      onMultiTrackCursorReadout: (ro) => readoutEvents.push(ro),
      onFocusTrackChange: (id) => focusEvents.push(id),
    });
    stack.mountLaneCanvas('loads', createMockWebGLCanvas(laneGl.gl), { attachInteraction: false });
    stack.mountLaneCanvas('speed', createMockWebGLCanvas(createMockWebGL2().gl), { attachInteraction: false });

    const trackConfigs = [
      { id: 'p-base', label: 'Base', loadBias: 0, speedBase: 180, axBias: 0.0, ayBias: 0.0, fxBias: 0, fyBias: 0 },
      { id: 'p-stiff', label: 'Stiff', loadBias: 400, speedBase: 185, axBias: -0.5, ayBias: 0.7, fxBias: -300, fyBias: 450 },
      { id: 'p-soft', label: 'Soft', loadBias: -250, speedBase: 175, axBias: 0.3, ayBias: -0.4, fxBias: 200, fyBias: -350 },
      { id: 'p-wet', label: 'Wet', loadBias: 150, speedBase: 160, axBias: -0.2, ayBias: -0.9, fxBias: -500, fyBias: -600 },
    ];

    stack.setEpisodeTracks(
      trackConfigs.map((cfg) => ({
        id: cfg.id,
        label: cfg.label,
        telemetryF64: buildFlatWords(201, cfg),
        sampleCount: 201,
        activeDurationS: 1.2,
        totalDurationS: 2.0,
      })),
      { focusTrackId: 'p-stiff' },
    );

    expect(stack.getFocusTrackId()).toBe('p-stiff');
    expect(focusEvents[focusEvents.length - 1]).toBe('p-stiff');

    // Render and verify focused track uses bold line width (2.2 px) drawn LAST on top
    laneGl.lineWidths.length = 0;
    stack.renderAll();
    expect(laneGl.lineWidths.length).toBeGreaterThan(0);
    expect(laneGl.lineWidths[laneGl.lineWidths.length - 1]).toBeCloseTo(2.2, 5);
    expect(laneGl.lineWidths).toContain(1.3); // peer tracks recessed thinner

    // Move cursor to t = 1.00s (sample 100)
    const roStiff = stack.setCursorTime(1.0);
    expect(roStiff).not.toBeNull();
    expect(roStiff!.timeSec).toBeCloseTo(1.0, 6);
    expect(roStiff!.sampleIndex).toBe(100);
    expect(roStiff!.focusTrackId).toBe('p-stiff');
    expect(roStiff!.primary!.trackId).toBe('p-stiff');
    expect(roStiff!.tracks).toHaveLength(4);
    expect(roStiff!.tracks.filter((t) => t.isFocused).map((t) => t.trackId)).toEqual(['p-stiff']);

    // All 4 peer readouts evaluated at exact same timestamp t = 1.00s with distinct values
    const baseFL = roStiff!.tracks[0]!.laneReadouts.loads!.traces[0]!.valueB;
    const stiffFL = roStiff!.tracks[1]!.laneReadouts.loads!.traces[0]!.valueB;
    const softFL = roStiff!.tracks[2]!.laneReadouts.loads!.traces[0]!.valueB;
    const wetFL = roStiff!.tracks[3]!.laneReadouts.loads!.traces[0]!.valueB;
    expect(stiffFL - baseFL).toBeCloseTo(400, 6);
    expect(softFL - baseFL).toBeCloseTo(-250, 6);
    expect(wetFL - baseFL).toBeCloseTo(150, 6);
    for (const tr of roStiff!.tracks) {
      expect(tr.tRel).toBeCloseTo(1.0, 6);
    }

    // Companion friction circles & G-G dot match 'p-stiff' at t = 1.00s
    expect(friction.getStateSnapshot().corners[0].fx).toBeCloseTo(roStiff!.tracks[1]!.frictionCorners![0].fx, 6);
    const ggStiff = gg.getSnapshot();
    expect(ggStiff.focusTrackId).toBe('p-stiff');
    expect(ggStiff.presets[1]!.isFocused).toBe(true);
    expect(ggStiff.cursorPoint!.ayG).toBeCloseTo(roStiff!.tracks[1]!.ggPoint!.ayG, 6);

    // Dynamically switch focusTrackId -> 'p-wet'
    const roWet = stack.setFocusTrack('p-wet');
    expect(roWet).not.toBeNull();
    expect(stack.getFocusTrackId()).toBe('p-wet');
    expect(focusEvents[focusEvents.length - 1]).toBe('p-wet');
    expect(roWet!.focusTrackId).toBe('p-wet');
    expect(roWet!.primary!.trackId).toBe('p-wet');
    expect(roWet!.timeSec).toBeCloseTo(1.0, 6);
    expect(roWet!.primary!.laneReadouts.loads!.traces[0]!.valueB).toBeCloseTo(wetFL, 6);

    // Friction circles & G-G diagram IMMEDIATELY synchronized to 'p-wet' at t = 1.00s
    expect(friction.getStateSnapshot().corners[0].fx).toBeCloseTo(roWet!.tracks[3]!.frictionCorners![0].fx, 6);
    expect(friction.getStateSnapshot().corners[0].fx).not.toBeCloseTo(roStiff!.tracks[1]!.frictionCorners![0].fx, 1);

    const ggWet = gg.getSnapshot();
    expect(ggWet.focusTrackId).toBe('p-wet');
    expect(ggWet.presets[3]!.isFocused).toBe(true);
    expect(ggWet.presets[1]!.isFocused).toBe(false);
    expect(ggWet.cursorPoint!.ayG).toBeCloseTo(roWet!.tracks[3]!.ggPoint!.ayG, 6);
    expect(ggWet.cursorPoint!.ayG).not.toBeCloseTo(ggStiff.cursorPoint!.ayG, 1);

    // Lane snapshots also reflect updated focusTrackId & per-track readouts
    const laneSnaps = stack.getLaneSnapshots();
    expect(laneSnaps[0]!.focusTrackId).toBe('p-wet');
    expect(laneSnaps[0]!.viewport!.focusTrackId).toBe('p-wet');
    expect(Object.keys(laneSnaps[0]!.trackReadouts ?? {})).toEqual(['p-base', 'p-stiff', 'p-soft', 'p-wet']);
    expect(readoutEvents[readoutEvents.length - 1]!.focusTrackId).toBe('p-wet');

    // Switching focus via setCursorSample also stays synced
    const roSample40 = stack.setCursorSample(40);
    expect(roSample40!.sampleIndex).toBe(40);
    expect(roSample40!.timeSec).toBeCloseTo(0.4, 6);
    expect(gg.getSnapshot().cursorPoint!.sampleIndex).toBe(40);

    stack.dispose();
    friction.dispose();
    gg.dispose();
    expect(laneGl.liveBuffers.size).toBe(0);
    expect(laneGl.livePrograms.size).toBe(0);
  });

  it('clamps cursor safely when switching focusTrackId from a longer track to a shorter truncated track', () => {
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    stack.setEpisodeTracks(
      [
        {
          id: 'long-track',
          label: 'Long 3.0s',
          telemetryF64: buildFlatWords(301, { loadBias: 0 }),
          sampleCount: 301,
          activeDurationS: 2.0,
          totalDurationS: 3.0,
        },
        {
          id: 'short-stopped',
          label: 'Stopped 1.2s',
          telemetryF64: buildFlatWords(121, { loadBias: 300 }),
          sampleCount: 121,
          activeDurationS: 1.2,
          totalDurationS: 1.2,
          truncatedByStop: true,
          truncatedDistanceM: 42.5,
        },
      ],
      { focusTrackId: 'long-track' },
    );

    const roLong = stack.setCursorTime(2.5);
    expect(roLong!.sampleIndex).toBe(250);
    expect(roLong!.tracks[0]!.outOfRange).toBe(false);
    // STATE-05: ended peer track reports outOfRange=true instead of clamping stale tail values.
    expect(roLong!.tracks[1]!.outOfRange).toBe(true);
    expect(roLong!.tracks[1]!.sampleIndex).toBe(-1);
    expect(roLong!.tracks[1]!.laneReadouts.loads).toBeNull();
    expect(roLong!.tracks[1]!.ggPoint).toBeNull();
    expect(roLong!.tracks[1]!.frictionCorners).toBeNull();

    const roShort = stack.setFocusTrack('short-stopped');
    expect(roShort).not.toBeNull();
    expect(roShort!.sampleIndex).toBe(120);
    expect(roShort!.timeSec).toBeCloseTo(1.2, 6);
    expect(roShort!.primary!.outOfRange).toBe(false);
    expect(Number.isFinite(roShort!.primary!.laneReadouts.loads!.traces[0]!.valueB)).toBe(true);

    stack.dispose();
  });

  it('STATE-05: marks ended secondary tracks outOfRange and clears channel readouts and cross-track delta beyond trackEndViewTime + 0.5/sampleHz', () => {
    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'loads', channelGroup: 'loads' },
        { id: 'speed', channelGroup: 'speed' },
      ],
    });
    stack.setEpisodeTracks(
      [
        {
          id: 'primary-1s',
          label: 'Primary 1.0s',
          telemetryF64: buildFlatWords(101, { loadBias: 0 }),
          sampleCount: 101,
          sampleHz: 100,
          activeDurationS: 1.0,
          totalDurationS: 1.0,
        },
        {
          id: 'peer-02s',
          label: 'Stopped 0.2s',
          telemetryF64: buildFlatWords(21, { loadBias: 350 }),
          sampleCount: 21,
          sampleHz: 100,
          activeDurationS: 0.2,
          totalDurationS: 0.2,
          truncatedByStop: true,
        },
      ],
      { focusTrackId: 'primary-1s' },
    );

    // At exact end of secondary track (t = 0.20s): secondary track is still valid & cross-track delta is finite.
    const roAtEnd = stack.setCursorTime(0.2)!;
    expect(roAtEnd.sampleIndex).toBe(20);
    const peerAtEnd = roAtEnd.tracks.find((t) => t.trackId === 'peer-02s')!;
    expect(peerAtEnd.outOfRange).toBe(false);
    expect(peerAtEnd.sampleIndex).toBe(20);
    expect(peerAtEnd.tRel).toBeCloseTo(0.2, 6);
    expect(peerAtEnd.laneReadouts.loads).not.toBeNull();
    expect(peerAtEnd.laneReadouts.loads!.traces[0]!.delta).toBeCloseTo(350, 6);
    const snapsAtEnd = stack.getLaneSnapshots();
    expect(snapsAtEnd[0]!.cursorReadout!.traces[0]!.delta).toBeCloseTo(-350, 6);
    expect(snapsAtEnd[0]!.trackReadouts!['peer-02s']).not.toBeNull();

    // Immediately past secondary end (t = 0.21s > 0.20 + 0.005) and well past (t = 0.80s):
    // secondary track MUST be outOfRange with cleared channel readouts & null cross-track delta.
    for (const targetT of [0.21, 0.8]) {
      const roPast = stack.setCursorTime(targetT)!;
      const primaryPast = roPast.primary!;
      const peerPast = roPast.tracks.find((t) => t.trackId === 'peer-02s')!;
      expect(primaryPast.outOfRange).toBe(false);
      expect(primaryPast.laneReadouts.loads).not.toBeNull();

      expect(peerPast.outOfRange).toBe(true);
      expect(peerPast.sampleIndex).toBe(-1);
      expect(Number.isNaN(peerPast.t)).toBe(true);
      expect(Number.isNaN(peerPast.tRel)).toBe(true);
      expect(peerPast.endViewTimeSec).toBeCloseTo(0.2, 6);
      expect(peerPast.laneReadouts.loads).toBeNull();
      expect(peerPast.laneReadouts.speed).toBeNull();
      expect(peerPast.ggPoint).toBeNull();
      expect(peerPast.frictionCorners).toBeNull();

      const snapsPast = stack.getLaneSnapshots();
      expect(snapsPast[0]!.trackReadouts!['peer-02s']).toBeNull();
      expect(snapsPast[0]!.cursorReadout!.traces[0]!.valueA).toBeNull();
      expect(snapsPast[0]!.cursorReadout!.traces[0]!.delta).toBeNull();
    }

    // Focused single-track navigation clamping still works when switching focus to the shorter track.
    const roFocusShort = stack.setFocusTrack('peer-02s')!;
    expect(roFocusShort.sampleIndex).toBe(20);
    expect(roFocusShort.timeSec).toBeCloseTo(0.2, 6);
    expect(roFocusShort.primary!.outOfRange).toBe(false);
    expect(roFocusShort.tracks.find((t) => t.trackId === 'primary-1s')!.outOfRange).toBe(false);

    stack.dispose();
  });
});

describe('M3-3: Progressive chunk streaming (0 -> 50 -> 100 -> N) and activeDurationS / status markers', () => {
  it('grows waveforms smoothly rightward across 0 -> 50 -> 100 -> 200 chunks in WebGL2 & Canvas2D', () => {
    const glTracker = createMockWebGL2();
    const c2dTracker = createMockCanvas2D();

    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'webgl-lane', channelGroup: 'loads' },
        { id: 'c2d-lane', channelGroup: 'speed' },
      ],
    });
    stack.mountLaneCanvas('webgl-lane', createMockWebGLCanvas(glTracker.gl), { attachInteraction: false });
    stack.mountLaneCanvas('c2d-lane', c2dTracker.canvas, { attachInteraction: false });

    const totalSamples = 201; // 2.00s at 100 Hz
    const backing = new Float64Array(totalSamples * STRIDE);

    // Step 0: 0 / 201 solved
    stack.setEpisodeTracks([
      {
        id: 'live-ep',
        label: 'Streaming Episode',
        telemetryF64: backing,
        solvedSampleCount: 0,
        totalSampleCount: totalSamples,
        activeDurationS: 1.2,
        totalDurationS: 2.0,
      },
    ]);
    stack.renderAll();

    const snap0 = stack.getLaneRenderer('webgl-lane')!.getViewportSnapshot();
    expect(snap0.viewWindowSec).toBeCloseTo(2.0, 5);
    expect(snap0.episodeMarkers).not.toBeNull();
    expect(snap0.episodeMarkers!.isProgressive).toBe(true);
    expect(snap0.episodeMarkers!.solvedSampleCount).toBe(0);
    expect(snap0.episodeMarkers!.totalSampleCount).toBe(201);
    expect(snap0.episodeMarkers!.pendingTailStartX).toBeCloseTo(snap0.plotRect.x, 3);
    expect(snap0.episodeMarkers!.pendingTailEndX).toBeCloseTo(snap0.plotRect.x + snap0.plotRect.width, 3);
    expect(snap0.episodeMarkers!.activeDividerNormX).toBeCloseTo(1.2 / 2.0, 5);

    const seriesRef = stack.getEpisodeTracks()[0]!.series;
    const prevSolvedXs: number[] = [];

    // Step chunks: 50 -> 100 -> 201
    let filled = 0;
    for (const targetSolved of [50, 100, 201]) {
      for (let i = filled; i < targetSolved; i += 1) {
        writeEpisodeSample(backing, i, { loadBias: 120 });
      }
      filled = targetSolved;
      const ok = stack.updateEpisodeTrackProgress('live-ep', {
        solvedSampleCount: targetSolved,
        totalSampleCount: totalSamples,
      });
      expect(ok).toBe(true);
      expect(stack.getEpisodeTracks()[0]!.series).toBe(seriesRef); // no reallocation
      expect(seriesRef.words).toBe(backing);

      stack.renderAll();
      const snap = stack.getLaneRenderer('webgl-lane')!.getViewportSnapshot();
      const em = snap.episodeMarkers!;
      expect(em.solvedSampleCount).toBe(targetSolved);
      expect(em.totalSampleCount).toBe(totalSamples);

      if (targetSolved < totalSamples) {
        expect(em.isProgressive).toBe(true);
        expect(em.solvedEndNormX).not.toBeNull();
        expect(em.pendingTailStartX).not.toBeNull();
        expect(em.pendingTailEndX).not.toBeNull();
        expect(em.pendingTailStartX!).toBeLessThan(em.pendingTailEndX!);
        prevSolvedXs.push(em.solvedEndNormX!);
      } else {
        expect(em.isProgressive).toBe(false);
        expect(em.pendingTailStartX).toBeNull();
        expect(em.pendingTailEndX).toBeNull();
      }
    }

    // Solved frontier monotonically marched rightward: 0.49/2.0 < 0.99/2.0
    expect(prevSolvedXs).toHaveLength(2);
    expect(prevSolvedXs[0]).toBeCloseTo(0.49 / 2.0, 3);
    expect(prevSolvedXs[1]).toBeCloseTo(0.99 / 2.0, 3);
    expect(prevSolvedXs[1]!).toBeGreaterThan(prevSolvedXs[0]!);
    expect(c2dTracker.fillRectCalls).toBeGreaterThan(0);
    expect(c2dTracker.strokeCalls).toBeGreaterThan(0);

    stack.dispose();
  });

  it('handles activeDurationS boundary cases (0, mid-span, == total, > total truncatedByStop, zoomed out, divergedAtSample)', () => {
    const glTracker = createMockWebGL2();
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'lane-1', channelGroup: 'loads' }],
    });
    stack.mountLaneCanvas('lane-1', createMockWebGLCanvas(glTracker.gl), { attachInteraction: false });
    const lane = stack.getLaneRenderer('lane-1')!;

    // 1. Mid-span activeDurationS = 1.5s inside totalDurationS = 3.0s
    stack.setEpisodeTracks([
      {
        id: 't1',
        label: 'Dynamic',
        telemetryF64: buildFlatWords(301),
        sampleCount: 301,
        activeDurationS: 1.5,
        totalDurationS: 3.0,
      },
    ]);
    stack.renderAll();
    let em = lane.getViewportSnapshot().episodeMarkers!;
    expect(em.hasFreeTail).toBe(true);
    expect(em.activeDurationS).toBeCloseTo(1.5, 6);
    expect(em.activeDividerNormX).toBeCloseTo(0.5, 5);
    expect(em.activeDividerScreenX).toBeCloseTo(lane.getViewportSnapshot().plotRect.x + lane.getViewportSnapshot().plotRect.width * 0.5, 3);

    // Zoom into free tail [2.0, 3.0]: divider is outside viewport -> null (not NaN or negative)
    stack.setTimeWindow(2.0, 1.0, false);
    stack.renderAll();
    em = lane.getViewportSnapshot().episodeMarkers!;
    expect(em.hasFreeTail).toBe(true);
    expect(em.activeDividerNormX).toBeNull();
    expect(em.activeDividerScreenX).toBeNull();

    // 2. Boundary activeDurationS = 0 (SteadyTrim): no divider, no free tail
    stack.resetView();
    stack.setEpisodeTracks([
      {
        id: 't-trim',
        label: 'Steady Trim',
        telemetryF64: buildFlatWords(1),
        sampleCount: 1,
        activeDurationS: 0,
        totalDurationS: 0,
      },
    ]);
    stack.renderAll();
    em = lane.getViewportSnapshot().episodeMarkers!;
    expect(em.activeDurationS).toBeNull();
    expect(em.activeDividerNormX).toBeNull();
    expect(em.hasFreeTail).toBe(false);

    // 3. Boundary activeDurationS === totalDurationS (no free tail)
    stack.setEpisodeTracks([
      {
        id: 't-exact',
        label: 'Full Active',
        telemetryF64: buildFlatWords(201),
        sampleCount: 201,
        activeDurationS: 2.0,
        totalDurationS: 2.0,
      },
    ]);
    stack.renderAll();
    em = lane.getViewportSnapshot().episodeMarkers!;
    expect(em.hasFreeTail).toBe(false);
    expect(em.activeDurationS).toBeCloseTo(2.0, 6);
    expect(em.activeDividerNormX).toBeCloseTo(1.0, 5);

    // 4. Boundary activeDurationS > totalDurationS due to truncatedByStop + divergedAtSample
    stack.setEpisodeTracks([
      {
        id: 't-div',
        label: 'Truncated + Diverged',
        telemetryF64: buildFlatWords(121),
        sampleCount: 121,
        activeDurationS: 3.0,
        totalDurationS: 1.2,
        truncatedByStop: true,
        truncatedDistanceM: 38.4,
        divergedAtSample: 96,
        failureReason: 'Non-finite suspension force',
      },
    ]);
    stack.renderAll();
    em = lane.getViewportSnapshot().episodeMarkers!;
    expect(em.hasFreeTail).toBe(false);
    expect(em.activeDurationS).toBeCloseTo(1.2, 6); // clamped to totalDurationS
    expect(em.activeDividerNormX).toBeCloseTo(1.0, 5);
    expect(em.truncatedByStop).toBe(true);
    expect(em.truncatedDistanceM).toBeCloseTo(38.4, 6);
    expect(em.divergedAtSample).toBe(96);
    expect(em.divergedTimeSec).toBeCloseTo(0.96, 6);
    expect(em.divergedNormX).toBeCloseTo(0.96 / 1.2, 5);
    expect(em.failureReason).toBe('Non-finite suspension force');

    stack.dispose();
  });
});

describe('M3-4: Defensive duration clamping (T_new < T_old) across viewWindow, calipers, cursor & keypoints', () => {
  it('automatically clamps viewWindow, dual calipers [t1, t2], cursor, and stale keypoints with zero NaN/OOB', () => {
    const friction = new FrictionCirclesRenderer(createMockWebGLCanvas(createMockWebGL2().gl));
    const gg = new GgDiagramRenderer(createMockWebGLCanvas(createMockWebGL2().gl));
    const jumpedCalls: Array<{ idx: number; simT: number; anchor: KeypointAnchor }> = [];

    const stack = new MultiLaneOscilloscope({
      initialLanes: [
        { id: 'loads', channelGroup: 'loads' },
        { id: 'gap', channelGroup: 'gap' },
      ],
      frictionCirclesRenderer: friction,
      ggDiagramRenderer: gg,
      onJumpToFrame: (idx, simT, anchor) => jumpedCalls.push({ idx, simT, anchor }),
    });
    stack.mountLaneCanvas('loads', createMockWebGLCanvas(createMockWebGL2().gl), { attachInteraction: false });
    stack.mountLaneCanvas('gap', createMockCanvas2D().canvas, { attachInteraction: false });

    // Start with T_old = 5.0s (501 samples) with a bottoming event at sample 460 (t = 4.60s)
    const longWords = buildFlatWords(501, { bottomIdx: 460 });
    stack.setEpisodeTracks([
      {
        id: 'ep',
        label: 'Long Episode',
        telemetryF64: longWords,
        sampleCount: 501,
        activeDurationS: 3.5,
        totalDurationS: 5.0,
      },
    ]);

    // Zoom/pan near the end [3.2, 4.8], set calipers [2.5, 4.5], pin cursor at t = 4.10s (sample 410)
    stack.setTimeWindow(3.2, 1.6, false);
    stack.setCaliperRange(2.5, 4.5);
    stack.setCursorTime(4.1);
    stack.renderAll();

    // Capture a stale keypoint anchor from the 5.0s episode (sampleIndex = 460)
    const oldSeries = stack.getEpisodeTracks()[0]!.series;
    const oldAnnotations = detectKeypointsAndBands(oldSeries, {
      channelGroupId: 'loads',
      includeOutOfView: true,
    });
    const staleAnchor: KeypointAnchor = oldAnnotations.anchors[0]
      ? { ...oldAnnotations.anchors[0]!, sampleIndex: 460, timeSec: 4.6, simTimeSec: 4.6 }
      : {
          id: 'stale-460',
          kind: 'peak_load',
          priority: 78,
          sampleIndex: 460,
          timeSec: 4.6,
          simTimeSec: 4.6,
          value: 2500,
          unit: 'N',
          symbol: '▲',
          label: 'Stale Peak',
          detail: 'Stale',
          color: '#ffb042',
          normX: 0.92,
          normY: 0.5,
          screenX: 550,
          screenY: 80,
          calloutX: 550,
          calloutY: 18,
          calloutRow: 0,
        };

    // Shrink episode dramatically to T_new = 1.20s (121 samples, truncatedByStop = true)
    const shortWords = buildFlatWords(121, { loadBias: 150 });
    stack.setEpisodeTracks([
      {
        id: 'ep',
        label: 'Short Truncated Episode',
        telemetryF64: shortWords,
        sampleCount: 121,
        activeDurationS: 1.2,
        totalDurationS: 1.2,
        truncatedByStop: true,
      },
    ]);
    stack.renderAll();

    // 1. viewWindow defensively clamped within [0, 1.20s] (both start and window!)
    const vp = stack.getSharedViewport();
    expect(Number.isFinite(vp.viewStartSec)).toBe(true);
    expect(Number.isFinite(vp.viewWindowSec)).toBe(true);
    expect(vp.viewStartSec).toBeGreaterThanOrEqual(0);
    expect(vp.viewWindowSec).toBeLessThanOrEqual(1.2 + 1e-6);
    expect(vp.viewStartSec + vp.viewWindowSec).toBeLessThanOrEqual(1.2 + 1e-6);

    // 2. Dual calipers [2.5, 4.5] clamped to [1.2, 1.2] with zero NaN stats
    const cal1 = stack.getCaliperRange()!;
    expect(cal1.t1).toBeCloseTo(1.2, 6);
    expect(cal1.t2).toBeCloseTo(1.2, 6);
    const stats1 = stack.getLaneCaliperStats('loads')!;
    expect(stats1).not.toBeNull();
    expect(stats1.startIndex).toBe(120);
    expect(stats1.endIndex).toBe(120);
    expect(Number.isFinite(stats1.cplvN)).toBe(true);
    for (const tr of stats1.traces) {
      expect(Number.isFinite(tr.mean)).toBe(true);
      expect(Number.isFinite(tr.peakToPeak)).toBe(true);
    }

    // Also verify partial overlap caliper [0.5, 4.5] clamps cleanly to [0.5, 1.2]
    stack.setCaliperRange(0.5, 4.5);
    const calPartial = stack.getCaliperRange()!;
    expect(calPartial.t1).toBeCloseTo(0.5, 6);
    expect(calPartial.t2).toBeCloseTo(1.2, 6);

    // 3. Cursor preserved & clamped to sample 120 (t = 1.20s) with synchronized companions
    expect(stack.getCursorIndex()).toBe(120);
    expect(stack.getCursorTimeSec()).toBeCloseTo(1.2, 6);
    const ro = stack.getMultiTrackCursorReadout()!;
    expect(ro.sampleIndex).toBe(120);
    expect(ro.timeSec).toBeCloseTo(1.2, 6);
    expect(Number.isFinite(ro.primary!.laneReadouts.loads!.traces[0]!.valueB)).toBe(true);
    expect(gg.getSnapshot().cursorPoint!.sampleIndex).toBe(120);
    expect(friction.getStateSnapshot().simTime).toBeCloseTo(1.2, 6);

    // 4. Stale keypoint anchor (sampleIndex = 460) normalized & jumped safely with zero OOB/NaN
    const shortSeries = stack.getEpisodeTracks()[0]!.series;
    const clampedAnchor = normalizeKeypointAnchor(staleAnchor, shortSeries)!;
    expect(clampedAnchor).not.toBeNull();
    expect(clampedAnchor.sampleIndex).toBe(120);
    expect(clampedAnchor.timeSec).toBeCloseTo(1.2, 6);
    expect(Number.isFinite(clampedAnchor.screenX)).toBe(true);
    expect(Number.isFinite(clampedAnchor.screenY)).toBe(true);

    expect(clampKeypointAnchors([staleAnchor], shortSeries, { dropOutOfBounds: true })).toHaveLength(0);
    expect(clampKeypointAnchors([staleAnchor], shortSeries)).toHaveLength(1);

    stack.jumpToAnchor(staleAnchor);
    expect(jumpedCalls).toHaveLength(1);
    expect(jumpedCalls[0]!.idx).toBe(120);
    expect(jumpedCalls[0]!.simT).toBeCloseTo(1.2, 6);
    expect(jumpedCalls[0]!.anchor.sampleIndex).toBe(120);

    // 5. Shrink all the way to SteadyTrim (sampleCount = 1, T_new = 0)
    stack.setEpisodeTracks([
      {
        id: 'ep',
        label: 'Steady Trim',
        telemetryF64: buildFlatWords(1, { loadBias: 50 }),
        sampleCount: 1,
        activeDurationS: 0,
        totalDurationS: 0,
      },
    ]);
    stack.renderAll();

    expect(stack.getCursorIndex()).toBe(0);
    expect(stack.getCursorTimeSec()).toBe(0);
    const trimVp = stack.getSharedViewport();
    expect(trimVp.viewStartSec).toBe(0);
    expect(trimVp.viewWindowSec).toBeGreaterThanOrEqual(WAVEFORM_MIN_WINDOW_SEC);
    const trimCal = stack.getCaliperRange()!;
    expect(trimCal.t1).toBe(0);
    expect(trimCal.t2).toBe(0);
    const trimStats = stack.getLaneCaliperStats('loads')!;
    expect(trimStats.sampleCount).toBe(1);
    expect(Number.isFinite(trimStats.cplvN)).toBe(true);

    // 6. Extreme / NaN cursor inputs never throw or produce NaN
    expect(stack.setCursorTime(-10)!.sampleIndex).toBe(0);
    expect(stack.setCursorTime(9999)!.sampleIndex).toBe(0);
    expect(stack.setCursorSample(-99)!.sampleIndex).toBe(0);
    expect(stack.setCursorSample(9999)!.sampleIndex).toBe(0);
    expect(stack.setCursorTime(Number.NaN)).toBeNull();
    expect(stack.setCursorSample(Number.NaN)).toBeNull();

    stack.dispose();
    friction.dispose();
    gg.dispose();
  });
});
