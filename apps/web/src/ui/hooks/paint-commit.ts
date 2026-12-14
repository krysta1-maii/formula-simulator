export interface VisiblePaintCommitHooks {
  readonly onBeforePaintInRaf: () => boolean;
  readonly onPaintCommitted: () => void;
  readonly onAbortedBeforeCommit?: () => void;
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

function scheduleMacrotask(fn: () => void): () => void {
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
  let settled = false;
  let unveiled = false;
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

  const abortBeforeCommit = (): void => {
    clearPendingFrame();
    clearPendingCommit();
    if (unveiled) {
      unveiled = false;
      hooks.onAbortedBeforeCommit?.();
    }
  };

  const runBeforePaint = (): void => {
    if (settled) return;
    if (!isDocumentVisible(doc)) {
      ensureVisibilityListener();
      return;
    }
    const ready = hooks.onBeforePaintInRaf();
    if (settled) return;
    if (!ready) {
      if (isDocumentVisible(doc)) {
        armFrame();
      } else {
        ensureVisibilityListener();
      }
      return;
    }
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
    const stopCommit = scheduleMacrotask(() => {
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
      hooks.onPaintCommitted();
    });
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
    const stopFallback = scheduleMacrotask(() => {
      fallbackInvokedSync = true;
      cancelFallbackFrame = null;
      runBeforePaint();
    });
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

  const scheduleFlush = (): void => {
    if (settled || cancelFlushTask !== null) return;
    clearPendingRaf();
    removeVisibilityListener();
    let flushInvokedSync = false;
    const stopFlush = scheduleMacrotask(() => {
      flushInvokedSync = true;
      cancelFlushTask = null;
      if (settled) return;
      settled = true;
      cleanupAll();
      runWork();
    });
    if (!flushInvokedSync && !settled) {
      cancelFlushTask = stopFlush;
    }
  };

  const handleVisibilityChange = (): void => {
    if (settled) return;
    if (!isDocumentVisible(doc)) {
      scheduleFlush();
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
      scheduleFlush();
    });
    if (!invokedSync && !settled && cancelFlushTask === null) {
      rafId = id;
    }
  } else {
    scheduleFlush();
  }

  return () => {
    if (settled) return;
    settled = true;
    cleanupAll();
  };
}
