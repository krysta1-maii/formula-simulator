import { createSignal, onCleanup, type Accessor } from 'solid-js';

export const LAYOUT_PANEL_WIDTH_DEFAULT = 300 as const;
export const LAYOUT_PANEL_WIDTH_RANGE: readonly [number, number] = Object.freeze([260, 420] as const);
export const LAYOUT_OSC_DOCK_HEIGHT_DEFAULT = 220 as const;
export const LAYOUT_OSC_DOCK_HEIGHT_RANGE: readonly [number, number] = Object.freeze([160, 420] as const);

export type PanelResizeEdge = 'left-panel' | 'right-panel';

export function clampPanelWidth(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return LAYOUT_PANEL_WIDTH_DEFAULT;
  const rounded = Math.round(value);
  if (rounded < LAYOUT_PANEL_WIDTH_RANGE[0]) return LAYOUT_PANEL_WIDTH_RANGE[0];
  if (rounded > LAYOUT_PANEL_WIDTH_RANGE[1]) return LAYOUT_PANEL_WIDTH_RANGE[1];
  return rounded;
}

export function clampOscDockHeight(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return LAYOUT_OSC_DOCK_HEIGHT_DEFAULT;
  const rounded = Math.round(value);
  if (rounded < LAYOUT_OSC_DOCK_HEIGHT_RANGE[0]) return LAYOUT_OSC_DOCK_HEIGHT_RANGE[0];
  if (rounded > LAYOUT_OSC_DOCK_HEIGHT_RANGE[1]) return LAYOUT_OSC_DOCK_HEIGHT_RANGE[1];
  return rounded;
}

export function computeResizedPanelWidth(
  startWidth: number,
  startClientX: number,
  currentClientX: number,
  edge: PanelResizeEdge,
): number {
  const delta = edge === 'left-panel'
    ? currentClientX - startClientX
    : startClientX - currentClientX;
  return clampPanelWidth(startWidth + delta);
}

export function computeResizedOscDockHeight(
  startHeight: number,
  startClientY: number,
  currentClientY: number,
): number {
  return clampOscDockHeight(startHeight + (startClientY - currentClientY));
}

export interface AxisResizeDragOptions {
  readonly axis: 'x' | 'y';
  readonly getStartValue: () => number;
  readonly computeValue: (startValue: number, startCoord: number, currentCoord: number) => number;
  readonly onUpdate: (nextValue: number) => void;
}

export interface AxisResizeDragHandle {
  readonly dragging: Accessor<boolean>;
  readonly onPointerDown: (event: PointerEvent) => void;
}

export function createAxisResizeDrag(options: AxisResizeDragOptions): AxisResizeDragHandle {
  const [dragging, setDragging] = createSignal(false);

  let activePointerId: number | null = null;
  let capturedEl: HTMLElement | null = null;
  let startCoord = 0;
  let startValue = 0;
  let pendingCoord: number | null = null;
  let rafId: number | null = null;

  const coordOf = (event: PointerEvent): number => (options.axis === 'x' ? event.clientX : event.clientY);

  const flushPending = () => {
    if (pendingCoord === null) return;
    const coord = pendingCoord;
    pendingCoord = null;
    options.onUpdate(options.computeValue(startValue, startCoord, coord));
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (activePointerId !== null && event.pointerId !== activePointerId) return;
    pendingCoord = coordOf(event);
    if (rafId === null) {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        flushPending();
      });
    }
  };

  const cleanupDragSession = () => {
    if (capturedEl && activePointerId !== null) {
      try {
        if (capturedEl.hasPointerCapture?.(activePointerId)) {
          capturedEl.releasePointerCapture(activePointerId);
        }
      } catch {
      }
    }
    capturedEl = null;
    activePointerId = null;
    window.removeEventListener('pointermove', handlePointerMove);
    window.removeEventListener('pointerup', handlePointerUp);
    window.removeEventListener('pointercancel', handlePointerCancel);
    setDragging(false);
  };

  const stopDrag = (event?: PointerEvent) => {
    if (event && activePointerId !== null && event.pointerId !== activePointerId) return;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (event && Number.isFinite(coordOf(event))) {
      pendingCoord = coordOf(event);
    }
    flushPending();
    cleanupDragSession();
  };

  const cancelDrag = (event?: PointerEvent) => {
    if (event && activePointerId !== null && event.pointerId !== activePointerId) return;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    pendingCoord = null;
    const restoreValue = startValue;
    cleanupDragSession();
    options.onUpdate(restoreValue);
  };

  const handlePointerUp = (event: PointerEvent) => {
    stopDrag(event);
  };

  const handlePointerCancel = (event: PointerEvent) => {
    cancelDrag(event);
  };

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    event.preventDefault();
    if (activePointerId !== null) {
      stopDrag();
    }
    activePointerId = event.pointerId;
    startCoord = coordOf(event);
    startValue = options.getStartValue();
    pendingCoord = null;

    const target = typeof HTMLElement !== 'undefined' && event.currentTarget instanceof HTMLElement
      ? event.currentTarget
      : null;
    if (target) {
      capturedEl = target;
      try {
        target.setPointerCapture?.(event.pointerId);
      } catch {
      }
    }

    setDragging(true);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
  };

  onCleanup(() => {
    if (activePointerId !== null || rafId !== null) {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      pendingCoord = null;
      cleanupDragSession();
    }
  });

  return { dragging, onPointerDown };
}
