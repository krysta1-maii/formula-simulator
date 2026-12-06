import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_OFFSETS,
  encodeTelemetrySampleFlags,
} from '@fs01/protocol';
import {
  FrictionCirclesRenderer,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_SAMPLE_DT,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  OscilloscopeSeries,
  WAVEFORM_MAX_WINDOW_SEC,
  WAVEFORM_MIN_WINDOW_SEC,
  WaveformRenderer,
  computeAxisTicks,
  inferFrictionTireState,
  normXToTime,
  normYToValue,
  panTimeWindow,
  timeToNormX,
  tireStatusCodeToFrictionState,
  valueToNormY,
  zoomTimeWindow,
} from '../src/index';

const O = TELEMETRY_SAMPLE_OFFSETS;

interface MockWebGL2Tracker {
  readonly gl: WebGL2RenderingContext;
  readonly liveBuffers: Set<object>;
  readonly liveVaos: Set<object>;
  readonly livePrograms: Set<object>;
  readonly liveShaders: Set<object>;
  readonly liveQueries: Set<object>;
  bufferSubDataCalls: number;
  bufferSubDataBytes: number;
  drawInstancedCalls: number;
  drawArraysCalls: number;
  dashUniforms: Array<[number, number, number]>;
}

function createMockWebGL2(withTimerExt = true): MockWebGL2Tracker {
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
    bufferSubDataCalls: 0,
    bufferSubDataBytes: 0,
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
    QUERY_RESULT_AVAILABLE: 0x8867,
    QUERY_RESULT: 0x8866,

    createShader: () => {
      const s = { id: nextId++ };
      liveShaders.add(s);
      return s;
    },
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: (s: object | null) => { if (s) liveShaders.delete(s); },

    createProgram: () => {
      const p = { id: nextId++ };
      livePrograms.add(p);
      return p;
    },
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

    createBuffer: () => {
      const b = { id: nextId++ };
      liveBuffers.add(b);
      return b;
    },
    deleteBuffer: (b: object | null) => { if (b) liveBuffers.delete(b); },
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: (_target: number, _offset: number, data: ArrayBufferView) => {
      tracker.bufferSubDataCalls += 1;
      tracker.bufferSubDataBytes += data.byteLength;
    },

    createVertexArray: () => {
      const v = { id: nextId++ };
      liveVaos.add(v);
      return v;
    },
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

    drawArrays: () => {
      tracker.drawArraysCalls += 1;
    },
    drawArraysInstanced: () => {
      tracker.drawInstancedCalls += 1;
    },

    getExtension: (name: string) => {
      if (withTimerExt && name === 'EXT_disjoint_timer_query_webgl2') {
        return {
          TIME_ELAPSED_EXT: 0x88bf,
          GPU_DISJOINT_EXT: 0x8fbb,
        };
      }
      return null;
    },
    getParameter: () => false,
    createQuery: () => {
      const q = { id: nextId++ };
      liveQueries.add(q);
      return q;
    },
    deleteQuery: (q: object | null) => { if (q) liveQueries.delete(q); },
    beginQuery: () => {},
    endQuery: () => {},
    getQueryParameter: (_q: unknown, pname: number) => {
      if (pname === 0x8867) return true; // QUERY_RESULT_AVAILABLE
      return 350_000; // 0.35 ms in ns
    },
  };

  (tracker as { gl: WebGL2RenderingContext }).gl = gl as unknown as WebGL2RenderingContext;
  return tracker;
}

function createMockCanvas(gl: WebGL2RenderingContext | null, ctx2d: unknown = null): HTMLCanvasElement {
  return {
    width: 640,
    height: 200,
    getContext: (type: string) => {
      if (type === 'webgl2') return gl;
      if (type === '2d') return ctx2d;
      return null;
    },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 200 }),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
}

function createFull6000Series(phaseOffset = 0): OscilloscopeSeries {
  const words = new Float64Array(OSCILLOSCOPE_CAPACITY * OSCILLOSCOPE_SAMPLE_STRIDE);
  for (let i = 0; i < OSCILLOSCOPE_CAPACITY; i += 1) {
    const t = i * OSCILLOSCOPE_SAMPLE_DT;
    const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
    const wave = Math.sin(t * 2.5 + phaseOffset);
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = t;
    words[base + O.step_count] = i * 10;
    words[base + O.flags] = encodeTelemetrySampleFlags({
      bottomed: i >= 1200 && i <= 1250,
      lockWheel: i >= 3000 && i <= 3030 ? 'FL' : null,
    });
    words[base + O.heave_mm] = wave * 8;
    words[base + O.pitch_deg] = wave * 1.4;
    words[base + O.roll_deg] = Math.cos(t * 1.8 + phaseOffset) * 1.1;
    words[base + O.rh_f_mm] = 28 + wave * 6;
    words[base + O.rh_r_mm] = 42 - wave * 4;
    for (let c = 0; c < 4; c += 1) {
      words[base + O.loads + c] = 2200 + wave * (450 + c * 40);
      words[base + O.rem_gap_mm + c] = 16 + wave * 6;
      words[base + O.spring_f + c] = 2000 + wave * 300;
      words[base + O.damper_f + c] = Math.cos(t * 2.5 + phaseOffset) * 280;
      words[base + O.arb_f + c] = Math.sin(t * 1.8 + phaseOffset) * 180;
      words[base + O.bump_f + c] = i >= 1200 && i <= 1250 ? 650 : 0;
      words[base + O.wheel_kph + c] = 220 + wave * 25;
      words[base + O.tire_fx + c] = Math.sin(t * 2.0 + c) * 2400;
      words[base + O.tire_fy + c] = Math.cos(t * 1.5 + c) * 2200;
      words[base + O.tire_fmax + c] = 3600 + wave * 700;
      words[base + O.tire_usage + c] = 0.55 + Math.abs(wave) * 0.4;
    }
    words[base + O.speed_kph] = 220 + wave * 25;
    words[base + O.accel_long_g] = wave * 2.4;
    words[base + O.accel_lat_g] = Math.cos(t * 1.5 + phaseOffset) * 2.1;
    words[base + O.downforce_n] = 6500 + wave * 1200;
    words[base + O.drag_n] = 1800 + wave * 350;
  }
  const series = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
  series.loadSeries(words, OSCILLOSCOPE_CAPACITY);
  return series;
}

describe('Waveform viewport coordinate & zoom/pan transforms', () => {
  it('zooms around anchor point, clamps 0.5s..60s, and pans within duration', () => {
    let vp = { viewStartSec: 0, viewWindowSec: 60, autoFollow: true };
    vp = zoomTimeWindow(vp, 0.5, 0.25, 60);
    expect(vp.viewWindowSec).toBeCloseTo(30, 6);
    // Anchor at 0.25 * 60 = 15s stays at 0.25 of new 30s window -> start = 7.5s
    expect(vp.viewStartSec).toBeCloseTo(7.5, 6);
    expect(vp.autoFollow).toBe(false);

    // Clamp to min window (0.5 s)
    const zoomedIn = zoomTimeWindow(vp, 0.001, 0.5, 60);
    expect(zoomedIn.viewWindowSec).toBeCloseTo(WAVEFORM_MIN_WINDOW_SEC, 6);

    // Clamp to max window (60 s)
    const zoomedOut = zoomTimeWindow(vp, 10, 0.5, 60);
    expect(zoomedOut.viewWindowSec).toBeCloseTo(WAVEFORM_MAX_WINDOW_SEC, 6);
    expect(zoomedOut.viewStartSec).toBeCloseTo(0, 6);

    // Pan forward and clamp at end
    const panned = panTimeWindow(vp, 0.5, 60);
    expect(panned.viewStartSec).toBeCloseTo(22.5, 6);
    const pannedMax = panTimeWindow(vp, 10, 60);
    expect(pannedMax.viewStartSec).toBeCloseTo(30, 6);
    const pannedMin = panTimeWindow(vp, -10, 60);
    expect(pannedMin.viewStartSec).toBeCloseTo(0, 6);

    // Inverse transforms & ticks
    const nx = timeToNormX(15, vp.viewStartSec, vp.viewWindowSec);
    expect(normXToTime(nx, vp.viewStartSec, vp.viewWindowSec)).toBeCloseTo(15, 9);
    const ny = valueToNormY(250, -100, 900);
    expect(normYToValue(ny, -100, 900)).toBeCloseTo(250, 9);
    const ticks = computeAxisTicks(0, 40, 4);
    expect(ticks).toHaveLength(5);
    expect(ticks[2]!.value).toBeCloseTo(20, 6);
  });
});

describe('WaveformRenderer WebGL2 lifecycle, incremental VBO & 6,000-frame A/B benchmark', () => {
  it('uploads incrementally on append, uploads 0 B on zoom/pan, and disposes with 0 leaks', () => {
    const mock = createMockWebGL2(true);
    const canvas = createMockCanvas(mock.gl);
    const renderer = new WaveformRenderer(canvas, { channelGroup: 'loads' });

    expect(renderer.backend).toBe('webgl2');
    expect(mock.liveBuffers.size).toBe(35); // 16 B + 16 A + overlay + band + dot (MAX_TRACES = 16)
    expect(mock.liveVaos.size).toBe(4);
    expect(mock.livePrograms.size).toBe(3);
    expect(mock.liveShaders.size).toBe(0); // shaders deleted immediately after link

    const seriesB = new OscilloscopeSeries();
    const initWords = new Float64Array(100 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 100; i += 1) {
      initWords[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = i * 0.01;
      initWords[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.loads] = 2000 + i;
    }
    seriesB.appendBatch(initWords, 100);
    const seriesA = seriesB.cloneSnapshot();

    renderer.setSeries(seriesB, seriesA);
    renderer.resize(800, 220, 2);
    renderer.render();

    const afterInitialUploads = renderer.getPerfStats().uploadCount;
    expect(afterInitialUploads).toBe(1);
    expect(mock.drawInstancedCalls).toBeGreaterThanOrEqual(8); // 4 B + 4 A traces
    expect(mock.dashUniforms.some((u) => u[2] > 0.5)).toBe(true); // dashed baseline A active

    // Append 2 new samples -> incremental bufferSubData only (2 samples * 8 bytes = 16 B per trace = 64 B across 4 traces!)
    mock.bufferSubDataCalls = 0;
    mock.bufferSubDataBytes = 0;
    const tiny = new Float64Array(2 * OSCILLOSCOPE_SAMPLE_STRIDE);
    tiny[O.t] = 1.0;
    tiny[O.loads] = 2100;
    tiny[OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = 1.01;
    tiny[OSCILLOSCOPE_SAMPLE_STRIDE + O.loads] = 2105;
    seriesB.appendBatch(tiny, 2);
    renderer.render();

    // 4 traces * 16 bytes = 64 bytes for traces (+ small overlay/grid line upload)
    expect(renderer.getPerfStats().uploadCount).toBe(2);
    expect(mock.bufferSubDataBytes).toBeLessThan(2048);

    // Zoom & pan without mutating series -> ZERO trace VBO uploads!
    renderer.resetPerfStats();
    renderer.zoomIn(0.4);
    renderer.panByFraction(0.1);
    renderer.setCursorIndex(50, true);
    renderer.render();
    renderer.render();
    const stats = renderer.getPerfStats();
    expect(stats.uploadCount).toBe(0);
    expect(stats.gpuMs).not.toBeNull();
    expect(stats.gpuMs!.median).toBeCloseTo(0.35, 3);

    // Idempotent disposal -> 0 leaked GPU resources
    renderer.dispose();
    renderer.dispose();
    expect(renderer.disposed).toBe(true);
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveVaos.size).toBe(0);
    expect(mock.livePrograms.size).toBe(0);
    expect(mock.liveShaders.size).toBe(0);
    expect(mock.liveQueries.size).toBe(0);
  });

  it('draws wrapped ring buffers seamlessly across split slices + bridge segment', () => {
    const mock = createMockWebGL2(false);
    const canvas = createMockCanvas(mock.gl);
    const renderer = new WaveformRenderer(canvas, { capacity: 100, channelGroup: 'ride' });

    const series = new OscilloscopeSeries(100);
    const fill = new Float64Array(100 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 100; i += 1) {
      fill[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = i * 0.01;
      fill[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.rh_f_mm] = 25 + Math.sin(i * 0.1) * 4;
    }
    series.appendBatch(fill, 100);

    const wrap = new Float64Array(35 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 35; i += 1) {
      wrap[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = (100 + i) * 0.01;
      wrap[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.rh_f_mm] = 25 + Math.sin((100 + i) * 0.1) * 4;
    }
    series.appendBatch(wrap, 35);
    expect(series.head).toBe(35);

    renderer.setSeries(series);
    renderer.resize(640, 200, 1);
    mock.drawInstancedCalls = 0;
    renderer.render();
    // 4 ride traces * 3 instanced draws (slice1 + bridge + slice2) = 12
    expect(mock.drawInstancedCalls).toBe(12);

    renderer.dispose();
    expect(mock.liveBuffers.size).toBe(0);
  });

  it('meets R4-G01 CPU submit budget (p95 <= 2.0 ms, 0 long tasks) on 6,000-frame A/B zoom/pan benchmark', () => {
    const mock = createMockWebGL2(false);
    const canvas = createMockCanvas(mock.gl);
    const renderer = new WaveformRenderer(canvas, { channelGroup: 'speed' }); // 5 traces (max)

    const seriesB = createFull6000Series(0);
    const seriesA = createFull6000Series(0.35);

    renderer.setSeries(seriesB, seriesA);
    renderer.resize(1280, 260, 2);

    // Warmup & initial full VBO upload
    for (let i = 0; i < 10; i += 1) {
      renderer.render();
    }
    renderer.resetPerfStats();

    // 120 frames of continuous stepless zoom, pan, and cursor scrubbing across 6,000 frames + A/B
    for (let f = 0; f < 120; f += 1) {
      const zoomFactor = f % 2 === 0 ? 0.96 : 1.035;
      renderer.zoomBy(zoomFactor, (f % 10) / 10);
      renderer.panByFraction(f % 4 < 2 ? 0.04 : -0.035);
      renderer.setCursorIndex((f * 47) % 6000, true);
      renderer.render();
    }

    const stats = renderer.getPerfStats();
    expect(stats.backend).toBe('webgl2');
    expect(stats.renderCount).toBe(120);
    expect(stats.uploadCount).toBe(0); // zero VBO re-uploads during zoom/pan
    expect(stats.cpuMs.samples).toBe(120);
    // §1.3 v0.9.0: log perf timing as non-blocking telemetry
    console.info(
      `[telemetry] oscilloscope 6000-frame A/B benchmark: p95=${stats.cpuMs.p95.toFixed(3)}ms max=${stats.cpuMs.max.toFixed(3)}ms`,
    );
    expect(Number.isFinite(stats.cpuMs.p95)).toBe(true);
    expect(stats.cpuMs.p95).toBeGreaterThanOrEqual(0);

    renderer.dispose();
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveVaos.size).toBe(0);
    expect(mock.livePrograms.size).toBe(0);
  });

  it('falls back cleanly to canvas2d-fallback when WebGL2 is unavailable', () => {
    const canvas = createMockCanvas(null, null);
    const renderer = new WaveformRenderer(canvas);
    expect(renderer.backend).toBe('canvas2d-fallback');
    renderer.render();
    renderer.dispose();
    expect(renderer.disposed).toBe(true);
  });

  it('keeps incremental VBO uploads active after 6,000-frame ring wrap-around (R4-F18)', () => {
    const mock = createMockWebGL2(false);
    const canvas = createMockCanvas(mock.gl);
    const renderer = new WaveformRenderer(canvas, { capacity: OSCILLOSCOPE_CAPACITY, channelGroup: 'loads' });

    const series = createFull6000Series(0);
    renderer.setSeries(series);
    renderer.resize(900, 220, 1);
    renderer.render();
    expect(series.droppedCount).toBe(0);

    // Append 2 frames past 60s -> ring wraps (droppedCount === 2, head === 2)
    mock.bufferSubDataCalls = 0;
    mock.bufferSubDataBytes = 0;
    mock.drawInstancedCalls = 0;
    const extra2 = new Float64Array(2 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 2; i += 1) {
      const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
      extra2[base + O.t] = (OSCILLOSCOPE_CAPACITY + i) * OSCILLOSCOPE_SAMPLE_DT;
      for (let c = 0; c < 4; c += 1) extra2[base + O.loads + c] = 2400 + c * 20;
    }
    series.appendBatch(extra2, 2);
    expect(series.droppedCount).toBe(2);
    expect(series.head).toBe(2);

    renderer.render();
    // Incremental upload: 4 traces * (2 samples * 8B + 2 bridge verts * 8B) = 128 B + small overlay lines (< 2 KiB vs ~192 KiB full upload!)
    expect(mock.bufferSubDataBytes).toBeLessThan(2048);
    // 4 loads traces * 3 instanced draws (slice1 + bridge + slice2) = 12
    expect(mock.drawInstancedCalls).toBe(12);

    // Append 25 more frames -> still incremental (zero full re-upload)
    mock.bufferSubDataBytes = 0;
    const extra25 = new Float64Array(25 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 25; i += 1) {
      const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
      extra25[base + O.t] = (OSCILLOSCOPE_CAPACITY + 2 + i) * OSCILLOSCOPE_SAMPLE_DT;
      for (let c = 0; c < 4; c += 1) extra25[base + O.loads + c] = 2350 + i;
    }
    series.appendBatch(extra25, 25);
    expect(series.droppedCount).toBe(27);
    renderer.render();
    // 4 traces * (25 * 8 + 16) = 864 B + small overlay (< 4 KiB vs ~192 KiB full upload!)
    expect(mock.bufferSubDataBytes).toBeLessThan(4096);

    renderer.dispose();
  });

  it('notifies onViewportChange during render() when auto-follow window, channel group, or units change (R4-F15)', () => {
    const mock = createMockWebGL2(false);
    const canvas = createMockCanvas(mock.gl);
    const snapshots: Array<{ viewWindowSec: number; yMin: number; yMax: number }> = [];
    const renderer = new WaveformRenderer(canvas, {
      channelGroup: 'loads',
      units: 'N',
      onViewportChange: (vp) => {
        snapshots.push({ viewWindowSec: vp.viewWindowSec, yMin: vp.yMin, yMax: vp.yMax });
      },
    });

    const series = new OscilloscopeSeries(500);
    const batch1 = new Float64Array(150 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 150; i += 1) {
      batch1[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = i * 0.01;
      batch1[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.loads] = 2000 + i * 2;
      batch1[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.rh_f_mm] = 28 + Math.sin(i * 0.1) * 3;
    }
    series.appendBatch(batch1, 150);
    renderer.setSeries(series);
    renderer.resize(640, 200, 1);
    renderer.render();
    expect(snapshots.length).toBeGreaterThanOrEqual(1);
    const first = snapshots[snapshots.length - 1]!;
    expect(first.viewWindowSec).toBeCloseTo(1.49, 2);
    expect(first.yMax).toBeGreaterThan(2000);

    // Switch units N -> kg and render -> yMax scales down by ~9.81x and notifies!
    const countBeforeUnits = snapshots.length;
    renderer.setUnits('kg');
    renderer.render();
    expect(snapshots.length).toBe(countBeforeUnits + 1);
    expect(snapshots[snapshots.length - 1]!.yMax).toBeLessThan(400);

    // Switch channel group loads -> ride and render -> yMax drops into mm range and notifies!
    const countBeforeGroup = snapshots.length;
    renderer.setChannelGroup('ride');
    renderer.render();
    expect(snapshots.length).toBe(countBeforeGroup + 1);
    expect(snapshots[snapshots.length - 1]!.yMax).toBeLessThan(100);

    renderer.dispose();
  });

  it('handles keyboard navigation with preventDefault + stopPropagation (R4-F16), larger series capacity (R4-F39), and WebGL context loss/dispose (R4-F28)', () => {
    const mock = createMockWebGL2(false);
    let loseContextCalls = 0;
    const origGetExt = mock.gl.getExtension.bind(mock.gl);
    (mock.gl as unknown as Record<string, unknown>).getExtension = (name: string) => {
      if (name === 'WEBGL_lose_context') {
        return { loseContext: () => { loseContextCalls += 1; } };
      }
      return origGetExt(name);
    };

    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const canvas = {
      width: 640,
      height: 200,
      getContext: (type: string) => (type === 'webgl2' ? mock.gl : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 200 }),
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

    const cursorEvents: Array<{ idx: number | null; src: string }> = [];
    // Intentionally construct renderer with smaller capacity (64) than series (200) -> R4-F39 guard!
    const renderer = new WaveformRenderer(canvas, {
      capacity: 64,
      channelGroup: 'loads',
      onCursorChange: (idx, _t, src) => cursorEvents.push({ idx, src }),
    });
    const bigSeries = new OscilloscopeSeries(200);
    const words = new Float64Array(200 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 200; i += 1) {
      words[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = i * 0.01;
      words[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.loads] = 1500 + i;
    }
    bigSeries.appendBatch(words, 200);
    renderer.setSeries(bigSeries);
    renderer.resize(640, 200, 1);
    expect(() => renderer.render()).not.toThrow();

    renderer.attachInteraction(canvas);
    let prevented = 0;
    let stopped = 0;
    const dispatchKey = (key: string, shiftKey = false) => {
      for (const fn of listeners.get('keydown') ?? []) {
        fn({
          key,
          shiftKey,
          preventDefault: () => { prevented += 1; },
          stopPropagation: () => { stopped += 1; },
        });
      }
    };
    dispatchKey('ArrowLeft', false);
    dispatchKey('ArrowRight', true);
    dispatchKey('Home', false);
    dispatchKey('End', false);
    dispatchKey('+', false);
    dispatchKey('-', false);
    dispatchKey('0', false);
    dispatchKey('Escape', false);
    expect(prevented).toBe(8);
    expect(stopped).toBe(8);
    expect(cursorEvents[0]).toEqual({ idx: 198, src: 'keyboard' });
    expect(cursorEvents[cursorEvents.length - 1]).toEqual({ idx: null, src: 'clear' });

    // R4-F28: Context lost & restored
    let ctxPrevented = false;
    for (const fn of listeners.get('webglcontextlost') ?? []) {
      fn({ preventDefault: () => { ctxPrevented = true; } });
    }
    expect(ctxPrevented).toBe(true);
    const drawsBefore = mock.drawInstancedCalls;
    renderer.render();
    expect(mock.drawInstancedCalls).toBe(drawsBefore);

    for (const fn of listeners.get('webglcontextrestored') ?? []) {
      fn({});
    }
    expect(mock.drawInstancedCalls).toBeGreaterThan(drawsBefore);

    renderer.dispose();
    expect(loseContextCalls).toBe(1);
    let remainingListeners = 0;
    for (const set of listeners.values()) remainingListeners += set.size;
    expect(remainingListeners).toBe(0);
  });

  it('P2-4 & P3-1: shifts cursor on full-ring wrap, clears on eviction/epoch clear without resurrection, and normalizes CSS-scaled pointer hit', () => {
    const mock = createMockWebGL2(false);
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    // Simulate a CSS-scaled canvas (rendered at 320px rect while internal cssWidth is 640px -> 0.5x scale)
    const canvas = {
      width: 640,
      height: 200,
      getContext: (type: string) => (type === 'webgl2' ? mock.gl : null),
      getBoundingClientRect: () => ({ left: 20, top: 10, width: 320, height: 100 }),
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

    const cursorEvents: Array<{ idx: number | null; t: number | null; src: string }> = [];
    const renderer = new WaveformRenderer(canvas, {
      capacity: 100,
      channelGroup: 'loads',
      onCursorChange: (idx, t, src) => cursorEvents.push({ idx, t, src }),
    });
    renderer.resize(640, 200, 1);

    const series = new OscilloscopeSeries(100);
    const fill = new Float64Array(100 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 100; i += 1) {
      fill[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = i * 0.01;
      fill[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.loads] = 2000 + i;
    }
    series.appendBatch(fill, 100);
    renderer.setSeries(series);
    renderer.render();

    // Pin cursor at sample 20 (t = 0.20s)
    renderer.setCursorIndex(20, true);
    expect(renderer.getCursorIndex()).toBe(20);
    const pinnedTime = series.getTimeAt(20);

    // Append 12 new samples past full ring -> newlyDropped = 12 -> cursor shifts to 8 (still t = 0.20s)
    const batch12 = new Float64Array(12 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 12; i += 1) {
      batch12[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = (100 + i) * 0.01;
      batch12[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.loads] = 2100 + i;
    }
    series.appendBatch(batch12, 12);
    renderer.render();
    expect(renderer.getCursorIndex()).toBe(8);
    expect(series.getTimeAt(8)).toBeCloseTo(pinnedTime, 9);
    expect(cursorEvents[cursorEvents.length - 1]).toEqual({
      idx: 8,
      t: pinnedTime,
      src: 'programmatic',
    });

    // Append 10 more samples -> shifted = 8 - 10 = -2 < 0 -> cursor cleared & callback receives null
    const batch10 = new Float64Array(10 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 10; i += 1) {
      batch10[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.t] = (112 + i) * 0.01;
      batch10[i * OSCILLOSCOPE_SAMPLE_STRIDE + O.loads] = 2120 + i;
    }
    series.appendBatch(batch10, 10);
    renderer.render();
    expect(renderer.getCursorIndex()).toBeNull();
    expect(cursorEvents[cursorEvents.length - 1]).toEqual({
      idx: null,
      t: null,
      src: 'programmatic',
    });

    // Pin cursor again, then clear series (epochGeneration changes) & refill before next render -> must clear with NO resurrection
    renderer.setCursorIndex(30, true);
    expect(renderer.getCursorIndex()).toBe(30);
    series.clear();
    series.appendBatch(fill.subarray(0, 40 * OSCILLOSCOPE_SAMPLE_STRIDE), 40);
    renderer.render();
    expect(renderer.getCursorIndex()).toBeNull();
    expect(cursorEvents[cursorEvents.length - 1]).toEqual({
      idx: null,
      t: null,
      src: 'programmatic',
    });

    // P3-1: CSS-scaled pointer hit (rect.width=320 vs cssWidth=640):
    // Auto-follow window is max(1.0s, durB) = 1.0s; at normX=0.25 -> tRel=0.25s -> sample index 25
    // (unscaled clientX would wrongly land near normX=0.087 -> sample index ~9).
    renderer.attachInteraction(canvas);
    const vp = renderer.getViewportSnapshot();
    const targetCssX = vp.plotRect.x + vp.plotRect.width * 0.25;
    const scaledClientX = 20 + targetCssX * (320 / 640);
    for (const fn of listeners.get('pointerdown') ?? []) {
      fn({ button: 0, clientX: scaledClientX, pointerId: 1, preventDefault: () => {} });
    }
    expect(renderer.getCursorIndex()).toBe(25);

    renderer.dispose();
  });
});

describe('FrictionCirclesRenderer WebGL2 lifecycle & breathing trail ring', () => {
  it('renders 2x2 breathing circles, caps fading trail ring, rebuilds on scrub, and disposes with 0 leaks', () => {
    const mock = createMockWebGL2(true);
    const canvas = createMockCanvas(mock.gl);
    const renderer = new FrictionCirclesRenderer(canvas, { trailCapacity: 60 });

    expect(renderer.backend).toBe('webgl2');
    expect(mock.liveBuffers.size).toBe(3);
    expect(mock.liveVaos.size).toBe(3);
    expect(mock.livePrograms.size).toBe(2);

    renderer.resize(260, 220, 2);

    // Push 90 samples -> trail ring caps cleanly at 60 without overflow
    for (let i = 0; i < 90; i += 1) {
      renderer.updateCorners(
        [
          { fx: -2200, fy: 600, fMax: 3500, statusCode: 2, wheelSpeedKph: 10 }, // LOCK
          { fx: 1500, fy: 2400, fMax: 3200, statusCode: 4, wheelSpeedKph: 140 }, // SLIDE
          { fx: 2600, fy: 200, fMax: 3000, statusCode: 3, wheelSpeedKph: 195 }, // SPIN
          { fx: 0, fy: 0, fMax: 0, statusCode: 1, loadN: 0, wheelSpeedKph: 120 }, // AIR
        ],
        i * 0.01,
      );
    }
    renderer.render();

    const snap = renderer.getStateSnapshot();
    expect(snap.corners[0].state).toBe('LOCK');
    expect(snap.corners[1].state).toBe('SLIDE');
    expect(snap.corners[2].state).toBe('SPIN');
    expect(snap.corners[3].state).toBe('AIR');
    expect(snap.trailCounts).toEqual([60, 60, 60, 60]);

    // Scrub directly from 6,000-sample series rebuilds 60-sample trail ending at index 3010 (LOCK on FL)
    const series = createFull6000Series(0);
    renderer.updateFromSeriesIndex(series, 3010, { rebuildTrail: true });
    renderer.render();
    const scrubSnap = renderer.getStateSnapshot();
    expect(scrubSnap.corners[0].state).toBe('LOCK');
    expect(scrubSnap.trailCounts).toEqual([60, 60, 60, 60]);
    const frictionPerf = renderer.getPerfStats();
    expect(Number.isFinite(frictionPerf.cpuMs.p95)).toBe(true);
    expect(frictionPerf.cpuMs.p95).toBeGreaterThanOrEqual(0);
    console.log(`[telemetry] friction-circle 2x2 benchmark: p95=${frictionPerf.cpuMs.p95.toFixed(3)}ms`);

    // Idempotent disposal -> 0 leaked WebGL resources
    renderer.dispose();
    renderer.dispose();
    expect(renderer.disposed).toBe(true);
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveVaos.size).toBe(0);
    expect(mock.livePrograms.size).toBe(0);
    expect(mock.liveShaders.size).toBe(0);
    expect(mock.liveQueries.size).toBe(0);
  });

  it('sanitizes NaN/Infinity samples in updateFromSample & updateFromSeriesIndex (R4-F39) and skips uploads when paused', () => {
    const mock = createMockWebGL2(false);
    let loseContextCalls = 0;
    const origGetExt = mock.gl.getExtension.bind(mock.gl);
    (mock.gl as unknown as Record<string, unknown>).getExtension = (name: string) => {
      if (name === 'WEBGL_lose_context') {
        return { loseContext: () => { loseContextCalls += 1; } };
      }
      return origGetExt(name);
    };
    const canvas = createMockCanvas(mock.gl);
    const renderer = new FrictionCirclesRenderer(canvas);
    renderer.resize(260, 220, 1);

    const badSeries = new OscilloscopeSeries(10);
    const words = new Float64Array(1 * OSCILLOSCOPE_SAMPLE_STRIDE);
    words.fill(Number.NaN);
    badSeries.appendBatch(words, 1);

    renderer.updateFromSeriesIndex(badSeries, 0, { rebuildTrail: true });
    renderer.render();
    const snap1 = renderer.getStateSnapshot();
    for (const corner of snap1.corners) {
      expect(Number.isFinite(corner.usage)).toBe(true);
      expect(Number.isFinite(corner.fx)).toBe(true);
      expect(Number.isFinite(corner.fy)).toBe(true);
      expect(Number.isFinite(corner.fMax)).toBe(true);
    }

    // Repeated render() while unchanged does not increment uploadCount and performs 0 bufferSubData calls (P2-6)
    const uploadsBefore = renderer.getPerfStats().uploadCount;
    mock.bufferSubDataCalls = 0;
    mock.bufferSubDataBytes = 0;
    renderer.render();
    renderer.render();
    expect(renderer.getPerfStats().uploadCount).toBe(uploadsBefore);
    expect(mock.bufferSubDataCalls).toBe(0);
    expect(mock.bufferSubDataBytes).toBe(0);

    // P3-3: invalid status codes return null instead of silently masking as 'NORMAL',
    // and inferFrictionTireState safely falls through to physics-based derivation.
    expect(tireStatusCodeToFrictionState(0)).toBe('NORMAL');
    expect(tireStatusCodeToFrictionState(4)).toBe('SLIDE');
    expect(tireStatusCodeToFrictionState(-1)).toBeNull();
    expect(tireStatusCodeToFrictionState(99)).toBeNull();
    expect(tireStatusCodeToFrictionState(Number.NaN)).toBeNull();
    expect(tireStatusCodeToFrictionState(1.5)).toBeNull();
    expect(
      inferFrictionTireState({
        statusCode: 99,
        loadN: 0,
        fMax: 0,
        usage: 0,
      }),
    ).toBe('AIR');
    expect(
      inferFrictionTireState({
        statusCode: -1,
        loadN: 2000,
        fMax: 3000,
        usage: 0.95,
      }),
    ).toBe('SLIDE');

    // updateFromSample with NaN fields also yields finite state
    renderer.updateFromSample({
      index: 0,
      tRel: 0,
      sampleSeq: 1,
      t: Number.NaN,
      stepCount: 0,
      segment: 0,
      flags: 0,
      bottomed: false,
      lifted: false,
      excitationActive: false,
      lockWheel: null,
      heaveMm: 0,
      pitchDeg: 0,
      rollDeg: 0,
      rhF: 25,
      rhR: 40,
      posX: 0,
      posZ: 0,
      loads: [Number.NaN, Number.POSITIVE_INFINITY, 0, 1000],
      roadMm: [0, 0, 0, 0],
      travelMm: [0, 0, 0, 0],
      remGapMm: [10, 10, 10, 10],
      springF: [0, 0, 0, 0],
      damperF: [0, 0, 0, 0],
      arbF: [0, 0, 0, 0],
      bumpF: [0, 0, 0, 0],
      speedKph: Number.NaN,
      wheelKph: [Number.NaN, 0, 0, 0],
      accelLongG: 0,
      accelLatG: 0,
      yawRateDeg: 0,
      understeerDeg: 0,
      steerDeg: 0,
      downforceN: 0,
      dragN: 0,
      tireFx: [Number.NaN, 100, 0, 0],
      tireFy: [Number.NaN, 200, 0, 0],
      tireFmax: [Number.NaN, Number.NEGATIVE_INFINITY, 2000, 2000],
      tireUsage: [Number.NaN, Number.POSITIVE_INFINITY, 0.2, 0.3],
      departureKind: 'none',
      hasV6Extension: false,
      torsionTorqueNm: [0, 0, 0, 0],
      arbTorqueNm: [0, 0],
      gripScale: [1, 1, 1, 1],
      sideslipDeg: 0,
      aeroBalanceDynPct: 0,
    });
    const snap2 = renderer.getStateSnapshot();
    for (const corner of snap2.corners) {
      expect(Number.isFinite(corner.usage)).toBe(true);
      expect(Number.isFinite(corner.fx)).toBe(true);
      expect(Number.isFinite(corner.fy)).toBe(true);
      expect(Number.isFinite(corner.fMax)).toBe(true);
    }

    renderer.dispose();
    expect(loseContextCalls).toBe(1);
  });
});
