import { TELEMETRY_SAMPLE_FLAGS, decodeTelemetrySampleLockWheel } from '@fs01/protocol';
import {
  GRAVITY_MPS2,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_SAMPLE_DT,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  type ChannelGroupDef,
  type ForceUnit,
  type OscilloscopeChannelGroupId,
  type OscilloscopeSeries,
} from './series';
import {
  GpuTimerTracker,
  TimingWindow,
  compileWebGL2Program,
  nowMs,
  type OscilloscopePerfStats,
  type RendererBackend,
} from './perf';

export const WAVEFORM_MIN_WINDOW_SEC = 0.5;
export const WAVEFORM_MAX_WINDOW_SEC = 60.0;

const MAX_TRACES = 5;
const MAX_EVENT_BANDS = 512;
const MAX_OVERLAY_VERTS = 512;
const MAX_DOT_VERTS = 64;

export interface WaveformPlotPadding {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface WaveformPlotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AxisTick {
  readonly value: number;
  readonly normPos: number;
}

export interface TimeViewportState {
  viewStartSec: number;
  viewWindowSec: number;
  autoFollow: boolean;
}

export interface WaveformViewportSnapshot {
  readonly viewStartSec: number;
  readonly viewWindowSec: number;
  readonly viewEndSec: number;
  readonly totalDurationSec: number;
  readonly autoFollow: boolean;
  readonly yMin: number;
  readonly yMax: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  readonly plotRect: WaveformPlotRect;
  readonly xTicks: readonly AxisTick[];
  readonly yTicks: readonly AxisTick[];
}

export type CursorChangeSource = 'pointer' | 'drag' | 'keyboard' | 'programmatic' | 'clear';

export interface WaveformRendererOptions {
  readonly capacity?: number;
  readonly padding?: Partial<WaveformPlotPadding>;
  readonly channelGroup?: OscilloscopeChannelGroupId;
  readonly units?: ForceUnit;
  readonly backgroundColor?: readonly [number, number, number, number];
  readonly onCursorChange?: (sampleIndex: number | null, timeSec: number | null, source: CursorChangeSource) => void;
  readonly onHoverChange?: (sampleIndex: number | null, timeSec: number | null) => void;
  readonly onViewportChange?: (viewport: WaveformViewportSnapshot) => void;
}

const DEFAULT_PADDING: WaveformPlotPadding = Object.freeze({
  left: 44,
  right: 10,
  top: 10,
  bottom: 22,
});

const DEFAULT_BG: readonly [number, number, number, number] = Object.freeze([
  7 / 255,
  12 / 255,
  18 / 255,
  1,
]);

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function timeToNormX(tRel: number, viewStartSec: number, viewWindowSec: number): number {
  const span = Math.max(1e-6, viewWindowSec);
  return (tRel - viewStartSec) / span;
}

export function normXToTime(normX: number, viewStartSec: number, viewWindowSec: number): number {
  return viewStartSec + normX * Math.max(1e-6, viewWindowSec);
}

export function valueToNormY(value: number, yMin: number, yMax: number): number {
  const span = Math.max(1e-9, yMax - yMin);
  return (value - yMin) / span;
}

export function normYToValue(normY: number, yMin: number, yMax: number): number {
  return yMin + normY * (yMax - yMin);
}

/**
 * Pure stepless time-window zoom around `anchorNormX` (`0..1`), clamped to
 * `[WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC]` and series duration.
 */
export function zoomTimeWindow(
  state: Readonly<TimeViewportState>,
  factor: number,
  anchorNormX: number,
  totalDurationSec: number,
): TimeViewportState {
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const maxSpan = Math.max(WAVEFORM_MIN_WINDOW_SEC, Math.min(WAVEFORM_MAX_WINDOW_SEC, Math.max(totalDurationSec, WAVEFORM_MIN_WINDOW_SEC)));
  const currentWindow = clamp(state.viewWindowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
  const nextWindow = clamp(currentWindow * safeFactor, WAVEFORM_MIN_WINDOW_SEC, Math.max(maxSpan, WAVEFORM_MIN_WINDOW_SEC));
  const anchor = clamp(anchorNormX, 0, 1);
  const anchorT = state.viewStartSec + anchor * currentWindow;
  const maxStart = Math.max(0, Math.max(totalDurationSec, nextWindow) - nextWindow);
  const nextStart = clamp(anchorT - anchor * nextWindow, 0, maxStart);
  const fullCover = nextWindow >= totalDurationSec - 1e-4 && nextStart <= 1e-4;
  return {
    viewStartSec: nextStart,
    viewWindowSec: nextWindow,
    autoFollow: fullCover && safeFactor >= 1 ? true : false,
  };
}

/**
 * Pure time-window pan by a normalized viewport fraction (`deltaNormX`).
 * Positive `deltaNormX` shifts the window later in time.
 */
export function panTimeWindow(
  state: Readonly<TimeViewportState>,
  deltaNormX: number,
  totalDurationSec: number,
): TimeViewportState {
  if (!Number.isFinite(deltaNormX) || deltaNormX === 0) {
    return { ...state };
  }
  const win = clamp(state.viewWindowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
  const maxStart = Math.max(0, Math.max(totalDurationSec, win) - win);
  const nextStart = clamp(state.viewStartSec + deltaNormX * win, 0, maxStart);
  return {
    viewStartSec: nextStart,
    viewWindowSec: win,
    autoFollow: false,
  };
}

export function computeAxisTicks(min: number, max: number, divisions = 4): AxisTick[] {
  const divs = Math.max(1, Math.trunc(divisions));
  const ticks: AxisTick[] = [];
  const span = max - min;
  for (let i = 0; i <= divs; i += 1) {
    const normPos = i / divs;
    ticks.push({ value: min + span * normPos, normPos });
  }
  return ticks;
}

const TRACE_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aP0;
layout(location = 1) in vec2 aP1;

uniform vec4 uPlotRect;
uniform vec2 uCanvasSize;
uniform float uTimeOrigin;
uniform vec2 uTimeRange;
uniform vec2 uValueRange;
uniform vec2 uValueTransform;
uniform float uLineWidthPx;

out float vSidePx;
out float vHalfWidthPx;
out float vDashPos;
out float vValid;

vec2 toScreenPx(vec2 p) {
  float tRel = p.x - uTimeOrigin;
  float val = (p.y - uValueTransform.x) * uValueTransform.y;
  float nx = (tRel - uTimeRange.x) / max(1e-6, uTimeRange.y - uTimeRange.x);
  float ny = (val - uValueRange.x) / max(1e-9, uValueRange.y - uValueRange.x);
  float sx = uPlotRect.x + nx * uPlotRect.z;
  float sy = uPlotRect.y + (1.0 - ny) * uPlotRect.w;
  return vec2(sx, sy);
}

void main() {
  if (isnan(aP0.y) || isnan(aP1.y)) {
    vValid = 0.0;
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }
  vValid = 1.0;
  vec2 s0 = toScreenPx(aP0);
  vec2 s1 = toScreenPx(aP1);
  vec2 d = s1 - s0;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);

  float halfCore = max(0.5, uLineWidthPx * 0.5);
  float aaPad = 0.85;
  float extent = halfCore + aaPad;

  float endT = (gl_VertexID == 2 || gl_VertexID == 3) ? 1.0 : 0.0;
  float side = (gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : -1.0;

  vec2 base = mix(s0, s1, endT);
  float capExtend = (endT * 2.0 - 1.0) * 0.45;
  vec2 posPx = base + dir * capExtend + nrm * (side * extent);

  vec2 ndc = vec2(
    (posPx.x / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (posPx.y / max(1.0, uCanvasSize.y)) * 2.0
  );

  vSidePx = side * extent;
  vHalfWidthPx = halfCore;
  vDashPos = posPx.x + abs(posPx.y) * 0.45;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const TRACE_FRAG_SRC = `#version 300 es
precision highp float;

uniform vec4 uColor;
uniform vec3 uDashParams;

in float vSidePx;
in float vHalfWidthPx;
in float vDashPos;
in float vValid;

out vec4 fragColor;

void main() {
  if (vValid < 0.5) discard;
  if (uDashParams.z > 0.5) {
    float period = max(1.0, uDashParams.x + uDashParams.y);
    float phase = mod(vDashPos, period);
    if (phase > uDashParams.x) discard;
  }
  float dist = abs(vSidePx);
  float aa = 1.0 - smoothstep(vHalfWidthPx - 0.35, vHalfWidthPx + 0.75, dist);
  if (aa <= 0.005) discard;
  fragColor = vec4(uColor.rgb, uColor.a * aa);
}
`;

const FLAT_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPosPx;
layout(location = 1) in vec4 aColor;

uniform vec2 uCanvasSize;

out vec4 vColor;
out vec2 vPosPx;

void main() {
  vec2 ndc = vec2(
    (aPosPx.x / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (aPosPx.y / max(1.0, uCanvasSize.y)) * 2.0
  );
  vColor = aColor;
  vPosPx = aPosPx;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const FLAT_FRAG_SRC = `#version 300 es
precision highp float;

uniform vec3 uDashParams;

in vec4 vColor;
in vec2 vPosPx;

out vec4 fragColor;

void main() {
  if (uDashParams.z > 0.5) {
    float period = max(1.0, uDashParams.x + uDashParams.y);
    float phase = mod(vPosPx.x + vPosPx.y, period);
    if (phase > uDashParams.x) discard;
  }
  fragColor = vColor;
}
`;

const DOT_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPosPx;
layout(location = 1) in vec4 aColor;

uniform vec2 uCanvasSize;
uniform float uPointSizePx;

out vec4 vColor;

void main() {
  vec2 ndc = vec2(
    (aPosPx.x / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (aPosPx.y / max(1.0, uCanvasSize.y)) * 2.0
  );
  vColor = aColor;
  gl_PointSize = uPointSizePx;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const DOT_FRAG_SRC = `#version 300 es
precision highp float;

in vec4 vColor;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float r = length(d);
  float aa = 1.0 - smoothstep(0.36, 0.5, r);
  if (aa <= 0.01) discard;
  fragColor = vec4(vColor.rgb, vColor.a * aa);
}
`;

interface SeriesGpuCache {
  series: OscilloscopeSeries | null;
  groupId: OscilloscopeChannelGroupId | null;
  epochGeneration: number;
  version: number;
  totalAppended: number;
  droppedCount: number;
  evictedSinceBoundsScan: number;
  vboEpochTime: number;
  rawMin: Float64Array;
  rawMax: Float64Array;
  boundsValid: boolean;
  vbos: WebGLBuffer[];
}

interface ViewportNotifySignature {
  viewStartSec: number;
  viewWindowSec: number;
  totalDurationSec: number;
  autoFollow: boolean;
  yMin: number;
  yMax: number;
  cssWidth: number;
  cssHeight: number;
}

interface TraceProgramLocations {
  readonly uPlotRect: WebGLUniformLocation | null;
  readonly uCanvasSize: WebGLUniformLocation | null;
  readonly uTimeOrigin: WebGLUniformLocation | null;
  readonly uTimeRange: WebGLUniformLocation | null;
  readonly uValueRange: WebGLUniformLocation | null;
  readonly uValueTransform: WebGLUniformLocation | null;
  readonly uLineWidthPx: WebGLUniformLocation | null;
  readonly uColor: WebGLUniformLocation | null;
  readonly uDashParams: WebGLUniformLocation | null;
}

interface FlatProgramLocations {
  readonly uCanvasSize: WebGLUniformLocation | null;
  readonly uDashParams: WebGLUniformLocation | null;
}

interface DotProgramLocations {
  readonly uCanvasSize: WebGLUniformLocation | null;
  readonly uPointSizePx: WebGLUniformLocation | null;
}

/**
 * Hardware-accelerated WebGL2 time-domain oscilloscope renderer supporting
 * 6,000-sample rings, dashed A/B baseline overlay, event bands, stepless zoom &
 * pan, cursor scrubbing, and zero per-frame JS allocations.
 */
export class WaveformRenderer {
  private readonly canvas: HTMLCanvasElement;
  private capacity: number;
  private readonly padding: WaveformPlotPadding;
  private readonly bgColor: readonly [number, number, number, number];

  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private _backend: RendererBackend = 'webgl2';
  private _disposed = false;
  private contextLost = false;
  private onContextLostHandler: ((e: Event) => void) | null = null;
  private onContextRestoredHandler: ((e: Event) => void) | null = null;

  private traceProgram: WebGLProgram | null = null;
  private flatProgram: WebGLProgram | null = null;
  private dotProgram: WebGLProgram | null = null;
  private traceLocs: TraceProgramLocations | null = null;
  private flatLocs: FlatProgramLocations | null = null;
  private dotLocs: DotProgramLocations | null = null;

  private traceVao: WebGLVertexArrayObject | null = null;
  private overlayVao: WebGLVertexArrayObject | null = null;
  private bandVao: WebGLVertexArrayObject | null = null;
  private dotVao: WebGLVertexArrayObject | null = null;

  private overlayVbo: WebGLBuffer | null = null;
  private bandVbo: WebGLBuffer | null = null;
  private dotVbo: WebGLBuffer | null = null;

  private readonly cacheB: SeriesGpuCache;
  private readonly cacheA: SeriesGpuCache;

  // Pre-allocated zero-GC scratch arrays
  private uploadScratch: Float32Array;
  private readonly overlayScratch: Float32Array;
  private readonly bandScratch: Float32Array;
  private readonly dotScratch: Float32Array;
  // Pre-computed event band runs [tRelStart, tRelEnd, kind(0=bottom,1=lock)] cached by seriesB version
  private readonly cachedEventRuns = new Float32Array(MAX_EVENT_BANDS * 3);
  private cachedEventRunCount = 0;
  private cachedEventSeries: OscilloscopeSeries | null = null;
  private cachedEventVersion = -1;

  private seriesB: OscilloscopeSeries | null = null;
  private seriesA: OscilloscopeSeries | null = null;
  private channelGroupId: OscilloscopeChannelGroupId;
  private units: ForceUnit;

  private viewport: TimeViewportState = {
    viewStartSec: 0,
    viewWindowSec: WAVEFORM_MAX_WINDOW_SEC,
    autoFollow: true,
  };
  private yMin = -10;
  private yMax = 50;
  private lastNotifiedVp: ViewportNotifySignature | null = null;

  private cssWidth = 640;
  private cssHeight = 200;
  private dpr = 1;

  private cursorIndex: number | null = null;
  private cursorPinned = false;
  private cursorSeries: OscilloscopeSeries | null = null;
  private cursorEpochGeneration = -1;
  private cursorDroppedCount = 0;
  private hoverNormX: number | null = null;

  private readonly cpuTiming = new TimingWindow();
  private gpuTimer: GpuTimerTracker | null = null;
  private renderCount = 0;
  private uploadCount = 0;

  private onCursorChangeCb: WaveformRendererOptions['onCursorChange'];
  private onHoverChangeCb: WaveformRendererOptions['onHoverChange'];
  private onViewportChangeCb: WaveformRendererOptions['onViewportChange'];

  private interactionDetach: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement, options: WaveformRendererOptions = {}) {
    this.canvas = canvas;
    this.capacity = options.capacity ?? OSCILLOSCOPE_CAPACITY;
    this.padding = Object.freeze({
      left: options.padding?.left ?? DEFAULT_PADDING.left,
      right: options.padding?.right ?? DEFAULT_PADDING.right,
      top: options.padding?.top ?? DEFAULT_PADDING.top,
      bottom: options.padding?.bottom ?? DEFAULT_PADDING.bottom,
    });
    this.bgColor = options.backgroundColor ?? DEFAULT_BG;
    this.channelGroupId = options.channelGroup ?? 'loads';
    this.units = options.units ?? 'N';
    this.onCursorChangeCb = options.onCursorChange;
    this.onHoverChangeCb = options.onHoverChange;
    this.onViewportChangeCb = options.onViewportChange;

    this.uploadScratch = new Float32Array((this.capacity + 2) * 2);
    this.overlayScratch = new Float32Array(MAX_OVERLAY_VERTS * 6);
    this.bandScratch = new Float32Array(MAX_EVENT_BANDS * 6 * 6);
    this.dotScratch = new Float32Array(MAX_DOT_VERTS * 6);

    this.cacheB = this.createEmptySeriesCache();
    this.cacheA = this.createEmptySeriesCache();

    this.initContext();
  }

  private createEmptySeriesCache(): SeriesGpuCache {
    return {
      series: null,
      groupId: null,
      epochGeneration: -1,
      version: -1,
      totalAppended: -1,
      droppedCount: 0,
      evictedSinceBoundsScan: 0,
      vboEpochTime: 0,
      rawMin: new Float64Array(MAX_TRACES),
      rawMax: new Float64Array(MAX_TRACES),
      boundsValid: false,
      vbos: [],
    };
  }

  private getWebGL2Context(): WebGL2RenderingContext | null {
    try {
      return this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      }) as WebGL2RenderingContext | null;
    } catch {
      return null;
    }
  }

  private attachContextLifecycleListeners(): void {
    if (typeof this.canvas.addEventListener !== 'function' || this.onContextLostHandler) return;
    this.onContextLostHandler = (e: Event) => {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      this.contextLost = true;
      this.resetWebGL2RefsAfterLoss();
    };
    this.onContextRestoredHandler = () => {
      if (this._disposed) return;
      const gl = this.getWebGL2Context();
      if (!gl) return;
      try {
        this.initWebGL2Resources(gl);
        this.gl = gl;
        this._backend = 'webgl2';
        this.contextLost = false;
        this.cacheB.boundsValid = false;
        this.cacheA.boundsValid = false;
        this.render();
      } catch {
        this.cleanupWebGL2(gl);
        this.gl = null;
        this.contextLost = true;
      }
    };
    this.canvas.addEventListener('webglcontextlost', this.onContextLostHandler);
    this.canvas.addEventListener('webglcontextrestored', this.onContextRestoredHandler);
  }

  private detachContextLifecycleListeners(): void {
    if (typeof this.canvas.removeEventListener !== 'function') return;
    if (this.onContextLostHandler) {
      this.canvas.removeEventListener('webglcontextlost', this.onContextLostHandler);
      this.onContextLostHandler = null;
    }
    if (this.onContextRestoredHandler) {
      this.canvas.removeEventListener('webglcontextrestored', this.onContextRestoredHandler);
      this.onContextRestoredHandler = null;
    }
  }

  private resetWebGL2RefsAfterLoss(): void {
    if (this.gpuTimer) {
      try {
        this.gpuTimer.dispose();
      } catch {
        // Ignore query deletion errors on lost context
      }
      this.gpuTimer = null;
    }
    this.cacheB.vbos.length = 0;
    this.cacheA.vbos.length = 0;
    this.cacheB.boundsValid = false;
    this.cacheA.boundsValid = false;
    this.overlayVbo = null;
    this.bandVbo = null;
    this.dotVbo = null;
    this.traceVao = null;
    this.overlayVao = null;
    this.bandVao = null;
    this.dotVao = null;
    this.traceProgram = null;
    this.flatProgram = null;
    this.dotProgram = null;
    this.traceLocs = null;
    this.flatLocs = null;
    this.dotLocs = null;
    this.gl = null;
  }

  private initContext(): void {
    const gl = this.getWebGL2Context();
    if (gl) {
      try {
        this.initWebGL2Resources(gl);
        this.gl = gl;
        this._backend = 'webgl2';
        this.attachContextLifecycleListeners();
        return;
      } catch {
        this.cleanupWebGL2(gl);
        // Canvas is already bound to a WebGL2 context; per HTML spec calling
        // getContext('2d') on the same canvas returns null and trips 2D probes.
        this.gl = null;
        this.ctx2d = null;
        this._backend = 'canvas2d-fallback';
        return;
      }
    }

    this._backend = 'canvas2d-fallback';
    try {
      this.ctx2d = this.canvas.getContext('2d');
    } catch {
      this.ctx2d = null;
    }
  }

  private initWebGL2Resources(gl: WebGL2RenderingContext): void {
    this.traceProgram = compileWebGL2Program(gl, TRACE_VERT_SRC, TRACE_FRAG_SRC);
    this.flatProgram = compileWebGL2Program(gl, FLAT_VERT_SRC, FLAT_FRAG_SRC);
    this.dotProgram = compileWebGL2Program(gl, DOT_VERT_SRC, DOT_FRAG_SRC);

    this.traceLocs = {
      uPlotRect: gl.getUniformLocation(this.traceProgram, 'uPlotRect'),
      uCanvasSize: gl.getUniformLocation(this.traceProgram, 'uCanvasSize'),
      uTimeOrigin: gl.getUniformLocation(this.traceProgram, 'uTimeOrigin'),
      uTimeRange: gl.getUniformLocation(this.traceProgram, 'uTimeRange'),
      uValueRange: gl.getUniformLocation(this.traceProgram, 'uValueRange'),
      uValueTransform: gl.getUniformLocation(this.traceProgram, 'uValueTransform'),
      uLineWidthPx: gl.getUniformLocation(this.traceProgram, 'uLineWidthPx'),
      uColor: gl.getUniformLocation(this.traceProgram, 'uColor'),
      uDashParams: gl.getUniformLocation(this.traceProgram, 'uDashParams'),
    };
    this.flatLocs = {
      uCanvasSize: gl.getUniformLocation(this.flatProgram, 'uCanvasSize'),
      uDashParams: gl.getUniformLocation(this.flatProgram, 'uDashParams'),
    };
    this.dotLocs = {
      uCanvasSize: gl.getUniformLocation(this.dotProgram, 'uCanvasSize'),
      uPointSizePx: gl.getUniformLocation(this.dotProgram, 'uPointSizePx'),
    };

    const traceBufferBytes = (this.capacity + 2) * 2 * 4;
    for (let i = 0; i < MAX_TRACES; i += 1) {
      const vbB = gl.createBuffer();
      const vbA = gl.createBuffer();
      if (!vbB || !vbA) throw new Error('Failed to allocate trace VBOs');
      gl.bindBuffer(gl.ARRAY_BUFFER, vbB);
      gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbA);
      gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      this.cacheB.vbos.push(vbB);
      this.cacheA.vbos.push(vbA);
    }

    this.traceVao = gl.createVertexArray();
    gl.bindVertexArray(this.traceVao);
    gl.enableVertexAttribArray(0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribDivisor(0, 1);
    gl.vertexAttribDivisor(1, 1);

    this.overlayVbo = gl.createBuffer();
    if (!this.overlayVbo) throw new Error('Failed to allocate overlay VBO');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.overlayScratch.byteLength, gl.DYNAMIC_DRAW);
    this.overlayVao = gl.createVertexArray();
    gl.bindVertexArray(this.overlayVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    this.bandVbo = gl.createBuffer();
    if (!this.bandVbo) throw new Error('Failed to allocate event band VBO');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bandVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.bandScratch.byteLength, gl.DYNAMIC_DRAW);
    this.bandVao = gl.createVertexArray();
    gl.bindVertexArray(this.bandVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    this.dotVbo = gl.createBuffer();
    if (!this.dotVbo) throw new Error('Failed to allocate dot VBO');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dotVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.dotScratch.byteLength, gl.DYNAMIC_DRAW);
    this.dotVao = gl.createVertexArray();
    gl.bindVertexArray(this.dotVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.gpuTimer = new GpuTimerTracker(gl);
  }

  private cleanupWebGL2(gl: WebGL2RenderingContext): void {
    if (this.gpuTimer) {
      this.gpuTimer.dispose();
      this.gpuTimer = null;
    }
    for (const buf of this.cacheB.vbos) gl.deleteBuffer(buf);
    this.cacheB.vbos.length = 0;
    for (const buf of this.cacheA.vbos) gl.deleteBuffer(buf);
    this.cacheA.vbos.length = 0;
    if (this.overlayVbo) { gl.deleteBuffer(this.overlayVbo); this.overlayVbo = null; }
    if (this.bandVbo) { gl.deleteBuffer(this.bandVbo); this.bandVbo = null; }
    if (this.dotVbo) { gl.deleteBuffer(this.dotVbo); this.dotVbo = null; }
    if (this.traceVao) { gl.deleteVertexArray(this.traceVao); this.traceVao = null; }
    if (this.overlayVao) { gl.deleteVertexArray(this.overlayVao); this.overlayVao = null; }
    if (this.bandVao) { gl.deleteVertexArray(this.bandVao); this.bandVao = null; }
    if (this.dotVao) { gl.deleteVertexArray(this.dotVao); this.dotVao = null; }
    if (this.traceProgram) { gl.deleteProgram(this.traceProgram); this.traceProgram = null; }
    if (this.flatProgram) { gl.deleteProgram(this.flatProgram); this.flatProgram = null; }
    if (this.dotProgram) { gl.deleteProgram(this.dotProgram); this.dotProgram = null; }
    this.traceLocs = null;
    this.flatLocs = null;
    this.dotLocs = null;
  }

  get backend(): RendererBackend {
    return this._backend;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  get channelGroup(): OscilloscopeChannelGroupId {
    return this.channelGroupId;
  }

  setSeries(seriesB: OscilloscopeSeries | null, seriesA?: OscilloscopeSeries | null): void {
    this.seriesB = seriesB;
    if (seriesA !== undefined) {
      this.seriesA = seriesA;
    }
  }

  setBaselineSeries(seriesA: OscilloscopeSeries | null): void {
    this.seriesA = seriesA;
  }

  setChannelGroup(groupId: OscilloscopeChannelGroupId): void {
    if (this.channelGroupId === groupId) return;
    this.channelGroupId = groupId;
    this.cacheB.boundsValid = false;
    this.cacheA.boundsValid = false;
  }

  setUnits(units: ForceUnit): void {
    this.units = units;
  }

  setCallbacks(callbacks: {
    onCursorChange?: WaveformRendererOptions['onCursorChange'];
    onHoverChange?: WaveformRendererOptions['onHoverChange'];
    onViewportChange?: WaveformRendererOptions['onViewportChange'];
  }): void {
    if ('onCursorChange' in callbacks) this.onCursorChangeCb = callbacks.onCursorChange;
    if ('onHoverChange' in callbacks) this.onHoverChangeCb = callbacks.onHoverChange;
    if ('onViewportChange' in callbacks) this.onViewportChangeCb = callbacks.onViewportChange;
  }

  private assignCursor(idx: number, pinned: boolean, series: OscilloscopeSeries): void {
    this.cursorIndex = idx;
    this.cursorPinned = pinned;
    this.cursorSeries = series;
    this.cursorEpochGeneration = series.epochGeneration;
    this.cursorDroppedCount = series.droppedCount;
  }

  private clearCursorInternal(
    notify: boolean,
    source: CursorChangeSource = 'programmatic',
  ): void {
    const hadCursor = this.cursorIndex !== null || this.cursorPinned;
    this.cursorIndex = null;
    this.cursorPinned = false;
    this.cursorSeries = null;
    this.cursorEpochGeneration = -1;
    this.cursorDroppedCount = 0;
    if (notify && hadCursor) {
      this.onCursorChangeCb?.(null, null, source);
    }
  }

  private reconcileCursorWithSeriesB(series: OscilloscopeSeries | null): void {
    if (this.cursorIndex === null && !this.cursorPinned) return;
    if (
      !series
      || series.count === 0
      || series !== this.cursorSeries
      || series.epochGeneration !== this.cursorEpochGeneration
    ) {
      this.clearCursorInternal(true, 'programmatic');
      return;
    }
    if (this.cursorIndex !== null) {
      const newlyDropped = Math.max(0, series.droppedCount - this.cursorDroppedCount);
      if (newlyDropped > 0) {
        this.cursorDroppedCount = series.droppedCount;
        const shifted = this.cursorIndex - newlyDropped;
        if (shifted < 0) {
          this.clearCursorInternal(true, 'programmatic');
        } else {
          this.cursorIndex = shifted;
          this.onCursorChangeCb?.(shifted, series.getTimeAt(shifted), 'programmatic');
        }
      } else if (this.cursorIndex >= series.count) {
        this.clearCursorInternal(true, 'programmatic');
      }
    }
  }

  getCursorIndex(): number | null {
    return this.cursorIndex;
  }

  setCursorIndex(sampleIndex: number | null, pinned = true): void {
    if (sampleIndex === null || !this.seriesB || this.seriesB.count === 0) {
      this.clearCursorInternal(false);
      return;
    }
    this.assignCursor(
      clamp(Math.round(sampleIndex), 0, this.seriesB.count - 1),
      pinned,
      this.seriesB,
    );
  }

  setHoverNormX(normX: number | null): void {
    this.hoverNormX = normX === null ? null : clamp(normX, 0, 1);
  }

  resize(width: number, height: number, dpr = 1): void {
    if (this._disposed) return;
    const w = Math.max(120, Math.round(width));
    const h = Math.max(80, Math.round(height));
    const safeDpr = clamp(Number.isFinite(dpr) && dpr > 0 ? dpr : 1, 1, 3);
    this.cssWidth = w;
    this.cssHeight = h;
    this.dpr = safeDpr;
    const pixelW = Math.round(w * safeDpr);
    const pixelH = Math.round(h * safeDpr);
    if (this.canvas.width !== pixelW || this.canvas.height !== pixelH) {
      this.canvas.width = pixelW;
      this.canvas.height = pixelH;
    }
  }

  getTotalDurationSec(): number {
    const durB = this.seriesB ? this.seriesB.durationSec : 0;
    const durA = this.seriesA ? this.seriesA.durationSec : 0;
    return Math.max(1.0, durB, durA);
  }

  private getPlotRect(): WaveformPlotRect {
    const x = this.padding.left;
    const y = this.padding.top;
    const width = Math.max(24, this.cssWidth - this.padding.left - this.padding.right);
    const height = Math.max(24, this.cssHeight - this.padding.top - this.padding.bottom);
    return { x, y, width, height };
  }

  private syncAutoFollowWindow(): void {
    const totalDur = this.getTotalDurationSec();
    if (this.viewport.autoFollow) {
      this.viewport.viewStartSec = 0;
      this.viewport.viewWindowSec = clamp(totalDur, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
    } else {
      const win = clamp(this.viewport.viewWindowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
      const maxStart = Math.max(0, Math.max(totalDur, win) - win);
      this.viewport.viewWindowSec = win;
      this.viewport.viewStartSec = clamp(this.viewport.viewStartSec, 0, maxStart);
    }
  }

  private recordViewportSignature(snap: WaveformViewportSnapshot): void {
    if (!this.lastNotifiedVp) {
      this.lastNotifiedVp = {
        viewStartSec: snap.viewStartSec,
        viewWindowSec: snap.viewWindowSec,
        totalDurationSec: snap.totalDurationSec,
        autoFollow: snap.autoFollow,
        yMin: snap.yMin,
        yMax: snap.yMax,
        cssWidth: snap.cssWidth,
        cssHeight: snap.cssHeight,
      };
      return;
    }
    this.lastNotifiedVp.viewStartSec = snap.viewStartSec;
    this.lastNotifiedVp.viewWindowSec = snap.viewWindowSec;
    this.lastNotifiedVp.totalDurationSec = snap.totalDurationSec;
    this.lastNotifiedVp.autoFollow = snap.autoFollow;
    this.lastNotifiedVp.yMin = snap.yMin;
    this.lastNotifiedVp.yMax = snap.yMax;
    this.lastNotifiedVp.cssWidth = snap.cssWidth;
    this.lastNotifiedVp.cssHeight = snap.cssHeight;
  }

  private notifyViewportIfChanged(force = false): void {
    if (!this.onViewportChangeCb) return;
    const totalDur = this.getTotalDurationSec();
    const prev = this.lastNotifiedVp;
    const changed = force
      || !prev
      || Math.abs(this.viewport.viewStartSec - prev.viewStartSec) > 1e-6
      || Math.abs(this.viewport.viewWindowSec - prev.viewWindowSec) > 1e-6
      || Math.abs(totalDur - prev.totalDurationSec) > 1e-6
      || this.viewport.autoFollow !== prev.autoFollow
      || Math.abs(this.yMin - prev.yMin) > 1e-6
      || Math.abs(this.yMax - prev.yMax) > 1e-6
      || this.cssWidth !== prev.cssWidth
      || this.cssHeight !== prev.cssHeight;
    if (!changed) return;
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb(snap);
  }

  zoomBy(factor: number, anchorNormX = 0.5): WaveformViewportSnapshot {
    this.syncAutoFollowWindow();
    const totalDur = this.getTotalDurationSec();
    this.viewport = zoomTimeWindow(this.viewport, factor, anchorNormX, totalDur);
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  zoomIn(anchorNormX = 0.5): WaveformViewportSnapshot {
    return this.zoomBy(0.65, anchorNormX);
  }

  zoomOut(anchorNormX = 0.5): WaveformViewportSnapshot {
    return this.zoomBy(1 / 0.65, anchorNormX);
  }

  panByFraction(deltaNormX: number): WaveformViewportSnapshot {
    this.syncAutoFollowWindow();
    const totalDur = this.getTotalDurationSec();
    this.viewport = panTimeWindow(this.viewport, deltaNormX, totalDur);
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  panByPixels(deltaCssPx: number): WaveformViewportSnapshot {
    const plotW = this.getPlotRect().width;
    return this.panByFraction(-deltaCssPx / Math.max(1, plotW));
  }

  setTimeWindow(startSec: number, windowSec: number, autoFollow = false): WaveformViewportSnapshot {
    const totalDur = this.getTotalDurationSec();
    const win = clamp(windowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
    const maxStart = Math.max(0, Math.max(totalDur, win) - win);
    this.viewport = {
      viewStartSec: clamp(startSec, 0, maxStart),
      viewWindowSec: win,
      autoFollow,
    };
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  resetView(): WaveformViewportSnapshot {
    const totalDur = this.getTotalDurationSec();
    this.viewport = {
      viewStartSec: 0,
      viewWindowSec: clamp(totalDur, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC),
      autoFollow: true,
    };
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  getViewportSnapshot(): WaveformViewportSnapshot {
    this.syncAutoFollowWindow();
    const totalDurationSec = this.getTotalDurationSec();
    const viewStartSec = this.viewport.viewStartSec;
    const viewWindowSec = this.viewport.viewWindowSec;
    const viewEndSec = viewStartSec + viewWindowSec;
    return {
      viewStartSec,
      viewWindowSec,
      viewEndSec,
      totalDurationSec,
      autoFollow: this.viewport.autoFollow,
      yMin: this.yMin,
      yMax: this.yMax,
      cssWidth: this.cssWidth,
      cssHeight: this.cssHeight,
      dpr: this.dpr,
      plotRect: this.getPlotRect(),
      xTicks: computeAxisTicks(viewStartSec, viewEndSec, 4),
      yTicks: computeAxisTicks(this.yMin, this.yMax, 4),
    };
  }

  /**
   * Attaches pointer wheel zoom, drag pan (Shift/middle button), and click/drag
   * cursor scrub handlers onto `element` (defaults to the waveform canvas).
   */
  attachInteraction(element: HTMLElement = this.canvas): () => void {
    this.detachInteraction();
    let mode: 'none' | 'scrub' | 'pan' = 'none';
    let lastPanX = 0;

    const getNormXFromClientX = (clientX: number): number => {
      const rect = element.getBoundingClientRect();
      const plot = this.getPlotRect();
      const localX = rect.width > 0 ? (clientX - rect.left) * (this.cssWidth / rect.width) : 0;
      return clamp((localX - plot.x) / Math.max(1, plot.width), 0, 1);
    };

    const scrubAtClientX = (clientX: number, source: CursorChangeSource): void => {
      const normX = getNormXFromClientX(clientX);
      this.hoverNormX = normX;
      const series = this.seriesB;
      if (!series || series.count === 0) return;
      this.syncAutoFollowWindow();
      const tRel = normXToTime(normX, this.viewport.viewStartSec, this.viewport.viewWindowSec);
      const idx = series.findNearestIndexByRelTime(tRel);
      if (idx >= 0) {
        this.assignCursor(idx, true, series);
        this.onCursorChangeCb?.(idx, series.getTimeAt(idx), source);
      }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const anchor = getNormXFromClientX(e.clientX);
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        this.panByFraction((delta / 400) * 0.5);
      } else {
        const factor = Math.exp(clamp(e.deltaY, -240, 240) * 0.0022);
        this.zoomBy(factor, anchor);
      }
      this.render();
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 1 || (e.button === 0 && (e.shiftKey || e.altKey))) {
        e.preventDefault();
        mode = 'pan';
        lastPanX = e.clientX;
      } else if (e.button === 0) {
        e.preventDefault();
        mode = 'scrub';
        scrubAtClientX(e.clientX, 'pointer');
        this.render();
      } else {
        return;
      }
      if (typeof element.setPointerCapture === 'function') {
        try {
          element.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if capture is unsupported in synthetic environments
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (mode === 'pan') {
        const rect = element.getBoundingClientRect();
        const scaleX = rect.width > 0 ? this.cssWidth / rect.width : 1;
        const dx = (e.clientX - lastPanX) * scaleX;
        lastPanX = e.clientX;
        this.panByPixels(dx);
        this.render();
        return;
      }
      if (mode === 'scrub') {
        scrubAtClientX(e.clientX, 'drag');
        this.render();
        return;
      }
      const normX = getNormXFromClientX(e.clientX);
      this.hoverNormX = normX;
      const series = this.seriesB;
      if (series && series.count > 0 && !this.cursorPinned) {
        this.syncAutoFollowWindow();
        const tRel = normXToTime(normX, this.viewport.viewStartSec, this.viewport.viewWindowSec);
        const idx = series.findNearestIndexByRelTime(tRel);
        if (idx >= 0) {
          this.onHoverChangeCb?.(idx, series.getTimeAt(idx));
        }
      }
      this.render();
    };

    const onPointerUp = () => {
      mode = 'none';
    };

    const onPointerLeave = () => {
      if (mode === 'none') {
        this.hoverNormX = null;
        if (!this.cursorPinned) {
          this.onHoverChangeCb?.(null, null);
        }
        this.render();
      }
    };

    const onDoubleClick = () => {
      if (this.cursorIndex !== null || this.cursorPinned) {
        this.clearCursorInternal(true, 'clear');
      } else {
        this.resetView();
      }
      this.render();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        e.stopPropagation();
        this.zoomIn();
        this.render();
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        e.stopPropagation();
        this.zoomOut();
        this.render();
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        e.stopPropagation();
        this.resetView();
        this.render();
        return;
      }
      const series = this.seriesB;
      if (!series || series.count === 0) return;
      if (e.key === 'Escape') {
        if (this.cursorIndex !== null || this.cursorPinned) {
          e.preventDefault();
          e.stopPropagation();
          this.clearCursorInternal(true, 'clear');
          this.render();
        }
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      const cur = this.cursorIndex ?? series.count - 1;
      let next: number;
      if (e.key === 'ArrowRight') next = cur + step;
      else if (e.key === 'ArrowLeft') next = cur - step;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = series.count - 1;
      else return;
      e.preventDefault();
      e.stopPropagation();
      const clamped = clamp(next, 0, series.count - 1);
      this.assignCursor(clamped, true, series);
      this.onCursorChangeCb?.(clamped, series.getTimeAt(clamped), 'keyboard');
      this.render();
    };

    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('pointerdown', onPointerDown);
    element.addEventListener('pointermove', onPointerMove);
    element.addEventListener('pointerleave', onPointerLeave);
    element.addEventListener('dblclick', onDoubleClick);
    element.addEventListener('keydown', onKeyDown);
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
    }

    const detach = () => {
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('pointerdown', onPointerDown);
      element.removeEventListener('pointermove', onPointerMove);
      element.removeEventListener('pointerleave', onPointerLeave);
      element.removeEventListener('dblclick', onDoubleClick);
      element.removeEventListener('keydown', onKeyDown);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      }
    };
    this.interactionDetach = detach;
    return detach;
  }

  detachInteraction(): void {
    if (this.interactionDetach) {
      this.interactionDetach();
      this.interactionDetach = null;
    }
  }

  private ensureCapacity(requiredCapacity: number): void {
    if (requiredCapacity <= this.capacity) return;
    this.capacity = requiredCapacity;
    this.uploadScratch = new Float32Array((this.capacity + 2) * 2);
    const gl = this.gl;
    if (gl) {
      const traceBufferBytes = (this.capacity + 2) * 2 * 4;
      for (let i = 0; i < this.cacheB.vbos.length; i += 1) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.cacheB.vbos[i]!);
        gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      }
      for (let i = 0; i < this.cacheA.vbos.length; i += 1) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.cacheA.vbos[i]!);
        gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }
    this.cacheB.boundsValid = false;
    this.cacheA.boundsValid = false;
  }

  private recomputeRawBoundsCpu(
    cache: SeriesGpuCache,
    series: OscilloscopeSeries,
    group: ChannelGroupDef,
  ): void {
    const traces = group.traces;
    const storage = series.words;
    const cap = series.capacity;
    const head = series.head;
    const count = series.count;
    const firstChunk = Math.min(count, cap - head);
    const secondChunk = count - firstChunk;

    for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
      const wOff = traces[tIdx]!.wordOffset;
      let rMin = Number.POSITIVE_INFINITY;
      let rMax = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < firstChunk; i += 1) {
        const yVal = storage[(head + i) * OSCILLOSCOPE_SAMPLE_STRIDE + wOff]!;
        if (Number.isFinite(yVal)) {
          if (yVal < rMin) rMin = yVal;
          if (yVal > rMax) rMax = yVal;
        }
      }
      for (let i = 0; i < secondChunk; i += 1) {
        const yVal = storage[i * OSCILLOSCOPE_SAMPLE_STRIDE + wOff]!;
        if (Number.isFinite(yVal)) {
          if (yVal < rMin) rMin = yVal;
          if (yVal > rMax) rMax = yVal;
        }
      }
      cache.rawMin[tIdx] = rMin;
      cache.rawMax[tIdx] = rMax;
    }
  }

  /**
   * Synchronizes GPU VBOs incrementally using `gl.bufferSubData` so steady-state
   * 60 Hz appends upload only newly added samples (~16 B/trace), including after
   * the 6,000-sample ring wraps around (`droppedCount > 0`), and zoom/pan uploads 0 B.
   */
  private syncSeriesCache(
    gl: WebGL2RenderingContext | null,
    cache: SeriesGpuCache,
    series: OscilloscopeSeries | null,
    group: ChannelGroupDef,
  ): boolean {
    if (cache === this.cacheB) {
      this.reconcileCursorWithSeriesB(series);
    }

    if (!series || series.count === 0) {
      cache.series = series;
      cache.groupId = group.id;
      cache.version = series ? series.version : -1;
      cache.epochGeneration = series ? series.epochGeneration : -1;
      cache.totalAppended = 0;
      cache.droppedCount = 0;
      cache.evictedSinceBoundsScan = 0;
      cache.boundsValid = false;
      return false;
    }

    if (series.capacity > this.capacity) {
      this.ensureCapacity(series.capacity);
    }

    const sameSeries = cache.series === series
      && cache.groupId === group.id
      && cache.epochGeneration === series.epochGeneration;

    if (sameSeries && cache.version === series.version && cache.boundsValid) {
      return false;
    }

    const delta = sameSeries ? series.totalAppended - cache.totalAppended : series.count;
    // Re-anchor vboEpochTime once elapsed span reaches 128 s to keep Float32 ULP <= 7.63 us.
    const needReEpoch = sameSeries && (series.lastTime - cache.vboEpochTime >= 128.0);
    const canIncremental = sameSeries
      && cache.boundsValid
      && !needReEpoch
      && delta > 0
      && delta < series.capacity;

    const traces = group.traces;
    const storage = series.words;
    const cap = series.capacity;
    const head = series.head;
    const count = series.count;

    if (canIncremental) {
      const startLogical = count - delta;
      const startSlot = (head + startLogical) % cap;
      const firstLen = Math.min(delta, cap - startSlot);
      const secondLen = delta - firstLen;
      const epochT = cache.vboEpochTime;

      for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
        const trace = traces[tIdx]!;
        const wOff = trace.wordOffset;
        let rMin = cache.rawMin[tIdx]!;
        let rMax = cache.rawMax[tIdx]!;

        // Chunk 1: [startSlot .. startSlot + firstLen - 1]
        for (let i = 0; i < firstLen; i += 1) {
          const slot = startSlot + i;
          const base = slot * OSCILLOSCOPE_SAMPLE_STRIDE;
          const tVal = storage[base + 1]!;
          const yVal = storage[base + wOff]!;
          this.uploadScratch[i * 2] = tVal - epochT;
          this.uploadScratch[i * 2 + 1] = yVal;
          if (Number.isFinite(yVal)) {
            if (yVal < rMin) rMin = yVal;
            if (yVal > rMax) rMax = yVal;
          }
        }
        if (gl) {
          gl.bindBuffer(gl.ARRAY_BUFFER, cache.vbos[tIdx]!);
          gl.bufferSubData(gl.ARRAY_BUFFER, startSlot * 8, this.uploadScratch.subarray(0, firstLen * 2));
        }

        // Chunk 2 (wrapped): [0 .. secondLen - 1]
        if (secondLen > 0) {
          for (let i = 0; i < secondLen; i += 1) {
            const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
            const tVal = storage[base + 1]!;
            const yVal = storage[base + wOff]!;
            this.uploadScratch[i * 2] = tVal - epochT;
            this.uploadScratch[i * 2 + 1] = yVal;
            if (Number.isFinite(yVal)) {
              if (yVal < rMin) rMin = yVal;
              if (yVal > rMax) rMax = yVal;
            }
          }
          if (gl) {
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.uploadScratch.subarray(0, secondLen * 2));
          }
        }

        // Bridge segment when wrapped across end of ring
        if (gl && head + count > cap) {
          const lastBase = (cap - 1) * OSCILLOSCOPE_SAMPLE_STRIDE;
          this.uploadScratch[0] = storage[lastBase + 1]! - epochT;
          this.uploadScratch[1] = storage[lastBase + wOff]!;
          this.uploadScratch[2] = storage[1]! - epochT;
          this.uploadScratch[3] = storage[wOff]!;
          gl.bufferSubData(gl.ARRAY_BUFFER, this.capacity * 8, this.uploadScratch.subarray(0, 4));
        }

        cache.rawMin[tIdx] = rMin;
        cache.rawMax[tIdx] = rMax;
      }

      const newlyDropped = Math.max(0, series.droppedCount - cache.droppedCount);
      cache.droppedCount = series.droppedCount;
      if (newlyDropped > 0) {
        cache.evictedSinceBoundsScan += newlyDropped;
        // Periodically refresh CPU min/max without full GPU re-upload so evicted spikes shrink Y-range.
        if (cache.evictedSinceBoundsScan >= 100) {
          cache.evictedSinceBoundsScan = 0;
          this.recomputeRawBoundsCpu(cache, series, group);
        }
      }

      cache.version = series.version;
      cache.totalAppended = series.totalAppended;
      return true;
    }

    // Full sync (on initial load, channel switch, reset, or periodic 128 s re-epoch)
    const epochT = series.firstTime;
    cache.vboEpochTime = epochT;
    const firstChunk = Math.min(count, cap - head);
    const secondChunk = count - firstChunk;

    for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
      const trace = traces[tIdx]!;
      const wOff = trace.wordOffset;
      let rMin = Number.POSITIVE_INFINITY;
      let rMax = Number.NEGATIVE_INFINITY;

      for (let i = 0; i < firstChunk; i += 1) {
        const slot = head + i;
        const base = slot * OSCILLOSCOPE_SAMPLE_STRIDE;
        const yVal = storage[base + wOff]!;
        this.uploadScratch[i * 2] = storage[base + 1]! - epochT;
        this.uploadScratch[i * 2 + 1] = yVal;
        if (Number.isFinite(yVal)) {
          if (yVal < rMin) rMin = yVal;
          if (yVal > rMax) rMax = yVal;
        }
      }
      if (gl) {
        gl.bindBuffer(gl.ARRAY_BUFFER, cache.vbos[tIdx]!);
        gl.bufferSubData(gl.ARRAY_BUFFER, head * 8, this.uploadScratch.subarray(0, firstChunk * 2));
      }

      if (secondChunk > 0) {
        for (let i = 0; i < secondChunk; i += 1) {
          const base = i * OSCILLOSCOPE_SAMPLE_STRIDE;
          const yVal = storage[base + wOff]!;
          this.uploadScratch[i * 2] = storage[base + 1]! - epochT;
          this.uploadScratch[i * 2 + 1] = yVal;
          if (Number.isFinite(yVal)) {
            if (yVal < rMin) rMin = yVal;
            if (yVal > rMax) rMax = yVal;
          }
        }
        if (gl) {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.uploadScratch.subarray(0, secondChunk * 2));
          // Update bridge segment connecting (cap - 1) -> 0
          const lastBase = (cap - 1) * OSCILLOSCOPE_SAMPLE_STRIDE;
          this.uploadScratch[0] = storage[lastBase + 1]! - epochT;
          this.uploadScratch[1] = storage[lastBase + wOff]!;
          this.uploadScratch[2] = storage[1]! - epochT;
          this.uploadScratch[3] = storage[wOff]!;
          gl.bufferSubData(gl.ARRAY_BUFFER, this.capacity * 8, this.uploadScratch.subarray(0, 4));
        }
      }

      cache.rawMin[tIdx] = rMin;
      cache.rawMax[tIdx] = rMax;
    }

    cache.series = series;
    cache.groupId = group.id;
    cache.epochGeneration = series.epochGeneration;
    cache.version = series.version;
    cache.totalAppended = series.totalAppended;
    cache.droppedCount = series.droppedCount;
    cache.evictedSinceBoundsScan = 0;
    cache.boundsValid = true;
    return true;
  }

  private computeYRange(group: ChannelGroupDef): void {
    let vMin = Number.POSITIVE_INFINITY;
    let vMax = Number.NEGATIVE_INFINITY;
    const traces = group.traces;

    const foldCache = (cache: SeriesGpuCache, series: OscilloscopeSeries | null) => {
      if (!series || series.count === 0 || !cache.boundsValid) return;
      for (let i = 0; i < traces.length; i += 1) {
        const trace = traces[i]!;
        const rMin = cache.rawMin[i]!;
        const rMax = cache.rawMax[i]!;
        if (!Number.isFinite(rMin) || !Number.isFinite(rMax)) continue;
        const offset = series.getTraceBaseOffset(trace);
        const scale = trace.scale * (trace.isForce && this.units === 'kg' ? 1 / GRAVITY_MPS2 : 1);
        const a = (rMin - offset) * scale;
        const b = (rMax - offset) * scale;
        const lo = a < b ? a : b;
        const hi = a < b ? b : a;
        if (lo < vMin) vMin = lo;
        if (hi > vMax) vMax = hi;
      }
    };

    foldCache(this.cacheB, this.seriesB);
    foldCache(this.cacheA, this.seriesA);

    if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
      vMin = -10;
      vMax = 50;
    }
    if (group.zeroLine !== null) {
      if (group.zeroLine < vMin) vMin = group.zeroLine;
      if (group.zeroLine > vMax) vMax = group.zeroLine;
    }
    const minSpan = group.forceUnits && this.units === 'kg' ? group.minSpanKg : group.minSpan;
    const span = Math.max(vMax - vMin, minSpan);
    this.yMin = vMin - span * 0.1;
    this.yMax = vMax + span * 0.12;
  }

  private drawSeriesTracesWebGL2(
    gl: WebGL2RenderingContext,
    cache: SeriesGpuCache,
    series: OscilloscopeSeries,
    group: ChannelGroupDef,
    plot: WaveformPlotRect,
    isBaseline: boolean,
  ): void {
    const locs = this.traceLocs;
    if (!locs || series.count < 2) return;

    const viewStart = this.viewport.viewStartSec;
    const viewEnd = viewStart + this.viewport.viewWindowSec;
    const [visStart, visEnd] = series.findIndexRangeByRelTime(viewStart, viewEnd);
    if (visEnd <= visStart) return;

    const cap = series.capacity;
    const head = series.head;
    const startSlot = (head + visStart) % cap;
    const visCount = visEnd - visStart + 1;
    const slice1Count = Math.min(visCount, cap - startSlot);
    const slice2Count = visCount - slice1Count;
    const hasBridge = slice2Count > 0 && slice1Count >= 1;

    gl.useProgram(this.traceProgram);
    gl.bindVertexArray(this.traceVao);
    gl.uniform4f(locs.uPlotRect, plot.x, plot.y, plot.width, plot.height);
    gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
    gl.uniform1f(locs.uTimeOrigin, series.firstTime - cache.vboEpochTime);
    gl.uniform2f(locs.uTimeRange, viewStart, viewEnd);
    gl.uniform2f(locs.uValueRange, this.yMin, this.yMax);

    const traces = group.traces;
    for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
      const trace = traces[tIdx]!;
      const offset = series.getTraceBaseOffset(trace);
      const scale = trace.scale * (trace.isForce && this.units === 'kg' ? 1 / GRAVITY_MPS2 : 1);
      gl.uniform2f(locs.uValueTransform, offset, scale);

      if (isBaseline) {
        const dash = trace.dashedBaselineStyle;
        gl.uniform1f(locs.uLineWidthPx, dash.widthPx);
        gl.uniform4f(locs.uColor, trace.rgba[0], trace.rgba[1], trace.rgba[2], dash.alpha);
        gl.uniform3f(locs.uDashParams, dash.dashPx, dash.gapPx, 1.0);
      } else {
        gl.uniform1f(locs.uLineWidthPx, 1.7);
        gl.uniform4f(locs.uColor, trace.rgba[0], trace.rgba[1], trace.rgba[2], 1.0);
        gl.uniform3f(locs.uDashParams, 0, 0, 0);
      }

      gl.bindBuffer(gl.ARRAY_BUFFER, cache.vbos[tIdx]!);

      if (slice1Count >= 2) {
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, startSlot * 8);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, (startSlot + 1) * 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, slice1Count - 1);
      }
      if (hasBridge) {
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, this.capacity * 8);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, (this.capacity + 1) * 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      }
      if (slice2Count >= 2) {
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, slice2Count - 1);
      }
    }
  }

  private syncEventBandCache(series: OscilloscopeSeries): void {
    if (this.cachedEventSeries === series && this.cachedEventVersion === series.version) {
      return;
    }
    this.cachedEventSeries = series;
    this.cachedEventVersion = series.version;
    let count = 0;
    const runs = this.cachedEventRuns;
    const n = series.count;
    let bottomStart = -1;
    let lockStart = -1;

    const pushRun = (startIdx: number, endIdx: number, kind: number) => {
      if (count >= MAX_EVENT_BANDS) return;
      const o = count * 3;
      runs[o] = series.getRelativeTimeAt(startIdx);
      runs[o + 1] = series.getRelativeTimeAt(endIdx) + OSCILLOSCOPE_SAMPLE_DT;
      runs[o + 2] = kind;
      count += 1;
    };

    for (let i = 0; i < n; i += 1) {
      const f = series.getFlagsAt(i);
      const isBottom = (f & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0;
      const isLock = decodeTelemetrySampleLockWheel(f) !== null;

      if (isBottom && bottomStart < 0) bottomStart = i;
      else if (!isBottom && bottomStart >= 0) {
        pushRun(bottomStart, i - 1, 0);
        bottomStart = -1;
      }

      if (isLock && lockStart < 0) lockStart = i;
      else if (!isLock && lockStart >= 0) {
        pushRun(lockStart, i - 1, 1);
        lockStart = -1;
      }
    }
    if (bottomStart >= 0) pushRun(bottomStart, n - 1, 0);
    if (lockStart >= 0) pushRun(lockStart, n - 1, 1);
    this.cachedEventRunCount = count;
  }

  private buildAndDrawEventBandsWebGL2(
    gl: WebGL2RenderingContext,
    series: OscilloscopeSeries,
    plot: WaveformPlotRect,
  ): void {
    const locs = this.flatLocs;
    if (!locs || series.count < 2) return;

    this.syncEventBandCache(series);
    const runCount = this.cachedEventRunCount;
    if (runCount === 0) return;

    const viewStart = this.viewport.viewStartSec;
    const viewWindow = Math.max(1e-6, this.viewport.viewWindowSec);
    const viewEnd = viewStart + viewWindow;
    const runs = this.cachedEventRuns;
    const buf = this.bandScratch;
    let bandVertCount = 0;

    for (let i = 0; i < runCount; i += 1) {
      const ro = i * 3;
      const t0 = runs[ro]!;
      const t1 = runs[ro + 1]!;
      if (t1 < viewStart || t0 > viewEnd) continue;
      if (bandVertCount + 6 > MAX_EVENT_BANDS * 6) break;

      const kind = runs[ro + 2]!;
      const r = 1.0;
      const g = kind < 0.5 ? 0.35 : 0.75;
      const b = kind < 0.5 ? 0.32 : 0.36;
      const a = kind < 0.5 ? 0.14 : 0.16;

      const x0 = plot.x + ((t0 - viewStart) / viewWindow) * plot.width;
      const x1 = plot.x + ((t1 - viewStart) / viewWindow) * plot.width;
      const y0 = plot.y;
      const y1 = plot.y + plot.height;
      const cx0 = clamp(x0, plot.x, plot.x + plot.width);
      const cx1 = clamp(Math.max(x1, cx0 + 1.5), plot.x, plot.x + plot.width);

      let o = bandVertCount * 6;
      buf[o++] = cx0; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx1; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx0; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx1; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx1; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx0; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      bandVertCount += 6;
    }

    if (bandVertCount === 0) return;
    gl.useProgram(this.flatProgram);
    gl.bindVertexArray(this.bandVao);
    gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
    gl.uniform3f(locs.uDashParams, 0, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bandVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, bandVertCount * 6));
    gl.drawArrays(gl.TRIANGLES, 0, bandVertCount);
  }

  private drawGridAndCursorsWebGL2(
    gl: WebGL2RenderingContext,
    group: ChannelGroupDef,
    plot: WaveformPlotRect,
  ): void {
    const locs = this.flatLocs;
    if (!locs) return;

    const buf = this.overlayScratch;
    let vCount = 0;
    const pushLine = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
      if (vCount + 2 > MAX_OVERLAY_VERTS) return;
      let o = vCount * 6;
      buf[o++] = x0; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = x1; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      vCount += 2;
    };

    // 5 horizontal + 5 vertical grid lines
    const gr = 130 / 255;
    const gg = 144 / 255;
    const gb = 163 / 255;
    const ga = 0.15;
    for (let i = 0; i <= 4; i += 1) {
      const gy = plot.y + (plot.height * i) / 4;
      pushLine(plot.x, gy, plot.x + plot.width, gy, gr, gg, gb, ga);
      const gx = plot.x + (plot.width * i) / 4;
      pushLine(gx, plot.y, gx, plot.y + plot.height, gr, gg, gb, ga);
    }

    // Hover crosshair (subtle white)
    if (this.hoverNormX !== null) {
      const hx = plot.x + this.hoverNormX * plot.width;
      pushLine(hx, plot.y, hx, plot.y + plot.height, 0.91, 0.93, 0.95, 0.42);
    }

    // Pinned / active replay cursor line (amber highlight)
    let cursorScreenX: number | null = null;
    if (this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count) {
      const tRel = this.seriesB.getRelativeTimeAt(this.cursorIndex);
      const nx = timeToNormX(tRel, this.viewport.viewStartSec, this.viewport.viewWindowSec);
      if (nx >= 0 && nx <= 1) {
        cursorScreenX = plot.x + nx * plot.width;
        pushLine(cursorScreenX, plot.y, cursorScreenX, plot.y + plot.height, 1.0, 0.69, 0.26, 0.92);
      }
    }

    gl.useProgram(this.flatProgram);
    gl.bindVertexArray(this.overlayVao);
    gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
    gl.uniform3f(locs.uDashParams, 0, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, vCount * 6));
    gl.drawArrays(gl.LINES, 0, vCount);

    // Dashed zero reference line
    if (group.zeroLine !== null && group.zeroLine >= this.yMin && group.zeroLine <= this.yMax) {
      const ny = valueToNormY(group.zeroLine, this.yMin, this.yMax);
      const zy = plot.y + (1 - ny) * plot.height;
      buf[0] = plot.x; buf[1] = zy; buf[2] = 1.0; buf[3] = 0.45; buf[4] = 0.45; buf[5] = 0.45;
      buf[6] = plot.x + plot.width; buf[7] = zy; buf[8] = 1.0; buf[9] = 0.45; buf[10] = 0.45; buf[11] = 0.45;
      gl.uniform3f(locs.uDashParams, 4.0, 3.0, 1.0);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, 12));
      gl.drawArrays(gl.LINES, 0, 2);
    }

    // Active cursor intersection dots
    if (cursorScreenX !== null && this.cursorIndex !== null && this.seriesB && this.dotLocs) {
      let dotCount = 0;
      const dBuf = this.dotScratch;
      for (let i = 0; i < group.traces.length; i += 1) {
        const trace = group.traces[i]!;
        const val = this.seriesB.getTracePlotValueAt(trace, this.cursorIndex, this.units);
        if (!Number.isFinite(val)) continue;
        const ny = valueToNormY(val, this.yMin, this.yMax);
        const sy = plot.y + (1 - ny) * plot.height;
        if (sy < plot.y - 2 || sy > plot.y + plot.height + 2) continue;
        let o = dotCount * 6;
        dBuf[o++] = cursorScreenX;
        dBuf[o++] = sy;
        dBuf[o++] = trace.rgba[0];
        dBuf[o++] = trace.rgba[1];
        dBuf[o++] = trace.rgba[2];
        dBuf[o++] = 1.0;
        dotCount += 1;
      }
      if (dotCount > 0) {
        gl.useProgram(this.dotProgram);
        gl.bindVertexArray(this.dotVao);
        gl.uniform2f(this.dotLocs.uCanvasSize, this.cssWidth, this.cssHeight);
        gl.uniform1f(this.dotLocs.uPointSizePx, 7.0 * this.dpr);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dotVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, dBuf.subarray(0, dotCount * 6));
        gl.drawArrays(gl.POINTS, 0, dotCount);
      }
    }
  }

  private renderCanvas2DFallback(group: ChannelGroupDef, plot: WaveformPlotRect): void {
    const ctx = this.ctx2d;
    if (!ctx) return;
    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#070c12';
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);

    ctx.strokeStyle = 'rgba(130,144,163,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 4; i += 1) {
      const gy = plot.y + (plot.height * i) / 4;
      ctx.moveTo(plot.x, gy);
      ctx.lineTo(plot.x + plot.width, gy);
      const gx = plot.x + (plot.width * i) / 4;
      ctx.moveTo(gx, plot.y);
      ctx.lineTo(gx, plot.y + plot.height);
    }
    ctx.stroke();

    const drawSeries2D = (series: OscilloscopeSeries | null, dashed: boolean) => {
      if (!series || series.count < 2) return;
      const viewStart = this.viewport.viewStartSec;
      const viewEnd = viewStart + this.viewport.viewWindowSec;
      const [visStart, visEnd] = series.findIndexRangeByRelTime(viewStart, viewEnd);
      if (visEnd <= visStart) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(plot.x, plot.y, plot.width, plot.height);
      ctx.clip();
      if (dashed) {
        ctx.setLineDash([5, 3.5]);
        ctx.globalAlpha = 0.48;
        ctx.lineWidth = 1.25;
      } else {
        ctx.lineWidth = 1.6;
      }
      for (const trace of group.traces) {
        ctx.strokeStyle = trace.color;
        ctx.beginPath();
        let penDown = false;
        for (let i = visStart; i <= visEnd; i += 1) {
          const v = series.getTracePlotValueAt(trace, i, this.units);
          if (!Number.isFinite(v)) {
            penDown = false;
            continue;
          }
          const nx = timeToNormX(series.getRelativeTimeAt(i), viewStart, this.viewport.viewWindowSec);
          const ny = valueToNormY(v, this.yMin, this.yMax);
          const x = plot.x + nx * plot.width;
          const y = plot.y + (1 - ny) * plot.height;
          if (!penDown) {
            ctx.moveTo(x, y);
            penDown = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }
      ctx.restore();
    };

    drawSeries2D(this.seriesA, true);
    drawSeries2D(this.seriesB, false);

    if (this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count) {
      const nx = timeToNormX(
        this.seriesB.getRelativeTimeAt(this.cursorIndex),
        this.viewport.viewStartSec,
        this.viewport.viewWindowSec,
      );
      if (nx >= 0 && nx <= 1) {
        const cx = plot.x + nx * plot.width;
        ctx.strokeStyle = 'rgba(255,176,66,0.92)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(cx, plot.y);
        ctx.lineTo(cx, plot.y + plot.height);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  /** Renders one frame and records CPU submit time (+ optional GPU time). */
  render(): void {
    if (this._disposed || this.contextLost) return;
    const gl = this.gl;
    if (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()) return;
    const t0 = nowMs();

    const group = OSCILLOSCOPE_CHANNEL_GROUPS[this.channelGroupId];
    this.syncAutoFollowWindow();
    const plot = this.getPlotRect();

    const uploadedB = this.syncSeriesCache(gl, this.cacheB, this.seriesB, group);
    const uploadedA = this.syncSeriesCache(gl, this.cacheA, this.seriesA, group);
    if (uploadedB || uploadedA) {
      this.uploadCount += 1;
    }
    this.computeYRange(group);
    this.notifyViewportIfChanged(false);

    if (gl) {
      this.gpuTimer?.beginFrame();
      try {
        const pixelW = this.canvas.width;
        const pixelH = this.canvas.height;
        gl.viewport(0, 0, pixelW, pixelH);
        gl.disable(gl.SCISSOR_TEST);
        gl.clearColor(this.bgColor[0], this.bgColor[1], this.bgColor[2], this.bgColor[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);

        // Scissor plot region for event bands & waveforms
        const scX = Math.max(0, Math.floor(plot.x * this.dpr));
        const scY = Math.max(0, Math.floor((this.cssHeight - (plot.y + plot.height)) * this.dpr));
        const scW = Math.max(1, Math.ceil(plot.width * this.dpr));
        const scH = Math.max(1, Math.ceil(plot.height * this.dpr));
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(scX, scY, scW, scH);

        if (this.seriesB && this.seriesB.count >= 2) {
          this.buildAndDrawEventBandsWebGL2(gl, this.seriesB, plot);
        }
        if (this.seriesA && this.seriesA.count >= 2) {
          this.drawSeriesTracesWebGL2(gl, this.cacheA, this.seriesA, group, plot, true);
        }
        if (this.seriesB && this.seriesB.count >= 2) {
          this.drawSeriesTracesWebGL2(gl, this.cacheB, this.seriesB, group, plot, false);
        }

        gl.disable(gl.SCISSOR_TEST);
        this.drawGridAndCursorsWebGL2(gl, group, plot);
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
      } finally {
        this.gpuTimer?.endFrame();
      }
    } else {
      this.renderCanvas2DFallback(group, plot);
    }

    const elapsed = nowMs() - t0;
    this.cpuTiming.record(elapsed);
    this.renderCount += 1;
  }

  getPerfStats(): OscilloscopePerfStats {
    return {
      backend: this._backend,
      renderCount: this.renderCount,
      uploadCount: this.uploadCount,
      cpuMs: this.cpuTiming.snapshot(),
      gpuMs: this.gpuTimer ? this.gpuTimer.snapshot() : null,
    };
  }

  resetPerfStats(): void {
    this.cpuTiming.reset();
    this.gpuTimer?.reset();
    this.renderCount = 0;
    this.uploadCount = 0;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.detachInteraction();
    this.detachContextLifecycleListeners();
    if (this.gl) {
      const gl = this.gl;
      this.gl = null;
      this.cleanupWebGL2(gl);
      try {
        if (!this.contextLost && !(typeof gl.isContextLost === 'function' && gl.isContextLost())) {
          const loseExt = gl.getExtension('WEBGL_lose_context') as { loseContext?: () => void } | null;
          loseExt?.loseContext?.();
        }
      } catch {
        // Ignore loseContext errors during teardown
      }
    }
    this.ctx2d = null;
    this.seriesB = null;
    this.seriesA = null;
  }
}
