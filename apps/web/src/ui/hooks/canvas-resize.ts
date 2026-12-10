export interface CanvasResizeDimensions {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

export type CanvasResizeCallback = (dims: CanvasResizeDimensions) => void;

export interface ObserveCanvasResizeOptions {
  readonly maxDpr?: number;
  readonly measureImmediately?: boolean;
  readonly observeWindowResize?: boolean;
}

export interface MeasurableElementLike {
  readonly clientWidth?: number;
  readonly clientHeight?: number;
  readonly getBoundingClientRect?: () => { readonly width: number; readonly height: number };
}

function clampDpr(value: number, maxDpr: number): number {
  const safeMax = Number.isFinite(maxDpr) && maxDpr >= 1 ? maxDpr : 3;
  if (!Number.isFinite(value) || value <= 0) return 1;
  return value < 1 ? 1 : value > safeMax ? safeMax : value;
}

export function resolveCanvasDevicePixelRatio(maxDpr = 3): number {
  const raw = typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number'
    ? window.devicePixelRatio
    : 1;
  return clampDpr(raw, maxDpr);
}

function measureElementCssSize(element: MeasurableElementLike): { width: number; height: number } {
  if (typeof element.getBoundingClientRect === 'function') {
    const rect = element.getBoundingClientRect();
    if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height)) {
      return { width: rect.width, height: rect.height };
    }
  }
  const width = typeof element.clientWidth === 'number' ? element.clientWidth : 0;
  const height = typeof element.clientHeight === 'number' ? element.clientHeight : 0;
  return { width, height };
}

export function observeCanvasResize(
  element: Element | MeasurableElementLike,
  onResize: CanvasResizeCallback,
  options?: ObserveCanvasResizeOptions,
): () => void {
  const maxDpr = options?.maxDpr ?? 3;
  const measureImmediately = options?.measureImmediately ?? true;
  const observeWindowResize = options?.observeWindowResize ?? true;

  let disposed = false;
  let lastWidth = -1;
  let lastHeight = -1;
  let lastDpr = -1;
  let observer: ResizeObserver | null = null;
  let windowResizeAttached = false;

  const emitIfValid = (rawWidth: number, rawHeight: number): void => {
    if (disposed) return;
    if (!Number.isFinite(rawWidth) || !Number.isFinite(rawHeight) || rawWidth <= 0 || rawHeight <= 0) {
      return;
    }
    const width = Math.round(rawWidth);
    const height = Math.round(rawHeight);
    if (width <= 0 || height <= 0) {
      return;
    }
    const dpr = resolveCanvasDevicePixelRatio(maxDpr);
    if (width === lastWidth && height === lastHeight && dpr === lastDpr) {
      return;
    }
    lastWidth = width;
    lastHeight = height;
    lastDpr = dpr;
    onResize({ width, height, dpr });
  };

  const measureAndEmit = (): void => {
    const { width, height } = measureElementCssSize(element as MeasurableElementLike);
    emitIfValid(width, height);
  };

  if (measureImmediately) {
    measureAndEmit();
  }

  if (typeof ResizeObserver !== 'undefined') {
    try {
      observer = new ResizeObserver((entries) => {
        if (disposed) return;
        let targetEntry: ResizeObserverEntry | undefined;
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          const candidate = entries[i];
          if (candidate && candidate.target === element) {
            targetEntry = candidate;
            break;
          }
        }
        const entry = targetEntry ?? entries[entries.length - 1];
        if (entry?.contentRect) {
          emitIfValid(entry.contentRect.width, entry.contentRect.height);
        } else {
          measureAndEmit();
        }
      });
      observer.observe(element as Element);
    } catch {
      observer?.disconnect();
      observer = null;
    }
  }

  const handleWindowResize = (): void => {
    measureAndEmit();
  };

  if (observeWindowResize && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', handleWindowResize);
    windowResizeAttached = true;
  }

  return () => {
    if (disposed) return;
    disposed = true;
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (windowResizeAttached && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', handleWindowResize);
      windowResizeAttached = false;
    }
  };
}
