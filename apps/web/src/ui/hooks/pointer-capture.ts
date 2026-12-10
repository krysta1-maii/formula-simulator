export const DEFAULT_POINTER_DRAG_THRESHOLD_PX = 3;

export interface PointerCaptureElement {
  setPointerCapture?: (pointerId: number) => void;
  releasePointerCapture?: (pointerId: number) => void;
  hasPointerCapture?: (pointerId: number) => boolean;
}

export interface DelayedPointerCaptureOptions<TPayload> {
  readonly thresholdPx?: number;
  readonly isDisabled?: () => boolean;
  readonly getCaptureElement: () => PointerCaptureElement | null | undefined;
  readonly onPointerDown?: (payload: TPayload, event: PointerEvent) => void;
  readonly onDragStart?: (payload: TPayload, event: PointerEvent) => void;
  readonly onDragMove?: (payload: TPayload, event: PointerEvent) => void;
  readonly onDragCommit?: (payload: TPayload, event: PointerEvent) => void;
  readonly onDragCancel?: (payload: TPayload, event: PointerEvent | null) => void;
  readonly onClickSelect?: (payload: TPayload, event: PointerEvent) => void;
}

export interface DelayedPointerCaptureController<TPayload> {
  readonly start: (payload: TPayload, event: PointerEvent) => void;
  readonly handlePointerMove: (event: PointerEvent) => void;
  readonly handlePointerUp: (event: PointerEvent) => void;
  readonly handlePointerCancel: (event: PointerEvent) => void;
  readonly handleLostPointerCapture: (event: PointerEvent) => void;
  readonly isPending: () => boolean;
  readonly isDragging: () => boolean;
  readonly wasDownOnTarget: () => boolean;
  readonly consumeDidDrag: () => boolean;
  readonly consumeSuppressClick: () => boolean;
  readonly dispose: () => void;
}

interface ActivePointerSession<TPayload> {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly payload: TPayload;
  dragging: boolean;
  captured: boolean;
}

export function createDelayedPointerCapture<TPayload>(
  options: DelayedPointerCaptureOptions<TPayload>,
): DelayedPointerCaptureController<TPayload> {
  const thresholdPx = options.thresholdPx ?? DEFAULT_POINTER_DRAG_THRESHOLD_PX;

  let active: ActivePointerSession<TPayload> | null = null;
  let downOnTarget = false;
  let didDrag = false;
  let suppressClick = false;
  let suppressTimer: ReturnType<typeof setTimeout> | null = null;
  let windowBound = false;
  let lastMoveEvent: PointerEvent | null = null;
  let lastEndEvent: PointerEvent | null = null;

  const clearSuppressTimer = () => {
    if (suppressTimer !== null) {
      clearTimeout(suppressTimer);
      suppressTimer = null;
    }
  };

  const scheduleSuppressReset = () => {
    clearSuppressTimer();
    suppressTimer = setTimeout(() => {
      suppressTimer = null;
      suppressClick = false;
      didDrag = false;
      downOnTarget = false;
    }, 0);
  };

  const releaseCapture = (pointerId: number) => {
    const el = options.getCaptureElement();
    if (!el) return;
    try {
      if (typeof el.hasPointerCapture !== 'function' || el.hasPointerCapture(pointerId)) {
        el.releasePointerCapture?.(pointerId);
      }
    } catch {
    }
  };

  const attachWindowListeners = () => {
    if (windowBound) return;
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    windowBound = true;
    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', onWindowPointerUp);
    window.addEventListener('pointercancel', onWindowPointerCancel);
  };

  const detachWindowListeners = () => {
    if (!windowBound) return;
    windowBound = false;
    if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
    window.removeEventListener('pointermove', onWindowPointerMove);
    window.removeEventListener('pointerup', onWindowPointerUp);
    window.removeEventListener('pointercancel', onWindowPointerCancel);
  };

  const cancelActive = (event: PointerEvent | null) => {
    if (!active) return;
    const session = active;
    active = null;
    detachWindowListeners();
    if (session.captured) {
      releaseCapture(session.pointerId);
    }
    clearSuppressTimer();
    didDrag = false;
    downOnTarget = false;
    suppressClick = false;
    options.onDragCancel?.(session.payload, event);
  };

  const handlePointerMove = (event: PointerEvent) => {
    if (event === lastMoveEvent) return;
    lastMoveEvent = event;
    if (!active || active.pointerId !== event.pointerId) return;
    if (options.isDisabled?.()) {
      cancelActive(event);
      return;
    }
    if (!active.dragging) {
      const curX = Number.isFinite(event.clientX) ? event.clientX : active.startX;
      const curY = Number.isFinite(event.clientY) ? event.clientY : active.startY;
      if (Math.hypot(curX - active.startX, curY - active.startY) < thresholdPx) {
        return;
      }
      active.dragging = true;
      didDrag = true;
      const el = options.getCaptureElement();
      if (el && typeof el.setPointerCapture === 'function') {
        try {
          el.setPointerCapture(active.pointerId);
          active.captured = true;
        } catch {
        }
      }
      options.onDragStart?.(active.payload, event);
    }
    options.onDragMove?.(active.payload, event);
  };

  const handlePointerUp = (event: PointerEvent) => {
    if (event === lastEndEvent) return;
    lastEndEvent = event;
    if (!active || active.pointerId !== event.pointerId) return;
    const session = active;
    active = null;
    detachWindowListeners();
    if (session.captured) {
      releaseCapture(session.pointerId);
    }
    suppressClick = true;
    scheduleSuppressReset();
    if (session.dragging) {
      if (event.button === undefined || event.button === 0) {
        options.onDragCommit?.(session.payload, event);
      } else {
        options.onDragCancel?.(session.payload, event);
      }
    } else {
      options.onClickSelect?.(session.payload, event);
    }
  };

  const handlePointerCancel = (event: PointerEvent) => {
    if (event === lastEndEvent) return;
    lastEndEvent = event;
    if (!active || active.pointerId !== event.pointerId) return;
    cancelActive(event);
  };

  const handleLostPointerCapture = (event: PointerEvent) => {
    if (!active || !active.captured || active.pointerId !== event.pointerId) return;
    cancelActive(event);
  };

  const onWindowPointerMove = (event: PointerEvent) => {
    handlePointerMove(event);
  };

  const onWindowPointerUp = (event: PointerEvent) => {
    handlePointerUp(event);
  };

  const onWindowPointerCancel = (event: PointerEvent) => {
    handlePointerCancel(event);
  };

  const start = (payload: TPayload, event: PointerEvent) => {
    if (active !== null) {
      cancelActive(null);
    }
    clearSuppressTimer();
    didDrag = false;
    suppressClick = false;
    options.onPointerDown?.(payload, event);
    if (options.isDisabled?.() || (event.button !== undefined && event.button !== 0)) {
      downOnTarget = false;
      return;
    }
    downOnTarget = true;
    active = {
      pointerId: event.pointerId,
      startX: Number.isFinite(event.clientX) ? event.clientX : 0,
      startY: Number.isFinite(event.clientY) ? event.clientY : 0,
      payload,
      dragging: false,
      captured: false,
    };
    attachWindowListeners();
  };

  const consumeDidDrag = (): boolean => {
    if (!didDrag) return false;
    didDrag = false;
    return true;
  };

  const consumeSuppressClick = (): boolean => {
    if (active !== null) return true;
    if (!suppressClick) return false;
    clearSuppressTimer();
    suppressClick = false;
    didDrag = false;
    downOnTarget = false;
    return true;
  };

  const dispose = () => {
    clearSuppressTimer();
    if (active !== null) {
      const session = active;
      active = null;
      detachWindowListeners();
      if (session.captured) {
        releaseCapture(session.pointerId);
      }
    } else {
      detachWindowListeners();
    }
    downOnTarget = false;
    didDrag = false;
    suppressClick = false;
    lastMoveEvent = null;
    lastEndEvent = null;
  };

  return {
    start,
    handlePointerMove,
    handlePointerUp,
    handlePointerCancel,
    handleLostPointerCapture,
    isPending: () => active !== null,
    isDragging: () => active?.dragging === true,
    wasDownOnTarget: () => downOnTarget,
    consumeDidDrag,
    consumeSuppressClick,
    dispose,
  };
}
