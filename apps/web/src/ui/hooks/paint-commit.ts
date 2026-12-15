export type BeforePaintInRafOutcome = boolean | 'unveil' | 'retry' | 'abort';

export const DEFAULT_MAX_BEFORE_PAINT_RETRIES = 120;

export interface VisiblePaintCommitHooks {
  readonly onBeforePaintInRaf: () => BeforePaintInRafOutcome;
  readonly onPaintCommitted: () => void;
  readonly onAbortedBeforeCommit?: () => void;
  readonly onRetryLimitExceeded?: (attempts: number) => void;
  readonly onError?: (error: unknown) => void;
  readonly maxBeforePaintRetries?: number;
}

function getDocument(): Document | null {
  return typeof globalThis.document === 'object' && globalThis.document !== null
    ? globalThis.document
    : null;
}

function isDocumentVisible(doc: Document | null): boolean {
  if (doc === null) return true;
  const state = (doc as { readonly visibilityState?: unknown }).visibilityState;
  if (typeof state !== 'string') return true;
  return state === 'visible';
}

function normalizeBeforePaintOutcome(outcome: BeforePaintInRafOutcome): 'unveil' | 'retry' | 'abort' {
  if (outcome === true || outcome === 'unveil') return 'unveil';
  if (outcome === 'abort') return 'abort';
  return 'retry';
}

function resolveMaxBeforePaintRetries(value: number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return DEFAULT_MAX_BEFORE_PAINT_RETRIES;
}

function schedulePostPaintTask(
  fn: () => void,
  doc: Document | null,
  preferSecondFrameRaf: boolean,
): () => void {
  let active = true;
  if (typeof globalThis.MessageChannel === 'function') {
    const channel = new globalThis.MessageChannel();
    const closePorts = (): void => {
      channel.port1.onmessage = null;
      if (typeof channel.port1.close === 'function') {
        channel.port1.close();
      }
      if (typeof channel.port2.close === 'function') {
        channel.port2.close();
      }
    };
    channel.port1.onmessage = () => {
      if (!active) return;
      active = false;
      closePorts();
      fn();
    };
    channel.port2.postMessage(null);
    return () => {
      if (!active) return;
      active = false;
      closePorts();
    };
  }
  if (
    preferSecondFrameRaf
    && isDocumentVisible(doc)
    && typeof globalThis.requestAnimationFrame === 'function'
  ) {
    let secondRafId: number | null = null;
    let invokedSync = false;
    const id = globalThis.requestAnimationFrame(() => {
      invokedSync = true;
      secondRafId = null;
      if (!active) return;
      active = false;
      fn();
    });
    if (!invokedSync && active) {
      secondRafId = id;
    }
    return () => {
      if (!active) return;
      active = false;
      if (secondRafId !== null) {
        const pendingId = secondRafId;
        secondRafId = null;
        if (typeof globalThis.cancelAnimationFrame === 'function') {
          globalThis.cancelAnimationFrame(pendingId);
        }
      }
    };
  }
  queueMicrotask(() => {
    if (!active) return;
    active = false;
    fn();
  });
  return () => {
    active = false;
  };
}

export function waitForVisiblePaintCommit(hooks: VisiblePaintCommitHooks): () => void {
  const doc = getDocument();
  const maxRetries = resolveMaxBeforePaintRetries(hooks.maxBeforePaintRetries);
  let settled = false;
  let unveiled = false;
  let consecutiveRetries = 0;
  let rafId: number | null = null;
  let cancelFallbackFrame: (() => void) | null = null;
  let cancelCommitTask: (() => void) | null = null;
  let listeningVisibility = false;

  const clearPendingFrame = (): void => {
    if (rafId !== null) {
      const id = rafId;
      rafId = null;
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
      }
    }
    if (cancelFallbackFrame !== null) {
      const stop = cancelFallbackFrame;
      cancelFallbackFrame = null;
      stop();
    }
  };

  const clearPendingCommit = (): void => {
    if (cancelCommitTask !== null) {
      const stop = cancelCommitTask;
      cancelCommitTask = null;
      stop();
    }
  };

  const removeVisibilityListener = (): void => {
    if (listeningVisibility && doc !== null && typeof doc.removeEventListener === 'function') {
      listeningVisibility = false;
      doc.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };

  const ensureVisibilityListener = (): void => {
    if (!settled && !listeningVisibility && doc !== null && typeof doc.addEventListener === 'function') {
      listeningVisibility = true;
      doc.addEventListener('visibilitychange', handleVisibilityChange);
    }
  };

  const cleanupAll = (): void => {
    clearPendingFrame();
    clearPendingCommit();
    removeVisibilityListener();
  };

  const failAndCleanup = (error: unknown): void => {
    settled = true;
    unveiled = false;
    cleanupAll();
    if (hooks.onError) {
      hooks.onError(error);
      return;
    }
    throw error;
  };

  const abortBeforeCommit = (): void => {
    clearPendingFrame();
    clearPendingCommit();
    if (unveiled) {
      unveiled = false;
      try {
        hooks.onAbortedBeforeCommit?.();
      } catch (error) {
        failAndCleanup(error);
      }
    }
  };

  const runBeforePaint = (): void => {
    if (settled) return;
    if (!isDocumentVisible(doc)) {
      ensureVisibilityListener();
      return;
    }
    let rawOutcome: BeforePaintInRafOutcome;
    try {
      rawOutcome = hooks.onBeforePaintInRaf();
    } catch (error) {
      failAndCleanup(error);
      return;
    }
    if (settled) return;
    const outcome = normalizeBeforePaintOutcome(rawOutcome);
    if (outcome === 'abort') {
      settled = true;
      unveiled = false;
      cleanupAll();
      try {
        hooks.onAbortedBeforeCommit?.();
      } catch (error) {
        if (hooks.onError) {
          hooks.onError(error);
          return;
        }
        throw error;
      }
      return;
    }
    if (outcome === 'retry') {
      consecutiveRetries += 1;
      if (consecutiveRetries >= maxRetries) {
        settled = true;
        unveiled = false;
        cleanupAll();
        try {
          hooks.onRetryLimitExceeded?.(consecutiveRetries);
        } catch (error) {
          if (hooks.onError) {
            hooks.onError(error);
            return;
          }
          throw error;
        }
        return;
      }
      if (isDocumentVisible(doc)) {
        armFrame();
      } else {
        ensureVisibilityListener();
      }
      return;
    }
    consecutiveRetries = 0;
    unveiled = true;
    if (!isDocumentVisible(doc)) {
      abortBeforeCommit();
      if (!settled) {
        ensureVisibilityListener();
      }
      return;
    }
    ensureVisibilityListener();
    let commitInvokedSync = false;
    const stopCommit = schedulePostPaintTask(
      () => {
        commitInvokedSync = true;
        cancelCommitTask = null;
        if (settled) return;
        if (!isDocumentVisible(doc)) {
          abortBeforeCommit();
          if (!settled) {
            ensureVisibilityListener();
          }
          return;
        }
        unveiled = false;
        settled = true;
        cleanupAll();
        try {
          hooks.onPaintCommitted();
        } catch (error) {
          if (hooks.onError) {
            hooks.onError(error);
            return;
          }
          throw error;
        }
      },
      doc,
      true,
    );
    if (!commitInvokedSync && !settled) {
      cancelCommitTask = stopCommit;
    }
  };

  const armFrame = (): void => {
    if (settled || !isDocumentVisible(doc)) return;
    if (rafId !== null || cancelFallbackFrame !== null || cancelCommitTask !== null) return;
    if (typeof globalThis.requestAnimationFrame === 'function') {
      let invokedSync = false;
      const id = globalThis.requestAnimationFrame(() => {
        invokedSync = true;
        rafId = null;
        runBeforePaint();
      });
      if (!invokedSync && !settled && cancelCommitTask === null) {
        rafId = id;
      }
      return;
    }
    let fallbackInvokedSync = false;
    const stopFallback = schedulePostPaintTask(
      () => {
        fallbackInvokedSync = true;
        cancelFallbackFrame = null;
        runBeforePaint();
      },
      doc,
      false,
    );
    if (!fallbackInvokedSync && !settled && cancelCommitTask === null) {
      cancelFallbackFrame = stopFallback;
    }
  };

  const handleVisibilityChange = (): void => {
    if (settled) return;
    if (!isDocumentVisible(doc)) {
      abortBeforeCommit();
      return;
    }
    if (rafId === null && cancelFallbackFrame === null && cancelCommitTask === null) {
      armFrame();
    }
  };

  ensureVisibilityListener();
  if (isDocumentVisible(doc)) {
    armFrame();
  }

  return () => {
    if (settled) return;
    settled = true;
    unveiled = false;
    cleanupAll();
  };
}

export function deferAfterSpinnerPaintOrHidden(runWork: () => void): () => void {
  const doc = getDocument();
  let settled = false;
  let rafId: number | null = null;
  let cancelFlushTask: (() => void) | null = null;
  let waitingSecondFrameRaf = false;
  let listeningVisibility = false;

  const clearPendingRaf = (): void => {
    if (rafId !== null) {
      const id = rafId;
      rafId = null;
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
      }
    }
  };

  const clearPendingFlush = (): void => {
    waitingSecondFrameRaf = false;
    if (cancelFlushTask !== null) {
      const stop = cancelFlushTask;
      cancelFlushTask = null;
      stop();
    }
  };

  const removeVisibilityListener = (): void => {
    if (listeningVisibility && doc !== null && typeof doc.removeEventListener === 'function') {
      listeningVisibility = false;
      doc.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  };

  const cleanupAll = (): void => {
    clearPendingRaf();
    clearPendingFlush();
    removeVisibilityListener();
  };

  const scheduleFlush = (preferSecondFrameRaf: boolean): void => {
    if (settled || cancelFlushTask !== null) return;
    clearPendingRaf();
    const willUseSecondFrameRaf =
      preferSecondFrameRaf
      && typeof globalThis.MessageChannel !== 'function'
      && isDocumentVisible(doc)
      && typeof globalThis.requestAnimationFrame === 'function';
    if (!willUseSecondFrameRaf) {
      removeVisibilityListener();
    } else {
      waitingSecondFrameRaf = true;
    }
    let flushInvokedSync = false;
    const stopFlush = schedulePostPaintTask(
      () => {
        flushInvokedSync = true;
        waitingSecondFrameRaf = false;
        cancelFlushTask = null;
        if (settled) return;
        settled = true;
        cleanupAll();
        runWork();
      },
      doc,
      willUseSecondFrameRaf,
    );
    if (!flushInvokedSync && !settled) {
      cancelFlushTask = stopFlush;
    }
  };

  const handleVisibilityChange = (): void => {
    if (settled) return;
    if (!isDocumentVisible(doc)) {
      if (waitingSecondFrameRaf) {
        clearPendingFlush();
      }
      scheduleFlush(false);
    }
  };

  if (isDocumentVisible(doc) && typeof globalThis.requestAnimationFrame === 'function') {
    if (doc !== null && typeof doc.addEventListener === 'function') {
      listeningVisibility = true;
      doc.addEventListener('visibilitychange', handleVisibilityChange);
    }
    let invokedSync = false;
    const id = globalThis.requestAnimationFrame(() => {
      invokedSync = true;
      rafId = null;
      if (settled) return;
      scheduleFlush(true);
    });
    if (!invokedSync && !settled && cancelFlushTask === null) {
      rafId = id;
    }
  } else {
    scheduleFlush(false);
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanupAll();
  };
}
