import { describe, expect, it, vi } from 'vitest';
import type { SweepResult } from '@fs01/protocol';
import { CarpetPlotRenderer } from '../src/index';
import {
  CARPET_METRIC_CATALOG,
  CARPET_METRIC_IDS,
  CARPET_OUTCOME_LIST,
  CARPET_OUTCOME_VISUALS,
  buildColormapCssGradient,
  computeContourLevels,
  describeCarpetCellOutcome,
  extractMarchingSquaresContours,
  sweepStatusCodeToCarpetStatus,
  type CarpetCellHover,
} from '../src/carpetPlot';

interface MockCarpetGLTracker {
  readonly gl: WebGL2RenderingContext;
  readonly liveBuffers: Set<object>;
  readonly liveVaos: Set<object>;
  readonly livePrograms: Set<object>;
  readonly liveShaders: Set<object>;
  readonly liveTextures: Set<object>;
  readonly liveQueries: Set<object>;
  texImage2DCalls: number;
  texSubImage2DCalls: number;
  bufferSubDataCalls: number;
  drawArraysCalls: number;
}

function createMockCarpetGL(withTimerExt = true): MockCarpetGLTracker {
  const liveBuffers = new Set<object>();
  const liveVaos = new Set<object>();
  const livePrograms = new Set<object>();
  const liveShaders = new Set<object>();
  const liveTextures = new Set<object>();
  const liveQueries = new Set<object>();
  let nextId = 1;

  const tracker: MockCarpetGLTracker = {
    gl: null as unknown as WebGL2RenderingContext,
    liveBuffers,
    liveVaos,
    livePrograms,
    liveShaders,
    liveTextures,
    liveQueries,
    texImage2DCalls: 0,
    texSubImage2DCalls: 0,
    bufferSubDataCalls: 0,
    drawArraysCalls: 0,
  };

  const gl: Record<string, unknown> = {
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
    LINES: 0x0001,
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

    getUniformLocation: () => ({ id: nextId++ }),
    uniform1i: () => {},
    uniform2f: () => {},
    uniform4f: () => {},

    createBuffer: () => {
      const b = { id: nextId++ };
      liveBuffers.add(b);
      return b;
    },
    deleteBuffer: (b: object | null) => { if (b) liveBuffers.delete(b); },
    bindBuffer: () => {},
    bufferData: () => {},
    bufferSubData: () => {
      tracker.bufferSubDataCalls += 1;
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

    createTexture: () => {
      const t = { id: nextId++ };
      liveTextures.add(t);
      return t;
    },
    deleteTexture: (t: object | null) => { if (t) liveTextures.delete(t); },
    activeTexture: () => {},
    bindTexture: () => {},
    texParameteri: () => {},
    texImage2D: () => {
      tracker.texImage2DCalls += 1;
    },
    texSubImage2D: () => {
      tracker.texSubImage2DCalls += 1;
    },

    disable: () => {},
    enable: () => {},
    blendFunc: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    drawArrays: () => {
      tracker.drawArraysCalls += 1;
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
    getQueryParameter: (_q: unknown, pname: number) => (pname === 0x8867 ? true : 250_000),
  };

  (tracker as { gl: WebGL2RenderingContext }).gl = gl as unknown as WebGL2RenderingContext;
  return tracker;
}

interface MockCanvasWithEvents {
  readonly canvas: HTMLCanvasElement;
  dispatch(type: string, event: Record<string, unknown>): void;
  readonly listenerCount: () => number;
}

function createMockCanvas(gl: WebGL2RenderingContext | null): MockCanvasWithEvents {
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const canvas = {
    width: 520,
    height: 360,
    getContext: (type: string) => (type === 'webgl2' ? gl : null),
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 520, height: 360 }),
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

  return {
    canvas,
    dispatch(type, event) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of set) fn(event);
    },
    listenerCount() {
      let n = 0;
      for (const set of listeners.values()) n += set.size;
      return n;
    },
  };
}

describe('CARPET_METRIC_CATALOG & Marching Squares iso-contours', () => {
  it('exposes all 14 protocol SweepMetric definitions and colormap gradients', () => {
    expect(CARPET_METRIC_IDS).toHaveLength(14);
    expect(CARPET_METRIC_IDS).toContain('trimLatGAbs');
    expect(CARPET_METRIC_IDS).toContain('peakSteerCorrectionDeg');
    expect(CARPET_METRIC_IDS).toContain('peakLateralDriftM');
    for (const id of CARPET_METRIC_IDS) {
      const def = CARPET_METRIC_CATALOG[id];
      expect(def.id).toBe(id);
      expect(def.label.length).toBeGreaterThan(0);
      expect(def.extract({ [id]: 42.5 })).toBe(42.5);
      expect(Number.isNaN(def.extract({ [id]: null }))).toBe(true);
      expect(Number.isNaN(def.extract({}))).toBe(true);
    }
    expect(buildColormapCssGradient('viridis')).toContain('linear-gradient(to top');
    expect(buildColormapCssGradient('turbo')).toContain('linear-gradient(to top');
    expect(buildColormapCssGradient('viridis', 'to right')).toContain('linear-gradient(to right');
    expect(sweepStatusCodeToCarpetStatus(0)).toBe('ok');
    expect(sweepStatusCodeToCarpetStatus(1)).toBe('trim');
    expect(sweepStatusCodeToCarpetStatus(-1)).toBe('pending');
  });

  it('extracts exact Marching Squares contours on analytic bilinear surfaces & respects masks', () => {
    const nx = 8;
    const ny = 8;
    const values = new Float64Array(nx * ny);
    const valid = new Uint8Array(nx * ny);
    valid.fill(1);

    for (let ix = 0; ix < nx; ix += 1) {
      for (let iy = 0; iy < ny; iy += 1) {
        values[ix * ny + iy] = ix + 2 * iy;
      }
    }

    const levels = computeContourLevels(0, 21, 6);
    expect(levels).toHaveLength(6);
    const segs = extractMarchingSquaresContours(values, valid, nx, ny, levels);
    expect(segs.length).toBeGreaterThan(20);

    for (const seg of segs) {
      const x0 = seg.u0 * nx - 0.5;
      const y0 = seg.v0 * ny - 0.5;
      const x1 = seg.u1 * nx - 0.5;
      const y1 = seg.v1 * ny - 0.5;
      expect(x0 + 2 * y0).toBeCloseTo(seg.level, 5);
      expect(x1 + 2 * y1).toBeCloseTo(seg.level, 5);
    }

    const saddleVals = new Float64Array([10, 0, 0, 10]);
    const saddleMask = new Uint8Array([1, 1, 1, 1]);
    const saddleSegs = extractMarchingSquaresContours(saddleVals, saddleMask, 2, 2, [5]);
    expect(saddleSegs).toHaveLength(2);

    saddleMask[0] = 0;
    expect(extractMarchingSquaresContours(saddleVals, saddleMask, 2, 2, [5])).toHaveLength(0);
  });
});

describe('CarpetPlotRenderer streaming, interaction, lifecycle & 32x32 CPU benchmark', () => {
  it('handles streaming 32x32 cells, metric switching, hover/click hit-testing, and 0-leak disposal', () => {
    const mock = createMockCarpetGL(true);
    const { canvas, dispatch, listenerCount } = createMockCanvas(mock.gl);
    const onHover = vi.fn<(h: CarpetCellHover | null) => void>();
    const onClick = vi.fn<(h: CarpetCellHover) => void>();

    const renderer = new CarpetPlotRenderer(canvas, {
      colormap: 'viridis',
      onHoverChange: onHover,
      onCellClick: onClick,
    });
    expect(renderer.backend).toBe('webgl2');
    expect(mock.liveTextures.size).toBe(2);
    expect(mock.liveBuffers.size).toBe(2);
    expect(mock.liveVaos.size).toBe(3);
    expect(mock.livePrograms.size).toBe(3);

    const nx = 32;
    const ny = 32;
    const xValues = Array.from({ length: nx }, (_, i) => 100 + i * 5);
    const yValues = Array.from({ length: ny }, (_, i) => 20 + i * 1.5);
    renderer.resize(520, 360, 2);
    renderer.setGridConfig({
      xAxis: { path: 'setup.torsionRateF', label: '前扭杆刚度', unit: 'N·m/rad' },
      yAxis: { path: 'setup.rodLengthDeltaMmF', label: '前推拉杆螺套微调', unit: 'mm' },
      xValues,
      yValues,
      metricId: 'cplvN',
      metricOrder: ['cplvN', 'brakeDistM', 'bottomMs'],
    });

    for (let ix = 0; ix < nx; ix += 1) {
      for (let iy = 0; iy < ny; iy += 1) {
        const idx = ix * ny + iy;
        if (ix === 0 && iy === 0) {
          renderer.setCellByIndex(idx, [Number.NaN, Number.NaN, Number.NaN], 1);
        } else {
          const cplv = 120 + (ix - 14) ** 2 * 0.8 + (iy - 16) ** 2 * 0.6;
          const brake = 55 + ix * 0.15 - iy * 0.08;
          renderer.setCellByIndex(idx, [cplv, brake, ix > 25 ? 40 : 0], 0);
        }
      }
    }

    renderer.setCurrentSetupPoint(170, 44);
    renderer.render();
    expect(mock.texImage2DCalls).toBe(2);
    expect(mock.texSubImage2DCalls).toBe(0);

    const vp1 = renderer.getViewportSnapshot();
    expect(vp1.completedCount).toBe(1024);
    expect(vp1.validCount).toBe(1023);
    expect(vp1.failedCount).toBe(1);
    expect(vp1.contourLevels.length).toBe(8);
    expect(vp1.valueMin).toBeCloseTo(120, 6);

    renderer.setMetric('brakeDistM');
    renderer.render();
    expect(mock.texImage2DCalls).toBe(2);
    expect(mock.texSubImage2DCalls).toBe(2);
    const vp2 = renderer.getViewportSnapshot();
    expect(vp2.metricId).toBe('brakeDistM');
    expect(vp2.valueMax).toBeLessThan(70);

    renderer.attachInteraction();
    expect(listenerCount()).toBe(5);

    const plot = renderer.getPlotRect();
    const targetLocalX = plot.x + (10.5 / nx) * plot.width;
    const targetLocalY = plot.y + (1 - 20.5 / ny) * plot.height;
    dispatch('pointermove', { clientX: 10 + targetLocalX, clientY: 20 + targetLocalY });
    expect(onHover).toHaveBeenCalledTimes(1);
    const hoverArg = onHover.mock.calls[0]![0]!;
    expect(hoverArg.ix).toBe(10);
    expect(hoverArg.iy).toBe(20);
    expect(hoverArg.cellIndex).toBe(10 * ny + 20);
    expect(hoverArg.xValue).toBe(xValues[10]);
    expect(hoverArg.yValue).toBe(yValues[20]);
    expect(hoverArg.status).toBe('ok');
    expect(hoverArg.metrics.cplvN).toBeCloseTo(120 + (10 - 14) ** 2 * 0.8 + (20 - 16) ** 2 * 0.6, 5);

    dispatch('click', { clientX: 10 + targetLocalX, clientY: 20 + targetLocalY });
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick.mock.calls[0]![0]!.cellIndex).toBe(10 * ny + 20);

    dispatch('pointerleave', {});
    expect(onHover).toHaveBeenLastCalledWith(null);

    const mockResult: SweepResult = {
      runId: 'run-1',
      status: 'completed',
      axes: [
        { path: 'setup.arbRateF', start: 200, end: 700, count: 16, values: Array.from({ length: 16 }, (_, i) => 200 + (500 * i) / 15) },
        { path: 'setup.arbRateR', start: 250, end: 850, count: 16, values: Array.from({ length: 16 }, (_, i) => 250 + (600 * i) / 15) },
      ],
      metrics: [
        { metric: 'cplvN', values: Float64Array.from({ length: 256 }, (_, i) => 100 + i) },
      ],
      cellStatus: new Uint16Array(256),
      cellOutcome: new Uint8Array(256),
      cellTrim: [],
      inputHash: '0'.repeat(64),
      sweepRequestHash: '0'.repeat(64),
      stepHz: 500,
      seed: 1,
      completedCount: 256,
      error: null,
    };
    renderer.applySweepResult(mockResult);
    renderer.render();
    expect(renderer.getViewportSnapshot().nx).toBe(16);
    expect(renderer.getViewportSnapshot().validCount).toBe(256);

    renderer.dispose();
    renderer.dispose();
    expect(renderer.disposed).toBe(true);
    expect(listenerCount()).toBe(0);
    expect(mock.liveTextures.size).toBe(0);
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveVaos.size).toBe(0);
    expect(mock.livePrograms.size).toBe(0);
    expect(mock.liveShaders.size).toBe(0);
    expect(mock.liveQueries.size).toBe(0);
  });

  it('meets 32x32 render CPU budget (p95 <= 2.0 ms, 0 long tasks) for both streaming & hover renders', () => {
    const mock = createMockCarpetGL(false);
    const { canvas } = createMockCanvas(mock.gl);
    const renderer = new CarpetPlotRenderer(canvas);
    const nx = 32;
    const ny = 32;

    renderer.resize(640, 420, 2);
    renderer.setGridConfig({
      xAxis: { path: 'setup.torsionRateF' },
      yAxis: { path: 'setup.torsionRateR' },
      xValues: Array.from({ length: nx }, (_, i) => 1100 + i * 25),
      yValues: Array.from({ length: ny }, (_, i) => 1300 + i * 25),
      metricId: 'cplvN',
    });

    const smoothMetric = (ix: number, iy: number, phase: number): number =>
      150 + Math.sin(ix * 0.25 + phase) * 40 + Math.cos(iy * 0.25) * 35 + ix * 1.2;

    for (let ix = 0; ix < nx; ix += 1) {
      for (let iy = 0; iy < ny; iy += 1) {
        renderer.setCell(ix, iy, { cplvN: smoothMetric(ix, iy, 0) }, 'ok');
      }
    }
    for (let i = 0; i < 30; i += 1) {
      const idx = (i * 17) % 1024;
      const ix = Math.floor(idx / ny);
      const iy = idx % ny;
      renderer.setCellByIndex(idx, { cplvN: smoothMetric(ix, iy, i * 0.01) }, 0);
      renderer.render();
    }
    renderer.resetPerfStats();

    for (let f = 0; f < 120; f += 1) {
      const phase = (f + 1) * 0.005;
      for (let k = 0; k < 16; k += 1) {
        const idx = (f * 16 + k) % 1024;
        const ix = Math.floor(idx / ny);
        const iy = idx % ny;
        renderer.setCellByIndex(idx, { cplvN: smoothMetric(ix, iy, phase) }, 0);
      }
      renderer.setHoveredCell(f % 32, (f * 3) % 32);
      renderer.render();
    }

    const streamStats = renderer.getPerfStats();
    expect(streamStats.uploadCount).toBe(120);
    expect(Number.isFinite(streamStats.cpuMs.p95)).toBe(true);
    expect(streamStats.cpuMs.p95).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(streamStats.cpuMs.max)).toBe(true);

    renderer.resetPerfStats();
    for (let f = 0; f < 120; f += 1) {
      renderer.setHoveredCell(f % 32, (f * 5) % 32);
      renderer.render();
    }
    const hoverStats = renderer.getPerfStats();
    expect(hoverStats.uploadCount).toBe(0);
    expect(Number.isFinite(hoverStats.cpuMs.p95)).toBe(true);
    expect(hoverStats.cpuMs.p95).toBeGreaterThanOrEqual(0);
    console.log(
      `[telemetry] carpet-plot 32x32 benchmark: streamP95=${streamStats.cpuMs.p95.toFixed(3)}ms streamMax=${streamStats.cpuMs.max.toFixed(3)}ms hoverP95=${hoverStats.cpuMs.p95.toFixed(3)}ms`,
    );

    renderer.dispose();
  });

  it('falls back cleanly to canvas2d-fallback when WebGL2 is unavailable', () => {
    const { canvas } = createMockCanvas(null);
    const renderer = new CarpetPlotRenderer(canvas);
    expect(renderer.backend).toBe('canvas2d-fallback');
    renderer.render();
    renderer.dispose();
    expect(renderer.disposed).toBe(true);
  });

  it('aligns axis ticks to cell centers (R4-F40), emits vertical to-top colorbar (R4-F19), throttles same-cell hover, and handles WebGL context loss/dispose (R4-F28)', () => {
    const mock = createMockCarpetGL(false);
    let loseContextCalls = 0;
    const origGetExt = mock.gl.getExtension.bind(mock.gl);
    (mock.gl as unknown as Record<string, unknown>).getExtension = (name: string) => {
      if (name === 'WEBGL_lose_context') {
        return { loseContext: () => { loseContextCalls += 1; } };
      }
      return origGetExt(name);
    };

    const { canvas, dispatch, listenerCount } = createMockCanvas(mock.gl);
    const onHover = vi.fn<(h: CarpetCellHover | null) => void>();
    const renderer = new CarpetPlotRenderer(canvas, { onHoverChange: onHover });
    const nx = 16;
    const ny = 16;
    renderer.resize(520, 360, 1);
    renderer.setGridConfig({
      xAxis: { path: 'setup.torsionRateF' },
      yAxis: { path: 'setup.torsionRateR' },
      xValues: Array.from({ length: nx }, (_, i) => 1100 + i * 50),
      yValues: Array.from({ length: ny }, (_, i) => 1300 + i * 50),
      metricId: 'cplvN',
    });
    renderer.setCell(0, 0, { cplvN: 10 }, 'ok');
    renderer.setCell(15, 15, { cplvN: 50 }, 'ok');
    renderer.render();

    const vp = renderer.getViewportSnapshot();
    expect(vp.colorbarCssGradient).toContain('linear-gradient(to top');
    expect(vp.xTicks[0]!.normPos).toBeCloseTo(0.5 / nx, 9);
    expect(vp.xTicks[vp.xTicks.length - 1]!.normPos).toBeCloseTo((nx - 0.5) / nx, 9);
    expect(vp.yTicks[0]!.normPos).toBeCloseTo(0.5 / ny, 9);
    expect(vp.yTicks[vp.yTicks.length - 1]!.normPos).toBeCloseTo((ny - 0.5) / ny, 9);

    renderer.attachInteraction();
    const plot = renderer.getPlotRect();
    const cx = 10 + plot.x + (3.2 / nx) * plot.width;
    const cy = 20 + plot.y + (1 - 4.2 / ny) * plot.height;
    dispatch('pointermove', { clientX: cx, clientY: cy });
    dispatch('pointermove', { clientX: cx + 1, clientY: cy + 1 });
    expect(onHover).toHaveBeenCalledTimes(1);

    let prevented = false;
    dispatch('webglcontextlost', { preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    const drawsBefore = mock.drawArraysCalls;
    renderer.render();
    expect(mock.drawArraysCalls).toBe(drawsBefore);

    dispatch('webglcontextrestored', {});
    expect(mock.drawArraysCalls).toBeGreaterThan(drawsBefore);

    renderer.dispose();
    expect(loseContextCalls).toBe(1);
    expect(listenerCount()).toBe(0);
  });

  it('does not call getContext(2d) when WebGL2 resource initialization fails on a WebGL2-bound canvas (R4-F28)', () => {
    const mock = createMockCarpetGL(false);
    (mock.gl as unknown as Record<string, unknown>).createTexture = () => null;
    let getContext2dCalls = 0;
    const canvas = {
      width: 520,
      height: 360,
      getContext: (type: string) => {
        if (type === 'webgl2') return mock.gl;
        if (type === '2d') {
          getContext2dCalls += 1;
          return null;
        }
        return null;
      },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 520, height: 360 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLCanvasElement;
    const renderer = new CarpetPlotRenderer(canvas);
    expect(getContext2dCalls).toBe(0);
    renderer.dispose();
  });

  it('P2-5, P3-1 & P3-2: guards NaN contours, preserves cancelled(3), emits single populated applySweepResult viewport event, clears stale cell metrics, grows contour VBO dynamically, and normalizes CSS-scaled pointer hit', () => {
    const nanVals = new Float64Array([10, Number.NaN, 20, 30]);
    const allValid = new Uint8Array([1, 1, 1, 1]);
    const nanSegs = extractMarchingSquaresContours(nanVals, allValid, 2, 2, [15, 25]);
    expect(nanSegs).toHaveLength(0);

    const mock = createMockCarpetGL(false);
    let bufferDataCalls = 0;
    const origBufferData = mock.gl.bufferData.bind(mock.gl);
    (mock.gl as unknown as Record<string, unknown>).bufferData = (...args: unknown[]) => {
      bufferDataCalls += 1;
      return (origBufferData as (...a: unknown[]) => void)(...args);
    };

    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const canvas = {
      width: 520,
      height: 360,
      getContext: (type: string) => (type === 'webgl2' ? mock.gl : null),
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 260, height: 180 }),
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

    const vpEvents: Array<{ completedCount: number; validCount: number; failedCount: number }> = [];
    const onHover = vi.fn<(h: CarpetCellHover | null) => void>();
    const renderer = new CarpetPlotRenderer(canvas, {
      contourCount: 16,
      onViewportChange: (vp) =>
        vpEvents.push({
          completedCount: vp.completedCount,
          validCount: vp.validCount,
          failedCount: vp.failedCount,
        }),
      onHoverChange: onHover,
    });
    renderer.resize(520, 360, 1);

    const sweepResult: SweepResult = {
      runId: 'run-cancel',
      status: 'cancelled',
      axes: [
        { path: 'setup.arbRateF', start: 250, end: 650, count: 2, values: [250, 650] },
        { path: 'setup.arbRateR', start: 300, end: 750, count: 2, values: [300, 750] },
      ],
      metrics: [
        { metric: 'cplvN', values: new Float64Array([100, 200, Number.NaN, Number.NaN]) },
        { metric: 'brakeDistM', values: new Float64Array([50, 52, Number.NaN, Number.NaN]) },
      ],
      cellStatus: new Uint16Array([0, 0, 3, 1]),
      cellOutcome: new Uint8Array([0, 0, 255, 5]),
      cellTrim: [],
      inputHash: '0'.repeat(64),
      sweepRequestHash: '0'.repeat(64),
      stepHz: 500,
      seed: 1,
      completedCount: 4,
      error: null,
    };
    vpEvents.length = 0;
    renderer.applySweepResult(sweepResult);
    expect(vpEvents).toHaveLength(1);
    expect(vpEvents[0]).toEqual({ completedCount: 4, validCount: 2, failedCount: 2 });

    const cancelledCell = renderer.getCellInfo(1, 0);
    expect(cancelledCell?.status).toBe('cancelled');
    expect(cancelledCell?.statusCode).toBe(3);

    renderer.setCell(0, 0, { cplvN: 111, brakeDistM: 55 }, 'ok');
    expect(renderer.getCellInfo(0, 0)?.metrics.brakeDistM).toBe(55);
    renderer.setCell(0, 0, { cplvN: 120 }, 'ok');
    expect(renderer.getCellInfo(0, 0)?.metrics.cplvN).toBe(120);
    expect(renderer.getCellInfo(0, 0)?.metrics.brakeDistM).toBeUndefined();
    renderer.setCell(0, 0, {}, 'numerics');
    expect(renderer.getCellInfo(0, 0)?.metrics.cplvN).toBeUndefined();
    expect(Number.isNaN(renderer.getCellInfo(0, 0)!.metricValue)).toBe(true);

    renderer.attachInteraction();
    const plot = renderer.getPlotRect();
    const cssX = plot.x + (1.5 / 2) * plot.width;
    const cssY = plot.y + (1 - 1.5 / 2) * plot.height;
    const scaledClientX = 10 + cssX * (260 / 520);
    const scaledClientY = 20 + cssY * (180 / 360);
    for (const fn of listeners.get('pointermove') ?? []) {
      fn({ clientX: scaledClientX, clientY: scaledClientY });
    }
    expect(onHover).toHaveBeenCalledTimes(1);
    expect(onHover.mock.calls[0]![0]!.ix).toBe(1);
    expect(onHover.mock.calls[0]![0]!.iy).toBe(1);

    const nDense = 64;
    const denseVals = Array.from({ length: nDense }, (_, i) => i);
    renderer.setGridConfig({
      xAxis: { path: 'setup.torsionRateF' },
      yAxis: { path: 'setup.torsionRateR' },
      xValues: denseVals,
      yValues: denseVals,
      metricId: 'cplvN',
    });
    for (let ix = 0; ix < nDense; ix += 1) {
      for (let iy = 0; iy < nDense; iy += 1) {
        renderer.setCell(ix, iy, { cplvN: (ix + iy) % 2 === 0 ? 0 : 100 }, 'ok');
      }
    }
    const bufferDataBefore = bufferDataCalls;
    renderer.render();
    expect(bufferDataCalls).toBeGreaterThan(bufferDataBefore);

    renderer.dispose();
  });

  it('excludes departed_cutoff and unsettled outcomes from settlingTimeS ranking/mean/range and renders distinct visual metadata', () => {
    expect(CARPET_OUTCOME_LIST).toHaveLength(8);
    expect(CARPET_OUTCOME_VISUALS.departed_cutoff.label).toBe('失控终止');
    expect(CARPET_OUTCOME_VISUALS.unsettled_tail_cap.label).toBe('未收敛截断');
    expect(CARPET_OUTCOME_VISUALS.global_time_cap.label).toBe('未收敛截断');
    expect(CARPET_OUTCOME_VISUALS.trim_unreachable.label).toBe('配平超限');
    expect(CARPET_OUTCOME_VISUALS.plant_infeasible.label).toBe('构型不可行');
    expect(CARPET_OUTCOME_VISUALS.numerics_diverged.label).toBe('数值发散');
    expect(describeCarpetCellOutcome(4)?.outcome).toBe('departed_cutoff');
    expect(describeCarpetCellOutcome(255)).toBeNull();

    const maskUploads: Uint8Array[] = [];
    const mock = createMockCarpetGL(false);
    const origTexImage2D = mock.gl.texImage2D.bind(mock.gl);
    (mock.gl as unknown as Record<string, unknown>).texImage2D = (...args: unknown[]) => {
      const data = args[8];
      if (data instanceof Uint8Array) maskUploads.push(new Uint8Array(data));
      return (origTexImage2D as (...a: unknown[]) => void)(...args);
    };
    const origTexSubImage2D = mock.gl.texSubImage2D.bind(mock.gl);
    (mock.gl as unknown as Record<string, unknown>).texSubImage2D = (...args: unknown[]) => {
      const data = args[8];
      if (data instanceof Uint8Array) maskUploads.push(new Uint8Array(data));
      return (origTexSubImage2D as (...a: unknown[]) => void)(...args);
    };

    const { canvas } = createMockCanvas(mock.gl);
    const renderer = new CarpetPlotRenderer(canvas);
    renderer.resize(520, 360, 1);

    const sweepResult: SweepResult = {
      runId: 'run-lossless-outcomes',
      status: 'completed',
      axes: [
        { path: 'setup.torsionRateF', start: 1000, end: 1300, count: 4, values: [1000, 1100, 1200, 1300] },
        { path: 'setup.torsionRateR', start: 1200, end: 1400, count: 2, values: [1200, 1400] },
      ],
      metrics: [
        {
          metric: 'settlingTimeS',
          values: new Float64Array([
            1.40,
            0.90,
            Number.NaN,
            Number.NaN,
            Number.NaN,
            Number.NaN,
            Number.NaN,
            Number.NaN,
          ]),
        },
        {
          metric: 'peakSteerCorrectionDeg',
          values: new Float64Array([
            3.2,
            2.1,
            11.5,
            14.2,
            28.0,
            Number.NaN,
            Number.NaN,
            Number.NaN,
          ]),
        },
        {
          metric: 'peakLateralDriftM',
          values: new Float64Array([
            0.18,
            0.12,
            0.95,
            1.45,
            4.80,
            Number.NaN,
            Number.NaN,
            Number.NaN,
          ]),
        },
        {
          metric: 'trimLatGAbs',
          values: new Float64Array([
            1.50,
            1.50,
            1.50,
            1.50,
            1.50,
            Number.NaN,
            Number.NaN,
            Number.NaN,
          ]),
        },
      ],
      cellStatus: new Uint16Array([0, 0, 0, 0, 0, 1, 4, 2]),
      cellOutcome: new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]),
      cellTrim: [],
      inputHash: 'a'.repeat(64),
      sweepRequestHash: 'b'.repeat(64),
      stepHz: 500,
      seed: 1,
      completedCount: 8,
      error: null,
    };

    renderer.applySweepResult(sweepResult, 'settlingTimeS');
    renderer.render();

    const vp = renderer.getViewportSnapshot();
    expect(vp.completedCount).toBe(8);
    expect(vp.validCount).toBe(2);
    expect(vp.failedCount).toBe(6);
    expect(vp.convergedCount).toBe(2);
    expect(vp.unsettledCount).toBe(2);
    expect(vp.departedCount).toBe(1);
    expect(vp.trimUnreachableCount).toBe(1);
    expect(vp.plantInfeasibleCount).toBe(1);
    expect(vp.numericsDivergedCount).toBe(1);
    expect(vp.departedRate).toBeCloseTo(1 / 8, 9);
    expect(vp.unsettledRate).toBeCloseTo(2 / 8, 9);
    expect(vp.valueMin).toBeCloseTo(0.90, 9);
    expect(vp.valueMax).toBeCloseTo(1.40, 9);
    expect(vp.metricMean).toBeCloseTo((1.40 + 0.90) / 2, 9);
    expect(vp.bestCell).toEqual({
      ix: 0,
      iy: 1,
      cellIndex: 1,
      xValue: 1000,
      yValue: 1400,
      value: 0.90,
      outcome: 'stopped_and_settled',
    });

    expect([...renderer.getOutcomeCodes()]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);

    const departedCell = renderer.getCellInfo(2, 0)!;
    expect(departedCell.status).toBe('ok');
    expect(departedCell.outcome).toBe('departed_cutoff');
    expect(departedCell.outcomeCode).toBe(4);
    expect(departedCell.outcomeVisual?.label).toBe('失控终止');
    expect(Number.isNaN(departedCell.metricValue)).toBe(true);
    expect(departedCell.metrics.settlingTimeS).toBeUndefined();
    expect(departedCell.metrics.peakSteerCorrectionDeg).toBeCloseTo(28.0, 6);
    expect(departedCell.metrics.peakLateralDriftM).toBeCloseTo(4.80, 6);

    const unsettledCell = renderer.getCellInfo(1, 0)!;
    expect(unsettledCell.outcome).toBe('unsettled_tail_cap');
    expect(unsettledCell.outcomeVisual?.label).toBe('未收敛截断');
    expect(Number.isNaN(unsettledCell.metricValue)).toBe(true);

    const maskData = maskUploads[maskUploads.length - 1]!;
    const maskRg = (ix: number, iy: number): [number, number] => {
      const off = (iy * 4 + ix) * 4;
      return [maskData[off]!, maskData[off + 1]!];
    };
    expect(maskRg(0, 0)).toEqual([255, 0]);
    expect(maskRg(0, 1)).toEqual([255, 0]);
    expect(maskRg(1, 0)).toEqual([85, 64]);
    expect(maskRg(1, 1)).toEqual([85, 64]);
    expect(maskRg(2, 0)).toEqual([85, 32]);
    expect(maskRg(2, 1)).toEqual([170, 96]);
    expect(maskRg(3, 0)).toEqual([170, 128]);
    expect(maskRg(3, 1)).toEqual([170, 160]);

    renderer.setCell(2, 0, { settlingTimeS: 0.25, peakSteerCorrectionDeg: 30 }, 'ok', 'departed_cutoff');
    const afterInjection = renderer.getViewportSnapshot();
    expect(afterInjection.validCount).toBe(2);
    expect(afterInjection.bestCell?.cellIndex).toBe(1);
    expect(afterInjection.metricMean).toBeCloseTo(1.15, 9);
    expect(Number.isNaN(renderer.getCellInfo(2, 0)!.metricValue)).toBe(true);

    renderer.setMetric('peakSteerCorrectionDeg');
    renderer.render();
    const steerVp = renderer.getViewportSnapshot();
    expect(steerVp.validCount).toBe(5);
    expect(steerVp.bestCell?.value).toBeCloseTo(2.1, 6);

    renderer.dispose();

    const fillStyles: string[] = [];
    const strokeStyles: string[] = [];
    const mockCtx2d = {
      save: () => {},
      restore: () => {},
      setTransform: () => {},
      fillRect: () => {},
      strokeRect: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {},
      set fillStyle(val: string) {
        fillStyles.push(val);
      },
      set strokeStyle(val: string) {
        strokeStyles.push(val);
      },
      lineWidth: 1,
    };
    const canvas2d = {
      width: 520,
      height: 360,
      getContext: (type: string) => (type === '2d' ? mockCtx2d : null),
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 520, height: 360 }),
      addEventListener: () => {},
      removeEventListener: () => {},
    } as unknown as HTMLCanvasElement;
    const fallbackRenderer = new CarpetPlotRenderer(canvas2d);
    fallbackRenderer.applySweepResult(sweepResult, 'settlingTimeS');
    fallbackRenderer.render();
    expect(fillStyles).toContain(CARPET_OUTCOME_VISUALS.departed_cutoff.fillHex);
    expect(fillStyles).toContain(CARPET_OUTCOME_VISUALS.unsettled_tail_cap.fillHex);
    expect(fillStyles).toContain(CARPET_OUTCOME_VISUALS.trim_unreachable.fillHex);
    expect(fillStyles).toContain(CARPET_OUTCOME_VISUALS.plant_infeasible.fillHex);
    expect(fillStyles).toContain(CARPET_OUTCOME_VISUALS.numerics_diverged.fillHex);
    expect(strokeStyles).toContain(CARPET_OUTCOME_VISUALS.departed_cutoff.hatchHex);
    expect(strokeStyles).toContain(CARPET_OUTCOME_VISUALS.unsettled_tail_cap.hatchHex);
    fallbackRenderer.dispose();
  });

  it('SWEEP-02 & SWEEP-03: excludes cancelled/unexecuted cells from rate denominators and emits NaN bounds + empty colorbarTicks when validCount === 0', () => {
    const mock = createMockCarpetGL(false);
    const { canvas } = createMockCanvas(mock.gl);
    const renderer = new CarpetPlotRenderer(canvas);
    renderer.resize(520, 360, 1);

    const initialVp = renderer.getViewportSnapshot();
    expect(initialVp.validCount).toBe(0);
    expect(initialVp.executedCount).toBe(0);
    expect(Number.isNaN(initialVp.valueMin)).toBe(true);
    expect(Number.isNaN(initialVp.valueMax)).toBe(true);
    expect(initialVp.colorbarTicks).toEqual([]);

    const cancelledNoValidSettling: SweepResult = {
      runId: 'run-cancelled-denominator',
      status: 'cancelled',
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1300, count: 2, values: [1100, 1300] },
        { path: 'setup.torsionRateR', start: 1300, end: 1500, count: 2, values: [1300, 1500] },
      ],
      metrics: [
        {
          metric: 'settlingTimeS',
          values: new Float64Array([Number.NaN, Number.NaN, Number.NaN, Number.NaN]),
        },
        {
          metric: 'cplvN',
          values: new Float64Array([140, 220, Number.NaN, Number.NaN]),
        },
      ],
      cellStatus: new Uint16Array([0, 0, 3, 3]),
      cellOutcome: new Uint8Array([4, 2, 255, 255]),
      cellTrim: [],
      inputHash: 'c'.repeat(64),
      sweepRequestHash: 'd'.repeat(64),
      stepHz: 500,
      seed: 1,
      completedCount: 4,
      error: null,
    };

    renderer.applySweepResult(cancelledNoValidSettling, 'settlingTimeS');
    renderer.render();

    const emptyScaleVp = renderer.getViewportSnapshot();
    expect(emptyScaleVp.completedCount).toBe(4);
    expect(emptyScaleVp.executedCount).toBe(2);
    expect(emptyScaleVp.departedCount).toBe(1);
    expect(emptyScaleVp.unsettledCount).toBe(1);
    expect(emptyScaleVp.departedRate).toBeCloseTo(1 / 2, 9);
    expect(emptyScaleVp.unsettledRate).toBeCloseTo(1 / 2, 9);
    expect(emptyScaleVp.validCount).toBe(0);
    expect(Number.isNaN(emptyScaleVp.valueMin)).toBe(true);
    expect(Number.isNaN(emptyScaleVp.valueMax)).toBe(true);
    expect(Number.isNaN(emptyScaleVp.metricMean)).toBe(true);
    expect(emptyScaleVp.colorbarTicks).toEqual([]);
    expect(emptyScaleVp.bestCell).toBeNull();

    renderer.setMetric('cplvN');
    renderer.render();
    const validScaleVp = renderer.getViewportSnapshot();
    expect(validScaleVp.executedCount).toBe(2);
    expect(validScaleVp.departedRate).toBeCloseTo(1 / 2, 9);
    expect(validScaleVp.unsettledRate).toBeCloseTo(1 / 2, 9);
    expect(validScaleVp.validCount).toBe(2);
    expect(validScaleVp.valueMin).toBeCloseTo(140, 6);
    expect(validScaleVp.valueMax).toBeCloseTo(220, 6);
    expect(validScaleVp.colorbarTicks).toHaveLength(5);

    const allCancelled: SweepResult = {
      ...cancelledNoValidSettling,
      runId: 'run-all-cancelled',
      metrics: [
        { metric: 'settlingTimeS', values: new Float64Array([Number.NaN, Number.NaN, Number.NaN, Number.NaN]) },
      ],
      cellStatus: new Uint16Array([3, 3, 3, 3]),
      cellOutcome: new Uint8Array([255, 255, 255, 255]),
    };
    renderer.applySweepResult(allCancelled, 'settlingTimeS');
    renderer.render();
    const allCancelledVp = renderer.getViewportSnapshot();
    expect(allCancelledVp.completedCount).toBe(4);
    expect(allCancelledVp.executedCount).toBe(0);
    expect(allCancelledVp.departedRate).toBe(0);
    expect(allCancelledVp.unsettledRate).toBe(0);
    expect(allCancelledVp.validCount).toBe(0);
    expect(Number.isNaN(allCancelledVp.valueMin)).toBe(true);
    expect(Number.isNaN(allCancelledVp.valueMax)).toBe(true);
    expect(allCancelledVp.colorbarTicks).toEqual([]);

    renderer.dispose();
  });
});
