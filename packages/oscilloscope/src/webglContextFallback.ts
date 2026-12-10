import { applyCanvasBufferSize } from './canvasViewport';
import type { RendererBackend } from './perf';

const DEFAULT_WEBGL2_ATTRIBUTES: WebGLContextAttributes = Object.freeze({
  alpha: false,
  antialias: true,
  depth: false,
  stencil: false,
  powerPreference: 'high-performance',
  preserveDrawingBuffer: false,
});

export interface WebGL2ContextFallbackOptions {
  readonly canvas: HTMLCanvasElement;
  readonly getPixelSize: () => { readonly width: number; readonly height: number };
  readonly contextAttributes?: WebGLContextAttributes;
  readonly initWebGL2: (gl: WebGL2RenderingContext) => void;
  readonly cleanupWebGL2: (gl: WebGL2RenderingContext) => void;
  readonly resetWebGL2Refs: () => void;
  readonly onRestored?: () => void;
  readonly onFallbackCanvas?: (canvas: HTMLCanvasElement) => void;
  readonly onRenderRequest?: () => void;
}

export class WebGL2ContextFallbackController {
  private readonly options: WebGL2ContextFallbackOptions;
  private readonly canvas: HTMLCanvasElement;
  private readonly contextAttributes: WebGLContextAttributes;

  private _gl: WebGL2RenderingContext | null = null;
  private _ctx2d: CanvasRenderingContext2D | null = null;
  private _fallbackCanvas: HTMLCanvasElement | null = null;
  private _backend: RendererBackend = 'webgl2';
  private _contextLost = false;
  private _disposed = false;
  private onContextLostHandler: ((e: Event) => void) | null = null;
  private onContextRestoredHandler: ((e: Event) => void) | null = null;

  constructor(options: WebGL2ContextFallbackOptions) {
    this.options = options;
    this.canvas = options.canvas;
    this.contextAttributes = options.contextAttributes ?? DEFAULT_WEBGL2_ATTRIBUTES;
  }

  get gl(): WebGL2RenderingContext | null {
    return this._gl;
  }

  get ctx2d(): CanvasRenderingContext2D | null {
    return this._ctx2d;
  }

  get fallbackCanvas(): HTMLCanvasElement | null {
    return this._fallbackCanvas;
  }

  get activeCanvas(): HTMLCanvasElement {
    return this._fallbackCanvas ?? this.canvas;
  }

  get backend(): RendererBackend {
    return this._backend;
  }

  get contextLost(): boolean {
    return this._contextLost;
  }

  init(): void {
    if (this._disposed) return;
    const gl = this.requestWebGL2Context();
    if (gl) {
      try {
        this.options.initWebGL2(gl);
        this._gl = gl;
        this._backend = 'webgl2';
        this._contextLost = false;
        this.attachContextLifecycleListeners();
        return;
      } catch {
        this.options.cleanupWebGL2(gl);
        this._gl = null;
        this.acquireCanvas2DFallback(false);
        return;
      }
    }
    this.acquireCanvas2DFallback(true);
  }

  syncBufferSize(pixelWidth: number, pixelHeight: number): void {
    applyCanvasBufferSize(this.canvas, pixelWidth, pixelHeight, this._fallbackCanvas);
  }

  checkContextBeforeRender(): WebGL2RenderingContext | null {
    if (this._disposed) return null;
    if (this._gl && typeof this._gl.isContextLost === 'function' && this._gl.isContextLost()) {
      this._contextLost = true;
      this._gl = null;
      this.options.resetWebGL2Refs();
      this.acquireCanvas2DFallback(true, true);
    }
    return this._gl;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.detachContextLifecycleListeners();
    this.teardownCanvas2DFallback();
    if (this._gl) {
      const gl = this._gl;
      this._gl = null;
      this.options.cleanupWebGL2(gl);
      try {
        if (!this._contextLost && !(typeof gl.isContextLost === 'function' && gl.isContextLost())) {
          const loseExt = gl.getExtension('WEBGL_lose_context') as { loseContext?: () => void } | null;
          loseExt?.loseContext?.();
        }
      } catch {
      }
    }
  }

  private requestWebGL2Context(): WebGL2RenderingContext | null {
    try {
      return this.canvas.getContext('webgl2', this.contextAttributes) as WebGL2RenderingContext | null;
    } catch {
      return null;
    }
  }

  private createOverlayFallbackCanvas(): HTMLCanvasElement | null {
    if (this._fallbackCanvas) return this._fallbackCanvas;
    const parent = this.canvas.parentElement;
    if (
      !parent
      || typeof document === 'undefined'
      || typeof document.createElement !== 'function'
    ) {
      return null;
    }
    const fb = document.createElement('canvas');
    const size = this.options.getPixelSize();
    fb.width = this.canvas.width || Math.max(1, Math.round(size.width));
    fb.height = this.canvas.height || Math.max(1, Math.round(size.height));
    fb.className = this.canvas.className;
    if (fb.style) {
      fb.style.position = 'absolute';
      fb.style.inset = '0';
      fb.style.width = '100%';
      fb.style.height = '100%';
      fb.style.pointerEvents = 'none';
    }
    if (typeof fb.setAttribute === 'function') {
      fb.setAttribute('data-fallback-2d', 'true');
    }
    this.options.onFallbackCanvas?.(fb);
    const computedPos = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
      ? window.getComputedStyle(parent).position
      : '';
    if (computedPos === 'static' && parent.style) {
      parent.style.position = 'relative';
    }
    if (typeof parent.insertBefore === 'function') {
      parent.insertBefore(fb, this.canvas.nextSibling ?? null);
    } else if (typeof parent.appendChild === 'function') {
      parent.appendChild(fb);
    }
    this._fallbackCanvas = fb;
    return fb;
  }

  private acquireCanvas2DFallback(
    allowPrimaryCanvas2D: boolean,
    preferOverlay = false,
  ): void {
    this._backend = 'canvas2d-fallback';
    if (this._ctx2d) return;

    const tryPrimary = (): boolean => {
      if (!allowPrimaryCanvas2D) return false;
      this.options.onFallbackCanvas?.(this.canvas);
      try {
        this._ctx2d = this.canvas.getContext('2d');
      } catch {
        this._ctx2d = null;
      }
      return this._ctx2d !== null;
    };

    const tryOverlay = (): boolean => {
      const fb = this.createOverlayFallbackCanvas();
      if (!fb) return false;
      this.options.onFallbackCanvas?.(fb);
      try {
        this._ctx2d = fb.getContext('2d');
      } catch {
        this._ctx2d = null;
      }
      return this._ctx2d !== null;
    };

    if (preferOverlay) {
      if (tryOverlay()) return;
      tryPrimary();
      return;
    }

    if (tryPrimary()) return;
    tryOverlay();
  }

  private teardownCanvas2DFallback(): void {
    if (this._fallbackCanvas) {
      try {
        if (typeof this._fallbackCanvas.remove === 'function') {
          this._fallbackCanvas.remove();
        } else if (this._fallbackCanvas.parentElement?.removeChild) {
          this._fallbackCanvas.parentElement.removeChild(this._fallbackCanvas);
        }
      } catch {
      }
      this._fallbackCanvas = null;
    }
    this._ctx2d = null;
  }

  private attachContextLifecycleListeners(): void {
    if (typeof this.canvas.addEventListener !== 'function' || this.onContextLostHandler) return;
    this.onContextLostHandler = (e: Event) => {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (this._disposed) return;
      this._contextLost = true;
      this._gl = null;
      this.options.resetWebGL2Refs();
      this.acquireCanvas2DFallback(true, true);
      if (this._ctx2d) {
        this.options.onRenderRequest?.();
      }
    };
    this.onContextRestoredHandler = () => {
      if (this._disposed) return;
      const gl = this.requestWebGL2Context();
      if (!gl) {
        this.acquireCanvas2DFallback(true, true);
        return;
      }
      try {
        this.options.initWebGL2(gl);
        this.teardownCanvas2DFallback();
        this._gl = gl;
        this._backend = 'webgl2';
        this._contextLost = false;
        this.options.onRestored?.();
        this.options.onRenderRequest?.();
      } catch {
        this.options.cleanupWebGL2(gl);
        this._gl = null;
        this._contextLost = true;
        this.acquireCanvas2DFallback(false, true);
        if (this._ctx2d) {
          this.options.onRenderRequest?.();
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
}
