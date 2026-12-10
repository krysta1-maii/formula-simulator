import { createEffect, onCleanup, type Accessor } from 'solid-js';

export const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export interface FocusTrapOptions {
  readonly isOpen?: Accessor<boolean>;
  readonly getContainer: () => HTMLElement | undefined;
  readonly getInitialFocus?: () => HTMLElement | undefined;
}

export interface FocusTrapController {
  readonly syncOpen: (open: boolean) => void;
  readonly handleKeyDown: (event: KeyboardEvent) => void;
  readonly dispose: () => void;
}

export interface FocusTrapHandle {
  readonly handleKeyDown: (event: KeyboardEvent) => void;
}

function isFocusableElement(value: unknown): value is HTMLElement {
  if (!value || typeof value !== 'object') return false;
  if (typeof HTMLElement !== 'undefined') {
    return value instanceof HTMLElement;
  }
  return typeof (value as { focus?: unknown }).focus === 'function';
}

function isElementVisible(el: HTMLElement): boolean {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  if (el === active) return true;
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('hidden')) return false;
  return el.offsetParent !== null;
}

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(isElementVisible);
}

export function createFocusTrapController(options: FocusTrapOptions): FocusTrapController {
  let active = false;
  let previousFocus: HTMLElement | null = null;
  let activationToken = 0;
  let docListenerAttached = false;
  const handledEvents = new WeakSet<KeyboardEvent>();

  const restorePreviousFocus = () => {
    const target = previousFocus;
    previousFocus = null;
    if (target && target.isConnected !== false && typeof target.focus === 'function') {
      queueMicrotask(() => {
        if (target.isConnected !== false) {
          target.focus();
        }
      });
    }
  };

  const resolveInitialFocusTarget = (): HTMLElement | undefined => {
    const preferred = options.getInitialFocus?.();
    if (preferred && isElementVisible(preferred) && typeof preferred.focus === 'function') {
      return preferred;
    }
    const container = options.getContainer();
    if (!container) return preferred;
    const focusables = getFocusableElements(container);
    return focusables[0] ?? preferred;
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (handledEvents.has(event)) return;
    if (options.isOpen && !options.isOpen()) return;
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
    const container = options.getContainer();
    if (!container) return;

    handledEvents.add(event);
    const focusables = getFocusableElements(container);
    if (focusables.length === 0) {
      event.preventDefault();
      return;
    }

    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    const activeEl =
      typeof document !== 'undefined' && isFocusableElement(document.activeElement)
        ? document.activeElement
        : null;
    const insideContainer = Boolean(activeEl && container.contains(activeEl));
    const activeIndex = activeEl && insideContainer ? focusables.indexOf(activeEl) : -1;

    if (event.shiftKey) {
      if (activeIndex <= 0) {
        event.preventDefault();
        last.focus();
      }
    } else if (activeIndex === -1 || activeIndex === focusables.length - 1) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleDocumentKeyDown = (event: KeyboardEvent) => {
    if (!active) return;
    handleKeyDown(event);
  };

  const attachDocumentListener = () => {
    if (docListenerAttached) return;
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', handleDocumentKeyDown);
      docListenerAttached = true;
    }
  };

  const detachDocumentListener = () => {
    if (!docListenerAttached) return;
    docListenerAttached = false;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('keydown', handleDocumentKeyDown);
    }
  };

  const syncOpen = (open: boolean) => {
    if (open && !active) {
      active = true;
      const token = ++activationToken;
      previousFocus =
        typeof document !== 'undefined' && isFocusableElement(document.activeElement)
          ? document.activeElement
          : null;
      attachDocumentListener();
      queueMicrotask(() => {
        if (!active || activationToken !== token) return;
        const target = resolveInitialFocusTarget();
        target?.focus();
      });
    } else if (!open && active) {
      active = false;
      activationToken += 1;
      detachDocumentListener();
      restorePreviousFocus();
    }
  };

  const dispose = () => {
    if (active) {
      active = false;
      activationToken += 1;
      detachDocumentListener();
      restorePreviousFocus();
    } else {
      detachDocumentListener();
    }
  };

  return { syncOpen, handleKeyDown, dispose };
}

export function useFocusTrap(options: FocusTrapOptions): FocusTrapHandle {
  const controller = createFocusTrapController(options);
  const isOpen = options.isOpen ?? (() => true);

  createEffect(() => {
    controller.syncOpen(isOpen());
  });

  onCleanup(() => {
    controller.dispose();
  });

  return {
    handleKeyDown: controller.handleKeyDown,
  };
}
