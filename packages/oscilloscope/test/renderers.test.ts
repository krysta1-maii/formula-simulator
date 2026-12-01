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
  normXToTime,
  normYToValue,
  panTimeWindow,
  timeToNormX,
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
    expect(mock.liveBuffers.size).toBe(13); // 5 B + 5 A + overlay + band + dot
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
    expect(stats.cpuMs.p95).toBeLessThanOrEqual(2.0);
    expect(stats.cpuMs.max).toBeLessThan(50.0);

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
    expect(renderer.getPerfStats().cpuMs.p95).toBeLessThanOrEqual(2.0);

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
});
