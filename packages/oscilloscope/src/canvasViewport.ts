export interface CanvasCssRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasPhysicalViewport {
  readonly bufferWidth: number;
  readonly bufferHeight: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export interface CanvasScissorRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface CanvasResizeMetrics {
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
}

function clampNumber(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function resolveCanvasResizeMetrics(
  width: number,
  height: number,
  dpr = 1,
  minWidth = 1,
  minHeight = 1,
  maxDpr = 3,
): CanvasResizeMetrics | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const roundedW = Math.round(width);
  const roundedH = Math.round(height);
  if (roundedW <= 0 || roundedH <= 0) {
    return null;
  }
  const safeMinW = Number.isFinite(minWidth) && minWidth > 0 ? Math.round(minWidth) : 1;
  const safeMinH = Number.isFinite(minHeight) && minHeight > 0 ? Math.round(minHeight) : 1;
  const safeMaxDpr = Number.isFinite(maxDpr) && maxDpr >= 1 ? maxDpr : 3;
  const cssWidth = Math.max(safeMinW, roundedW);
  const cssHeight = Math.max(safeMinH, roundedH);
  const safeDpr = clampNumber(Number.isFinite(dpr) && dpr > 0 ? dpr : 1, 1, safeMaxDpr);
  const pixelWidth = Math.max(1, Math.round(cssWidth * safeDpr));
  const pixelHeight = Math.max(1, Math.round(cssHeight * safeDpr));
  return {
    cssWidth,
    cssHeight,
    dpr: safeDpr,
    pixelWidth,
    pixelHeight,
  };
}

export function applyCanvasBufferSize(
  canvas: Pick<HTMLCanvasElement, 'width' | 'height'>,
  pixelWidth: number,
  pixelHeight: number,
  fallbackCanvas?: Pick<HTMLCanvasElement, 'width' | 'height'> | null,
): void {
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  if (fallbackCanvas && (fallbackCanvas.width !== pixelWidth || fallbackCanvas.height !== pixelHeight)) {
    fallbackCanvas.width = pixelWidth;
    fallbackCanvas.height = pixelHeight;
  }
}

export function resolveCanvasPhysicalViewport(
  canvas: Pick<HTMLCanvasElement, 'width' | 'height'>,
  cssWidth: number,
  cssHeight: number,
  gl?: Pick<WebGL2RenderingContext, 'drawingBufferWidth' | 'drawingBufferHeight'> | null,
): CanvasPhysicalViewport {
  const safeCssW = Number.isFinite(cssWidth) && cssWidth > 0 ? cssWidth : 1;
  const safeCssH = Number.isFinite(cssHeight) && cssHeight > 0 ? cssHeight : 1;
  const glW = gl?.drawingBufferWidth;
  const glH = gl?.drawingBufferHeight;
  const rawBufW = typeof glW === 'number' && Number.isFinite(glW) && glW > 0 ? glW : canvas.width;
  const rawBufH = typeof glH === 'number' && Number.isFinite(glH) && glH > 0 ? glH : canvas.height;
  const bufferWidth = Number.isFinite(rawBufW) && rawBufW > 0
    ? Math.max(1, Math.trunc(rawBufW))
    : Math.max(1, Math.round(safeCssW));
  const bufferHeight = Number.isFinite(rawBufH) && rawBufH > 0
    ? Math.max(1, Math.trunc(rawBufH))
    : Math.max(1, Math.round(safeCssH));
  return {
    bufferWidth,
    bufferHeight,
    cssWidth: safeCssW,
    cssHeight: safeCssH,
    scaleX: bufferWidth / safeCssW,
    scaleY: bufferHeight / safeCssH,
  };
}

export function computeWebGLScissorRect(
  viewport: CanvasPhysicalViewport,
  cssRect: CanvasCssRect,
): CanvasScissorRect {
  const left = cssRect.x * viewport.scaleX;
  const right = (cssRect.x + cssRect.width) * viewport.scaleX;
  const bottom = (viewport.cssHeight - (cssRect.y + cssRect.height)) * viewport.scaleY;
  const top = (viewport.cssHeight - cssRect.y) * viewport.scaleY;

  const x = Math.max(0, Math.min(viewport.bufferWidth, Math.floor(left)));
  const y = Math.max(0, Math.min(viewport.bufferHeight, Math.floor(bottom)));
  const clampedRight = Math.max(x, Math.min(viewport.bufferWidth, Math.ceil(right)));
  const clampedTop = Math.max(y, Math.min(viewport.bufferHeight, Math.ceil(top)));

  return {
    x,
    y,
    width: Math.max(1, clampedRight - x),
    height: Math.max(1, clampedTop - y),
  };
}
