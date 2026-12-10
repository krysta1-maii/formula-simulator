import { TELEMETRY_SAMPLE_V6_OFFSETS } from '@fs01/protocol';
import {
  parseHexColor,
  type OscilloscopeSeries,
} from './series';
import {
  PRESET_OVERLAY_PALETTE,
  SUSPENDED_OVERLAY_STYLE,
  type PresetLineStyle,
} from './palette';
import {
  GpuTimerTracker,
  TimingWindow,
  compileWebGL2Program,
  nowMs,
  type OscilloscopePerfStats,
  type RendererBackend,
} from './perf';
import {
  applyCanvasBufferSize,
  resolveCanvasPhysicalViewport,
  resolveCanvasResizeMetrics,
} from './canvasViewport';

export const GG_MAX_PRESETS = 4 as const;

export interface GgPoint {
  readonly ayG: number;
  readonly axG: number;
  readonly speedKph: number;
  readonly tRel: number;
  readonly sampleIndex: number;
}

export interface GgEnvelopeMetrics {
  readonly points: readonly GgPoint[];
  readonly hull: readonly GgPoint[];
  readonly hullAreaG2: number;
  readonly peakAccelG: number;
  readonly peakDecelG: number;
  readonly peakLatG: number;
  readonly peakCombinedG: number;
  readonly sampleCount: number;
}

export interface GgPresetOverlay {
  readonly id: string;
  readonly label: string;
  readonly series: OscilloscopeSeries;
  readonly color?: string;
  readonly lineStyle?: PresetLineStyle;
  readonly visible?: boolean;
  readonly isFocused?: boolean;
  readonly showScatter?: boolean;
  readonly showTrajectory?: boolean;
  readonly showHull?: boolean;
}

export interface GgPresetSnapshot {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly lineStyle: PresetLineStyle;
  readonly isFocused?: boolean;
  readonly sampleCount: number;
  readonly hullVertexCount: number;
  readonly hullAreaG2: number;
  readonly peakAccelG: number;
  readonly peakDecelG: number;
  readonly peakLatG: number;
  readonly peakCombinedG: number;
}

export interface GgDiagramSnapshot {
  readonly maxG: number;
  readonly ringValuesG: readonly number[];
  readonly centerX: number;
  readonly centerY: number;
  readonly radiusPx: number;
  readonly focusTrackId?: string | null;
  readonly cursorPoint: GgPoint | null;
  readonly presets: readonly GgPresetSnapshot[];
  readonly suspended: boolean;
}

export interface GgDiagramOptions {
  readonly minScaleG?: number;
  readonly maxG?: number | 'auto';
  readonly backgroundColor?: readonly [number, number, number, number];
}

const O = TELEMETRY_SAMPLE_V6_OFFSETS;
const CIRCLE_SEGMENTS = 64;
const DEFAULT_MIN_SCALE_G = 2.5;
const DEFAULT_BG: readonly [number, number, number, number] = Object.freeze([
  7 / 255,
  12 / 255,
  18 / 255,
  1,
]);

const MAX_TRI_VERTS = 4096;
const MAX_LINE_VERTS = 65536;
const MAX_DOT_VERTS = 32768;
const CURSOR_DOT_VERT_INDEX = MAX_DOT_VERTS;
const CURSOR_DOT_BYTE_OFFSET = MAX_DOT_VERTS * 6 * 4;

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
  if (uDashParams.z > 1.5) {
    float dash = max(2.0, uDashParams.x);
    float gap = max(1.5, uDashParams.y);
    float dotLen = max(2.0, dash * 0.25);
    float period = dash + gap + dotLen + gap;
    float phase = mod(vPosPx.x + vPosPx.y, period);
    bool inDash = phase <= dash;
    bool inDot = phase >= (dash + gap) && phase <= (dash + gap + dotLen);
    if (!inDash && !inDot) discard;
  } else if (uDashParams.z > 0.5) {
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
  float aa = 1.0 - smoothstep(0.32, 0.5, r);
  if (aa <= 0.01) discard;
  fragColor = vec4(vColor.rgb, vColor.a * aa);
}
`;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function cross2D(o: GgPoint, a: GgPoint, b: GgPoint): number {
  return (a.ayG - o.ayG) * (b.axG - o.axG) - (a.axG - o.axG) * (b.ayG - o.ayG);
}

export function computeConvexHull2D(points: readonly GgPoint[]): GgPoint[] {
  if (points.length === 0) return [];
  const sorted = points
    .filter((p) => Number.isFinite(p.ayG) && Number.isFinite(p.axG))
    .slice()
    .sort((a, b) => (a.ayG !== b.ayG ? a.ayG - b.ayG : a.axG - b.axG));

  if (sorted.length <= 1) return sorted;

  const unique: GgPoint[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i += 1) {
    const prev = unique[unique.length - 1]!;
    const cur = sorted[i]!;
    if (Math.abs(cur.ayG - prev.ayG) > 1e-9 || Math.abs(cur.axG - prev.axG) > 1e-9) {
      unique.push(cur);
    }
  }
  if (unique.length <= 2) return unique;

  const lower: GgPoint[] = [];
  for (const p of unique) {
    while (lower.length >= 2 && cross2D(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: GgPoint[] = [];
  for (let i = unique.length - 1; i >= 0; i -= 1) {
    const p = unique[i]!;
    while (upper.length >= 2 && cross2D(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

export function computePolygonArea(hull: readonly GgPoint[]): number {
  const n = hull.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = hull[i]!;
    const b = hull[(i + 1) % n]!;
    sum += a.ayG * b.axG - b.ayG * a.axG;
  }
  return Math.abs(sum) * 0.5;
}

export function extractGgPointAtIndex(
  series: OscilloscopeSeries | null,
  sampleIndex: number,
): GgPoint | null {
  if (!series || series.count === 0 || !Number.isFinite(sampleIndex)) return null;
  const idx = clamp(Math.round(sampleIndex), 0, series.count - 1);
  const storage = series.words;
  const base = series.getWordOffsetForIndex(idx);
  const axG = storage[base + O.accel_long_g]!;
  const ayG = storage[base + O.accel_lat_g]!;
  if (!Number.isFinite(axG) || !Number.isFinite(ayG)) return null;
  const rawSpd = storage[base + O.speed_kph]!;
  const rawT = storage[base + O.t]!;
  const t0 = series.firstTime;
  const tRel = Number.isFinite(rawT) && rawT >= t0 ? rawT - t0 : idx / series.sampleHz;
  return {
    ayG,
    axG,
    speedKph: Number.isFinite(rawSpd) ? rawSpd : 0,
    tRel,
    sampleIndex: idx,
  };
}

export function extractGgEnvelope(
  series: OscilloscopeSeries | null,
  options?: { startIndex?: number; endIndex?: number },
): GgEnvelopeMetrics {
  if (!series || series.count === 0) {
    return {
      points: [],
      hull: [],
      hullAreaG2: 0,
      peakAccelG: 0,
      peakDecelG: 0,
      peakLatG: 0,
      peakCombinedG: 0,
      sampleCount: 0,
    };
  }

  const n = series.count;
  const start = clamp(Math.trunc(options?.startIndex ?? 0), 0, n - 1);
  const end = clamp(Math.trunc(options?.endIndex ?? n - 1), start, n - 1);

  const storage = series.words;
  const cap = series.capacity;
  const head = series.head;
  const stride = series.sampleStride;
  const t0 = series.firstTime;

  const points: GgPoint[] = [];
  let peakAccelG = 0;
  let peakDecelG = 0;
  let peakLatG = 0;
  let peakCombinedG = 0;

  for (let i = start; i <= end; i += 1) {
    const slot = head + i;
    const base = (slot >= cap ? slot - cap : slot) * stride;
    const axG = storage[base + O.accel_long_g]!;
    const ayG = storage[base + O.accel_lat_g]!;
    if (!Number.isFinite(axG) || !Number.isFinite(ayG)) continue;
    const rawSpd = storage[base + O.speed_kph]!;
    const rawT = storage[base + O.t]!;
    const tRel = Number.isFinite(rawT) && rawT >= t0 ? rawT - t0 : i * 0.01;
    points.push({
      ayG,
      axG,
      speedKph: Number.isFinite(rawSpd) ? rawSpd : 0,
      tRel,
      sampleIndex: i,
    });
    if (axG > peakAccelG) peakAccelG = axG;
    if (-axG > peakDecelG) peakDecelG = -axG;
    const absAy = Math.abs(ayG);
    if (absAy > peakLatG) peakLatG = absAy;
    const combined = Math.hypot(axG, ayG);
    if (combined > peakCombinedG) peakCombinedG = combined;
  }

  const hull = computeConvexHull2D(points);
  const hullAreaG2 = computePolygonArea(hull);

  return {
    points,
    hull,
    hullAreaG2,
    peakAccelG,
    peakDecelG,
    peakLatG,
    peakCombinedG,
    sampleCount: points.length,
  };
}

interface CachedGgOverlay {
  readonly entry: GgPresetOverlay;
  readonly color: string;
  readonly rgba: readonly [number, number, number, number];
  readonly lineStyle: PresetLineStyle;
  version: number;
  envelope: GgEnvelopeMetrics;
}

function lineStyleToDashUniform(style: PresetLineStyle): readonly [number, number, number] {
  switch (style) {
    case 'solid':
      return [0, 0, 0];
    case 'long-dash':
      return [10.0, 5.0, 1.0];
    case 'dash-dot':
      return [10.0, 4.0, 2.0];
    case 'short-dash':
      return [5.0, 3.5, 1.0];
  }
}

function lineStyleToCanvas2D(style: PresetLineStyle): number[] {
  switch (style) {
    case 'solid':
      return [];
    case 'long-dash':
      return [10, 5];
    case 'dash-dot':
      return [10, 4, 2.5, 4];
    case 'short-dash':
      return [5, 3.5];
  }
}

interface CachedHullBorderDraw {
  readonly offset: number;
  readonly count: number;
  readonly dash: readonly [number, number, number];
}

function computePerOverlayQuotas(
  counts: readonly number[],
  focusedIdx: number,
  maxUnits: number,
): number[] {
  const n = counts.length;
  const quotas = new Array<number>(n).fill(0);
  if (n === 0 || maxUnits <= 0) return quotas;
  let remaining = maxUnits;
  if (focusedIdx >= 0 && focusedIdx < n) {
    const focusedNeed = Math.max(0, counts[focusedIdx]!);
    const focusedGrant = Math.min(focusedNeed, remaining);
    quotas[focusedIdx] = focusedGrant;
    remaining -= focusedGrant;
  }
  if (remaining <= 0) return quotas;
  const bgIndices: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (i !== focusedIdx && counts[i]! > 0) {
      bgIndices.push(i);
    }
  }
  while (remaining > 0 && bgIndices.length > 0) {
    let unsatisfied = 0;
    for (let j = 0; j < bgIndices.length; j += 1) {
      const idx = bgIndices[j]!;
      if (quotas[idx]! < counts[idx]!) unsatisfied += 1;
    }
    if (unsatisfied === 0) break;
    const share = Math.max(1, Math.floor(remaining / unsatisfied));
    let grantedAny = false;
    for (let j = 0; j < bgIndices.length && remaining > 0; j += 1) {
      const idx = bgIndices[j]!;
      const need = counts[idx]! - quotas[idx]!;
      if (need <= 0) continue;
      const grant = Math.min(need, share, remaining);
      quotas[idx]! += grant;
      remaining -= grant;
      grantedAny = true;
    }
    if (!grantedAny) break;
  }
  return quotas;
}

export class GgDiagramRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly minScaleG: number;
  private maxGSetting: number | 'auto';
  private readonly bgColor: readonly [number, number, number, number];

  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private fallbackCanvas: HTMLCanvasElement | null = null;
  private _backend: RendererBackend = 'webgl2';
  private _disposed = false;
  private _suspended = false;
  private contextLost = false;
  private onContextLostHandler: ((e: Event) => void) | null = null;
  private onContextRestoredHandler: ((e: Event) => void) | null = null;

  private flatProgram: WebGLProgram | null = null;
  private dotProgram: WebGLProgram | null = null;
  private flatLocCanvas: WebGLUniformLocation | null = null;
  private flatLocDash: WebGLUniformLocation | null = null;
  private dotLocCanvas: WebGLUniformLocation | null = null;
  private dotLocSize: WebGLUniformLocation | null = null;

  private triVao: WebGLVertexArrayObject | null = null;
  private lineVao: WebGLVertexArrayObject | null = null;
  private dotVao: WebGLVertexArrayObject | null = null;
  private triVbo: WebGLBuffer | null = null;
  private lineVbo: WebGLBuffer | null = null;
  private dotVbo: WebGLBuffer | null = null;

  private readonly triScratch = new Float32Array(MAX_TRI_VERTS * 6);
  private readonly lineScratch = new Float32Array(MAX_LINE_VERTS * 6);
  private readonly dotScratch = new Float32Array(MAX_DOT_VERTS * 6);
  private readonly cursorScratch = new Float32Array(6);
  private readonly cosTable = new Float32Array(CIRCLE_SEGMENTS + 1);
  private readonly sinTable = new Float32Array(CIRCLE_SEGMENTS + 1);

  private geometryDirty = true;
  private cursorDirty = true;
  private cachedTriVerts = 0;
  private cachedSuspendedTriVerts = 0;
  private cachedBaseLineVerts = 0;
  private cachedTotalLineVerts = 0;
  private cachedHullBorderDraws: CachedHullBorderDraw[] = [];
  private cachedDotVerts = 0;
  private cachedCx = 120;
  private cachedCy = 120;
  private cachedScale = 1;
  private cachedHasCursorDot = false;
  private lastCursorScreenX = Number.NaN;
  private lastCursorScreenY = Number.NaN;

  private overlays: CachedGgOverlay[] = [];
  private focusTrackId: string | null = null;
  private cursorIndex: number | null = null;

  private cssWidth = 240;
  private cssHeight = 240;
  private dpr = 1;
  private resolvedMaxG = DEFAULT_MIN_SCALE_G;

  private readonly cpuTiming = new TimingWindow();
  private gpuTimer: GpuTimerTracker | null = null;
  private renderCount = 0;
  private uploadCount = 0;

  constructor(canvas: HTMLCanvasElement, options: GgDiagramOptions = {}) {
    this.canvas = canvas;
    this.minScaleG = Math.max(1.0, options.minScaleG ?? DEFAULT_MIN_SCALE_G);
    this.maxGSetting = options.maxG ?? 'auto';
    this.bgColor = options.backgroundColor ?? DEFAULT_BG;
    this.resolvedMaxG = typeof this.maxGSetting === 'number' && Number.isFinite(this.maxGSetting)
      ? Math.max(1.0, this.maxGSetting)
      : this.minScaleG;
    for (let i = 0; i <= CIRCLE_SEGMENTS; i += 1) {
      const a = (i / CIRCLE_SEGMENTS) * Math.PI * 2;
      this.cosTable[i] = Math.cos(a);
      this.sinTable[i] = Math.sin(a);
    }
    this.initContext();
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

  private acquireCanvas2DFallback(): void {
    this._backend = 'canvas2d-fallback';
    if (this.ctx2d) return;
    try {
      this.ctx2d = this.canvas.getContext('2d');
    } catch {
      this.ctx2d = null;
    }
    if (this.ctx2d) return;

    const parent = this.canvas.parentElement;
    if (
      !this.fallbackCanvas
      && parent
      && typeof document !== 'undefined'
      && typeof document.createElement === 'function'
    ) {
      const fb = document.createElement('canvas');
      fb.width = this.canvas.width || Math.round(this.cssWidth * this.dpr);
      fb.height = this.canvas.height || Math.round(this.cssHeight * this.dpr);
      fb.className = this.canvas.className;
      fb.style.position = 'absolute';
      fb.style.inset = '0';
      fb.style.width = '100%';
      fb.style.height = '100%';
      fb.style.pointerEvents = 'none';
      fb.setAttribute('data-fallback-2d', 'true');
      const computedPos = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(parent).position
        : '';
      if (computedPos === 'static') {
        parent.style.position = 'relative';
      }
      parent.insertBefore(fb, this.canvas.nextSibling);
      this.fallbackCanvas = fb;
    }
    if (this.fallbackCanvas) {
      try {
        this.ctx2d = this.fallbackCanvas.getContext('2d');
      } catch {
        this.ctx2d = null;
      }
    }
  }

  private teardownCanvas2DFallback(): void {
    if (this.fallbackCanvas) {
      this.fallbackCanvas.remove();
      this.fallbackCanvas = null;
    }
    this.ctx2d = null;
  }

  private attachContextLifecycleListeners(): void {
    if (typeof this.canvas.addEventListener !== 'function' || this.onContextLostHandler) return;
    this.onContextLostHandler = (e: Event) => {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (this._disposed) return;
      this.contextLost = true;
      this.resetWebGL2RefsAfterLoss();
      this.acquireCanvas2DFallback();
      if (this.ctx2d) {
        this.render();
      }
    };
    this.onContextRestoredHandler = () => {
      if (this._disposed) return;
      const gl = this.getWebGL2Context();
      if (!gl) {
        this.acquireCanvas2DFallback();
        return;
      }
      try {
        this.initWebGL2Resources(gl);
        this.teardownCanvas2DFallback();
        this.gl = gl;
        this._backend = 'webgl2';
        this.contextLost = false;
        this.geometryDirty = true;
        this.cursorDirty = true;
        this.cachedHasCursorDot = false;
        this.lastCursorScreenX = Number.NaN;
        this.lastCursorScreenY = Number.NaN;
        this.render();
      } catch {
        this.cleanupWebGL2(gl);
        this.gl = null;
        this.contextLost = true;
        this.acquireCanvas2DFallback();
        if (this.ctx2d) {
          this.render();
        }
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
      }
      this.gpuTimer = null;
    }
    this.triVbo = null;
    this.lineVbo = null;
    this.dotVbo = null;
    this.triVao = null;
    this.lineVao = null;
    this.dotVao = null;
    this.flatProgram = null;
    this.dotProgram = null;
    this.flatLocCanvas = null;
    this.flatLocDash = null;
    this.dotLocCanvas = null;
    this.dotLocSize = null;
    this.gl = null;
    this.geometryDirty = true;
    this.cursorDirty = true;
    this.cachedHasCursorDot = false;
    this.lastCursorScreenX = Number.NaN;
    this.lastCursorScreenY = Number.NaN;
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
        this.gl = null;
        this.acquireCanvas2DFallback();
        return;
      }
    }
    this.acquireCanvas2DFallback();
  }

  private initWebGL2Resources(gl: WebGL2RenderingContext): void {
    this.flatProgram = compileWebGL2Program(gl, FLAT_VERT_SRC, FLAT_FRAG_SRC);
    this.dotProgram = compileWebGL2Program(gl, DOT_VERT_SRC, DOT_FRAG_SRC);
    this.flatLocCanvas = gl.getUniformLocation(this.flatProgram, 'uCanvasSize');
    this.flatLocDash = gl.getUniformLocation(this.flatProgram, 'uDashParams');
    this.dotLocCanvas = gl.getUniformLocation(this.dotProgram, 'uCanvasSize');
    this.dotLocSize = gl.getUniformLocation(this.dotProgram, 'uPointSizePx');

    const makePosColorBuffer = (byteLength: number): { vbo: WebGLBuffer; vao: WebGLVertexArrayObject } => {
      const vbo = gl.createBuffer();
      const vao = gl.createVertexArray();
      if (!vbo || !vao) throw new Error('Failed to allocate G-G WebGL2 buffers');
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, byteLength, gl.DYNAMIC_DRAW);
      gl.bindVertexArray(vao);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);
      return { vbo, vao };
    };

    const tri = makePosColorBuffer(this.triScratch.byteLength);
    this.triVbo = tri.vbo;
    this.triVao = tri.vao;

    const line = makePosColorBuffer(this.lineScratch.byteLength);
    this.lineVbo = line.vbo;
    this.lineVao = line.vao;

    const dot = makePosColorBuffer((MAX_DOT_VERTS + 1) * 6 * 4);
    this.dotVbo = dot.vbo;
    this.dotVao = dot.vao;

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
    if (this.triVbo) { gl.deleteBuffer(this.triVbo); this.triVbo = null; }
    if (this.lineVbo) { gl.deleteBuffer(this.lineVbo); this.lineVbo = null; }
    if (this.dotVbo) { gl.deleteBuffer(this.dotVbo); this.dotVbo = null; }
    if (this.triVao) { gl.deleteVertexArray(this.triVao); this.triVao = null; }
    if (this.lineVao) { gl.deleteVertexArray(this.lineVao); this.lineVao = null; }
    if (this.dotVao) { gl.deleteVertexArray(this.dotVao); this.dotVao = null; }
    if (this.flatProgram) { gl.deleteProgram(this.flatProgram); this.flatProgram = null; }
    if (this.dotProgram) { gl.deleteProgram(this.dotProgram); this.dotProgram = null; }
    this.flatLocCanvas = null;
    this.flatLocDash = null;
    this.dotLocCanvas = null;
    this.dotLocSize = null;
  }

  get backend(): RendererBackend {
    return this._backend;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  get suspended(): boolean {
    return this._suspended;
  }

  isSuspended(): boolean {
    return this._suspended;
  }

  setSuspended(suspended: boolean): void {
    const next = Boolean(suspended);
    if (this._suspended === next) return;
    this._suspended = next;
    this.geometryDirty = true;
    try {
      if (typeof this.canvas.setAttribute === 'function') {
        if (next) {
          this.canvas.setAttribute('data-osc-suspended', 'true');
        } else if (typeof this.canvas.removeAttribute === 'function') {
          this.canvas.removeAttribute('data-osc-suspended');
        } else {
          this.canvas.setAttribute('data-osc-suspended', 'false');
        }
      }
    } catch {
    }
    if (!this._disposed) {
      this.render();
    }
  }

  setSeries(primary: OscilloscopeSeries | null, baseline?: OscilloscopeSeries | null): void {
    const entries: GgPresetOverlay[] = [];
    if (primary) {
      entries.push({
        id: 'active',
        label: 'Active',
        series: primary,
        color: PRESET_OVERLAY_PALETTE[0].color,
        lineStyle: 'solid',
      });
    }
    if (baseline) {
      entries.push({
        id: 'baseline',
        label: 'Baseline A',
        series: baseline,
        color: PRESET_OVERLAY_PALETTE[1].color,
        lineStyle: 'long-dash',
      });
    }
    this.setPresetOverlays(entries);
  }

  setPresetOverlays(overlays: readonly GgPresetOverlay[]): void {
    const visible = overlays.filter((o) => o.visible !== false).slice(0, GG_MAX_PRESETS);
    this.overlays = visible.map((entry, idx) => {
      const spec = PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!;
      const color = entry.color ?? spec.color;
      return {
        entry,
        color,
        rgba: parseHexColor(color, 1),
        lineStyle: entry.lineStyle ?? spec.lineStyle,
        version: -1,
        envelope: extractGgEnvelope(null),
      };
    });
    const explicitFocused = visible.find((o) => o.isFocused);
    if (explicitFocused) {
      this.focusTrackId = explicitFocused.id;
    } else if (!this.focusTrackId || !visible.some((o) => o.id === this.focusTrackId)) {
      this.focusTrackId = visible[0]?.id ?? null;
    }
    this.geometryDirty = true;
    this.cursorDirty = true;
  }

  setFocusTrackId(trackId: string | null): void {
    let nextFocusId: string | null;
    if (trackId !== null && this.overlays.some((o) => o.entry.id === trackId)) {
      nextFocusId = trackId;
    } else if (trackId === null) {
      nextFocusId = this.overlays[0]?.entry.id ?? null;
    } else {
      nextFocusId = trackId;
    }
    if (this.focusTrackId !== nextFocusId) {
      this.focusTrackId = nextFocusId;
      this.geometryDirty = true;
      this.cursorDirty = true;
    }
  }

  getFocusTrackId(): string | null {
    return this.focusTrackId;
  }

  private getFocusedOverlayIndex(): number {
    if (this.overlays.length === 0) return -1;
    if (this.focusTrackId !== null) {
      const idx = this.overlays.findIndex((o) => o.entry.id === this.focusTrackId);
      if (idx >= 0) return idx;
    }
    return 0;
  }

  private getOverlayDrawOrder(): number[] {
    const n = this.overlays.length;
    if (n === 0) return [];
    const focusedIdx = this.getFocusedOverlayIndex();
    const order: number[] = [];
    for (let i = n - 1; i >= 0; i -= 1) {
      if (i !== focusedIdx) order.push(i);
    }
    if (focusedIdx >= 0) order.push(focusedIdx);
    return order;
  }

  setCursorIndex(sampleIndex: number | null): void {
    let nextIdx: number | null;
    if (sampleIndex === null || !Number.isFinite(sampleIndex)) {
      nextIdx = null;
    } else {
      const focusedIdx = this.getFocusedOverlayIndex();
      const focusedSeries = focusedIdx >= 0 ? this.overlays[focusedIdx]!.entry.series : null;
      if (focusedSeries && focusedSeries.count > 0) {
        nextIdx = clamp(Math.round(sampleIndex), 0, focusedSeries.count - 1);
      } else {
        nextIdx = Math.max(0, Math.round(sampleIndex));
      }
    }
    if (this.cursorIndex !== nextIdx) {
      this.cursorIndex = nextIdx;
      this.cursorDirty = true;
    }
  }

  setCursorTime(
    tSec: number | null,
    options?: { relative?: boolean; aligned?: boolean },
  ): number | null {
    if (tSec === null || !Number.isFinite(tSec)) {
      if (this.cursorIndex !== null) {
        this.cursorIndex = null;
        this.cursorDirty = true;
      }
      return null;
    }
    const focusedIdx = this.getFocusedOverlayIndex();
    const focusedSeries = focusedIdx >= 0 ? this.overlays[focusedIdx]!.entry.series : null;
    if (!focusedSeries || focusedSeries.count === 0) {
      if (this.cursorIndex !== null) {
        this.cursorIndex = null;
        this.cursorDirty = true;
      }
      return null;
    }
    const idx = focusedSeries.findNearestIndexByTime(tSec, {
      relative: options?.aligned ? false : (options?.relative ?? true),
      aligned: options?.aligned ?? false,
    });
    if (idx < 0) {
      if (this.cursorIndex !== null) {
        this.cursorIndex = null;
        this.cursorDirty = true;
      }
      return null;
    }
    if (this.cursorIndex !== idx) {
      this.cursorIndex = idx;
      this.cursorDirty = true;
    }
    return idx;
  }

  setMaxG(maxG: number | 'auto'): void {
    if (maxG !== 'auto' && (!Number.isFinite(maxG) || maxG <= 0)) {
      return;
    }
    if (this.maxGSetting !== maxG) {
      this.maxGSetting = maxG;
      this.geometryDirty = true;
      this.cursorDirty = true;
    }
  }

  resize(width: number, height: number, dpr = 1): void {
    if (this._disposed) return;
    const metrics = resolveCanvasResizeMetrics(width, height, dpr, 80, 80);
    if (!metrics) return;
    if (
      this.cssWidth !== metrics.cssWidth
      || this.cssHeight !== metrics.cssHeight
      || this.dpr !== metrics.dpr
    ) {
      this.geometryDirty = true;
      this.cursorDirty = true;
    }
    this.cssWidth = metrics.cssWidth;
    this.cssHeight = metrics.cssHeight;
    this.dpr = metrics.dpr;
    applyCanvasBufferSize(this.canvas, metrics.pixelWidth, metrics.pixelHeight, this.fallbackCanvas);
  }

  private syncEnvelopes(): boolean {
    const prevMaxG = this.resolvedMaxG;
    let anyUpdated = false;
    let peakG = this.minScaleG;
    for (const ov of this.overlays) {
      if (ov.version !== ov.entry.series.version) {
        ov.envelope = extractGgEnvelope(ov.entry.series);
        ov.version = ov.entry.series.version;
        anyUpdated = true;
      }
      if (ov.envelope.peakCombinedG > peakG) {
        peakG = ov.envelope.peakCombinedG;
      }
    }
    if (typeof this.maxGSetting === 'number' && Number.isFinite(this.maxGSetting)) {
      this.resolvedMaxG = Math.max(1.0, this.maxGSetting);
    } else {
      this.resolvedMaxG = Math.max(this.minScaleG, Math.ceil(peakG * 1.15 * 2) / 2);
    }
    if (anyUpdated || this.resolvedMaxG !== prevMaxG) {
      this.geometryDirty = true;
      this.cursorDirty = true;
    }
    return anyUpdated;
  }

  private getGeometry(): { cx: number; cy: number; radius: number; ringValuesG: number[] } {
    const cx = this.cssWidth * 0.5;
    const cy = this.cssHeight * 0.5;
    const radius = Math.max(20, Math.min(this.cssWidth, this.cssHeight) * 0.5 - 14);
    const maxRing = Math.max(1, Math.floor(this.resolvedMaxG));
    const step = maxRing > 5 ? 2 : 1;
    const ringValuesG: number[] = [];
    for (let g = step; g <= this.resolvedMaxG + 1e-6; g += step) {
      ringValuesG.push(g);
    }
    return { cx, cy, radius, ringValuesG };
  }

  private getCursorPoint(): GgPoint | null {
    const focusedIdx = this.getFocusedOverlayIndex();
    const primary = focusedIdx >= 0 ? this.overlays[focusedIdx] : undefined;
    if (!primary || this.cursorIndex === null) return null;
    const series = primary.entry.series;
    if (series.count === 0) return null;
    const clampedIdx = clamp(Math.round(this.cursorIndex), 0, series.count - 1);
    const pts = primary.envelope.points;
    if (pts.length > 0) {
      if (clampedIdx >= 0 && clampedIdx < pts.length && pts[clampedIdx]?.sampleIndex === clampedIdx) {
        return pts[clampedIdx]!;
      }
      const exact = pts.find((p) => p.sampleIndex === clampedIdx);
      if (exact) return exact;
    }
    return extractGgPointAtIndex(series, clampedIdx);
  }

  getSnapshot(): GgDiagramSnapshot {
    this.syncEnvelopes();
    const geom = this.getGeometry();
    const focusedIdx = this.getFocusedOverlayIndex();
    const resolvedFocusId = focusedIdx >= 0 ? this.overlays[focusedIdx]!.entry.id : null;
    return {
      maxG: this.resolvedMaxG,
      ringValuesG: geom.ringValuesG,
      centerX: geom.cx,
      centerY: geom.cy,
      radiusPx: geom.radius,
      focusTrackId: resolvedFocusId,
      cursorPoint: this.getCursorPoint(),
      presets: this.overlays.map((ov, idx) => ({
        id: ov.entry.id,
        label: ov.entry.label,
        color: ov.color,
        lineStyle: ov.lineStyle,
        isFocused: idx === focusedIdx,
        sampleCount: ov.envelope.sampleCount,
        hullVertexCount: ov.envelope.hull.length,
        hullAreaG2: ov.envelope.hullAreaG2,
        peakAccelG: ov.envelope.peakAccelG,
        peakDecelG: ov.envelope.peakDecelG,
        peakLatG: ov.envelope.peakLatG,
        peakCombinedG: ov.envelope.peakCombinedG,
      })),
      suspended: this._suspended,
    };
  }

  private renderWebGL2(gl: WebGL2RenderingContext): void {
    const needUpload = this.geometryDirty;
    const tBuf = this.triScratch;
    const lBuf = this.lineScratch;
    const dBuf = this.dotScratch;

    let triVerts = this.cachedTriVerts;
    let suspendedTriVerts = this.cachedSuspendedTriVerts;
    let baseLineVerts = this.cachedBaseLineVerts;
    let totalLineVerts = this.cachedTotalLineVerts;
    let dotVerts = this.cachedDotVerts;

    if (needUpload) {
      const geom = this.getGeometry();
      const { cx, cy, radius, ringValuesG } = geom;
      const scale = radius / Math.max(0.5, this.resolvedMaxG);
      this.cachedCx = cx;
      this.cachedCy = cy;
      this.cachedScale = scale;

      const focusedIdx = this.getFocusedOverlayIndex();
      const drawOrder = this.getOverlayDrawOrder();

      triVerts = 0;
      const maxHullTriVerts = MAX_TRI_VERTS - 6;
      const pushTri = (
        x0: number, y0: number,
        x1: number, y1: number,
        x2: number, y2: number,
        r: number, g: number, b: number, a: number,
      ) => {
        if (triVerts + 3 > maxHullTriVerts) return;
        let o = triVerts * 6;
        tBuf[o++] = x0; tBuf[o++] = y0; tBuf[o++] = r; tBuf[o++] = g; tBuf[o++] = b; tBuf[o++] = a;
        tBuf[o++] = x1; tBuf[o++] = y1; tBuf[o++] = r; tBuf[o++] = g; tBuf[o++] = b; tBuf[o++] = a;
        tBuf[o++] = x2; tBuf[o++] = y2; tBuf[o++] = r; tBuf[o++] = g; tBuf[o++] = b; tBuf[o++] = a;
        triVerts += 3;
      };

      for (let d = 0; d < drawOrder.length; d += 1) {
        const i = drawOrder[d]!;
        const ov = this.overlays[i]!;
        if (ov.entry.showHull === false || ov.envelope.hull.length < 3) continue;
        const hull = ov.envelope.hull;
        const x0 = cx + hull[0]!.ayG * scale;
        const y0 = cy - hull[0]!.axG * scale;
        const fillAlpha = i === focusedIdx ? 0.16 : 0.07;
        for (let k = 1; k < hull.length - 1; k += 1) {
          const hk = hull[k]!;
          const hk1 = hull[k + 1]!;
          pushTri(
            x0,
            y0,
            cx + hk.ayG * scale,
            cy - hk.axG * scale,
            cx + hk1.ayG * scale,
            cy - hk1.axG * scale,
            ov.rgba[0],
            ov.rgba[1],
            ov.rgba[2],
            fillAlpha,
          );
        }
      }

      suspendedTriVerts = 0;
      if (this._suspended && triVerts + 6 <= MAX_TRI_VERTS) {
        const sc = SUSPENDED_OVERLAY_STYLE.scrimRgba;
        const w = this.cssWidth;
        const h = this.cssHeight;
        let o = triVerts * 6;
        tBuf[o++] = 0; tBuf[o++] = 0; tBuf[o++] = sc[0]; tBuf[o++] = sc[1]; tBuf[o++] = sc[2]; tBuf[o++] = sc[3];
        tBuf[o++] = w; tBuf[o++] = 0; tBuf[o++] = sc[0]; tBuf[o++] = sc[1]; tBuf[o++] = sc[2]; tBuf[o++] = sc[3];
        tBuf[o++] = 0; tBuf[o++] = h; tBuf[o++] = sc[0]; tBuf[o++] = sc[1]; tBuf[o++] = sc[2]; tBuf[o++] = sc[3];
        tBuf[o++] = w; tBuf[o++] = 0; tBuf[o++] = sc[0]; tBuf[o++] = sc[1]; tBuf[o++] = sc[2]; tBuf[o++] = sc[3];
        tBuf[o++] = w; tBuf[o++] = h; tBuf[o++] = sc[0]; tBuf[o++] = sc[1]; tBuf[o++] = sc[2]; tBuf[o++] = sc[3];
        tBuf[o++] = 0; tBuf[o++] = h; tBuf[o++] = sc[0]; tBuf[o++] = sc[1]; tBuf[o++] = sc[2]; tBuf[o++] = sc[3];
        suspendedTriVerts = 6;
      }

      let lineCount = 0;
      const pushLine = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
        if (lineCount + 2 > MAX_LINE_VERTS) return;
        let o = lineCount * 6;
        lBuf[o++] = x0; lBuf[o++] = y0; lBuf[o++] = r; lBuf[o++] = g; lBuf[o++] = b; lBuf[o++] = a;
        lBuf[o++] = x1; lBuf[o++] = y1; lBuf[o++] = r; lBuf[o++] = g; lBuf[o++] = b; lBuf[o++] = a;
        lineCount += 2;
      };

      pushLine(cx - radius, cy, cx + radius, cy, 1, 1, 1, 0.14);
      pushLine(cx, cy - radius, cx, cy + radius, 1, 1, 1, 0.14);

      const cosT = this.cosTable;
      const sinT = this.sinTable;
      for (let rIdx = 0; rIdx < ringValuesG.length; rIdx += 1) {
        const gVal = ringValuesG[rIdx]!;
        const rPx = (gVal / this.resolvedMaxG) * radius;
        for (let s = 0; s < CIRCLE_SEGMENTS; s += 1) {
          pushLine(
            cx + cosT[s]! * rPx,
            cy + sinT[s]! * rPx,
            cx + cosT[s + 1]! * rPx,
            cy + sinT[s + 1]! * rPx,
            130 / 255, 144 / 255, 163 / 255, 0.24,
          );
        }
      }

      let reservedHullVerts = 0;
      for (let d = 0; d < drawOrder.length; d += 1) {
        const ov = this.overlays[drawOrder[d]!]!;
        if (ov.entry.showHull !== false && ov.envelope.hull.length >= 2) {
          reservedHullVerts += ov.envelope.hull.length * 2;
        }
      }
      const maxReservedHullVerts = Math.max(0, MAX_LINE_VERTS - lineCount);
      if (reservedHullVerts > maxReservedHullVerts) {
        reservedHullVerts = maxReservedHullVerts;
      }

      const trajSegCounts = new Array<number>(this.overlays.length).fill(0);
      for (let i = 0; i < this.overlays.length; i += 1) {
        const ov = this.overlays[i]!;
        if (ov.entry.showTrajectory !== false && ov.envelope.points.length >= 2) {
          trajSegCounts[i] = ov.envelope.points.length - 1;
        }
      }
      const trajBudgetVerts = Math.max(0, MAX_LINE_VERTS - lineCount - reservedHullVerts);
      const trajSegQuotas = computePerOverlayQuotas(trajSegCounts, focusedIdx, Math.floor(trajBudgetVerts / 2));

      for (let d = 0; d < drawOrder.length; d += 1) {
        const i = drawOrder[d]!;
        const ov = this.overlays[i]!;
        const segQuota = trajSegQuotas[i]!;
        if (segQuota <= 0) continue;
        const pts = ov.envelope.points;
        const alpha = i === focusedIdx ? 0.42 : 0.2;
        const r = ov.rgba[0];
        const g = ov.rgba[1];
        const b = ov.rgba[2];
        if (segQuota >= pts.length - 1) {
          let prevX = cx + pts[0]!.ayG * scale;
          let prevY = cy - pts[0]!.axG * scale;
          for (let k = 1; k < pts.length; k += 1) {
            const pk = pts[k]!;
            const nextX = cx + pk.ayG * scale;
            const nextY = cy - pk.axG * scale;
            pushLine(prevX, prevY, nextX, nextY, r, g, b, alpha);
            prevX = nextX;
            prevY = nextY;
          }
        } else {
          const maxIndex = pts.length - 1;
          let prevX = cx + pts[0]!.ayG * scale;
          let prevY = cy - pts[0]!.axG * scale;
          for (let s = 1; s <= segQuota; s += 1) {
            const idx = Math.floor((s * maxIndex) / segQuota);
            const pk = pts[idx]!;
            const nextX = cx + pk.ayG * scale;
            const nextY = cy - pk.axG * scale;
            pushLine(prevX, prevY, nextX, nextY, r, g, b, alpha);
            prevX = nextX;
            prevY = nextY;
          }
        }
      }

      baseLineVerts = lineCount;

      const hullDraws: CachedHullBorderDraw[] = [];
      for (let d = 0; d < drawOrder.length; d += 1) {
        const i = drawOrder[d]!;
        const ov = this.overlays[i]!;
        if (ov.entry.showHull === false || ov.envelope.hull.length < 2) continue;
        const hull = ov.envelope.hull;
        const isFocused = i === focusedIdx;
        const borderAlpha = isFocused ? 0.98 : 0.65;
        const startOffset = lineCount;
        for (let k = 0; k < hull.length; k += 1) {
          if (lineCount + 2 > MAX_LINE_VERTS) break;
          const p0 = hull[k]!;
          const p1 = hull[(k + 1) % hull.length]!;
          pushLine(
            cx + p0.ayG * scale,
            cy - p0.axG * scale,
            cx + p1.ayG * scale,
            cy - p1.axG * scale,
            ov.rgba[0],
            ov.rgba[1],
            ov.rgba[2],
            borderAlpha,
          );
        }
        const hVerts = lineCount - startOffset;
        if (hVerts > 0) {
          hullDraws.push({
            offset: startOffset,
            count: hVerts,
            dash: lineStyleToDashUniform(isFocused ? 'solid' : ov.lineStyle),
          });
        }
      }
      totalLineVerts = lineCount;

      const dotCounts = new Array<number>(this.overlays.length).fill(0);
      for (let i = 0; i < this.overlays.length; i += 1) {
        const ov = this.overlays[i]!;
        if (ov.entry.showScatter !== false && ov.envelope.points.length > 0) {
          dotCounts[i] = ov.envelope.points.length;
        }
      }
      const dotQuotas = computePerOverlayQuotas(dotCounts, focusedIdx, MAX_DOT_VERTS);

      dotVerts = 0;
      for (let d = 0; d < drawOrder.length; d += 1) {
        const i = drawOrder[d]!;
        const ov = this.overlays[i]!;
        const quota = dotQuotas[i]!;
        if (quota <= 0) continue;
        const pts = ov.envelope.points;
        const alpha = i === focusedIdx ? 0.72 : 0.36;
        const r = ov.rgba[0];
        const g = ov.rgba[1];
        const b = ov.rgba[2];
        if (quota >= pts.length) {
          for (let k = 0; k < pts.length && dotVerts < MAX_DOT_VERTS; k += 1) {
            const p = pts[k]!;
            let o = dotVerts * 6;
            dBuf[o++] = cx + p.ayG * scale;
            dBuf[o++] = cy - p.axG * scale;
            dBuf[o++] = r;
            dBuf[o++] = g;
            dBuf[o++] = b;
            dBuf[o++] = alpha;
            dotVerts += 1;
          }
        } else {
          const maxIndex = pts.length - 1;
          const denom = Math.max(1, quota - 1);
          for (let s = 0; s < quota && dotVerts < MAX_DOT_VERTS; s += 1) {
            const idx = quota === 1 ? 0 : Math.floor((s * maxIndex) / denom);
            const p = pts[idx]!;
            let o = dotVerts * 6;
            dBuf[o++] = cx + p.ayG * scale;
            dBuf[o++] = cy - p.axG * scale;
            dBuf[o++] = r;
            dBuf[o++] = g;
            dBuf[o++] = b;
            dBuf[o++] = alpha;
            dotVerts += 1;
          }
        }
      }

      this.cachedTriVerts = triVerts;
      this.cachedSuspendedTriVerts = suspendedTriVerts;
      this.cachedBaseLineVerts = baseLineVerts;
      this.cachedTotalLineVerts = totalLineVerts;
      this.cachedHullBorderDraws = hullDraws;
      this.cachedDotVerts = dotVerts;
      this.geometryDirty = false;
    }

    const physical = resolveCanvasPhysicalViewport(this.canvas, this.cssWidth, this.cssHeight, gl);
    gl.viewport(0, 0, physical.bufferWidth, physical.bufferHeight);
    gl.clearColor(this.bgColor[0], this.bgColor[1], this.bgColor[2], this.bgColor[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);

    const totalTriVerts = triVerts + suspendedTriVerts;
    if (totalTriVerts > 0) {
      gl.useProgram(this.flatProgram);
      gl.bindVertexArray(this.triVao);
      gl.uniform2f(this.flatLocCanvas, this.cssWidth, this.cssHeight);
      gl.uniform3f(this.flatLocDash, 0, 0, 0);
      if (needUpload) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.triVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, tBuf.subarray(0, totalTriVerts * 6));
      }
      if (triVerts > 0) {
        gl.drawArrays(gl.TRIANGLES, 0, triVerts);
      }
    }

    if (totalLineVerts > 0) {
      gl.useProgram(this.flatProgram);
      gl.bindVertexArray(this.lineVao);
      gl.uniform2f(this.flatLocCanvas, this.cssWidth, this.cssHeight);
      gl.uniform3f(this.flatLocDash, 0, 0, 0);
      if (needUpload) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, lBuf.subarray(0, totalLineVerts * 6));
      }
      if (baseLineVerts > 0) {
        gl.drawArrays(gl.LINES, 0, baseLineVerts);
      }
      const hullDraws = this.cachedHullBorderDraws;
      for (let h = 0; h < hullDraws.length; h += 1) {
        const draw = hullDraws[h]!;
        gl.uniform3f(this.flatLocDash, draw.dash[0], draw.dash[1], draw.dash[2]);
        gl.drawArrays(gl.LINES, draw.offset, draw.count);
      }
    }

    if (dotVerts > 0) {
      gl.useProgram(this.dotProgram);
      gl.bindVertexArray(this.dotVao);
      gl.uniform2f(this.dotLocCanvas, this.cssWidth, this.cssHeight);
      gl.uniform1f(this.dotLocSize, 3.0 * this.dpr);
      if (needUpload) {
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dotVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, dBuf.subarray(0, dotVerts * 6));
      }
      gl.drawArrays(gl.POINTS, 0, dotVerts);
    }

    const curPt = this.getCursorPoint();
    if (curPt) {
      const sx = this.cachedCx + curPt.ayG * this.cachedScale;
      const sy = this.cachedCy - curPt.axG * this.cachedScale;
      gl.useProgram(this.dotProgram);
      gl.bindVertexArray(this.dotVao);
      gl.uniform2f(this.dotLocCanvas, this.cssWidth, this.cssHeight);
      gl.uniform1f(this.dotLocSize, 8.5 * this.dpr);
      if (
        this.cursorDirty
        || !this.cachedHasCursorDot
        || sx !== this.lastCursorScreenX
        || sy !== this.lastCursorScreenY
      ) {
        const cBuf = this.cursorScratch;
        cBuf[0] = sx;
        cBuf[1] = sy;
        cBuf[2] = 1.0;
        cBuf[3] = 0.69;
        cBuf[4] = 0.26;
        cBuf[5] = 1.0;
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dotVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, CURSOR_DOT_BYTE_OFFSET, cBuf);
        this.lastCursorScreenX = sx;
        this.lastCursorScreenY = sy;
        this.cachedHasCursorDot = true;
      }
      this.cursorDirty = false;
      gl.drawArrays(gl.POINTS, CURSOR_DOT_VERT_INDEX, 1);
    } else {
      this.cachedHasCursorDot = false;
      this.cursorDirty = false;
    }

    if (suspendedTriVerts > 0) {
      gl.useProgram(this.flatProgram);
      gl.bindVertexArray(this.triVao);
      gl.uniform2f(this.flatLocCanvas, this.cssWidth, this.cssHeight);
      gl.uniform3f(this.flatLocDash, 0, 0, 0);
      gl.drawArrays(gl.TRIANGLES, triVerts, suspendedTriVerts);
    }

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    if (needUpload) {
      this.uploadCount += 1;
    }
  }

  private formatBgColorCss(): string {
    const [r, g, b, a] = this.bgColor;
    return `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
  }

  private renderCanvas2DFallback(): void {
    const ctx = this.ctx2d;
    if (!ctx) return;
    const geom = this.getGeometry();
    const { cx, cy, radius, ringValuesG } = geom;
    const scale = radius / Math.max(0.5, this.resolvedMaxG);
    const physical = resolveCanvasPhysicalViewport(
      this.fallbackCanvas ?? this.canvas,
      this.cssWidth,
      this.cssHeight,
    );

    ctx.save();
    ctx.setTransform(physical.scaleX, 0, 0, physical.scaleY, 0, 0);
    ctx.fillStyle = this.formatBgColorCss();
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);

    ctx.strokeStyle = 'rgba(130,144,163,0.25)';
    ctx.lineWidth = 1;
    for (const gVal of ringValuesG) {
      ctx.beginPath();
      ctx.arc(cx, cy, (gVal / this.resolvedMaxG) * radius, 0, Math.PI * 2);
      ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(255,255,255,0.14)';
    ctx.beginPath();
    ctx.moveTo(cx - radius, cy); ctx.lineTo(cx + radius, cy);
    ctx.moveTo(cx, cy - radius); ctx.lineTo(cx, cy + radius);
    ctx.stroke();

    const focusedIdx = this.getFocusedOverlayIndex();
    const drawOrder = this.getOverlayDrawOrder();
    for (let d = 0; d < drawOrder.length; d += 1) {
      const i = drawOrder[d]!;
      const ov = this.overlays[i]!;
      const pts = ov.envelope.points;
      const hull = ov.envelope.hull;
      const isFocused = i === focusedIdx;

      if (ov.entry.showTrajectory !== false && pts.length >= 2) {
        ctx.save();
        ctx.strokeStyle = ov.color;
        ctx.globalAlpha = isFocused ? 0.42 : 0.2;
        ctx.lineWidth = isFocused ? 1.3 : 1;
        ctx.beginPath();
        ctx.moveTo(cx + pts[0]!.ayG * scale, cy - pts[0]!.axG * scale);
        for (let k = 1; k < pts.length; k += 1) {
          const pk = pts[k]!;
          ctx.lineTo(cx + pk.ayG * scale, cy - pk.axG * scale);
        }
        ctx.stroke();
        ctx.restore();
      }

      if (ov.entry.showHull !== false && hull.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(cx + hull[0]!.ayG * scale, cy - hull[0]!.axG * scale);
        for (let k = 1; k < hull.length; k += 1) {
          const hk = hull[k]!;
          ctx.lineTo(cx + hk.ayG * scale, cy - hk.axG * scale);
        }
        if (hull.length >= 3) {
          ctx.closePath();
          ctx.fillStyle = ov.color;
          ctx.globalAlpha = isFocused ? 0.16 : 0.07;
          ctx.fill();
        }
        ctx.globalAlpha = isFocused ? 0.98 : 0.65;
        ctx.strokeStyle = ov.color;
        ctx.lineWidth = isFocused ? 2.0 : 1.3;
        ctx.setLineDash(lineStyleToCanvas2D(isFocused ? 'solid' : ov.lineStyle));
        ctx.stroke();
        ctx.restore();
      }

      if (ov.entry.showScatter !== false && pts.length > 0) {
        ctx.save();
        ctx.fillStyle = ov.color;
        ctx.globalAlpha = isFocused ? 0.72 : 0.36;
        for (let k = 0; k < pts.length; k += 1) {
          const p = pts[k]!;
          ctx.beginPath();
          ctx.arc(cx + p.ayG * scale, cy - p.axG * scale, 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
    }

    const curPt = this.getCursorPoint();
    if (curPt) {
      ctx.fillStyle = '#ffb042';
      ctx.beginPath();
      ctx.arc(cx + curPt.ayG * scale, cy - curPt.axG * scale, 4, 0, Math.PI * 2);
      ctx.fill();
    }
    if (this._suspended) {
      ctx.fillStyle = SUSPENDED_OVERLAY_STYLE.scrimCss;
      ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
      ctx.strokeStyle = SUSPENDED_OVERLAY_STYLE.borderCss;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.rect(0.5, 0.5, Math.max(0, this.cssWidth - 1), Math.max(0, this.cssHeight - 1));
      ctx.stroke();
    }
    ctx.restore();
  }

  render(): void {
    if (this._disposed) return;
    let gl = this.gl;
    if (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()) {
      this.contextLost = true;
      this.resetWebGL2RefsAfterLoss();
      this.acquireCanvas2DFallback();
      gl = null;
    }
    const t0 = nowMs();

    const envelopesUpdated = this.syncEnvelopes();

    if (gl) {
      this.gpuTimer?.beginFrame();
      try {
        this.renderWebGL2(gl);
      } finally {
        this.gpuTimer?.endFrame();
      }
    } else {
      if (envelopesUpdated || this.geometryDirty) {
        this.geometryDirty = false;
        this.cursorDirty = false;
        this.uploadCount += 1;
      }
      this.renderCanvas2DFallback();
    }

    this.cpuTiming.record(nowMs() - t0);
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
      }
    }
    this.teardownCanvas2DFallback();
    this.overlays = [];
  }
}
