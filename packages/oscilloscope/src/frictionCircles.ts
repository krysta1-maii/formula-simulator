import {
  TELEMETRY_SAMPLE_OFFSETS,
  decodeTelemetrySampleLockWheel,
} from '@fs01/protocol';
import {
  OSCILLOSCOPE_SAMPLE_STRIDE,
  type OscilloscopeSeries,
  type TelemetrySampleView,
} from './series';
import {
  GpuTimerTracker,
  TimingWindow,
  compileWebGL2Program,
  nowMs,
  type OscilloscopePerfStats,
  type RendererBackend,
} from './perf';

export type FrictionTireState = 'NORMAL' | 'SLIDE' | 'LOCK' | 'SPIN' | 'AIR';
export type FrictionCornerKey = 'FL' | 'FR' | 'RL' | 'RR';

export const FRICTION_CORNER_KEYS: readonly [FrictionCornerKey, FrictionCornerKey, FrictionCornerKey, FrictionCornerKey] =
  Object.freeze(['FL', 'FR', 'RL', 'RR'] as const);

export const FRICTION_STATE_COLORS: Readonly<Record<FrictionTireState, string>> = Object.freeze({
  NORMAL: '#45d9c8',
  SLIDE: '#ffbe5c',
  LOCK: '#ff5a52',
  SPIN: '#ff865d',
  AIR: '#667589',
});

export const FRICTION_STATE_LABELS: Readonly<Record<FrictionTireState, string>> = Object.freeze({
  NORMAL: 'GRIP',
  SLIDE: 'SLIDE 极限',
  LOCK: 'LOCK 抱死',
  SPIN: 'SPIN 空转',
  AIR: 'AIR 腾空',
});

const STATE_RGBA: Readonly<Record<FrictionTireState, readonly [number, number, number, number]>> = Object.freeze({
  NORMAL: [0x45 / 255, 0xd9 / 255, 0xc8 / 255, 1.0],
  SLIDE: [0xff / 255, 0xbe / 255, 0x5c / 255, 1.0],
  LOCK: [0xff / 255, 0x5a / 255, 0x52 / 255, 1.0],
  SPIN: [0xff / 255, 0x86 / 255, 0x5d / 255, 1.0],
  AIR: [0x66 / 255, 0x75 / 255, 0x89 / 255, 1.0],
});

const STATE_FILL_RGBA: Readonly<Record<FrictionTireState, readonly [number, number, number, number]>> = Object.freeze({
  NORMAL: [0x45 / 255, 0xd9 / 255, 0xc8 / 255, 0.09],
  SLIDE: [0xff / 255, 0xbe / 255, 0x5c / 255, 0.14],
  LOCK: [0xff / 255, 0x5a / 255, 0x52 / 255, 0.18],
  SPIN: [0xff / 255, 0x86 / 255, 0x5d / 255, 0.16],
  AIR: [0x66 / 255, 0x75 / 255, 0x89 / 255, 0.08],
});

export interface CornerFrictionInput {
  readonly fx: number;
  readonly fy: number;
  readonly fMax: number;
  readonly usage?: number;
  readonly state?: FrictionTireState;
  readonly statusCode?: number;
  readonly loadN?: number;
  readonly wheelSpeedKph?: number;
}

export interface CornerFrictionSnapshot {
  readonly key: FrictionCornerKey;
  readonly fx: number;
  readonly fy: number;
  readonly fMax: number;
  readonly usage: number;
  readonly state: FrictionTireState;
  readonly color: string;
  readonly label: string;
  readonly wheelSpeedKph: number;
}

export interface FrictionCirclesStateSnapshot {
  readonly corners: readonly [
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
  ];
  readonly fRefN: number;
  readonly simTime: number;
  readonly trailCounts: readonly [number, number, number, number];
}

export interface FrictionCirclesOptions {
  readonly trailCapacity?: number;
  readonly defaultReferencePeakN?: number;
  readonly backgroundColor?: readonly [number, number, number, number];
}

const DEFAULT_TRAIL_CAPACITY = 60;
const DEFAULT_REF_PEAK_N = 4600;
const CIRCLE_SEGMENTS = 48;
const DEFAULT_BG: readonly [number, number, number, number] = Object.freeze([
  7 / 255,
  12 / 255,
  18 / 255,
  1,
]);

const MAX_TRI_VERTS = 4 * (CIRCLE_SEGMENTS * 3 + 32);
const MAX_LINE_VERTS = 4 * (CIRCLE_SEGMENTS * 6 + DEFAULT_TRAIL_CAPACITY * 4 + 32);
const MAX_DOT_VERTS = 16;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function tireStatusCodeToFrictionState(code: number): FrictionTireState {
  switch (Math.trunc(code)) {
    case 1:
      return 'AIR';
    case 2:
      return 'LOCK';
    case 3:
      return 'SPIN';
    case 4:
      return 'SLIDE';
    default:
      return 'NORMAL';
  }
}

export function inferFrictionTireState(params: {
  state?: FrictionTireState | undefined;
  statusCode?: number | undefined;
  loadN?: number | undefined;
  fMax: number;
  usage: number;
  isLocked?: boolean | undefined;
  wheelSpeedKph?: number | undefined;
  carSpeedKph?: number | undefined;
}): FrictionTireState {
  if (params.state) return params.state;
  if (params.statusCode !== undefined && Number.isFinite(params.statusCode)) {
    return tireStatusCodeToFrictionState(params.statusCode);
  }
  if ((params.loadN !== undefined && params.loadN <= 1.0) || params.fMax <= 1.0) {
    return 'AIR';
  }
  if (params.isLocked) return 'LOCK';
  if (
    params.wheelSpeedKph !== undefined
    && params.carSpeedKph !== undefined
    && params.carSpeedKph > 8
    && params.wheelSpeedKph < params.carSpeedKph * 0.25
  ) {
    return 'LOCK';
  }
  if (
    params.wheelSpeedKph !== undefined
    && params.carSpeedKph !== undefined
    && params.wheelSpeedKph > Math.max(15, params.carSpeedKph * 1.25)
    && params.usage >= 0.85
  ) {
    return 'SPIN';
  }
  if (params.usage >= 0.92) return 'SLIDE';
  return 'NORMAL';
}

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
  float aa = 1.0 - smoothstep(0.35, 0.5, r);
  if (aa <= 0.01) discard;
  fragColor = vec4(vColor.rgb, vColor.a * aa);
}
`;

interface MutableCornerState {
  fx: number;
  fy: number;
  fMax: number;
  usage: number;
  state: FrictionTireState;
  wheelSpeedKph: number;
}

/**
 * Fixed-capacity zero-allocation trail ring per corner.
 * Each point stores 6 floats: `[xNorm, yNorm, r, g, b, simTime]`.
 */
class CornerTrailRing {
  readonly capacity: number;
  readonly data: Float32Array;
  head = 0;
  count = 0;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.data = new Float32Array(capacity * 6);
  }

  clear(): void {
    this.head = 0;
    this.count = 0;
  }

  push(xNorm: number, yNorm: number, r: number, g: number, b: number, simTime: number): void {
    let slot: number;
    if (this.count < this.capacity) {
      slot = (this.head + this.count) % this.capacity;
      this.count += 1;
    } else {
      slot = this.head;
      this.head = (this.head + 1) % this.capacity;
    }
    const o = slot * 6;
    this.data[o] = xNorm;
    this.data[o + 1] = yNorm;
    this.data[o + 2] = r;
    this.data[o + 3] = g;
    this.data[o + 4] = b;
    this.data[o + 5] = simTime;
  }

  getSlot(logicalIdx: number): number {
    const s = this.head + logicalIdx;
    return s >= this.capacity ? s - this.capacity : s;
  }
}

/**
 * Hardware-accelerated WebGL2 2×2 Breathing Friction Circles renderer
 * (`FL`, `FR`, `RL`, `RR`) with dynamic `F_max` outer rings, 50%/100% guides,
 * crosshairs, tire-state colored `(F_y, F_x)` force vectors, and zero-alloc
 * fading trail rings.
 */
export class FrictionCirclesRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly trailCapacity: number;
  private readonly bgColor: readonly [number, number, number, number];
  private fRefN: number;

  private gl: WebGL2RenderingContext | null = null;
  private ctx2d: CanvasRenderingContext2D | null = null;
  private _backend: RendererBackend = 'webgl2';
  private _disposed = false;

  private flatProgram: WebGLProgram | null = null;
  private dotProgram: WebGLProgram | null = null;
  private flatCanvasSizeLoc: WebGLUniformLocation | null = null;
  private flatDashLoc: WebGLUniformLocation | null = null;
  private dotCanvasSizeLoc: WebGLUniformLocation | null = null;
  private dotPointSizeLoc: WebGLUniformLocation | null = null;

  private triVao: WebGLVertexArrayObject | null = null;
  private lineVao: WebGLVertexArrayObject | null = null;
  private dotVao: WebGLVertexArrayObject | null = null;
  private triVbo: WebGLBuffer | null = null;
  private lineVbo: WebGLBuffer | null = null;
  private dotVbo: WebGLBuffer | null = null;

  // Pre-allocated zero-GC scratch vertex arrays (6 floats/vert: x, y, r, g, b, a)
  private readonly triScratch: Float32Array;
  private readonly lineScratch: Float32Array;
  private readonly dashedLineScratch: Float32Array;
  private readonly dotScratch: Float32Array;
  private readonly cosTable: Float32Array;
  private readonly sinTable: Float32Array;

  private readonly corners: [
    MutableCornerState,
    MutableCornerState,
    MutableCornerState,
    MutableCornerState,
  ];
  private readonly trails: [CornerTrailRing, CornerTrailRing, CornerTrailRing, CornerTrailRing];
  private simTime = 0;
  private lastTrailTime = -1;

  private cssWidth = 240;
  private cssHeight = 200;
  private dpr = 1;

  private readonly cpuTiming = new TimingWindow();
  private gpuTimer: GpuTimerTracker | null = null;
  private renderCount = 0;
  private uploadCount = 0;

  constructor(canvas: HTMLCanvasElement, options: FrictionCirclesOptions = {}) {
    this.canvas = canvas;
    this.trailCapacity = Math.max(4, Math.trunc(options.trailCapacity ?? DEFAULT_TRAIL_CAPACITY));
    this.fRefN = Math.max(1000, options.defaultReferencePeakN ?? DEFAULT_REF_PEAK_N);
    this.bgColor = options.backgroundColor ?? DEFAULT_BG;

    const lineMaxVerts = Math.max(MAX_LINE_VERTS, 4 * (CIRCLE_SEGMENTS * 6 + this.trailCapacity * 4 + 32));
    this.triScratch = new Float32Array(MAX_TRI_VERTS * 6);
    this.lineScratch = new Float32Array(lineMaxVerts * 6);
    this.dashedLineScratch = new Float32Array(4 * CIRCLE_SEGMENTS * 2 * 6);
    this.dotScratch = new Float32Array(MAX_DOT_VERTS * 6);

    this.cosTable = new Float32Array(CIRCLE_SEGMENTS + 1);
    this.sinTable = new Float32Array(CIRCLE_SEGMENTS + 1);
    for (let i = 0; i <= CIRCLE_SEGMENTS; i += 1) {
      const a = (i / CIRCLE_SEGMENTS) * Math.PI * 2;
      this.cosTable[i] = Math.cos(a);
      this.sinTable[i] = Math.sin(a);
    }

    const mkCorner = (): MutableCornerState => ({
      fx: 0,
      fy: 0,
      fMax: this.fRefN * 0.55,
      usage: 0,
      state: 'NORMAL',
      wheelSpeedKph: 0,
    });
    this.corners = [mkCorner(), mkCorner(), mkCorner(), mkCorner()];
    this.trails = [
      new CornerTrailRing(this.trailCapacity),
      new CornerTrailRing(this.trailCapacity),
      new CornerTrailRing(this.trailCapacity),
      new CornerTrailRing(this.trailCapacity),
    ];

    this.initContext();
  }

  private initContext(): void {
    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = this.canvas.getContext('webgl2', {
        alpha: false,
        antialias: true,
        depth: false,
        stencil: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: false,
      }) as WebGL2RenderingContext | null;
    } catch {
      gl = null;
    }

    if (gl) {
      try {
        this.initWebGL2Resources(gl);
        this.gl = gl;
        this._backend = 'webgl2';
        return;
      } catch {
        this.cleanupWebGL2(gl);
        gl = null;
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
    this.flatProgram = compileWebGL2Program(gl, FLAT_VERT_SRC, FLAT_FRAG_SRC);
    this.dotProgram = compileWebGL2Program(gl, DOT_VERT_SRC, DOT_FRAG_SRC);
    this.flatCanvasSizeLoc = gl.getUniformLocation(this.flatProgram, 'uCanvasSize');
    this.flatDashLoc = gl.getUniformLocation(this.flatProgram, 'uDashParams');
    this.dotCanvasSizeLoc = gl.getUniformLocation(this.dotProgram, 'uCanvasSize');
    this.dotPointSizeLoc = gl.getUniformLocation(this.dotProgram, 'uPointSizePx');

    const setupVboVao = (byteLen: number): [WebGLBuffer, WebGLVertexArrayObject] => {
      const vbo = gl.createBuffer();
      const vao = gl.createVertexArray();
      if (!vbo || !vao) throw new Error('Failed to allocate friction circle GPU buffers');
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, byteLen, gl.DYNAMIC_DRAW);
      gl.bindVertexArray(vao);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);
      return [vbo, vao];
    };

    [this.triVbo, this.triVao] = setupVboVao(this.triScratch.byteLength);
    [this.lineVbo, this.lineVao] = setupVboVao(
      Math.max(this.lineScratch.byteLength, this.dashedLineScratch.byteLength),
    );
    [this.dotVbo, this.dotVao] = setupVboVao(this.dotScratch.byteLength);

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
    this.flatCanvasSizeLoc = null;
    this.flatDashLoc = null;
    this.dotCanvasSizeLoc = null;
    this.dotPointSizeLoc = null;
  }

  get backend(): RendererBackend {
    return this._backend;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  setReferencePeakN(fRefN: number): void {
    if (Number.isFinite(fRefN) && fRefN > 500) {
      this.fRefN = fRefN;
    }
  }

  clearTrails(): void {
    for (let i = 0; i < 4; i += 1) {
      this.trails[i]!.clear();
    }
    this.lastTrailTime = -1;
  }

  pushTrailPoint(
    cornerIndex: 0 | 1 | 2 | 3,
    fx: number,
    fy: number,
    fMax: number,
    state: FrictionTireState,
    simTime: number,
  ): void {
    const fRef = Math.max(1000, this.fRefN);
    const fxNorm = (Number.isFinite(fx) ? fx : 0) / fRef;
    const fyNorm = (Number.isFinite(fy) ? fy : 0) / fRef;
    const capRatio = fMax > 1 ? clamp(fMax / fRef, 0.16, 1.0) : 0.12;
    const mag = Math.hypot(fyNorm, fxNorm);
    const scale = mag > capRatio && mag > 1e-6 ? capRatio / mag : 1;
    const rgba = STATE_RGBA[state];
    this.trails[cornerIndex].push(
      fyNorm * scale,
      -fxNorm * scale,
      rgba[0],
      rgba[1],
      rgba[2],
      simTime,
    );
  }

  updateCorners(
    inputs: readonly [CornerFrictionInput, CornerFrictionInput, CornerFrictionInput, CornerFrictionInput],
    simTime: number,
    options?: { referencePeakN?: number; recordTrail?: boolean },
  ): void {
    if (options?.referencePeakN !== undefined && Number.isFinite(options.referencePeakN)) {
      this.fRefN = Math.max(1000, options.referencePeakN);
    }
    const safeT = Number.isFinite(simTime) ? simTime : this.simTime;
    const recordTrail = options?.recordTrail ?? true;

    if (recordTrail && this.lastTrailTime >= 0 && safeT < this.lastTrailTime - 0.05) {
      this.clearTrails();
    }
    this.simTime = safeT;

    for (let i = 0; i < 4; i += 1) {
      const inp = inputs[i]!;
      const fMax = Number.isFinite(inp.fMax) ? Math.max(0, inp.fMax) : 0;
      const fx = Number.isFinite(inp.fx) ? inp.fx : 0;
      const fy = Number.isFinite(inp.fy) ? inp.fy : 0;
      const usage = inp.usage !== undefined && Number.isFinite(inp.usage)
        ? clamp(inp.usage, 0, 1.5)
        : (fMax > 1e-6 ? Math.hypot(fx, fy) / fMax : 0);
      const state = inferFrictionTireState({
        state: inp.state,
        statusCode: inp.statusCode,
        loadN: inp.loadN,
        fMax,
        usage,
        wheelSpeedKph: inp.wheelSpeedKph,
      });

      const target = this.corners[i]!;
      target.fx = fx;
      target.fy = fy;
      target.fMax = fMax;
      target.usage = usage;
      target.state = state;
      target.wheelSpeedKph = Number.isFinite(inp.wheelSpeedKph) ? inp.wheelSpeedKph! : 0;

      if (recordTrail) {
        this.pushTrailPoint(i as 0 | 1 | 2 | 3, fx, fy, fMax, state, safeT);
      }
    }
    if (recordTrail) {
      this.lastTrailTime = safeT;
    }
  }

  updateFromSample(
    sample: TelemetrySampleView,
    options?: { referencePeakN?: number; recordTrail?: boolean },
  ): void {
    if (options?.referencePeakN !== undefined && Number.isFinite(options.referencePeakN)) {
      this.fRefN = Math.max(1000, options.referencePeakN);
    }
    const recordTrail = options?.recordTrail ?? true;
    const safeT = Number.isFinite(sample.t) ? sample.t : 0;
    if (recordTrail && this.lastTrailTime >= 0 && safeT < this.lastTrailTime - 0.05) {
      this.clearTrails();
    }
    this.simTime = safeT;

    for (let i = 0; i < 4; i += 1) {
      const fx = sample.tireFx[i]!;
      const fy = sample.tireFy[i]!;
      const fMax = Math.max(0, sample.tireFmax[i]!);
      const usage = clamp(sample.tireUsage[i]!, 0, 1.5);
      const isLocked = sample.lockWheel === FRICTION_CORNER_KEYS[i];
      const state = inferFrictionTireState({
        loadN: sample.loads[i],
        fMax,
        usage,
        isLocked,
        wheelSpeedKph: sample.wheelKph[i],
        carSpeedKph: sample.speedKph,
      });

      const target = this.corners[i]!;
      target.fx = fx;
      target.fy = fy;
      target.fMax = fMax;
      target.usage = usage;
      target.state = state;
      target.wheelSpeedKph = sample.wheelKph[i]!;

      if (recordTrail) {
        this.pushTrailPoint(i as 0 | 1 | 2 | 3, fx, fy, fMax, state, safeT);
      }
    }
    if (recordTrail) {
      this.lastTrailTime = safeT;
    }
  }

  /**
   * Populates the 2×2 friction circles and recent fading trail directly from
   * `series` ending at `sampleIndex` with zero JS object allocations (ideal for
   * replay cursor scrubbing).
   */
  updateFromSeriesIndex(
    series: OscilloscopeSeries,
    sampleIndex: number,
    options?: { referencePeakN?: number; rebuildTrail?: boolean },
  ): void {
    if (series.count === 0) return;
    const idx = clamp(Math.round(sampleIndex), 0, series.count - 1);
    if (options?.referencePeakN !== undefined && Number.isFinite(options.referencePeakN)) {
      this.fRefN = Math.max(1000, options.referencePeakN);
    }

    const O = TELEMETRY_SAMPLE_OFFSETS;
    const storage = series.words;
    const cap = series.capacity;
    const head = series.head;
    const rebuild = options?.rebuildTrail ?? true;

    const startIdx = rebuild ? Math.max(0, idx - this.trailCapacity + 1) : idx;
    if (rebuild) {
      this.clearTrails();
    }

    for (let sIdx = startIdx; sIdx <= idx; sIdx += 1) {
      const slot = head + sIdx;
      const base = (slot >= cap ? slot - cap : slot) * OSCILLOSCOPE_SAMPLE_STRIDE;
      const t = storage[base + O.t]!;
      const flags = Math.trunc(storage[base + O.flags]!);
      const lockWheel = decodeTelemetrySampleLockWheel(flags);
      const carSpd = storage[base + O.speed_kph]!;
      const isLast = sIdx === idx;

      for (let c = 0; c < 4; c += 1) {
        const fx = storage[base + O.tire_fx + c]!;
        const fy = storage[base + O.tire_fy + c]!;
        const fMax = Math.max(0, storage[base + O.tire_fmax + c]!);
        const usage = clamp(storage[base + O.tire_usage + c]!, 0, 1.5);
        const loadN = storage[base + O.loads + c]!;
        const wSpd = storage[base + O.wheel_kph + c]!;
        const state = inferFrictionTireState({
          loadN,
          fMax,
          usage,
          isLocked: lockWheel === FRICTION_CORNER_KEYS[c],
          wheelSpeedKph: wSpd,
          carSpeedKph: carSpd,
        });

        this.pushTrailPoint(c as 0 | 1 | 2 | 3, fx, fy, fMax, state, t);
        if (isLast) {
          const target = this.corners[c]!;
          target.fx = fx;
          target.fy = fy;
          target.fMax = fMax;
          target.usage = usage;
          target.state = state;
          target.wheelSpeedKph = wSpd;
        }
      }
      if (isLast) {
        this.simTime = t;
        this.lastTrailTime = t;
      }
    }
  }

  resize(width: number, height: number, dpr = 1): void {
    if (this._disposed) return;
    const w = Math.max(120, Math.round(width));
    const h = Math.max(100, Math.round(height));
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

  private renderWebGL2(gl: WebGL2RenderingContext): void {
    const cssW = this.cssWidth;
    const cssH = this.cssHeight;
    const cellW = cssW * 0.5;
    const cellH = cssH * 0.5;
    const maxR = Math.max(14, Math.min(cellW * 0.36, cellH * 0.38));
    const fRef = Math.max(1000, this.fRefN);

    const triBuf = this.triScratch;
    const lineBuf = this.lineScratch;
    const dashBuf = this.dashedLineScratch;
    const dotBuf = this.dotScratch;

    let triVerts = 0;
    let lineVerts = 0;
    let dashVerts = 0;
    let dotVerts = 0;

    const pushLine = (
      target: Float32Array,
      vIdx: number,
      x0: number, y0: number,
      x1: number, y1: number,
      r: number, g: number, b: number, a: number,
    ): number => {
      let o = vIdx * 6;
      target[o++] = x0; target[o++] = y0; target[o++] = r; target[o++] = g; target[o++] = b; target[o++] = a;
      target[o++] = x1; target[o++] = y1; target[o++] = r; target[o++] = g; target[o++] = b; target[o++] = a;
      return vIdx + 2;
    };

    const pushThickLineTri = (
      x0: number, y0: number,
      x1: number, y1: number,
      halfW: number,
      r: number, g: number, b: number, a: number,
    ) => {
      const dx = x1 - x0;
      const dy = y1 - y0;
      const len = Math.hypot(dx, dy);
      if (len < 1e-4) return;
      const nx = (-dy / len) * halfW;
      const ny = (dx / len) * halfW;
      let o = triVerts * 6;
      // Tri 1
      triBuf[o++] = x0 - nx; triBuf[o++] = y0 - ny; triBuf[o++] = r; triBuf[o++] = g; triBuf[o++] = b; triBuf[o++] = a;
      triBuf[o++] = x0 + nx; triBuf[o++] = y0 + ny; triBuf[o++] = r; triBuf[o++] = g; triBuf[o++] = b; triBuf[o++] = a;
      triBuf[o++] = x1 + nx; triBuf[o++] = y1 + ny; triBuf[o++] = r; triBuf[o++] = g; triBuf[o++] = b; triBuf[o++] = a;
      // Tri 2
      triBuf[o++] = x0 - nx; triBuf[o++] = y0 - ny; triBuf[o++] = r; triBuf[o++] = g; triBuf[o++] = b; triBuf[o++] = a;
      triBuf[o++] = x1 + nx; triBuf[o++] = y1 + ny; triBuf[o++] = r; triBuf[o++] = g; triBuf[o++] = b; triBuf[o++] = a;
      triBuf[o++] = x1 - nx; triBuf[o++] = y1 - ny; triBuf[o++] = r; triBuf[o++] = g; triBuf[o++] = b; triBuf[o++] = a;
      triVerts += 6;
    };

    // 2x2 subtle cell dividers
    lineVerts = pushLine(lineBuf, lineVerts, cellW, 4, cellW, cssH - 4, 1, 1, 1, 0.08);
    lineVerts = pushLine(lineBuf, lineVerts, 4, cellH, cssW - 4, cellH, 1, 1, 1, 0.08);

    const cosT = this.cosTable;
    const sinT = this.sinTable;

    for (let i = 0; i < 4; i += 1) {
      const c = this.corners[i]!;
      const col = i % 2;
      const row = i < 2 ? 0 : 1;
      const cx = col * cellW + cellW * 0.5;
      const cy = row * cellH + cellH * 0.54;
      const breatheR = c.fMax > 1 ? clamp(c.fMax / fRef, 0.16, 1.0) * maxR : maxR * 0.12;
      const halfR = breatheR * 0.5;
      const tone = STATE_RGBA[c.state];
      const fill = STATE_FILL_RGBA[c.state];

      // Filled breathing F_max disc (triangle fan)
      for (let s = 0; s < CIRCLE_SEGMENTS; s += 1) {
        const x1 = cx + cosT[s]! * breatheR;
        const y1 = cy + sinT[s]! * breatheR;
        const x2 = cx + cosT[s + 1]! * breatheR;
        const y2 = cy + sinT[s + 1]! * breatheR;
        let o = triVerts * 6;
        triBuf[o++] = cx; triBuf[o++] = cy; triBuf[o++] = fill[0]; triBuf[o++] = fill[1]; triBuf[o++] = fill[2]; triBuf[o++] = fill[3];
        triBuf[o++] = x1; triBuf[o++] = y1; triBuf[o++] = fill[0]; triBuf[o++] = fill[1]; triBuf[o++] = fill[2]; triBuf[o++] = fill[3];
        triBuf[o++] = x2; triBuf[o++] = y2; triBuf[o++] = fill[0]; triBuf[o++] = fill[1]; triBuf[o++] = fill[2]; triBuf[o++] = fill[3];
        triVerts += 3;
      }

      // Outer dashed reference capacity ring (maxR)
      for (let s = 0; s < CIRCLE_SEGMENTS; s += 1) {
        dashVerts = pushLine(
          dashBuf, dashVerts,
          cx + cosT[s]! * maxR, cy + sinT[s]! * maxR,
          cx + cosT[s + 1]! * maxR, cy + sinT[s + 1]! * maxR,
          0.51, 0.56, 0.64, 0.28,
        );
      }

      // 50% inner ring + 100% breathing F_max outline
      for (let s = 0; s < CIRCLE_SEGMENTS; s += 1) {
        lineVerts = pushLine(
          lineBuf, lineVerts,
          cx + cosT[s]! * halfR, cy + sinT[s]! * halfR,
          cx + cosT[s + 1]! * halfR, cy + sinT[s + 1]! * halfR,
          1, 1, 1, 0.12,
        );
        lineVerts = pushLine(
          lineBuf, lineVerts,
          cx + cosT[s]! * breatheR, cy + sinT[s]! * breatheR,
          cx + cosT[s + 1]! * breatheR, cy + sinT[s + 1]! * breatheR,
          tone[0], tone[1], tone[2], c.usage >= 0.85 ? 0.95 : 0.78,
        );
      }

      // Crosshairs inside breathing circle
      lineVerts = pushLine(lineBuf, lineVerts, cx - breatheR, cy, cx + breatheR, cy, 1, 1, 1, 0.14);
      lineVerts = pushLine(lineBuf, lineVerts, cx, cy - breatheR, cx, cy + breatheR, 1, 1, 1, 0.14);

      // Fading recent trail ring (zero alloc)
      const trail = this.trails[i]!;
      const tCount = trail.count;
      if (tCount > 1) {
        const tData = trail.data;
        const denom = Math.max(1, tCount - 1);
        for (let k = 1; k < tCount; k += 1) {
          const oPrev = trail.getSlot(k - 1) * 6;
          const oCurr = trail.getSlot(k) * 6;
          const ageFrac = k / denom; // 0 (oldest) -> 1 (newest)
          const alpha = 0.06 + ageFrac * 0.56;
          lineVerts = pushLine(
            lineBuf, lineVerts,
            cx + tData[oPrev]! * maxR, cy + tData[oPrev + 1]! * maxR,
            cx + tData[oCurr]! * maxR, cy + tData[oCurr + 1]! * maxR,
            tData[oCurr + 2]!, tData[oCurr + 3]!, tData[oCurr + 4]!, alpha,
          );
        }
      }

      // Instantaneous (Fy right, +Fx up) force vector + glowing tip dot
      const vx = (c.fy / fRef) * maxR;
      const vy = -(c.fx / fRef) * maxR;
      const vLen = Math.hypot(vx, vy);
      if (vLen > 1.2) {
        const clampedLen = Math.min(vLen, breatheR);
        const ex = cx + (vx / vLen) * clampedLen;
        const ey = cy + (vy / vLen) * clampedLen;
        pushThickLineTri(cx, cy, ex, ey, 1.25, tone[0], tone[1], tone[2], 0.95);
        let o = dotVerts * 6;
        dotBuf[o++] = ex; dotBuf[o++] = ey;
        dotBuf[o++] = tone[0]; dotBuf[o++] = tone[1]; dotBuf[o++] = tone[2]; dotBuf[o++] = 1.0;
        dotVerts += 1;
      } else {
        let o = dotVerts * 6;
        dotBuf[o++] = cx; dotBuf[o++] = cy;
        dotBuf[o++] = 0.78; dotBuf[o++] = 0.82; dotBuf[o++] = 0.87; dotBuf[o++] = 0.65;
        dotVerts += 1;
      }
    }

    this.gpuTimer?.beginFrame();

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(this.bgColor[0], this.bgColor[1], this.bgColor[2], this.bgColor[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.flatProgram);
    gl.uniform2f(this.flatCanvasSizeLoc, cssW, cssH);
    gl.uniform3f(this.flatDashLoc, 0, 0, 0);

    // 1. Filled discs & thick force arrows
    if (triVerts > 0) {
      gl.bindVertexArray(this.triVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.triVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, triBuf.subarray(0, triVerts * 6));
      gl.drawArrays(gl.TRIANGLES, 0, triVerts);
    }

    // 2. Dashed outer reference rings
    if (dashVerts > 0) {
      gl.bindVertexArray(this.lineVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
      gl.uniform3f(this.flatDashLoc, 3.0, 3.0, 1.0);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, dashBuf.subarray(0, dashVerts * 6));
      gl.drawArrays(gl.LINES, 0, dashVerts);
      gl.uniform3f(this.flatDashLoc, 0, 0, 0);
    }

    // 3. Solid rings, crosshairs, dividers & fading trails
    if (lineVerts > 0) {
      gl.bindVertexArray(this.lineVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.lineVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, lineBuf.subarray(0, lineVerts * 6));
      gl.drawArrays(gl.LINES, 0, lineVerts);
    }

    // 4. Tip dots
    if (dotVerts > 0) {
      gl.useProgram(this.dotProgram);
      gl.bindVertexArray(this.dotVao);
      gl.uniform2f(this.dotCanvasSizeLoc, cssW, cssH);
      gl.uniform1f(this.dotPointSizeLoc, 7.5 * this.dpr);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dotVbo);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, dotBuf.subarray(0, dotVerts * 6));
      gl.drawArrays(gl.POINTS, 0, dotVerts);
    }

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    this.gpuTimer?.endFrame();
    this.uploadCount += 1;
  }

  private renderCanvas2DFallback(): void {
    const ctx = this.ctx2d;
    if (!ctx) return;
    const cssW = this.cssWidth;
    const cssH = this.cssHeight;
    const cellW = cssW * 0.5;
    const cellH = cssH * 0.5;
    const maxR = Math.max(14, Math.min(cellW * 0.36, cellH * 0.38));
    const fRef = Math.max(1000, this.fRefN);

    ctx.save();
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#070c12';
    ctx.fillRect(0, 0, cssW, cssH);

    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cellW, 4); ctx.lineTo(cellW, cssH - 4);
    ctx.moveTo(4, cellH); ctx.lineTo(cssW - 4, cellH);
    ctx.stroke();

    for (let i = 0; i < 4; i += 1) {
      const c = this.corners[i]!;
      const col = i % 2;
      const row = i < 2 ? 0 : 1;
      const cx = col * cellW + cellW * 0.5;
      const cy = row * cellH + cellH * 0.54;
      const breatheR = c.fMax > 1 ? clamp(c.fMax / fRef, 0.16, 1.0) * maxR : maxR * 0.12;
      const color = FRICTION_STATE_COLORS[c.state];

      ctx.save();
      ctx.strokeStyle = 'rgba(130,144,163,0.28)';
      ctx.setLineDash([2, 2]);
      ctx.beginPath();
      ctx.arc(cx, cy, maxR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      ctx.strokeStyle = 'rgba(255,255,255,0.12)';
      ctx.beginPath();
      ctx.arc(cx, cy, breatheR * 0.5, 0, Math.PI * 2);
      ctx.moveTo(cx - breatheR, cy); ctx.lineTo(cx + breatheR, cy);
      ctx.moveTo(cx, cy - breatheR); ctx.lineTo(cx, cy + breatheR);
      ctx.stroke();

      ctx.strokeStyle = color;
      ctx.lineWidth = c.usage >= 0.85 ? 1.8 : 1.25;
      ctx.beginPath();
      ctx.arc(cx, cy, breatheR, 0, Math.PI * 2);
      ctx.stroke();

      const vx = (c.fy / fRef) * maxR;
      const vy = -(c.fx / fRef) * maxR;
      const vLen = Math.hypot(vx, vy);
      if (vLen > 1.2) {
        const clampedLen = Math.min(vLen, breatheR);
        const ex = cx + (vx / vLen) * clampedLen;
        const ey = cy + (vy / vLen) * clampedLen;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(ex, ey);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(ex, ey, 3.0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  render(): void {
    if (this._disposed) return;
    const t0 = nowMs();
    if (this.gl) {
      this.renderWebGL2(this.gl);
    } else {
      this.renderCanvas2DFallback();
    }
    this.cpuTiming.record(nowMs() - t0);
    this.renderCount += 1;
  }

  getStateSnapshot(): FrictionCirclesStateSnapshot {
    const snapCorner = (i: 0 | 1 | 2 | 3): CornerFrictionSnapshot => {
      const c = this.corners[i];
      return {
        key: FRICTION_CORNER_KEYS[i],
        fx: c.fx,
        fy: c.fy,
        fMax: c.fMax,
        usage: c.usage,
        state: c.state,
        color: FRICTION_STATE_COLORS[c.state],
        label: FRICTION_STATE_LABELS[c.state],
        wheelSpeedKph: c.wheelSpeedKph,
      };
    };
    return {
      corners: [snapCorner(0), snapCorner(1), snapCorner(2), snapCorner(3)],
      fRefN: this.fRefN,
      simTime: this.simTime,
      trailCounts: [
        this.trails[0].count,
        this.trails[1].count,
        this.trails[2].count,
        this.trails[3].count,
      ],
    };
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
    if (this.gl) {
      this.cleanupWebGL2(this.gl);
      this.gl = null;
    }
    this.ctx2d = null;
    this.clearTrails();
  }
}
