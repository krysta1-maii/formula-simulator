export interface ViewportCameraControllerLike {
  setDragging(dragging: boolean): void;
  panBy(dx: number, dy: number): void;
  orbitBy(dTheta: number, dPhi: number): void;
  zoomAt(x: number, y: number, scale: number): void;
}

export interface ViewportInteractionOptions {
  readonly onInteract?: () => void;
}

export function bindViewportInteractions(
  container: HTMLElement,
  getCameraController: () => ViewportCameraControllerLike | null | undefined,
  options?: ViewportInteractionOptions,
): () => void {
  let dragging = false;
  let panMode = false;
  let activePointerId: number | null = null;
  let lastX = 0;
  let lastY = 0;

  const getCanvas = (): HTMLElement | null =>
    typeof container.querySelector === 'function'
      ? (container.querySelector('canvas') as HTMLElement | null)
      : null;

  const setCursorClasses = (isDragging: boolean, isPanning: boolean) => {
    container.classList?.toggle?.('is-dragging', isDragging && !isPanning);
    container.classList?.toggle?.('is-panning', isDragging && isPanning);
    const canvas = getCanvas();
    if (!canvas) return;
    canvas.classList.toggle('is-dragging', isDragging && !isPanning);
    canvas.classList.toggle('is-panning', isDragging && isPanning);
  };

  const endDrag = (pointerId?: number) => {
    if (!dragging) return;
    dragging = false;
    panMode = false;
    const releaseId = pointerId ?? activePointerId;
    activePointerId = null;
    const cameraController = getCameraController();
    if (cameraController) {
      cameraController.setDragging(false);
      options?.onInteract?.();
    }
    setCursorClasses(false, false);
    if (releaseId !== null) {
      try {
        container.releasePointerCapture(releaseId);
      } catch {
        // Ignore if not captured.
      }
    }
  };

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    // Release focus from non-text buttons/sliders so dragging the 3D viewport
    // never traps Space / R / 1-5 hotkeys.
    if (typeof document !== 'undefined') {
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== container && active !== document.body && typeof active.blur === 'function') {
        const tag = active.tagName ? active.tagName.toLowerCase() : '';
        const inputType = tag === 'input' ? ((active as HTMLInputElement).type || '').toLowerCase() : '';
        const isTextInput =
          tag === 'textarea' ||
          tag === 'select' ||
          Boolean(active.isContentEditable) ||
          (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'range'].includes(inputType));
        if (!isTextInput) {
          active.blur();
        }
      }
    }
    dragging = true;
    panMode = e.button === 1 || e.button === 2 || e.shiftKey;
    activePointerId = e.pointerId;
    lastX = e.clientX;
    lastY = e.clientY;
    const cameraController = getCameraController();
    if (cameraController) {
      cameraController.setDragging(true);
      options?.onInteract?.();
    }
    setCursorClasses(true, panMode);
    e.preventDefault();
    try {
      container.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic events in tests may not have an active pointerId.
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    const cameraController = getCameraController();
    if (!dragging || !cameraController) return;
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    if (!dx && !dy) return;
    if (panMode) {
      cameraController.panBy(dx, dy);
    } else {
      // Scene follows the pointer (matches legacy v0.8.0 & OrbitControls):
      // drag right (+dx) swings the car right (+dTheta); drag down (+dy) tips top toward viewer (-dPhi).
      const height = Math.max(320, container.clientHeight || 1);
      cameraController.orbitBy(
        dx * ((Math.PI * 2 * 0.65) / height),
        -dy * ((Math.PI * 0.9) / height),
      );
    }
    options?.onInteract?.();
    e.preventDefault();
  };

  const onPointerUp = (e: PointerEvent) => {
    if (activePointerId !== null && e.pointerId !== activePointerId) return;
    endDrag(e.pointerId);
  };

  const onMouseDown = (e: MouseEvent) => {
    // Prevent Chromium/WebView2 native middle-click autoscroll activation.
    if (e.button === 1) {
      e.preventDefault();
    }
  };

  const onAuxClick = (e: MouseEvent) => {
    if (e.button === 1) {
      e.preventDefault();
    }
  };

  const onWindowBlur = () => {
    endDrag();
  };

  const onWheel = (e: WheelEvent) => {
    const cameraController = getCameraController();
    if (!cameraController) return;
    e.preventDefault();
    const rect = container.getBoundingClientRect();
    const scale = e.deltaY > 0 ? 1.09 : 1 / 1.09;
    cameraController.zoomAt(e.clientX - rect.left, e.clientY - rect.top, scale);
    options?.onInteract?.();
  };

  const onContextMenu = (e: MouseEvent) => e.preventDefault();

  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', onPointerUp);
  container.addEventListener('pointercancel', onPointerUp);
  container.addEventListener('mousedown', onMouseDown);
  container.addEventListener('auxclick', onAuxClick);
  container.addEventListener('wheel', onWheel, { passive: false });
  container.addEventListener('contextmenu', onContextMenu);
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', onWindowBlur);
  }

  return () => {
    endDrag();
    container.removeEventListener('pointerdown', onPointerDown);
    container.removeEventListener('pointermove', onPointerMove);
    container.removeEventListener('pointerup', onPointerUp);
    container.removeEventListener('pointercancel', onPointerUp);
    container.removeEventListener('mousedown', onMouseDown);
    container.removeEventListener('auxclick', onAuxClick);
    container.removeEventListener('wheel', onWheel);
    container.removeEventListener('contextmenu', onContextMenu);
    if (typeof window !== 'undefined') {
      window.removeEventListener('blur', onWindowBlur);
    }
  };
}
