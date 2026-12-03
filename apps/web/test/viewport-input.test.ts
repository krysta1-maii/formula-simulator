import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bindViewportInteractions,
  type ViewportCameraControllerLike,
} from '../src/ui/stores/viewport-input';

interface MockEventHost {
  readonly listeners: Map<string, Set<EventListenerOrEventListenerObject>>;
  readonly listenerOptions: Map<string, unknown>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  emit: (type: string, event?: Record<string, unknown>) => void;
  listenerCount: () => number;
}

function createMockEventHost(): MockEventHost {
  const listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();
  const listenerOptions = new Map<string, unknown>();

  const addEventListener = vi.fn(
    (type: string, cb: EventListenerOrEventListenerObject, opts?: unknown) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
      listenerOptions.set(type, opts);
    },
  );

  const removeEventListener = vi.fn((type: string, cb: EventListenerOrEventListenerObject) => {
    const set = listeners.get(type);
    if (!set) return;
    set.delete(cb);
    if (set.size === 0) {
      listeners.delete(type);
    }
  });

  const emit = (type: string, event: Record<string, unknown> = {}) => {
    for (const cb of [...(listeners.get(type) ?? [])]) {
      if (typeof cb === 'function') {
        cb(event as unknown as Event);
      } else {
        cb.handleEvent(event as unknown as Event);
      }
    }
  };

  const listenerCount = () => {
    let total = 0;
    for (const set of listeners.values()) {
      total += set.size;
    }
    return total;
  };

  return {
    listeners,
    listenerOptions,
    addEventListener,
    removeEventListener,
    emit,
    listenerCount,
  };
}

function createMockViewport(options: {
  width?: number;
  height?: number;
  rectLeft?: number;
  rectTop?: number;
  hasCanvas?: boolean;
  throwOnCapture?: boolean;
  throwOnRelease?: boolean;
} = {}) {
  const host = createMockEventHost();
  const canvasClasses = new Set<string>();
  const fakeCanvas = {
    classList: {
      toggle: vi.fn((name: string, force?: boolean) => {
        if (force === undefined) {
          if (canvasClasses.has(name)) {
            canvasClasses.delete(name);
            return false;
          }
          canvasClasses.add(name);
          return true;
        }
        if (force) {
          canvasClasses.add(name);
        } else {
          canvasClasses.delete(name);
        }
        return force;
      }),
    },
  };

  const setPointerCapture = vi.fn((_id: number) => {
    if (options.throwOnCapture) {
      throw new Error('Pointer capture unavailable');
    }
  });
  const releasePointerCapture = vi.fn((_id: number) => {
    if (options.throwOnRelease) {
      throw new Error('Pointer capture not active');
    }
  });

  const width = options.width ?? 1280;
  const height = options.height ?? 720;
  const rectLeft = options.rectLeft ?? 0;
  const rectTop = options.rectTop ?? 0;

  const container = {
    clientWidth: width,
    clientHeight: height,
    querySelector: vi.fn((selector: string) =>
      selector === 'canvas' && options.hasCanvas !== false ? fakeCanvas : null,
    ),
    addEventListener: host.addEventListener,
    removeEventListener: host.removeEventListener,
    setPointerCapture,
    releasePointerCapture,
    getBoundingClientRect: vi.fn(() => ({
      left: rectLeft,
      top: rectTop,
      width,
      height,
    })),
  } as unknown as HTMLElement;

  return {
    container,
    host,
    canvasClasses,
    setPointerCapture,
    releasePointerCapture,
  };
}

function createMockCameraController(): {
  controller: ViewportCameraControllerLike;
  setDragging: ReturnType<typeof vi.fn>;
  panBy: ReturnType<typeof vi.fn>;
  orbitBy: ReturnType<typeof vi.fn>;
  zoomAt: ReturnType<typeof vi.fn>;
} {
  const setDragging = vi.fn();
  const panBy = vi.fn();
  const orbitBy = vi.fn();
  const zoomAt = vi.fn();
  return {
    controller: { setDragging, panBy, orbitBy, zoomAt },
    setDragging,
    panBy,
    orbitBy,
    zoomAt,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('viewport-input bindViewportInteractions', () => {
  it('handles left-button orbit drag, exact orbit math, cursor classes, pointer capture/release, and multi-pointer isolation', () => {
    const winHost = createMockEventHost();
    vi.stubGlobal('window', {
      addEventListener: winHost.addEventListener,
      removeEventListener: winHost.removeEventListener,
    });

    const viewport = createMockViewport({ height: 640 });
    const cam = createMockCameraController();
    const dispose = bindViewportInteractions(viewport.container, () => cam.controller);

    const downPrevent = vi.fn();
    viewport.host.emit('pointerdown', {
      button: 0,
      shiftKey: false,
      pointerId: 7,
      clientX: 100,
      clientY: 200,
      preventDefault: downPrevent,
    });

    expect(downPrevent).toHaveBeenCalledTimes(1);
    expect(cam.setDragging).toHaveBeenCalledWith(true);
    expect(viewport.setPointerCapture).toHaveBeenCalledWith(7);
    expect(viewport.canvasClasses.has('is-dragging')).toBe(true);
    expect(viewport.canvasClasses.has('is-panning')).toBe(false);

    // Zero-delta pointermove should not trigger camera orbit or preventDefault.
    const zeroMovePrevent = vi.fn();
    viewport.host.emit('pointermove', {
      pointerId: 7,
      clientX: 100,
      clientY: 200,
      preventDefault: zeroMovePrevent,
    });
    expect(cam.orbitBy).not.toHaveBeenCalled();
    expect(zeroMovePrevent).not.toHaveBeenCalled();

    // Events from a different pointerId must be ignored while pointer 7 is active.
    const otherMovePrevent = vi.fn();
    viewport.host.emit('pointermove', {
      pointerId: 99,
      clientX: 300,
      clientY: 350,
      preventDefault: otherMovePrevent,
    });
    viewport.host.emit('pointerup', { pointerId: 99 });
    expect(cam.orbitBy).not.toHaveBeenCalled();
    expect(otherMovePrevent).not.toHaveBeenCalled();
    expect(viewport.releasePointerCapture).not.toHaveBeenCalled();

    // Valid drag right (+64) and down (+32) follows pointer: +dTheta, -dPhi.
    const movePrevent = vi.fn();
    viewport.host.emit('pointermove', {
      pointerId: 7,
      clientX: 164,
      clientY: 232,
      preventDefault: movePrevent,
    });
    expect(movePrevent).toHaveBeenCalledTimes(1);
    expect(cam.orbitBy).toHaveBeenCalledTimes(1);
    const [dTheta, dPhi] = cam.orbitBy.mock.calls[0] as [number, number];
    expect(dTheta).toBeCloseTo(64 * ((Math.PI * 2 * 0.65) / 640), 10);
    expect(dPhi).toBeCloseTo(-32 * ((Math.PI * 0.9) / 640), 10);
    expect(cam.panBy).not.toHaveBeenCalled();

    // Release active pointer ends drag, clears cursor classes, and releases pointer capture.
    viewport.host.emit('pointerup', { pointerId: 7 });
    expect(cam.setDragging).toHaveBeenLastCalledWith(false);
    expect(viewport.releasePointerCapture).toHaveBeenCalledWith(7);
    expect(viewport.canvasClasses.has('is-dragging')).toBe(false);
    expect(viewport.canvasClasses.has('is-panning')).toBe(false);

    // Subsequent moves after pointerup are ignored.
    viewport.host.emit('pointermove', {
      pointerId: 7,
      clientX: 250,
      clientY: 250,
      preventDefault: vi.fn(),
    });
    expect(cam.orbitBy).toHaveBeenCalledTimes(1);

    dispose();
  });

  it('clamps orbit height divisor to 320px for short containers and ignores unsupported mouse buttons', () => {
    const viewport = createMockViewport({ height: 120, hasCanvas: false });
    const cam = createMockCameraController();
    const dispose = bindViewportInteractions(viewport.container, () => cam.controller);

    // Side mouse buttons (3, 4) are ignored.
    const sidePrevent = vi.fn();
    viewport.host.emit('pointerdown', {
      button: 3,
      pointerId: 1,
      clientX: 50,
      clientY: 50,
      preventDefault: sidePrevent,
    });
    expect(sidePrevent).not.toHaveBeenCalled();
    expect(cam.setDragging).not.toHaveBeenCalled();

    // Left drag on a 120px tall viewport clamps divisor to 320.
    viewport.host.emit('pointerdown', {
      button: 0,
      shiftKey: false,
      pointerId: 2,
      clientX: 10,
      clientY: 20,
      preventDefault: vi.fn(),
    });
    viewport.host.emit('pointermove', {
      pointerId: 2,
      clientX: 42,
      clientY: 52,
      preventDefault: vi.fn(),
    });
    const [dTheta, dPhi] = cam.orbitBy.mock.calls[0] as [number, number];
    expect(dTheta).toBeCloseTo(32 * ((Math.PI * 2 * 0.65) / 320), 10);
    expect(dPhi).toBeCloseTo(-32 * ((Math.PI * 0.9) / 320), 10);

    // pointercancel cleanly terminates drag and releases capture.
    viewport.host.emit('pointercancel', { pointerId: 2 });
    expect(cam.setDragging).toHaveBeenLastCalledWith(false);
    expect(viewport.releasePointerCapture).toHaveBeenCalledWith(2);

    dispose();
  });

  it('handles pan via middle button, right button, and Shift+Left, plus autoscroll & contextmenu suppression', () => {
    const viewport = createMockViewport();
    const cam = createMockCameraController();
    const dispose = bindViewportInteractions(viewport.container, () => cam.controller);

    // Middle-button mousedown & auxclick preventDefault (left button does not).
    const leftMousePrevent = vi.fn();
    viewport.host.emit('mousedown', { button: 0, preventDefault: leftMousePrevent });
    expect(leftMousePrevent).not.toHaveBeenCalled();

    const midMousePrevent = vi.fn();
    viewport.host.emit('mousedown', { button: 1, preventDefault: midMousePrevent });
    expect(midMousePrevent).toHaveBeenCalledTimes(1);

    const midAuxPrevent = vi.fn();
    viewport.host.emit('auxclick', { button: 1, preventDefault: midAuxPrevent });
    expect(midAuxPrevent).toHaveBeenCalledTimes(1);

    const rightAuxPrevent = vi.fn();
    viewport.host.emit('auxclick', { button: 2, preventDefault: rightAuxPrevent });
    expect(rightAuxPrevent).not.toHaveBeenCalled();

    const ctxPrevent = vi.fn();
    viewport.host.emit('contextmenu', { preventDefault: ctxPrevent });
    expect(ctxPrevent).toHaveBeenCalledTimes(1);

    // 1. Middle-button pan
    viewport.host.emit('pointerdown', {
      button: 1,
      shiftKey: false,
      pointerId: 10,
      clientX: 200,
      clientY: 200,
      preventDefault: vi.fn(),
    });
    expect(viewport.canvasClasses.has('is-panning')).toBe(true);
    expect(viewport.canvasClasses.has('is-dragging')).toBe(false);
    viewport.host.emit('pointermove', {
      pointerId: 10,
      clientX: 225,
      clientY: 185,
      preventDefault: vi.fn(),
    });
    expect(cam.panBy).toHaveBeenLastCalledWith(25, -15);
    viewport.host.emit('pointerup', { pointerId: 10 });
    expect(viewport.canvasClasses.has('is-panning')).toBe(false);

    // 2. Right-button pan
    viewport.host.emit('pointerdown', {
      button: 2,
      shiftKey: false,
      pointerId: 11,
      clientX: 100,
      clientY: 100,
      preventDefault: vi.fn(),
    });
    expect(viewport.canvasClasses.has('is-panning')).toBe(true);
    viewport.host.emit('pointermove', {
      pointerId: 11,
      clientX: 120,
      clientY: 130,
      preventDefault: vi.fn(),
    });
    expect(cam.panBy).toHaveBeenLastCalledWith(20, 30);
    viewport.host.emit('pointerup', { pointerId: 11 });

    // 3. Shift + Left pan
    viewport.host.emit('pointerdown', {
      button: 0,
      shiftKey: true,
      pointerId: 12,
      clientX: 300,
      clientY: 300,
      preventDefault: vi.fn(),
    });
    expect(viewport.canvasClasses.has('is-panning')).toBe(true);
    expect(viewport.canvasClasses.has('is-dragging')).toBe(false);
    viewport.host.emit('pointermove', {
      pointerId: 12,
      clientX: 280,
      clientY: 315,
      preventDefault: vi.fn(),
    });
    expect(cam.panBy).toHaveBeenLastCalledWith(-20, 15);
    viewport.host.emit('pointerup', { pointerId: 12 });
    expect(cam.orbitBy).not.toHaveBeenCalled();

    dispose();
  });

  it('handles wheel zoom with passive:false, container rect offsets, and lazy camera controller availability', () => {
    const viewport = createMockViewport({ rectLeft: 120, rectTop: 48 });
    let activeController: ViewportCameraControllerLike | null = null;
    const cam = createMockCameraController();
    const dispose = bindViewportInteractions(viewport.container, () => activeController);

    expect(viewport.host.listenerOptions.get('wheel')).toEqual({ passive: false });

    // Before cameraController mounts, wheel is a safe no-op.
    const idlePrevent = vi.fn();
    viewport.host.emit('wheel', {
      deltaY: 100,
      clientX: 320,
      clientY: 148,
      preventDefault: idlePrevent,
    });
    expect(idlePrevent).not.toHaveBeenCalled();
    expect(cam.zoomAt).not.toHaveBeenCalled();

    // Once cameraController is available, wheel zooms in/out around cursor offset.
    activeController = cam.controller;

    const zoomOutPrevent = vi.fn();
    viewport.host.emit('wheel', {
      deltaY: 120,
      clientX: 320,
      clientY: 148,
      preventDefault: zoomOutPrevent,
    });
    expect(zoomOutPrevent).toHaveBeenCalledTimes(1);
    expect(cam.zoomAt).toHaveBeenNthCalledWith(1, 200, 100, 1.09);

    const zoomInPrevent = vi.fn();
    viewport.host.emit('wheel', {
      deltaY: -120,
      clientX: 220,
      clientY: 98,
      preventDefault: zoomInPrevent,
    });
    expect(zoomInPrevent).toHaveBeenCalledTimes(1);
    expect(cam.zoomAt).toHaveBeenNthCalledWith(2, 100, 50, 1 / 1.09);

    dispose();
  });

  it('releases focus from non-text controls on pointerdown while preserving focus on text inputs, selects, textareas, and contenteditable', () => {
    const viewport = createMockViewport();
    const cam = createMockCameraController();
    const body = { tagName: 'BODY', blur: vi.fn() };
    const fakeDocument: { activeElement: unknown; body: unknown } = {
      activeElement: null,
      body,
    };
    vi.stubGlobal('document', fakeDocument);

    const dispose = bindViewportInteractions(viewport.container, () => cam.controller);

    const triggerDown = (pointerId: number) => {
      viewport.host.emit('pointerdown', {
        button: 0,
        shiftKey: false,
        pointerId,
        clientX: 50,
        clientY: 50,
        preventDefault: vi.fn(),
      });
      viewport.host.emit('pointerup', { pointerId });
    };

    // Non-text controls MUST be blurred so hotkeys (Space/R/1-5) are never trapped.
    const shouldBlur = [
      { tagName: 'BUTTON', blur: vi.fn() },
      { tagName: 'INPUT', type: 'range', blur: vi.fn() },
      { tagName: 'INPUT', type: 'checkbox', blur: vi.fn() },
      { tagName: 'INPUT', type: 'radio', blur: vi.fn() },
      { tagName: 'INPUT', type: 'button', blur: vi.fn() },
      { tagName: 'INPUT', type: 'submit', blur: vi.fn() },
      { tagName: 'INPUT', type: 'reset', blur: vi.fn() },
    ];
    for (let i = 0; i < shouldBlur.length; i += 1) {
      const el = shouldBlur[i]!;
      fakeDocument.activeElement = el;
      triggerDown(100 + i);
      expect(el.blur, `expected ${el.tagName}[type=${(el as { type?: string }).type ?? ''}] to blur`).toHaveBeenCalledTimes(1);
    }

    // Text/editable controls, container, and document.body MUST NOT be blurred.
    const shouldKeepFocus = [
      { tagName: 'INPUT', type: 'text', blur: vi.fn() },
      { tagName: 'INPUT', type: 'number', blur: vi.fn() },
      { tagName: 'TEXTAREA', blur: vi.fn() },
      { tagName: 'SELECT', blur: vi.fn() },
      { tagName: 'DIV', isContentEditable: true, blur: vi.fn() },
      body,
    ];
    for (let i = 0; i < shouldKeepFocus.length; i += 1) {
      const el = shouldKeepFocus[i]!;
      fakeDocument.activeElement = el;
      triggerDown(200 + i);
      expect(el.blur, `expected ${el.tagName} to keep focus`).not.toHaveBeenCalled();
    }

    // Container itself should not be blurred even if it has a blur method.
    const containerBlur = vi.fn();
    (viewport.container as unknown as { blur: () => void }).blur = containerBlur;
    fakeDocument.activeElement = viewport.container;
    triggerDown(299);
    expect(containerBlur).not.toHaveBeenCalled();

    dispose();
  });

  it('ends active drag on window blur and tolerates pointer capture errors', () => {
    const winHost = createMockEventHost();
    vi.stubGlobal('window', {
      addEventListener: winHost.addEventListener,
      removeEventListener: winHost.removeEventListener,
    });

    const viewport = createMockViewport({ throwOnCapture: true, throwOnRelease: true });
    const cam = createMockCameraController();
    const dispose = bindViewportInteractions(viewport.container, () => cam.controller);

    viewport.host.emit('pointerdown', {
      button: 0,
      shiftKey: false,
      pointerId: 42,
      clientX: 100,
      clientY: 100,
      preventDefault: vi.fn(),
    });
    expect(viewport.setPointerCapture).toHaveBeenCalledWith(42);
    expect(viewport.canvasClasses.has('is-dragging')).toBe(true);

    // Window blur ends the active drag cleanly even if releasePointerCapture throws.
    winHost.emit('blur');
    expect(cam.setDragging).toHaveBeenLastCalledWith(false);
    expect(viewport.releasePointerCapture).toHaveBeenCalledWith(42);
    expect(viewport.canvasClasses.has('is-dragging')).toBe(false);

    // Further pointermove after window blur must be ignored.
    viewport.host.emit('pointermove', {
      pointerId: 42,
      clientX: 180,
      clientY: 180,
      preventDefault: vi.fn(),
    });
    expect(cam.orbitBy).not.toHaveBeenCalled();

    dispose();
  });

  it('cleans up active drag and leaves zero leaked listeners on container and window after dispose()', () => {
    const winHost = createMockEventHost();
    vi.stubGlobal('window', {
      addEventListener: winHost.addEventListener,
      removeEventListener: winHost.removeEventListener,
    });

    const viewport = createMockViewport();
    const cam = createMockCameraController();
    const dispose = bindViewportInteractions(viewport.container, () => cam.controller);

    // Verify all 8 container listeners + 1 window blur listener are bound.
    expect(viewport.host.listenerCount()).toBe(8);
    expect(winHost.listenerCount()).toBe(1);

    // Start a drag without releasing, then dispose mid-drag.
    viewport.host.emit('pointerdown', {
      button: 1,
      shiftKey: false,
      pointerId: 55,
      clientX: 10,
      clientY: 20,
      preventDefault: vi.fn(),
    });
    expect(viewport.canvasClasses.has('is-panning')).toBe(true);

    dispose();

    // Active drag was ended and zero listeners remain anywhere.
    expect(cam.setDragging).toHaveBeenLastCalledWith(false);
    expect(viewport.releasePointerCapture).toHaveBeenCalledWith(55);
    expect(viewport.canvasClasses.has('is-panning')).toBe(false);
    expect(viewport.canvasClasses.has('is-dragging')).toBe(false);
    expect(viewport.host.listenerCount()).toBe(0);
    expect(winHost.listenerCount()).toBe(0);
    expect(viewport.host.removeEventListener).toHaveBeenCalledTimes(8);
    expect(winHost.removeEventListener).toHaveBeenCalledTimes(1);

    // Idempotent second dispose() does not throw or trigger extra drag callbacks.
    expect(() => dispose()).not.toThrow();

    // Events emitted after dispose() do nothing.
    cam.orbitBy.mockClear();
    cam.panBy.mockClear();
    cam.zoomAt.mockClear();
    viewport.host.emit('pointerdown', {
      button: 0,
      pointerId: 56,
      clientX: 0,
      clientY: 0,
      preventDefault: vi.fn(),
    });
    viewport.host.emit('pointermove', {
      pointerId: 56,
      clientX: 100,
      clientY: 100,
      preventDefault: vi.fn(),
    });
    viewport.host.emit('wheel', {
      deltaY: 100,
      clientX: 100,
      clientY: 100,
      preventDefault: vi.fn(),
    });
    expect(cam.orbitBy).not.toHaveBeenCalled();
    expect(cam.panBy).not.toHaveBeenCalled();
    expect(cam.zoomAt).not.toHaveBeenCalled();
  });
});
