export interface TimingDistribution {
  readonly median: number;
  readonly p95: number;
  readonly max: number;
  readonly last: number;
  readonly samples: number;
}

export type RendererBackend = 'webgl2' | 'canvas2d-fallback';

export interface OscilloscopePerfStats {
  readonly backend: RendererBackend;
  readonly renderCount: number;
  readonly uploadCount: number;
  readonly cpuMs: TimingDistribution;
  readonly gpuMs: TimingDistribution | null;
}

interface DisjointTimerQueryExt {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

const DEFAULT_SAMPLE_CAPACITY = 300;

/**
 * Fixed-size ring buffer for per-frame timing statistics with zero allocation
 * on `record()` and exact percentile readout on `snapshot()`.
 */
export class TimingWindow {
  private readonly ring: Float64Array;
  private readonly scratch: Float64Array;
  private head = 0;
  private count = 0;
  private lastValue = 0;

  constructor(capacity = DEFAULT_SAMPLE_CAPACITY) {
    this.ring = new Float64Array(capacity);
    this.scratch = new Float64Array(capacity);
  }

  record(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    this.ring[this.head] = ms;
    this.head = (this.head + 1) % this.ring.length;
    if (this.count < this.ring.length) {
      this.count += 1;
    }
    this.lastValue = ms;
  }

  reset(): void {
    this.head = 0;
    this.count = 0;
    this.lastValue = 0;
  }

  get sampleCount(): number {
    return this.count;
  }

  snapshot(): TimingDistribution {
    const n = this.count;
    if (n === 0) {
      return { median: 0, p95: 0, max: 0, last: 0, samples: 0 };
    }
    const copy = this.scratch.subarray(0, n);
    if (n === this.ring.length) {
      copy.set(this.ring);
    } else {
      copy.set(this.ring.subarray(0, n));
    }
    copy.sort();
    const median = copy[Math.floor((n - 1) * 0.5)]!;
    const p95 = copy[Math.min(n - 1, Math.floor((n - 1) * 0.95))]!;
    const max = copy[n - 1]!;
    return {
      median,
      p95,
      max,
      last: this.lastValue,
      samples: n,
    };
  }
}

/**
 * Optional non-blocking WebGL2 GPU timer query tracker using
 * `EXT_disjoint_timer_query_webgl2` when supported by the host GPU.
 */
export class GpuTimerTracker {
  private readonly gl: WebGL2RenderingContext;
  private readonly ext: DisjointTimerQueryExt | null;
  private readonly pending: WebGLQuery[] = [];
  private readonly pool: WebGLQuery[] = [];
  private readonly window = new TimingWindow();
  private activeQuery: WebGLQuery | null = null;
  private disposed = false;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    let ext: DisjointTimerQueryExt | null = null;
    try {
      const candidate = gl.getExtension('EXT_disjoint_timer_query_webgl2') as DisjointTimerQueryExt | null;
      if (candidate && typeof candidate.TIME_ELAPSED_EXT === 'number' && typeof gl.createQuery === 'function') {
        ext = candidate;
      }
    } catch {
      ext = null;
    }
    this.ext = ext;
  }

  get supported(): boolean {
    return this.ext !== null;
  }

  poll(): void {
    if (this.disposed || !this.ext || this.pending.length === 0) return;
    const gl = this.gl;
    const disjoint = Boolean(gl.getParameter(this.ext.GPU_DISJOINT_EXT));
    while (this.pending.length > 0) {
      const query = this.pending[0]!;
      const available = Boolean(gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE));
      if (!available) break;
      this.pending.shift();
      if (!disjoint) {
        const ns = Number(gl.getQueryParameter(query, gl.QUERY_RESULT));
        if (Number.isFinite(ns) && ns >= 0) {
          this.window.record(ns * 1e-6);
        }
      }
      if (this.pool.length < 8) {
        this.pool.push(query);
      } else {
        gl.deleteQuery(query);
      }
    }
  }

  beginFrame(): void {
    if (this.disposed || !this.ext || this.activeQuery !== null) return;
    this.poll();
    if (this.pending.length >= 6) return;
    const query = this.pool.pop() ?? this.gl.createQuery();
    if (!query) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, query);
    this.activeQuery = query;
  }

  endFrame(): void {
    if (this.disposed || !this.ext || this.activeQuery === null) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push(this.activeQuery);
    this.activeQuery = null;
  }

  reset(): void {
    this.window.reset();
  }

  snapshot(): TimingDistribution | null {
    if (!this.ext) return null;
    this.poll();
    if (this.window.sampleCount === 0) return null;
    return this.window.snapshot();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.activeQuery !== null && this.ext) {
      try {
        this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      } catch {
        // Ignore GL error if context already lost
      }
      this.gl.deleteQuery(this.activeQuery);
      this.activeQuery = null;
    }
    for (const q of this.pending) {
      this.gl.deleteQuery(q);
    }
    this.pending.length = 0;
    for (const q of this.pool) {
      this.gl.deleteQuery(q);
    }
    this.pool.length = 0;
  }
}

export function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function compileWebGL2Program(
  gl: WebGL2RenderingContext,
  vertexSource: string,
  fragmentSource: string,
): WebGLProgram {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    throw new Error('Failed to allocate WebGL2 shaders');
  }
  gl.shaderSource(vs, vertexSource);
  gl.compileShader(vs);
  if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(vs) ?? 'unknown vertex shader error';
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error(`WebGL2 vertex shader compile error: ${info}`);
  }
  gl.shaderSource(fs, fragmentSource);
  gl.compileShader(fs);
  if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(fs) ?? 'unknown fragment shader error';
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error(`WebGL2 fragment shader compile error: ${info}`);
  }
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('Failed to create WebGL2 program');
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) ?? 'unknown link error';
    gl.deleteProgram(program);
    throw new Error(`WebGL2 program link error: ${info}`);
  }
  return program;
}
