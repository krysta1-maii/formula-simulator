import { describe, expect, it, vi } from 'vitest';
import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asAlignedViewTimeSec,
  asSimTimeSec,
  isEventFlagAligned,
  toAlignedViewTimeSec,
  toSimTimeSec,
  type AlignedViewTimeSec,
  type SimTimeSec,
  type SweepResult,
} from '@fs01/protocol';
import { encodeTelemetrySampleFlags } from '../../protocol/src/telemetry-ring';
import {
  CarpetPlotRenderer,
  FrictionCirclesRenderer,
  GgDiagramRenderer,
  MultiLaneOscilloscope,
  OscilloscopeSeries,
} from '../src/index';
import { computeGridCenterAxisTicks } from '../src/carpetPlot';
import { extractGgEnvelope } from '../src/ggDiagram';
import {
  detectKeypointsAndBands,
  isKeypointFlagAligned,
  type KeypointAnchor,
} from '../src/keypoints';
import { OSCILLOSCOPE_CHANNEL_GROUPS } from '../src/series';
import {
  computeCaliperIntervalStats,
  computeSeriesSummary,
} from '../src/summary';
import { WaveformRenderer } from '../src/waveform';

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type AssertTrue<T extends true> = T;
type AssertFalse<T extends false> = T;

const BRAND_TYPE_CHECKS: readonly [
  AssertFalse<IsAssignable<AlignedViewTimeSec, SimTimeSec>>,
  AssertFalse<IsAssignable<SimTimeSec, AlignedViewTimeSec>>,
  AssertFalse<IsAssignable<number, SimTimeSec>>,
  AssertFalse<IsAssignable<number, AlignedViewTimeSec>>,
  AssertTrue<IsAssignable<SimTimeSec, number>>,
  AssertTrue<IsAssignable<AlignedViewTimeSec, number>>,
  AssertTrue<IsAssignable<Parameters<typeof isEventFlagAligned>[1], SimTimeSec>>,
  AssertFalse<IsAssignable<AlignedViewTimeSec, Parameters<typeof isEventFlagAligned>[1]>>,
  AssertTrue<IsAssignable<Parameters<typeof isKeypointFlagAligned>[0], SimTimeSec>>,
  AssertFalse<IsAssignable<AlignedViewTimeSec, Parameters<typeof isKeypointFlagAligned>[0]>>,
  AssertTrue<IsAssignable<KeypointAnchor['simTimeSec'], SimTimeSec>>,
  AssertTrue<IsAssignable<KeypointAnchor['timeSec'], AlignedViewTimeSec>>,
  AssertFalse<IsAssignable<KeypointAnchor['timeSec'], Parameters<typeof isKeypointFlagAligned>[0]>>,
] = [false, false, false, false, true, true, true, false, true, false, true, true, false];

const O = TELEMETRY_SAMPLE_V6_OFFSETS;
const STRIDE = TELEMETRY_SAMPLE_V6_WORD_COUNT;

function buildV6Words(
  count: number,
  options: {
    sampleHz?: number;
    excitationStartIdx?: number;
    loadBase?: number;
    bottomRange?: readonly [number, number];
    omitTimestamps?: boolean;
    omitPositions?: boolean;
    speedKph?: number;
    brakeAccelG?: number;
  } = {},
): Float64Array {
  const sampleHz = options.sampleHz ?? 100;
  const dt = 1 / sampleHz;
  const words = new Float64Array(count * STRIDE);
  const excStart = options.excitationStartIdx ?? -1;
  const loadBase = options.loadBase ?? 1600;
  for (let i = 0; i < count; i += 1) {
    const base = i * STRIDE;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = options.omitTimestamps ? Number.NaN : i * dt;
    words[base + O.step_count] = i * 5;
    words[base + O.segment] = 0;
    const isExc = excStart >= 0 && i >= excStart;
    const isBottom =
      options.bottomRange !== undefined
      && i >= options.bottomRange[0]
      && i <= options.bottomRange[1];
    words[base + O.flags] = encodeTelemetrySampleFlags({
      bottomed: isBottom,
      lifted: false,
      excitationActive: isExc,
      lockWheel: null,
      departureKind: 'none',
    });
    words[base + O.heave_mm] = 1.5;
    words[base + O.pitch_deg] = 0.2;
    words[base + O.roll_deg] = 0.1;
    words[base + O.rh_f_mm] = isBottom ? 0 : 28;
    words[base + O.rh_r_mm] = isBottom ? 0 : 34;
    words[base + O.pos_x_m] = options.omitPositions ? Number.NaN : i * 0.4;
    words[base + O.pos_z_m] = options.omitPositions ? Number.NaN : 0;
    for (let c = 0; c < 4; c += 1) {
      words[base + O.loads + c] = loadBase + i * 2 + c * 25;
      words[base + O.rem_gap_mm + c] = isBottom ? 0 : 20;
      words[base + O.tire_fx + c] = 400;
      words[base + O.tire_fy + c] = 300;
      words[base + O.tire_fmax + c] = 2000;
      words[base + O.tire_usage + c] = 0.25;
      words[base + O.wheel_kph + c] = options.speedKph ?? 144;
    }
    words[base + O.speed_kph] = options.speedKph ?? 144;
    words[base + O.accel_long_g] = options.brakeAccelG ?? 0.1;
    words[base + O.accel_lat_g] = 0.5;
    words[base + O.yaw_rate_deg] = 4;
    words[base + O.steer_deg] = isExc ? 5 : 0;
  }
  return words;
}

interface MockWebGL2Env {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: HTMLCanvasElement;
  readonly drawInstancedCalls: () => number;
  readonly drawArraysCalls: () => number;
  readonly pointDraws: () => number[];
  readonly uploadedFloats: Float32Array[];
  readonly shaderSources: string[];
  readonly textureUploads: Array<{ width: number; height: number; data: Uint8Array }>;
  readonly createdFallbackCanvases: Array<{
    width: number;
    height: number;
    attrs: Map<string, string>;
    removed: boolean;
    fillCalls: string[];
    strokeCalls: number;
  }>;
  dispatch(type: string, event: Record<string, unknown>): void;
}

function createMockWebGL2Env(options: { withParentDom?: boolean; width?: number; height?: number } = {}): MockWebGL2Env {
  let nextId = 1;
  let drawInstanced = 0;
  let drawArrays = 0;
  const pointDrawCounts: number[] = [];
  const uploadedFloats: Float32Array[] = [];
  const shaderSources: string[] = [];
  const textureUploads: Array<{ width: number; height: number; data: Uint8Array }> = [];
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const createdFallbackCanvases: MockWebGL2Env['createdFallbackCanvases'] = [];

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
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
    drawingBufferWidth: options.width ?? 640,
    drawingBufferHeight: options.height ?? 200,
    createShader: () => ({ id: nextId++ }),
    shaderSource: (_s: unknown, src: string) => { shaderSources.push(src); },
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},
    createProgram: () => ({ id: nextId++ }),
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: () => {},
    useProgram: () => {},
    getUniformLocation: () => ({ id: nextId++ }),
    uniform1i: () => {},
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},
    createBuffer: () => ({ id: nextId++ }),
    deleteBuffer: () => {},
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: (_target: number, _offset: number, data: ArrayBufferView) => {
      if (data instanceof Float32Array) {
        uploadedFloats.push(new Float32Array(data));
      }
    },
    createVertexArray: () => ({ id: nextId++ }),
    deleteVertexArray: () => {},
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},
    createTexture: () => ({ id: nextId++ }),
    deleteTexture: () => {},
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texImage2D: (_t: number, _l: number, _if: number, w: number, h: number, _b: number, _f: number, _ty: number, data: Uint8Array) => {
      if (data instanceof Uint8Array) {
        textureUploads.push({ width: w, height: h, data: new Uint8Array(data) });
      }
    },
    texSubImage2D: (_t: number, _l: number, _x: number, _y: number, w: number, h: number, _f: number, _ty: number, data: Uint8Array) => {
      if (data instanceof Uint8Array) {
        textureUploads.push({ width: w, height: h, data: new Uint8Array(data) });
      }
    },
    disable: () => {},
    enable: () => {},
    blendFunc: () => {},
    viewport: () => {},
    scissor: () => {},
    clearColor: () => {},
    clear: () => {},
    drawArrays: (mode: number, _first: number, count: number) => {
      drawArrays += 1;
      if (mode === 0x0000) pointDrawCounts.push(count);
    },
    drawArraysInstanced: () => {
      drawInstanced += 1;
    },
    getExtension: () => null,
    isContextLost: () => false,
  } as unknown as WebGL2RenderingContext;

  const parentChildren: unknown[] = [];
  const parentElement = options.withParentDom
    ? {
        style: { position: '' },
        insertBefore: (node: unknown) => { parentChildren.push(node); },
        appendChild: (node: unknown) => { parentChildren.push(node); },
        removeChild: (node: unknown) => {
          const idx = parentChildren.indexOf(node);
          if (idx >= 0) parentChildren.splice(idx, 1);
        },
      }
    : null;

  const canvas = {
    width: options.width ?? 640,
    height: options.height ?? 200,
    className: 'osc-canvas',
    parentElement,
    nextSibling: null,
    getContext: (type: string) => (type === 'webgl2' ? gl : null),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: options.width ?? 640, height: options.height ?? 200 }),
    addEventListener: (type: string, fn: (e: unknown) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (e: unknown) => void) => {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as HTMLCanvasElement;

  if (options.withParentDom) {
    const createElement = () => {
      const attrs = new Map<string, string>();
      const fillCalls: string[] = [];
      let strokeCalls = 0;
      const ctx2d = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        globalAlpha: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'top',
        save: () => {},
        restore: () => {},
        setTransform: () => {},
        fillRect: () => { fillCalls.push(String(ctx2d.fillStyle)); },
        strokeRect: () => { strokeCalls += 1; },
        beginPath: () => {},
        closePath: () => {},
        rect: () => {},
        clip: () => {},
        moveTo: () => {},
        lineTo: () => {},
        arc: () => {},
        fill: () => { fillCalls.push(String(ctx2d.fillStyle)); },
        stroke: () => { strokeCalls += 1; },
        setLineDash: () => {},
        fillText: () => {},
      };
      const record = {
        width: 0,
        height: 0,
        attrs,
        removed: false,
        fillCalls,
        get strokeCalls() { return strokeCalls; },
      };
      createdFallbackCanvases.push(record);
      return {
        get width() { return record.width; },
        set width(v: number) { record.width = v; },
        get height() { return record.height; },
        set height(v: number) { record.height = v; },
        className: '',
        style: { position: '', inset: '', width: '', height: '', pointerEvents: '' },
        setAttribute: (k: string, v: string) => { attrs.set(k, v); },
        getContext: (t: string) => (t === '2d' ? ctx2d : null),
        remove: () => { record.removed = true; },
      };
    };
    vi.stubGlobal('document', { createElement });
  }

  return {
    gl,
    canvas,
    drawInstancedCalls: () => drawInstanced,
    drawArraysCalls: () => drawArrays,
    pointDraws: () => pointDrawCounts,
    uploadedFloats,
    shaderSources,
    textureUploads,
    createdFallbackCanvases,
    dispatch(type, event) {
      for (const fn of listeners.get(type) ?? []) {
        fn(event);
      }
    },
  };
}

describe('Stage 2C Base 2 branded timebases & oscilloscope remediation', () => {
  it('enforces compile-time SimTimeSec vs AlignedViewTimeSec separation and exact projections', () => {
    expect(BRAND_TYPE_CHECKS).toHaveLength(13);
    const sim = asSimTimeSec(2.35);
    const aligned = toAlignedViewTimeSec(sim, 1.0, true);
    expect(aligned).toBeCloseTo(1.35, 9);
    expect(toSimTimeSec(aligned, 1.0, true)).toBeCloseTo(2.35, 9);
    expect(toAlignedViewTimeSec(sim, 1.0, false)).toBeCloseTo(2.35, 9);
    expect(toSimTimeSec(asAlignedViewTimeSec(2.35), 1.0, false)).toBeCloseTo(2.35, 9);
    expect(toAlignedViewTimeSec(sim, Number.NaN, true)).toBeCloseTo(2.35, 9);
    expect(toSimTimeSec(aligned, Number.NaN, true)).toBeCloseTo(1.35, 9);
  });

  it('G-P1-04 & G-P2-07: restoreCheckpoint invalidates excitation cache and appendBatch(reset=true) clears stale metadata', () => {
    const wordsA = buildV6Words(80, { sampleHz: 100, excitationStartIdx: 20 });
    const series = OscilloscopeSeries.fromFlatWords(wordsA, 80, {
      totalSampleCount: 120,
      sampleHz: 100,
      totalDurationS: 1.19,
      activeExcitationDurationS: 0.6,
      terminationKind: 'settled',
      settlingTimeS: 0.25,
    });
    expect(series.getExcitationStartIndex()).toBe(20);
    expect(series.getExcitationStartTime()).toBeCloseTo(0.2, 9);

    const snap = series.captureCheckpoint();
    const wordsB = buildV6Words(80, { sampleHz: 100, excitationStartIdx: 55 });
    series.updateFlatWords(wordsB, 80, 80);
    expect(series.getExcitationStartIndex()).toBe(55);
    expect(series.getExcitationStartTime()).toBeCloseTo(0.55, 9);

    series.restoreCheckpoint(snap);
    expect(series.getExcitationStartIndex()).toBe(20);
    expect(series.getExcitationStartTime()).toBeCloseTo(0.2, 9);

    const wordsReset = buildV6Words(10, { sampleHz: 100, excitationStartIdx: 4 });
    series.appendBatch(wordsReset, 10, true, STRIDE);
    expect(series.count).toBe(10);
    expect(series.totalSampleCount).toBe(10);
    expect(series.activeExcitationDurationSec).toBeNull();
    expect(series.terminationKind).toBeNull();
    expect(series.settlingTimeSec).toBeNull();
    expect(series.getExcitationStartIndex()).toBe(4);
  });

  it('G-P1-05: MultiLaneOscilloscope.setFocusTrack preserves aligned view time without Δt_trigger jump', () => {
    const wordsA = buildV6Words(301, { sampleHz: 100, excitationStartIdx: 100, loadBase: 1500 });
    const wordsB = buildV6Words(301, { sampleHz: 100, excitationStartIdx: 200, loadBase: 1800 });

    const stack = new MultiLaneOscilloscope({
      alignToExcitationTrigger: true,
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    stack.setEpisodeTracks(
      [
        { id: 'track-a', label: 'Track A', telemetryF64: wordsA, sampleCount: 301, sampleHz: 100 },
        { id: 'track-b', label: 'Track B', telemetryF64: wordsB, sampleCount: 301, sampleHz: 100 },
      ],
      { focusTrackId: 'track-a', alignToExcitationTrigger: true },
    );

    stack.setCursorTime(1.5);
    const before = stack.getMultiTrackCursorReadout()!;
    expect(before.simTimeSec).toBeCloseTo(1.5, 6);
    expect(before.timeSec).toBeCloseTo(0.5, 6);

    const after = stack.setFocusTrack('track-b')!;
    expect(after.focusTrackId).toBe('track-b');
    expect(after.timeSec).toBeCloseTo(0.5, 6);
    expect(after.simTimeSec).toBeCloseTo(2.5, 6);
    expect(after.sampleIndex).toBe(250);
    stack.dispose();
  });

  it('G-P1-06: discardEpisodePreview monotonically records discarded epoch even when preview is null', () => {
    const committedWords = buildV6Words(60, { sampleHz: 100, loadBase: 1400 });
    const stalePreviewWords = buildV6Words(40, { sampleHz: 100, loadBase: 2600 });
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    stack.setEpisodeTracks(
      [{ id: 'primary', label: 'Committed', telemetryF64: committedWords, sampleCount: 60 }],
      { episodeEpoch: 3 },
    );

    expect(stack.isPreviewActive()).toBe(false);
    expect(stack.discardEpisodePreview(4)).toBe(false);

    const lateAccepted = stack.updateEpisodeTrackProgress('primary', {
      episodeEpoch: 4,
      telemetryF64: stalePreviewWords,
      startSampleIndex: 0,
      chunkSampleCount: 40,
      solvedSampleCount: 40,
      totalSampleCount: 60,
    });
    expect(lateAccepted).toBe(false);
    expect(stack.isPreviewActive()).toBe(false);

    const freshAccepted = stack.updateEpisodeTrackProgress('primary', {
      episodeEpoch: 5,
      telemetryF64: stalePreviewWords,
      startSampleIndex: 0,
      chunkSampleCount: 40,
      solvedSampleCount: 40,
      totalSampleCount: 60,
    });
    expect(freshAccepted).toBe(true);
    expect(stack.isPreviewActive()).toBe(true);
    stack.dispose();
  });

  it('G-P1-08: WaveformRenderer WebGL2 falls back to normal traces when deltaCache is invalid and MultiLane resets deltaMode on < 2 tracks', () => {
    const env = createMockWebGL2Env();
    const renderer = new WaveformRenderer(env.canvas, { channelGroup: 'loads' });
    const sB = OscilloscopeSeries.fromFlatWords(buildV6Words(50), 50);
    renderer.setSeries(sB, null);
    renderer.setDeltaMode(true);
    renderer.resize(640, 200, 1);
    renderer.render();
    expect(env.drawInstancedCalls()).toBeGreaterThan(0);
    renderer.dispose();

    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    const w1 = buildV6Words(40, { loadBase: 1400 });
    const w2 = buildV6Words(40, { loadBase: 1700 });
    stack.setEpisodeTracks([
      { id: 'a', label: 'A', telemetryF64: w1, sampleCount: 40 },
      { id: 'b', label: 'B', telemetryF64: w2, sampleCount: 40 },
    ]);
    stack.setDeltaMode(true);
    expect(stack.getDeltaModeConfig().enabled).toBe(true);

    stack.setEpisodeTracks([{ id: 'a', label: 'A', telemetryF64: w1, sampleCount: 40 }]);
    expect(stack.getDeltaModeConfig().enabled).toBe(false);
    stack.dispose();
  });

  it('G-P2-01 & G-P2-02: clears stale visibleTraceKeys across group switches, falls back on unmatched keys, and clamps ±Infinity / Float32 overflow', () => {
    const env = createMockWebGL2Env();
    const renderer = new WaveformRenderer(env.canvas, { channelGroup: 'loads' });
    const words = buildV6Words(30);
    words[5 * STRIDE + O.loads] = Number.POSITIVE_INFINITY;
    words[6 * STRIDE + O.loads] = Number.NEGATIVE_INFINITY;
    words[7 * STRIDE + O.loads] = 1e120;
    const series = OscilloscopeSeries.fromFlatWords(words, 30);
    renderer.setSeries(series);
    renderer.setVisibleTraceKeys(['nonexistent_trace_key']);
    renderer.resize(640, 200, 1);
    renderer.render();

    expect(env.drawInstancedCalls()).toBeGreaterThan(0);
    expect(env.shaderSources.some((src) => src.includes('isinf('))).toBe(true);
    for (const chunk of env.uploadedFloats) {
      for (let i = 0; i < chunk.length; i += 1) {
        expect(Math.abs(chunk[i]!) === Number.POSITIVE_INFINITY).toBe(false);
      }
    }

    const beforeGroupSwitch = env.drawInstancedCalls();
    renderer.setVisibleTraceKeys([OSCILLOSCOPE_CHANNEL_GROUPS.loads.traces[0]!.key]);
    renderer.setChannelGroup('ride');
    renderer.render();
    expect(env.drawInstancedCalls()).toBeGreaterThan(beforeGroupSwitch);
    renderer.dispose();

    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'lane-1', channelGroup: 'loads', visibleTraceKeys: ['fl'] }],
    });
    stack.setLaneChannelGroup('lane-1', 'ride');
    expect(stack.getLaneConfigs()[0]!.visibleTraceKeys).toBeNull();
    stack.dispose();
  });

  it('G-P2-03: shared WebGL2 context-loss & 2D overlay fallback works on FrictionCirclesRenderer and CarpetPlotRenderer', () => {
    try {
      const fEnv = createMockWebGL2Env({ withParentDom: true, width: 240, height: 200 });
      const friction = new FrictionCirclesRenderer(fEnv.canvas);
      friction.resize(240, 200, 1);
      friction.render();
      expect(friction.backend).toBe('webgl2');

      fEnv.dispatch('webglcontextlost', { preventDefault: () => {} });
      expect(friction.backend).toBe('canvas2d-fallback');
      expect(fEnv.createdFallbackCanvases).toHaveLength(1);
      expect(fEnv.createdFallbackCanvases[0]!.attrs.get('data-fallback-2d')).toBe('true');
      expect(fEnv.createdFallbackCanvases[0]!.fillCalls.length).toBeGreaterThan(0);

      friction.resize(300, 240, 2);
      expect(fEnv.createdFallbackCanvases[0]!.width).toBe(600);
      expect(fEnv.createdFallbackCanvases[0]!.height).toBe(480);

      fEnv.dispatch('webglcontextrestored', {});
      expect(friction.backend).toBe('webgl2');
      expect(fEnv.createdFallbackCanvases[0]!.removed).toBe(true);
      friction.dispose();

      const cEnv = createMockWebGL2Env({ withParentDom: true, width: 520, height: 360 });
      const carpet = new CarpetPlotRenderer(cEnv.canvas);
      carpet.resize(520, 360, 1);
      carpet.setGridConfig({
        xAxis: { path: 'setup.torsionRateF' },
        yAxis: { path: 'setup.torsionRateR' },
        xValues: [1100, 1200],
        yValues: [1300, 1400],
        metricId: 'cplvN',
      });
      carpet.setCell(0, 0, { cplvN: 120 }, 'ok');
      carpet.render();
      expect(carpet.backend).toBe('webgl2');

      cEnv.dispatch('webglcontextlost', { preventDefault: () => {} });
      expect(carpet.backend).toBe('canvas2d-fallback');
      expect(cEnv.createdFallbackCanvases).toHaveLength(1);
      expect(cEnv.createdFallbackCanvases[0]!.fillCalls.length).toBeGreaterThan(0);

      cEnv.dispatch('webglcontextrestored', {});
      expect(carpet.backend).toBe('webgl2');
      expect(cEnv.createdFallbackCanvases[0]!.removed).toBe(true);
      carpet.dispose();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('G-P2-04 & G-P2-05: CarpetPlot styles NaN ok cells distinctly, refreshes snapshot before render, handles 1-point ticks, and slices rawNy > 64 without row shear', () => {
    expect(computeGridCenterAxisTicks(1200, 1200, 1, 4)).toEqual([{ value: 1200, normPos: 0.5 }]);

    const env = createMockWebGL2Env({ width: 520, height: 360 });
    const carpet = new CarpetPlotRenderer(env.canvas);
    carpet.setGridConfig({
      xAxis: { path: 'setup.torsionRateF' },
      yAxis: { path: 'setup.torsionRateR' },
      xValues: [1100, 1200],
      yValues: [1300, 1400],
      metricId: 'cplvN',
    });
    carpet.setCell(0, 0, { cplvN: 100 }, 'ok');
    carpet.setCell(0, 1, { cplvN: Number.NaN }, 'ok');
    carpet.setCell(1, 0, { cplvN: Number.NaN }, 'trim');

    const snapBeforeRender = carpet.getViewportSnapshot();
    expect(snapBeforeRender.completedCount).toBe(3);
    expect(snapBeforeRender.validCount).toBe(1);
    expect(snapBeforeRender.failedCount).toBe(2);
    expect(snapBeforeRender.valueMin).toBeCloseTo(99.5, 6);
    expect(snapBeforeRender.valueMax).toBeCloseTo(100.5, 6);

    carpet.render();
    const maskUpload = env.textureUploads[env.textureUploads.length - 1]!;
    const maskAt = (ix: number, iy: number) => maskUpload.data[(iy * 2 + ix) * 4]!;
    expect(maskAt(0, 0)).toBe(255);
    expect(maskAt(0, 1)).toBe(85);
    expect(maskAt(1, 0)).toBe(170);
    expect(maskAt(1, 1)).toBe(0);

    const rawNx = 3;
    const rawNy = 70;
    const vals = new Float64Array(rawNx * rawNy);
    const status = new Uint16Array(rawNx * rawNy);
    for (let ix = 0; ix < rawNx; ix += 1) {
      for (let iy = 0; iy < rawNy; iy += 1) {
        vals[ix * rawNy + iy] = ix * 1000 + iy;
      }
    }
    const largeResult: SweepResult = {
      runId: 'tall-grid',
      status: 'completed',
      axes: [
        { path: 'setup.torsionRateF', start: 1000, end: 1200, count: rawNx, values: [1000, 1100, 1200] },
        { path: 'setup.torsionRateR', start: 1000, end: 1690, count: rawNy, values: Array.from({ length: rawNy }, (_, i) => 1000 + i * 10) },
      ],
      metrics: [{ metric: 'cplvN', values: vals }],
      cellStatus: status,
      cellOutcome: new Uint8Array(rawNx * rawNy),
      cellTrim: [],
      inputHash: '0'.repeat(64),
      sweepRequestHash: '0'.repeat(64),
      stepHz: 500,
      seed: 1,
      completedCount: rawNx * rawNy,
      error: null,
    };
    carpet.applySweepResult(largeResult);
    expect(carpet.getCellInfo(0, 0)!.metricValue).toBe(0);
    expect(carpet.getCellInfo(1, 0)!.metricValue).toBe(1000);
    expect(carpet.getCellInfo(2, 63)!.metricValue).toBe(2063);
    carpet.dispose();
  });

  it('G-P2-06: MultiLaneOscilloscope rolls back caliperRange to child lane renderers on exception', () => {
    const env = createMockWebGL2Env();
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
    });
    stack.mountLaneCanvas('loads', env.canvas, { attachInteraction: false });
    const committedWords = buildV6Words(201, { sampleHz: 100 });
    stack.setEpisodeTracks(
      [{ id: 'primary', label: 'Primary', telemetryF64: committedWords, sampleCount: 201 }],
      { episodeEpoch: 1 },
    );
    stack.setCaliperRange(0.2, 1.5);
    const laneRenderer = stack.getLaneRenderer('loads')!;
    expect(laneRenderer.getCaliperRange()).toEqual({ t1: 0.2, t2: 1.5 });

    const originalSetCaliper = laneRenderer.setCaliperRange.bind(laneRenderer);
    let throwOnFirstViewport = true;
    const origApplyVp = laneRenderer.applySynchronizedViewport.bind(laneRenderer);
    vi.spyOn(laneRenderer, 'applySynchronizedViewport').mockImplementation((vp, notify) => {
      if (throwOnFirstViewport) {
        throwOnFirstViewport = false;
        originalSetCaliper(0.2, 0.4);
        throw new Error('synthetic rollback trigger');
      }
      origApplyVp(vp, notify);
    });

    expect(() =>
      stack.updateEpisodeTrackProgress('primary', {
        episodeEpoch: 2,
        telemetryF64: buildV6Words(30, { sampleHz: 100 }),
        startSampleIndex: 0,
        chunkSampleCount: 30,
        solvedSampleCount: 30,
        totalSampleCount: 30,
      }),
    ).toThrow('synthetic rollback trigger');

    expect(stack.getCaliperRange()).toEqual({ t1: 0.2, t2: 1.5 });
    expect(laneRenderer.getCaliperRange()).toEqual({ t1: 0.2, t2: 1.5 });
    stack.dispose();
  });

  it('G-P2-08: preserves single-frame companion presets in WaveformRenderer and guards GgDiagramRenderer maxG against NaN', () => {
    const env = createMockWebGL2Env();
    const renderer = new WaveformRenderer(env.canvas, { channelGroup: 'loads' });
    const sA = OscilloscopeSeries.fromFlatWords(buildV6Words(1, { loadBase: 1400 }), 1);
    const sB = OscilloscopeSeries.fromFlatWords(buildV6Words(1, { loadBase: 1900 }), 1);
    renderer.setPresetSeries([
      { id: 'p0', label: 'Primary', series: sA, isFocused: true },
      { id: 'p1', label: 'Companion', series: sB, isFocused: false },
    ]);
    renderer.resize(640, 200, 1);
    renderer.render();
    expect(env.pointDraws().at(-1)).toBe(8);
    renderer.dispose();

    const ggEnv = createMockWebGL2Env({ width: 240, height: 240 });
    const gg = new GgDiagramRenderer(ggEnv.canvas, {
      minScaleG: Number.NaN,
      maxG: Number.NaN,
    });
    expect(Number.isFinite(gg.getSnapshot().maxG)).toBe(true);
    gg.setMaxG(4.0);
    expect(gg.getSnapshot().maxG).toBe(4.0);
    gg.setMaxG(Number.NaN);
    gg.setMaxG(Number.POSITIVE_INFINITY);
    gg.setMaxG(-2);
    expect(gg.getSnapshot().maxG).toBe(4.0);
    gg.dispose();
  });

  it('G-P2-09: computes durations and timings from real sampleHz (200 Hz & 50 Hz) instead of hardcoded dt=0.01', () => {
    const words200 = buildV6Words(40, {
      sampleHz: 200,
      excitationStartIdx: 10,
      bottomRange: [10, 19],
      omitTimestamps: true,
      omitPositions: true,
      speedKph: 72,
      brakeAccelG: -1.5,
    });
    const s200 = OscilloscopeSeries.fromFlatWords(words200, 40, { sampleHz: 200 });
    expect(s200.sampleDtSec).toBeCloseTo(0.005, 9);
    expect(s200.getExcitationStartTime()).toBeCloseTo(0.05, 9);

    const summary200 = computeSeriesSummary(s200)!;
    expect(summary200.bottomMs).toBeCloseTo(50, 6);

    const caliper200 = computeCaliperIntervalStats(s200, 'loads', 0, 0.195)!;
    expect(caliper200.bottomMs).toBeCloseTo(50, 6);

    const kp200 = detectKeypointsAndBands(s200, {
      channelGroupId: 'loads',
      includeOutOfView: true,
    });
    const bottomBand200 = kp200.stateBands.find((b) => b.kind === 'bottoming')!;
    expect(bottomBand200.durationMs).toBeCloseTo(50, 6);

    const gg200 = extractGgEnvelope(s200);
    expect(gg200.points[10]!.tRel).toBeCloseTo(0.05, 9);

    const words50 = buildV6Words(20, {
      sampleHz: 50,
      bottomRange: [2, 6],
      omitTimestamps: true,
    });
    const s50 = OscilloscopeSeries.fromFlatWords(words50, 20, { sampleHz: 50 });
    expect(computeSeriesSummary(s50)!.bottomMs).toBeCloseTo(100, 6);
    expect(
      detectKeypointsAndBands(s50, { channelGroupId: 'loads', includeOutOfView: true })
        .stateBands.find((b) => b.kind === 'bottoming')!.durationMs,
    ).toBeCloseTo(100, 6);
  });
});
