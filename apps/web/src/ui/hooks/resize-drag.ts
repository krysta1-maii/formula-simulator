import { createSignal, onCleanup, type Accessor } from 'solid-js';
import { clampOscDockHeight, clampPanelWidth } from '../../domain/persistence/storage';

export type PanelResizeEdge = 'left-panel' | 'right-panel';

/**
 * Pure width calculation for side-panel edge drags, clamped to [260, 420] px.
 * - `left-panel`: dragging the right edge rightward (+dx) widens the panel.
 * - `right-panel`: dragging the left edge leftward (-dx) widens the panel.
 */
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

/**
 * Pure height calculation for bottom oscilloscope dock top-edge drags, clamped to [160, 420] px.
 * Dragging the top edge upward (-dy) increases dock height.
 */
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

/**
 * Pointer-event + requestAnimationFrame-throttled drag controller for resize handles.
 * Keeps pointer tracking lightweight (at most one store update per animation frame)
 * and flushes the final pointer coordinate on pointerup/pointercancel.
 */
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

  const stopDrag = (event?: PointerEvent) => {
    if (event && activePointerId !== null && event.pointerId !== activePointerId) return;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (event) {
      pendingCoord = coordOf(event);
    }
    flushPending();

    if (capturedEl && activePointerId !== null) {
      try {
        if (capturedEl.hasPointerCapture?.(activePointerId)) {
          capturedEl.releasePointerCapture(activePointerId);
        }
      } catch {
        // Synthetic PointerEvents may not have native capture state.
      }
    }
    capturedEl = null;
    activePointerId = null;
    window.removeEventListener('pointermove', handlePointerMove);
    window.removeEventListener('pointerup', handlePointerUp);
    window.removeEventListener('pointercancel', handlePointerUp);
    setDragging(false);
  };

  const handlePointerUp = (event: PointerEvent) => {
    stopDrag(event);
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

    const target = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (target) {
      capturedEl = target;
      try {
        target.setPointerCapture?.(event.pointerId);
      } catch {
        // Synthetic PointerEvents in automated tests cannot be natively captured.
      }
    }

    setDragging(true);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
  };

  onCleanup(() => {
    if (activePointerId !== null || rafId !== null) {
      stopDrag();
    }
  });

  return { dragging, onPointerDown };
}
