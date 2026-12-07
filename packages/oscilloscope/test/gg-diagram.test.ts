import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_V5_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
} from '@fs01/protocol';
import {
  GG_MAX_PRESETS,
  GgDiagramRenderer,
  OSCILLOSCOPE_SAMPLE_DT,
  OscilloscopeSeries,
  computeConvexHull2D,
  computePolygonArea,
  extractGgEnvelope,
  type GgPoint,
} from '../src/index';

const O = TELEMETRY_SAMPLE_V6_OFFSETS;

function createMockWebGL2() {
  const liveBuffers = new Set<object>();
  const liveVaos = new Set<object>();
  const livePrograms = new Set<object>();
  const liveShaders = new Set<object>();
  let drawArraysCalls = 0;
  let nextId = 1;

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
    SRC_ALPHA: 0x0302,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,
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

    getUniformLocation: () => ({ id: nextId++ }),
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},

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

    disable: () => {},
    enable: () => {},
    blendFunc: () => {},
    viewport: () => {},
    clearColor: () => {},
    clear: () => {},
    drawArrays: () => { drawArraysCalls += 1; },
    getExtension: () => null,
    isContextLost: () => false,
  };

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    liveBuffers,
    liveVaos,
    livePrograms,
    liveShaders,
    getDrawCalls: () => drawArraysCalls,
    resetDrawCalls: () => { drawArraysCalls = 0; },
  };
}

function createMockCanvas(gl: WebGL2RenderingContext | null): HTMLCanvasElement {
  return {
    width: 240,
    height: 240,
    getContext: (type: string) => (type === 'webgl2' ? gl : null),
    addEventListener: () => {},
    removeEventListener: () => {},
  } as unknown as HTMLCanvasElement;
}

function createEllipseGgSeries(
  count: number,
  radiusLatG: number,
  radiusLongG: number,
  stride: 72 | 84 = TELEMETRY_SAMPLE_V6_WORD_COUNT,
): OscilloscopeSeries {
  const words = new Float64Array(count * stride);
  for (let i = 0; i < count; i += 1) {
    const base = i * stride;
    const angle = (i / count) * Math.PI * 2;
    // Mix outer boundary points and interior trail-braking points
    const rScale = i % 3 === 0 ? 1.0 : 0.55;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = i * OSCILLOSCOPE_SAMPLE_DT;
    words[base + O.accel_lat_g] = Math.cos(angle) * radiusLatG * rScale;
    words[base + O.accel_long_g] = Math.sin(angle) * radiusLongG * rScale;
    words[base + O.speed_kph] = 190;
  }
  const s = new OscilloscopeSeries(count, stride);
  s.loadSeries(words, count, stride);
  return s;
}

describe('ggDiagram.ts — convex hull geometry & G-G grip envelope renderer', () => {
  it('computes exact 2D convex hull & polygon area on analytical shapes and degenerate inputs', () => {
    expect(computeConvexHull2D([])).toEqual([]);
    expect(computePolygonArea([])).toBe(0);

    const pt = (ayG: number, axG: number, idx = 0): GgPoint => ({
      ayG, axG, speedKph: 150, tRel: idx * 0.01, sampleIndex: idx,
    });

    // Diamond with vertices (+-2, 0) and (0, +-3) plus interior & duplicate & collinear points -> area = 0.5 * 4 * 6 = 12 G^2
    const diamondWithInterior: GgPoint[] = [
      pt(2, 0, 0),
      pt(0, 3, 1),
      pt(-2, 0, 2),
      pt(0, -3, 3),
      pt(0, 0, 4),
      pt(0.5, 0.5, 5),
      pt(-0.8, -1.0, 6),
      pt(1, 1.5, 7), // collinear on edge (2,0)-(0,3)
      pt(2, 0, 8), // duplicate
      pt(Number.NaN, 1, 9), // NaN filtered
    ];

    const hull = computeConvexHull2D(diamondWithInterior);
    expect(hull).toHaveLength(4);
    expect(computePolygonArea(hull)).toBeCloseTo(12.0, 6);

    // 1 and 2 points
    expect(computeConvexHull2D([pt(1, 1)])).toHaveLength(1);
    expect(computeConvexHull2D([pt(1, 1), pt(-1, -1)])).toHaveLength(2);
    expect(computePolygonArea(computeConvexHull2D([pt(1, 1), pt(-1, -1)]))).toBe(0);
  });

  it('extracts G-G envelope metrics identically across 84-f64 and 72-f64 strides', () => {
    const s84 = createEllipseGgSeries(180, 2.5, 3.2, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    const s72 = createEllipseGgSeries(180, 2.5, 3.2, TELEMETRY_SAMPLE_V5_WORD_COUNT);

    const env84 = extractGgEnvelope(s84);
    const env72 = extractGgEnvelope(s72);

    expect(env84.sampleCount).toBe(180);
    expect(env84.hull.length).toBeGreaterThanOrEqual(20);
    expect(env84.peakLatG).toBeCloseTo(2.5, 2);
    expect(env84.peakAccelG).toBeCloseTo(3.2, 2);
    expect(env84.peakDecelG).toBeCloseTo(3.2, 2);
    // Analytical ellipse area = pi * a * b = pi * 2.5 * 3.2 = 25.13 G^2
    expect(env84.hullAreaG2).toBeGreaterThan(24.5);
    expect(env84.hullAreaG2).toBeLessThan(25.3);
    expect(env72.hullAreaG2).toBeCloseTo(env84.hullAreaG2, 6);
  });

  it('renders multi-preset G-G envelope overlays in WebGL2 & Canvas2D with 0 leaks on dispose', () => {
    expect(GG_MAX_PRESETS).toBe(4);
    const mock = createMockWebGL2();
    const renderer = new GgDiagramRenderer(createMockCanvas(mock.gl));

    expect(renderer.backend).toBe('webgl2');
    expect(mock.liveBuffers.size).toBe(3); // tri + line + dot
    expect(mock.liveVaos.size).toBe(3);
    expect(mock.livePrograms.size).toBe(2);

    const lowDf = createEllipseGgSeries(120, 2.0, 2.4);
    const highDf = createEllipseGgSeries(120, 3.1, 4.0);
    const wet = createEllipseGgSeries(120, 1.3, 1.6);

    renderer.setPresetOverlays([
      { id: 'high-df', label: 'High Downforce', series: highDf },
      { id: 'low-df', label: 'Low Downforce', series: lowDf },
      { id: 'wet', label: 'Wet Setup', series: wet },
    ]);
    renderer.resize(280, 280, 2);
    renderer.setCursorIndex(15);

    mock.resetDrawCalls();
    renderer.render();
    expect(mock.getDrawCalls()).toBeGreaterThanOrEqual(6); // hull fills + rings/trajectories + 3 hull borders + scatter + cursor

    const snap = renderer.getSnapshot();
    expect(snap.presets).toHaveLength(3);
    expect(snap.presets[0]!.hullAreaG2).toBeGreaterThan(snap.presets[1]!.hullAreaG2);
    expect(snap.presets[1]!.hullAreaG2).toBeGreaterThan(snap.presets[2]!.hullAreaG2);
    expect(snap.maxG).toBeGreaterThanOrEqual(4.0);
    expect(snap.cursorPoint).not.toBeNull();
    expect(snap.cursorPoint!.sampleIndex).toBe(15);

    renderer.dispose();
    renderer.dispose(); // idempotent
    expect(renderer.disposed).toBe(true);
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveVaos.size).toBe(0);
    expect(mock.livePrograms.size).toBe(0);
    expect(mock.liveShaders.size).toBe(0);

    // Canvas2D fallback smoke test
    const fallback = new GgDiagramRenderer(createMockCanvas(null));
    expect(fallback.backend).toBe('canvas2d-fallback');
    fallback.setSeries(highDf, lowDf);
    fallback.render();
    expect(fallback.getSnapshot().presets).toHaveLength(2);
    fallback.dispose();
    expect(fallback.disposed).toBe(true);
  });

  it('P1-9 & P2-20: falls back to Canvas2D on webglcontextlost, draws scatter + 2-point collinear hull, and restores WebGL2', () => {
    const mock = createMockWebGL2();
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    let arcCalls = 0;
    let scatterArcCalls = 0;
    let strokeCalls = 0;
    let fillCalls = 0;
    const ctx2d = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      globalAlpha: 1,
      save: () => {},
      restore: () => {},
      setTransform: () => {},
      fillRect: () => {},
      beginPath: () => {},
      closePath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      arc: (_x: number, _y: number, r: number) => {
        arcCalls += 1;
        if (Math.abs(r - 1.5) < 1e-6) scatterArcCalls += 1;
      },
      stroke: () => { strokeCalls += 1; },
      fill: () => { fillCalls += 1; },
      setLineDash: () => {},
    };
    const canvas = {
      width: 240,
      height: 240,
      getContext: (type: string) => (type === 'webgl2' ? mock.gl : type === '2d' ? ctx2d : null),
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        let set = listeners.get(type);
        if (!set) { set = new Set(); listeners.set(type, set); }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
    } as unknown as HTMLCanvasElement;

    const renderer = new GgDiagramRenderer(canvas);
    expect(renderer.backend).toBe('webgl2');

    // Collinear 2-point hull series (straight-line braking/accel along ax axis -> hull.length === 2)
    const words = new Float64Array(4 * TELEMETRY_SAMPLE_V6_WORD_COUNT);
    const axVals = [-2.0, -0.5, 0.5, 1.5];
    for (let i = 0; i < 4; i += 1) {
      const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
      words[base + O.sample_seq] = i + 1;
      words[base + O.t] = i * OSCILLOSCOPE_SAMPLE_DT;
      words[base + O.accel_lat_g] = 0;
      words[base + O.accel_long_g] = axVals[i]!;
      words[base + O.speed_kph] = 180;
    }
    const collinearSeries = new OscilloscopeSeries(10, TELEMETRY_SAMPLE_V6_WORD_COUNT);
    collinearSeries.loadSeries(words, 4, TELEMETRY_SAMPLE_V6_WORD_COUNT);

    renderer.setPresetOverlays([
      {
        id: 'collinear',
        label: 'Straight Line',
        series: collinearSeries,
        showTrajectory: false,
        showHull: true,
        showScatter: true,
      },
    ]);
    renderer.resize(240, 240, 1);
    renderer.render();
    expect(renderer.getSnapshot().presets[0]!.hullVertexCount).toBe(2);

    // Lose WebGL2 context -> must seamlessly fall back to Canvas2D and paint scatter + 2-point hull!
    mock.resetDrawCalls();
    let prevented = false;
    for (const fn of listeners.get('webglcontextlost') ?? []) {
      fn({ preventDefault: () => { prevented = true; } });
    }
    expect(prevented).toBe(true);
    expect(renderer.backend).toBe('canvas2d-fallback');
    expect(mock.getDrawCalls()).toBe(0);
    // 4 scatter dots drawn via arc(r=1.5), and 2-point hull stroked (not filled!)
    expect(scatterArcCalls).toBe(4);
    expect(strokeCalls).toBeGreaterThanOrEqual(3); // rings + axes + 2-point hull segment
    expect(fillCalls).toBe(4); // only scatter dots filled, no closed polygon fill for 2-pt hull

    // Subsequent render() while contextLost keeps rendering via Canvas2D
    const scatterBefore = scatterArcCalls;
    renderer.render();
    expect(scatterArcCalls).toBe(scatterBefore + 4);
    expect(mock.getDrawCalls()).toBe(0);

    // Context restored -> resumes WebGL2 rendering
    for (const fn of listeners.get('webglcontextrestored') ?? []) {
      fn({});
    }
    expect(renderer.backend).toBe('webgl2');
    expect(mock.getDrawCalls()).toBeGreaterThan(0);

    renderer.dispose();
    expect(renderer.disposed).toBe(true);
  });
});
