import { createEffect, createSignal, onCleanup, untrack, type Accessor } from 'solid-js';

export interface DelayedBusyOptions {
  readonly showDelayMs?: number;
  readonly minVisibleMs?: number;
}

const DEFAULT_SHOW_DELAY_MS = 150;
const DEFAULT_MIN_VISIBLE_MS = 220;
const DEFAULT_NEXT_PAINT_MAX_WAIT_MS = 20;

function normalizeDurationMs(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return value > 0 ? value : 0;
}

export function createDelayedBusy(
  rawBusy: Accessor<boolean>,
  options?: DelayedBusyOptions,
): Accessor<boolean> {
  const showDelayMs = normalizeDurationMs(options?.showDelayMs, DEFAULT_SHOW_DELAY_MS);
  const minVisibleMs = normalizeDurationMs(options?.minVisibleMs, DEFAULT_MIN_VISIBLE_MS);

  const initialVisible = showDelayMs === 0 && Boolean(untrack(rawBusy));
  const [visible, setVisible] = createSignal(initialVisible);

  let isVisible = initialVisible;
  let shownAtMs = initialVisible ? Date.now() : 0;
  let showTimer: ReturnType<typeof setTimeout> | null = null;
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearShowTimer = (): void => {
    if (showTimer !== null) {
      clearTimeout(showTimer);
      showTimer = null;
    }
  };

  const clearHideTimer = (): void => {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const reveal = (): void => {
    if (disposed) return;
    isVisible = true;
    shownAtMs = Date.now();
    setVisible(true);
  };

  const conceal = (): void => {
    if (disposed) return;
    isVisible = false;
    setVisible(false);
  };

  createEffect(() => {
    const busy = Boolean(rawBusy());
    if (disposed) return;

    if (busy) {
      clearHideTimer();
      if (isVisible) return;
      if (showDelayMs === 0) {
        clearShowTimer();
        reveal();
        return;
      }
      if (showTimer === null) {
        showTimer = setTimeout(() => {
          showTimer = null;
          reveal();
        }, showDelayMs);
      }
      return;
    }

    clearShowTimer();
    if (!isVisible) return;

    if (minVisibleMs === 0) {
      clearHideTimer();
      conceal();
      return;
    }

    const elapsedMs = Math.max(0, Date.now() - shownAtMs);
    const remainingMs = minVisibleMs - elapsedMs;
    if (remainingMs <= 0) {
      clearHideTimer();
      conceal();
      return;
    }

    if (hideTimer === null) {
      hideTimer = setTimeout(() => {
        hideTimer = null;
        conceal();
      }, remainingMs);
    }
  });

  onCleanup(() => {
    disposed = true;
    clearShowTimer();
    clearHideTimer();
  });

  return visible;
}

export function scheduleAfterNextPaint(
  task: () => void,
  maxWaitMs = DEFAULT_NEXT_PAINT_MAX_WAIT_MS,
): () => void {
  const safeMaxWaitMs = Number.isFinite(maxWaitMs)
    ? Math.max(0, maxWaitMs)
    : DEFAULT_NEXT_PAINT_MAX_WAIT_MS;
  let settled = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const clearPending = (): void => {
    if (rafId !== null) {
      const id = rafId;
      rafId = null;
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
      }
    }
    if (timerId !== null) {
      const id = timerId;
      timerId = null;
      clearTimeout(id);
    }
  };

  const run = (): void => {
    if (settled) return;
    settled = true;
    clearPending();
    task();
  };

  if (typeof globalThis.requestAnimationFrame === 'function') {
    const id = globalThis.requestAnimationFrame(() => {
      rafId = null;
      run();
    });
    if (!settled) {
      rafId = id;
    }
  }

  if (!settled) {
    timerId = setTimeout(() => {
      timerId = null;
      run();
    }, safeMaxWaitMs);
  }

  return () => {
    if (settled) return;
    settled = true;
    clearPending();
  };
}
