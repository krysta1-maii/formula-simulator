import { describe, expect, it } from 'vitest';
import {
  TELEMETRY_SAMPLE_V6_OFFSETS,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
} from '@fs01/protocol';
import {
  FrictionCirclesRenderer,
  GgDiagramRenderer,
  MultiLaneOscilloscope,
  OscilloscopeSeries,
} from '../src/index';
import {
  computeWebGLScissorRect,
  resolveCanvasPhysicalViewport,
  resolveCanvasResizeMetrics,
} from '../src/canvasViewport';
import { OSCILLOSCOPE_SAMPLE_DT } from '../src/series';
import { WaveformRenderer } from '../src/waveform';

const O = TELEMETRY_SAMPLE_V6_OFFSETS;

interface BufferUploadRecord {
  readonly buffer: object | null;
  readonly dstByteOffset: number;
  readonly byteLength: number;
  readonly copy: Float32Array;
}

function createInspectableWebGL2(overrides?: {
  readonly drawingBufferWidth?: number;
  readonly drawingBufferHeight?: number;
}) {
  let nextId = 1;
  let boundArrayBuffer: object | null = null;
  let drawArraysCalls = 0;
  const scissorCalls: Array<readonly [number, number, number, number]> = [];
  const viewportCalls: Array<readonly [number, number, number, number]> = [];
  const uploads: BufferUploadRecord[] = [];
  const createdBuffers: object[] = [];
  const liveBuffers = new Set<object>();
  const liveVaos = new Set<object>();
  const livePrograms = new Set<object>();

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
    TRIANGLES: 0x0004,
    LINES: 0x0001,
    LINE_STRIP: 0x0003,
    POINTS: 0x0000,
    ...(overrides?.drawingBufferWidth !== undefined
      ? { drawingBufferWidth: overrides.drawingBufferWidth }
      : {}),
    ...(overrides?.drawingBufferHeight !== undefined
      ? { drawingBufferHeight: overrides.drawingBufferHeight }
      : {}),

    createShader: () => ({ id: nextId++ }),
    shaderSource: () => {},
    compileShader: () => {},
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => {},

    createProgram: () => {
      const p = { id: nextId++ };
      livePrograms.add(p);
      return p;
    },
    attachShader: () => {},
    linkProgram: () => {},
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: (p: object | null) => {
      if (p) livePrograms.delete(p);
    },
    useProgram: () => {},

    getUniformLocation: () => ({ id: nextId++ }),
    uniform1f: () => {},
    uniform2f: () => {},
    uniform3f: () => {},
    uniform4f: () => {},

    createBuffer: () => {
      const b = { id: nextId++ };
      createdBuffers.push(b);
      liveBuffers.add(b);
      return b;
    },
    deleteBuffer: (b: object | null) => {
      if (b) liveBuffers.delete(b);
    },
    bindBuffer: (_target: number, buf: object | null) => {
      boundArrayBuffer = buf;
    },
    bufferData: () => {},
    bufferSubData: (_target: number, dstByteOffset: number, data: ArrayBufferView) => {
      const f32 = data instanceof Float32Array
        ? new Float32Array(data)
        : new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      uploads.push({
        buffer: boundArrayBuffer,
        dstByteOffset,
        byteLength: data.byteLength,
        copy: f32,
      });
    },

    createVertexArray: () => {
      const v = { id: nextId++ };
      liveVaos.add(v);
      return v;
    },
    deleteVertexArray: (v: object | null) => {
      if (v) liveVaos.delete(v);
    },
    bindVertexArray: () => {},
    enableVertexAttribArray: () => {},
    vertexAttribPointer: () => {},
    vertexAttribDivisor: () => {},

    disable: () => {},
    enable: () => {},
    blendFunc: () => {},
    viewport: (x: number, y: number, w: number, h: number) => {
      viewportCalls.push([x, y, w, h]);
    },
    scissor: (x: number, y: number, w: number, h: number) => {
      scissorCalls.push([x, y, w, h]);
    },
    clearColor: () => {},
    clear: () => {},
    drawArrays: () => {
      drawArraysCalls += 1;
    },
    drawArraysInstanced: () => {
      drawArraysCalls += 1;
    },
    getExtension: () => null,
    isContextLost: () => false,
  };

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    createdBuffers,
    liveBuffers,
    liveVaos,
    livePrograms,
    uploads,
    scissorCalls,
    viewportCalls,
    getDrawCalls: () => drawArraysCalls,
    resetCounters: () => {
      drawArraysCalls = 0;
      uploads.length = 0;
      scissorCalls.length = 0;
      viewportCalls.length = 0;
    },
  };
}

function createCanvas(
  gl: WebGL2RenderingContext | null,
  width = 300,
  height = 150,
): HTMLCanvasElement {
  return {
    width,
    height,
    getContext: (type: string) => (type === 'webgl2' ? gl : null),
    addEventListener: () => {},
    removeEventListener: () => {},
    setAttribute: () => {},
    removeAttribute: () => {},
  } as unknown as HTMLCanvasElement;
}

function createGgSeries(count: number, radiusLatG: number, radiusLongG: number): OscilloscopeSeries {
  const words = new Float64Array(count * TELEMETRY_SAMPLE_V6_WORD_COUNT);
  for (let i = 0; i < count; i += 1) {
    const base = i * TELEMETRY_SAMPLE_V6_WORD_COUNT;
    const angle = (i / Math.max(1, count)) * Math.PI * 2;
    const r = i % 4 === 0 ? 1.0 : 0.65;
    words[base + O.sample_seq] = i + 1;
    words[base + O.t] = i * OSCILLOSCOPE_SAMPLE_DT;
    words[base + O.accel_lat_g] = Math.cos(angle) * radiusLatG * r;
    words[base + O.accel_long_g] = Math.sin(angle) * radiusLongG * r;
    words[base + O.speed_kph] = 200;
    for (let c = 0; c < 4; c += 1) {
      words[base + O.loads + c] = 3600 + 300 * Math.sin(angle + c);
      words[base + O.tire_fmax + c] = 4400;
      words[base + O.tire_fx + c] = 1200 * Math.sin(angle + c);
      words[base + O.tire_fy + c] = 1800 * Math.cos(angle + c);
      words[base + O.tire_usage + c] = 0.5;
    }
  }
  const series = new OscilloscopeSeries(count, TELEMETRY_SAMPLE_V6_WORD_COUNT);
  series.loadSeries(words, count, TELEMETRY_SAMPLE_V6_WORD_COUNT);
  return series;
}

describe('v0.12.1 WP-1.3 remediation (G-P0-01, G-P1-02, G-P1-03, G-P1-07)', () => {
  it('G-P0-01: MultiLaneOscilloscope.renderAll() renders attached friction circles and G-G diagram and supports unified resize', () => {
    const laneMock = createInspectableWebGL2();
    const frictionMock = createInspectableWebGL2();
    const ggMock = createInspectableWebGL2();

    const laneCanvas = createCanvas(laneMock.gl, 640, 200);
    const frictionCanvas = createCanvas(frictionMock.gl, 240, 200);
    const ggCanvas = createCanvas(ggMock.gl, 240, 240);

    const friction = new FrictionCirclesRenderer(frictionCanvas);
    const gg = new GgDiagramRenderer(ggCanvas);
    const stack = new MultiLaneOscilloscope({
      initialLanes: [{ id: 'loads', channelGroup: 'loads' }],
      frictionCirclesRenderer: friction,
      ggDiagramRenderer: gg,
    });
    stack.mountLaneCanvas('loads', laneCanvas, { attachInteraction: false });

    const series = createGgSeries(160, 2.4, 3.0);
    stack.setSeries(series);
    stack.setCursorIndex(40);

    expect(friction.getPerfStats().renderCount).toBe(0);
    expect(gg.getPerfStats().renderCount).toBe(0);

    stack.renderAll();
    stack.renderAll();
    stack.renderAll();

    expect(friction.getPerfStats().renderCount).toBe(3);
    expect(gg.getPerfStats().renderCount).toBe(3);
    expect(frictionMock.getDrawCalls()).toBeGreaterThan(0);
    expect(ggMock.getDrawCalls()).toBeGreaterThan(0);

    stack.resizeFrictionCircles(310, 220, 2);
    stack.resizeGgDiagram(290, 260, 2);
    expect(frictionCanvas.width).toBe(620);
    expect(frictionCanvas.height).toBe(440);
    expect(ggCanvas.width).toBe(580);
    expect(ggCanvas.height).toBe(520);

    stack.resizeFrictionCircles(0, 0, 2);
    stack.resizeGgDiagram(-10, 120, 2);
    expect(frictionCanvas.width).toBe(620);
    expect(frictionCanvas.height).toBe(440);
    expect(ggCanvas.width).toBe(580);
    expect(ggCanvas.height).toBe(520);

    friction.dispose();
    const prevGgRenders = gg.getPerfStats().renderCount;
    stack.renderAll();
    expect(friction.getPerfStats().renderCount).toBe(3);
    expect(gg.getPerfStats().renderCount).toBe(prevGgRenders + 1);

    stack.dispose();
    gg.dispose();
  });

  it('G-P1-02: physical drawingBuffer scissor/viewport helper prevents left/bottom waveform truncation and ignores 0x0 resize', () => {
    expect(resolveCanvasResizeMetrics(0, 200, 2, 120, 64)).toBeNull();
    expect(resolveCanvasResizeMetrics(300, 0, 2, 120, 64)).toBeNull();
    expect(resolveCanvasResizeMetrics(Number.NaN, 200, 2, 120, 64)).toBeNull();
    expect(resolveCanvasResizeMetrics(0.4, 200, 2, 120, 64)).toBeNull();

    const defaultCanvas = { width: 300, height: 150 };
    const defaultVp = resolveCanvasPhysicalViewport(defaultCanvas, 640, 200);
    expect(defaultVp.scaleX).toBeCloseTo(300 / 640, 6);
    expect(defaultVp.scaleY).toBeCloseTo(150 / 200, 6);
    const defaultScissor = computeWebGLScissorRect(defaultVp, { x: 44, y: 10, width: 586, height: 168 });
    expect(defaultScissor).toEqual({ x: 20, y: 16, width: 276, height: 127 });

    const mock = createInspectableWebGL2();
    const canvas = createCanvas(mock.gl, 300, 150);
    const waveform = new WaveformRenderer(canvas, { channelGroup: 'loads' });
    expect(waveform.backend).toBe('webgl2');
    waveform.setSeries(createGgSeries(100, 1.5, 2.0));

    mock.resetCounters();
    waveform.render();
    expect(mock.viewportCalls[0]).toEqual([0, 0, 300, 150]);
    expect(mock.scissorCalls[0]).toEqual([20, 16, 276, 127]);

    waveform.resize(0, 0, 2);
    expect(canvas.width).toBe(300);
    expect(canvas.height).toBe(150);

    waveform.resize(500, 180, 2);
    expect(canvas.width).toBe(1000);
    expect(canvas.height).toBe(360);
    mock.resetCounters();
    waveform.render();
    expect(mock.viewportCalls[0]).toEqual([0, 0, 1000, 360]);
    expect(mock.scissorCalls[0]).toEqual([88, 44, 892, 296]);

    waveform.dispose();

    const clampedMock = createInspectableWebGL2({ drawingBufferWidth: 512, drawingBufferHeight: 256 });
    const clampedCanvas = createCanvas(clampedMock.gl, 1280, 400);
    const clampedWave = new WaveformRenderer(clampedCanvas, { channelGroup: 'loads' });
    expect(clampedWave.backend).toBe('webgl2');
    clampedWave.setSeries(createGgSeries(60, 1.2, 1.4));
    clampedMock.resetCounters();
    clampedWave.render();
    expect(clampedMock.viewportCalls[0]).toEqual([0, 0, 512, 256]);
    const clampedExpected = computeWebGLScissorRect(
      resolveCanvasPhysicalViewport(clampedCanvas, 640, 200, clampedMock.gl),
      { x: 44, y: 10, width: 586, height: 168 },
    );
    expect(clampedMock.scissorCalls[0]).toEqual([
      clampedExpected.x,
      clampedExpected.y,
      clampedExpected.width,
      clampedExpected.height,
    ]);
    clampedWave.dispose();
  });

  it('G-P1-03: scales friction force vectors and trails 1:1 with min(usage, 1) * breatheR including clamped AIR fallback', () => {
    const mock = createInspectableWebGL2();
    const canvas = createCanvas(mock.gl, 400, 400);
    const renderer = new FrictionCirclesRenderer(canvas, { defaultReferencePeakN: 4600 });
    renderer.resize(400, 400, 1);

    const cellW = 200;
    const cellH = 200;
    const maxR = Math.max(14, Math.min(cellW * 0.36, cellH * 0.38));

    renderer.updateCorners(
      [
        { fx: 0, fy: 4875, fMax: 6500, usage: 0.75, loadN: 5000, wheelSpeedKph: 220 },
        { fx: 0, fy: 400, fMax: 400, usage: 1.0, loadN: 300, wheelSpeedKph: 210 },
        { fx: -5000, fy: 0, fMax: 3000, usage: 1.4, loadN: 2400, wheelSpeedKph: 180 },
        { fx: 10, fy: 0, fMax: 0.2, loadN: 0, wheelSpeedKph: 220 },
      ],
      0.01,
    );
    renderer.updateCorners(
      [
        { fx: 0, fy: 4875, fMax: 6500, usage: 0.75, loadN: 5000, wheelSpeedKph: 220 },
        { fx: 0, fy: 400, fMax: 400, usage: 1.0, loadN: 300, wheelSpeedKph: 210 },
        { fx: -5000, fy: 0, fMax: 3000, usage: 1.4, loadN: 2400, wheelSpeedKph: 180 },
        { fx: 10, fy: 0, fMax: 0.2, loadN: 0, wheelSpeedKph: 220 },
      ],
      0.02,
    );

    const snap = renderer.getStateSnapshot();
    expect(snap.corners[0].usage).toBeCloseTo(0.75, 6);
    expect(snap.corners[1].state).toBe('SLIDE');
    expect(snap.corners[3].state).toBe('AIR');
    expect(snap.corners[3].usage).toBe(1.5);

    mock.resetCounters();
    renderer.render();

    const dotBuffer = mock.createdBuffers[2]!;
    const lineBuffer = mock.createdBuffers[1]!;
    const dotUpload = mock.uploads.find((u) => u.buffer === dotBuffer);
    expect(dotUpload).toBeDefined();

    const dots = dotUpload!.copy;
    const cornerCenters: readonly [number, number][] = [
      [100, 108],
      [300, 108],
      [100, 308],
      [300, 308],
    ];
    const expectedBreatheR = [
      1.0 * maxR,
      0.16 * maxR,
      (3000 / 4600) * maxR,
      0.12 * maxR,
    ];
    const expectedRatios = [0.75, 1.0, 1.0, 1.0];

    for (let i = 0; i < 4; i += 1) {
      const [cx, cy] = cornerCenters[i]!;
      const tipX = dots[i * 6]!;
      const tipY = dots[i * 6 + 1]!;
      const dist = Math.hypot(tipX - cx, tipY - cy);
      expect(dist).toBeCloseTo(expectedRatios[i]! * expectedBreatheR[i]!, 3);
    }

    const lineUpload = mock.uploads.find((u) => u.buffer === lineBuffer && u.dstByteOffset === 0);
    expect(lineUpload).toBeDefined();
    const lines = lineUpload!.copy;
    let foundFlTrailTip = false;
    let foundFrTrailTip = false;
    const flTipX = dots[0]!;
    const flTipY = dots[1]!;
    const frTipX = dots[6]!;
    const frTipY = dots[7]!;
    for (let v = 0; v < lines.length; v += 6) {
      if (Math.abs(lines[v]! - flTipX) < 1e-3 && Math.abs(lines[v + 1]! - flTipY) < 1e-3) {
        foundFlTrailTip = true;
      }
      if (Math.abs(lines[v]! - frTipX) < 1e-3 && Math.abs(lines[v + 1]! - frTipY) < 1e-3) {
        foundFrTrailTip = true;
      }
    }
    expect(foundFlTrailTip).toBe(true);
    expect(foundFrTrailTip).toBe(true);

    renderer.dispose();
  });

  it('G-P1-07: GgDiagramRenderer caches static VBOs with geometryDirty, uploads only 24B cursor on scrub, and guarantees focus quota in MAX_DOT_VERTS', () => {
    const mock = createInspectableWebGL2();
    const canvas = createCanvas(mock.gl, 300, 300);
    const renderer = new GgDiagramRenderer(canvas);
    renderer.resize(300, 300, 2);

    const s1 = createGgSeries(240, 2.2, 2.8);
    const s2 = createGgSeries(240, 1.8, 2.4);
    renderer.setPresetOverlays([
      { id: 'focus', label: 'Focus', series: s1, color: '#45d9c8', isFocused: true },
      { id: 'peer', label: 'Peer', series: s2, color: '#ffb042', isFocused: false },
    ]);
    renderer.setCursorIndex(10);

    mock.resetCounters();
    renderer.render();
    expect(renderer.getPerfStats().uploadCount).toBe(1);
    const firstFrameUploads = mock.uploads.length;
    expect(firstFrameUploads).toBeGreaterThanOrEqual(3);

    mock.resetCounters();
    for (let f = 0; f < 15; f += 1) {
      renderer.render();
    }
    expect(mock.uploads.length).toBe(0);
    expect(renderer.getPerfStats().uploadCount).toBe(1);

    mock.resetCounters();
    const dotBuffer = mock.createdBuffers[2]!;
    for (let k = 11; k < 31; k += 1) {
      renderer.setCursorIndex(k);
      renderer.render();
    }
    expect(renderer.getPerfStats().uploadCount).toBe(1);
    expect(mock.uploads.length).toBe(20);
    for (const u of mock.uploads) {
      expect(u.buffer).toBe(dotBuffer);
      expect(u.dstByteOffset).toBe(32768 * 24);
      expect(u.byteLength).toBe(24);
    }

    renderer.setMaxG(Number.NaN);
    mock.resetCounters();
    renderer.render();
    expect(mock.uploads.length).toBe(0);

    renderer.setMaxG(5.0);
    mock.resetCounters();
    renderer.render();
    expect(renderer.getPerfStats().uploadCount).toBe(2);

    renderer.resize(340, 340, 2);
    renderer.render();
    expect(renderer.getPerfStats().uploadCount).toBe(3);

    renderer.setFocusTrackId('peer');
    renderer.render();
    expect(renderer.getPerfStats().uploadCount).toBe(4);

    renderer.resetPerfStats();
    expect(renderer.getPerfStats().renderCount).toBe(0);
    expect(renderer.getPerfStats().uploadCount).toBe(0);

    const bgA = createGgSeries(18000, 1.8, 2.0);
    const bgB = createGgSeries(18000, 2.0, 2.2);
    const focusSeries = createGgSeries(8000, 2.6, 3.0);

    renderer.setPresetOverlays([
      { id: 'bg-a', label: 'BG A', series: bgA, color: '#00ff00', isFocused: false },
      { id: 'bg-b', label: 'BG B', series: bgB, color: '#0000ff', isFocused: false },
      { id: 'hero', label: 'Hero', series: focusSeries, color: '#ff00aa', isFocused: true },
    ]);
    renderer.setCursorIndex(500);

    mock.resetCounters();
    renderer.render();
    const scatterUpload = mock.uploads.find((u) => u.buffer === dotBuffer && u.dstByteOffset === 0);
    expect(scatterUpload).toBeDefined();
    const scatterData = scatterUpload!.copy;
    const totalScatterVerts = scatterData.length / 6;
    expect(totalScatterVerts).toBe(32768);

    let heroVerts = 0;
    let firstHeroIdx = -1;
    let lastHeroIdx = -1;
    let bgAVerts = 0;
    let bgBVerts = 0;
    for (let v = 0; v < totalScatterVerts; v += 1) {
      const r = scatterData[v * 6 + 2]!;
      const g = scatterData[v * 6 + 3]!;
      const b = scatterData[v * 6 + 4]!;
      if (r > 0.9 && g < 0.1 && b > 0.5) {
        heroVerts += 1;
        if (firstHeroIdx < 0) firstHeroIdx = v;
        lastHeroIdx = v;
      } else if (g > 0.9 && r < 0.1 && b < 0.1) {
        bgAVerts += 1;
      } else if (b > 0.9 && r < 0.1 && g < 0.1) {
        bgBVerts += 1;
      }
    }
    expect(heroVerts).toBe(8000);
    expect(bgAVerts).toBe(12384);
    expect(bgBVerts).toBe(12384);
    expect(firstHeroIdx).toBe(24768);
    expect(lastHeroIdx).toBe(32767);

    renderer.resetPerfStats();
    for (let f = 0; f < 60; f += 1) {
      renderer.setCursorIndex((f * 100) % 8000);
      renderer.render();
    }
    const ggPerf = renderer.getPerfStats();
    expect(ggPerf.renderCount).toBe(60);
    expect(ggPerf.uploadCount).toBe(0);
    expect(ggPerf.cpuMs.p95).toBeLessThan(0.8);

    renderer.dispose();
  });
});
