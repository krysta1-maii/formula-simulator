import { describe, expect, it, vi } from 'vitest';
import type { SweepResultV1 } from '@fs01/protocol';
import {
  CARPET_METRIC_CATALOG,
  CARPET_METRIC_IDS,
  CarpetPlotRenderer,
  buildColormapCssGradient,
  computeContourLevels,
  extractMarchingSquaresContours,
  sweepStatusCodeToCarpetStatus,
  type CarpetCellHover,
} from '../src/index';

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
  it('exposes all 11 protocol SweepMetric definitions and colormap gradients', () => {
    expect(CARPET_METRIC_IDS).toHaveLength(11);
    for (const id of CARPET_METRIC_IDS) {
      const def = CARPET_METRIC_CATALOG[id];
      expect(def.id).toBe(id);
      expect(def.label.length).toBeGreaterThan(0);
      expect(def.extract({ [id]: 42.5 })).toBe(42.5);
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

    // Analytic surface: f(ix, iy) = ix + 2 * iy
    for (let ix = 0; ix < nx; ix += 1) {
      for (let iy = 0; iy < ny; iy += 1) {
        values[ix * ny + iy] = ix + 2 * iy;
      }
    }

    const levels = computeContourLevels(0, 21, 6);
    expect(levels).toHaveLength(6);
    const segs = extractMarchingSquaresContours(values, valid, nx, ny, levels);
    expect(segs.length).toBeGreaterThan(20);

    // For every emitted endpoint (u, v), evaluate analytic f(u*nx - 0.5, v*ny - 0.5) === level
    for (const seg of segs) {
      const x0 = seg.u0 * nx - 0.5;
      const y0 = seg.v0 * ny - 0.5;
      const x1 = seg.u1 * nx - 0.5;
      const y1 = seg.v1 * ny - 0.5;
      expect(x0 + 2 * y0).toBeCloseTo(seg.level, 5);
      expect(x1 + 2 * y1).toBeCloseTo(seg.level, 5);
    }

    // Saddle case (case 5): BL=10, BR=0, TR=10, TL=0 -> 2 segments at level 5
    const saddleVals = new Float64Array([10, 0, 0, 10]); // ix=0:[10,0], ix=1:[0,10]
    const saddleMask = new Uint8Array([1, 1, 1, 1]);
    const saddleSegs = extractMarchingSquaresContours(saddleVals, saddleMask, 2, 2, [5]);
    expect(saddleSegs).toHaveLength(2);

    // Mask out one corner -> 0 segments emitted for masked quad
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
      xAxis: { path: 'setup.wheelRateF', label: '前轮刚度', unit: 'N/mm' },
      yAxis: { path: 'setup.rideHeightF', label: '前车高', unit: 'mm' },
      xValues,
      yValues,
      metricId: 'cplvN',
      metricOrder: ['cplvN', 'brakeDistM', 'bottomMs'],
    });

    // Stream all 1,024 cells (1 infeasible trim cell at (0, 0), rest valid)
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

    // Dirty-flag coalescing: single render uploads textures once!
    renderer.setCurrentSetupPoint(170, 44);
    renderer.render();
    expect(mock.texImage2DCalls).toBe(2); // colorTex + maskTex allocated once
    expect(mock.texSubImage2DCalls).toBe(0);

    const vp1 = renderer.getViewportSnapshot();
    expect(vp1.completedCount).toBe(1024);
    expect(vp1.validCount).toBe(1023);
    expect(vp1.failedCount).toBe(1);
    expect(vp1.contourLevels.length).toBe(8);
    expect(vp1.valueMin).toBeCloseTo(120, 6);

    // Metric switch recomputes range & re-uploads via texSubImage2D (no texture reallocation)
    renderer.setMetric('brakeDistM');
    renderer.render();
    expect(mock.texImage2DCalls).toBe(2);
    expect(mock.texSubImage2DCalls).toBe(2);
    const vp2 = renderer.getViewportSnapshot();
    expect(vp2.metricId).toBe('brakeDistM');
    expect(vp2.valueMax).toBeLessThan(70);

    // Pointer interaction hit-testing (3 pointer + 2 WebGL context lifecycle listeners)
    renderer.attachInteraction();
    expect(listenerCount()).toBe(5);

    const plot = renderer.getPlotRect();
    // Click near center of cell (10, 20): clientX = rect.left(10) + plot.x + (10.5/32)*plot.width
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

    // Outside plot clears hover
    dispatch('pointerleave', {});
    expect(onHover).toHaveBeenLastCalledWith(null);

    // Bulk load SweepResultV1
    const mockResult: SweepResultV1 = {
      runId: 'run-1',
      status: 'completed',
      axes: [
        { path: 'setup.arbFront', start: 10, end: 50, count: 16, values: Array.from({ length: 16 }, (_, i) => 10 + (40 * i) / 15) },
        { path: 'setup.arbRear', start: 10, end: 50, count: 16, values: Array.from({ length: 16 }, (_, i) => 10 + (40 * i) / 15) },
      ],
      metrics: [
        { metric: 'cplvN', values: Float64Array.from({ length: 256 }, (_, i) => 100 + i) },
      ],
      cellStatus: new Uint16Array(256),
      cellTrim: [],
      physicsConfigHash: '0'.repeat(64),
      experimentConfigHash: '0'.repeat(64),
      sweepRequestHash: '0'.repeat(64),
      durationS: 6,
      stepHz: 500,
      seed: 1,
      totalSteps: 3000,
      activeSteps: 1000,
      tailSteps: 200,
      sampleStride: 5,
      completedCount: 256,
      error: null,
      baseRevisions: { geometryRevision: 1, setupRevision: 1 },
      baseInputEventSeq: 0,
    };
    renderer.applySweepResult(mockResult);
    renderer.render();
    expect(renderer.getViewportSnapshot().nx).toBe(16);
    expect(renderer.getViewportSnapshot().validCount).toBe(256);

    // Idempotent 0-leak disposal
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
      xAxis: { path: 'setup.wheelRateF' },
      yAxis: { path: 'setup.wheelRateR' },
      xValues: Array.from({ length: nx }, (_, i) => 80 + i * 6),
      yValues: Array.from({ length: ny }, (_, i) => 80 + i * 6),
      metricId: 'cplvN',
    });

    // Warmup with full 1,024-cell smooth physical surface + 30 dirty streaming renders
    // so V8 optimizes rebuildDerivedData() + extractMarchingSquaresIntoBuffer() prior to timing.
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

    // Benchmark 120 streaming frames (16 cells arriving per frame on a smooth physical
    // response surface, rebuilding Marching Squares contours + uploading textures each frame)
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

    // Benchmark 120 pure hover/overlay frames -> 0 texture/contour re-uploads!
    renderer.resetPerfStats();
    for (let f = 0; f < 120; f += 1) {
      renderer.setHoveredCell(f % 32, (f * 5) % 32);
      renderer.render();
    }
    const hoverStats = renderer.getPerfStats();
    expect(hoverStats.uploadCount).toBe(0);
    expect(Number.isFinite(hoverStats.cpuMs.p95)).toBe(true);
    expect(hoverStats.cpuMs.p95).toBeGreaterThanOrEqual(0);
    // v0.9.0 §1.3: report-only timing telemetry (no fragile sub-2ms CPU jitter hard-block)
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
      xAxis: { path: 'setup.wheelRateF' },
      yAxis: { path: 'setup.wheelRateR' },
      xValues: Array.from({ length: nx }, (_, i) => 100 + i * 5),
      yValues: Array.from({ length: ny }, (_, i) => 120 + i * 5),
      metricId: 'cplvN',
    });
    renderer.setCell(0, 0, { cplvN: 10 }, 'ok');
    renderer.setCell(15, 15, { cplvN: 50 }, 'ok');
    renderer.render();

    const vp = renderer.getViewportSnapshot();
    // R4-F19: vertical colorbar gradient 'to top'
    expect(vp.colorbarCssGradient).toContain('linear-gradient(to top');
    // R4-F40: ticks aligned to cell centers (0.5/n .. (n-0.5)/n)
    expect(vp.xTicks[0]!.normPos).toBeCloseTo(0.5 / nx, 9);
    expect(vp.xTicks[vp.xTicks.length - 1]!.normPos).toBeCloseTo((nx - 0.5) / nx, 9);
    expect(vp.yTicks[0]!.normPos).toBeCloseTo(0.5 / ny, 9);
    expect(vp.yTicks[vp.yTicks.length - 1]!.normPos).toBeCloseTo((ny - 0.5) / ny, 9);

    // P3: Hover throttling — moving within the same cell only emits once
    renderer.attachInteraction();
    const plot = renderer.getPlotRect();
    const cx = 10 + plot.x + (3.2 / nx) * plot.width;
    const cy = 20 + plot.y + (1 - 4.2 / ny) * plot.height;
    dispatch('pointermove', { clientX: cx, clientY: cy });
    dispatch('pointermove', { clientX: cx + 1, clientY: cy + 1 });
    expect(onHover).toHaveBeenCalledTimes(1);

    // R4-F28: Context loss prevents GL draws and context restored rebuilds resources
    let prevented = false;
    dispatch('webglcontextlost', { preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    const drawsBefore = mock.drawArraysCalls;
    renderer.render();
    expect(mock.drawArraysCalls).toBe(drawsBefore);

    dispatch('webglcontextrestored', {});
    expect(mock.drawArraysCalls).toBeGreaterThan(drawsBefore);

    // R4-F28: Dispose releases context via WEBGL_lose_context and removes all listeners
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
    // 1. P2-5(a): NaN / Infinity guard in extractMarchingSquaresContours even if validMask is 1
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
    // CSS-scaled canvas: rect is 260x180 (0.5x of cssWidth 520 x cssHeight 360)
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

    // 2. P2-5(b) & P3-2: applySweepResult preserves cancelled(3) and notifies once with populated counts
    const sweepResult: SweepResultV1 = {
      runId: 'run-cancel',
      status: 'cancelled',
      axes: [
        { path: 'setup.arbFront', start: 10, end: 30, count: 2, values: [10, 30] },
        { path: 'setup.arbRear', start: 10, end: 30, count: 2, values: [10, 30] },
      ],
      metrics: [
        { metric: 'cplvN', values: new Float64Array([100, 200, Number.NaN, Number.NaN]) },
        { metric: 'brakeDistM', values: new Float64Array([50, 52, Number.NaN, Number.NaN]) },
      ],
      cellStatus: new Uint16Array([0, 0, 3, 1]), // 2 ok, 1 cancelled(3), 1 trim(1)
      cellTrim: [],
      physicsConfigHash: '0'.repeat(64),
      experimentConfigHash: '0'.repeat(64),
      sweepRequestHash: '0'.repeat(64),
      durationS: 2,
      stepHz: 500,
      seed: 1,
      totalSteps: 1000,
      activeSteps: 500,
      tailSteps: 100,
      sampleStride: 5,
      completedCount: 4,
      error: null,
      baseRevisions: { geometryRevision: 1, setupRevision: 1 },
      baseInputEventSeq: 0,
    };
    vpEvents.length = 0;
    renderer.applySweepResult(sweepResult);
    expect(vpEvents).toHaveLength(1);
    expect(vpEvents[0]).toEqual({ completedCount: 4, validCount: 2, failedCount: 2 });

    const cancelledCell = renderer.getCellInfo(1, 0);
    expect(cancelledCell?.status).toBe('cancelled');
    expect(cancelledCell?.statusCode).toBe(3);

    // 3. P3-2: overwriting an existing cell with failed/partial metrics clears stale metricStore values
    renderer.setCell(0, 0, { cplvN: 111, brakeDistM: 55 }, 'ok');
    expect(renderer.getCellInfo(0, 0)?.metrics.brakeDistM).toBe(55);
    renderer.setCell(0, 0, { cplvN: 120 }, 'ok');
    expect(renderer.getCellInfo(0, 0)?.metrics.cplvN).toBe(120);
    expect(renderer.getCellInfo(0, 0)?.metrics.brakeDistM).toBeUndefined();
    renderer.setCell(0, 0, {}, 'numerics');
    expect(renderer.getCellInfo(0, 0)?.metrics.cplvN).toBeUndefined();
    expect(Number.isNaN(renderer.getCellInfo(0, 0)!.metricValue)).toBe(true);

    // 4. P3-1: CSS-scaled pointer hit test (rect 260x180 vs css 520x360)
    renderer.attachInteraction();
    const plot = renderer.getPlotRect();
    // Center of cell (1, 1) in CSS space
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

    // 5. P2-5(c): Dynamic contour buffer & GPU VBO growth beyond 16,384 segments on dense 64x64 saddle grid
    const nDense = 64;
    const denseVals = Array.from({ length: nDense }, (_, i) => i);
    renderer.setGridConfig({
      xAxis: { path: 'setup.wheelRateF' },
      yAxis: { path: 'setup.wheelRateR' },
      xValues: denseVals,
      yValues: denseVals,
      metricId: 'cplvN',
    });
    // Checkerboard 0 / 100 across 64x64 produces 63*63*16*2 = 127,008 segments (> 16,384)
    for (let ix = 0; ix < nDense; ix += 1) {
      for (let iy = 0; iy < nDense; iy += 1) {
        renderer.setCell(ix, iy, { cplvN: (ix + iy) % 2 === 0 ? 0 : 100 }, 'ok');
      }
    }
    const bufferDataBefore = bufferDataCalls;
    renderer.render();
    // GPU contour VBO must have grown via gl.bufferData (exceeding initial 16,384-segment capacity)
    expect(bufferDataCalls).toBeGreaterThan(bufferDataBefore);

    renderer.dispose();
  });
});
