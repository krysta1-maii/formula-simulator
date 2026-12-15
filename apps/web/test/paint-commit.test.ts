import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PhysicsMachine } from '../src/domain/machines';
import {
  deferAfterSpinnerPaintOrHidden,
  waitForVisiblePaintCommit,
} from '../src/ui/hooks/paint-commit';

vi.mock('../src/runtime/wasm/adapter', () => ({
  formatWasmErrorMessage: (error: unknown) => String(error),
  getProductionBindings: vi.fn(),
  parseWasmJson: (raw: string) => JSON.parse(raw),
}));

import { waitForPhysicsNotSolving } from '../src/app/composition/workstation-debug-bridges';

function createVisibleRafHarness(initialVisibility: 'visible' | 'hidden' = 'visible') {
  let visibilityState: 'visible' | 'hidden' = initialVisibility;
  const docListeners = new Map<string, Set<() => void>>();
  const mockDoc = {
    get visibilityState() {
      return visibilityState;
    },
    addEventListener(type: string, fn: () => void) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      docListeners.get(type)?.delete(fn);
    },
  };

  let nextRafId = 1;
  const rafQueue = new Map<number, FrameRequestCallback>();
  const requestRaf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  });
  const cancelRaf = vi.fn((id: number) => {
    rafQueue.delete(id);
  });

  vi.stubGlobal('document', mockDoc);
  vi.stubGlobal('requestAnimationFrame', requestRaf);
  vi.stubGlobal('cancelAnimationFrame', cancelRaf);

  const setVisibility = (next: 'visible' | 'hidden') => {
    visibilityState = next;
    for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) {
      fn();
    }
  };

  const flushNextRaf = (nowMs = 16.7): boolean => {
    const first = rafQueue.entries().next();
    if (first.done) return false;
    const [id, cb] = first.value;
    rafQueue.delete(id);
    cb(nowMs);
    return true;
  };

  const visibilityListenerCount = (): number => docListeners.get('visibilitychange')?.size ?? 0;

  return {
    rafQueue,
    requestRaf,
    cancelRaf,
    setVisibility,
    flushNextRaf,
    visibilityListenerCount,
  };
}

describe('paint-commit M5 hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses second-frame rAF (never same-frame queueMicrotask) when MessageChannel is unavailable and rAF exists', async () => {
    const h = createVisibleRafHarness('visible');
    vi.stubGlobal('MessageChannel', undefined);

    const events: string[] = [];
    const onPaintCommitted = vi.fn(() => {
      events.push('commit');
    });
    const onAbortedBeforeCommit = vi.fn(() => {
      events.push('abort');
    });

    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => {
        events.push('before-paint');
        return true;
      },
      onPaintCommitted,
      onAbortedBeforeCommit,
    });

    expect(h.requestRaf).toHaveBeenCalledTimes(1);
    expect(h.flushNextRaf(16.7)).toBe(true);
    expect(events).toEqual(['before-paint']);
    expect(onPaintCommitted).not.toHaveBeenCalled();

    await Promise.resolve();
    await Promise.resolve();
    expect(onPaintCommitted).not.toHaveBeenCalled();
    expect(h.requestRaf).toHaveBeenCalledTimes(2);

    expect(h.flushNextRaf(33.3)).toBe(true);
    expect(onPaintCommitted).toHaveBeenCalledTimes(1);
    expect(onAbortedBeforeCommit).not.toHaveBeenCalled();
    expect(events).toEqual(['before-paint', 'commit']);
    expect(h.visibilityListenerCount()).toBe(0);
  });

  it('aborts second-frame rAF fallback cleanly if document hides between frame 1 and frame 2', async () => {
    const h = createVisibleRafHarness('visible');
    vi.stubGlobal('MessageChannel', undefined);

    const onPaintCommitted = vi.fn();
    const onAbortedBeforeCommit = vi.fn();
    let calls = 0;

    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => {
        calls += 1;
        return true;
      },
      onPaintCommitted,
      onAbortedBeforeCommit,
    });

    expect(h.flushNextRaf()).toBe(true);
    expect(h.requestRaf).toHaveBeenCalledTimes(2);
    expect(onPaintCommitted).not.toHaveBeenCalled();

    h.setVisibility('hidden');
    expect(h.cancelRaf).toHaveBeenCalledTimes(1);
    expect(onAbortedBeforeCommit).toHaveBeenCalledTimes(1);
    expect(h.rafQueue.size).toBe(0);

    h.setVisibility('visible');
    expect(h.flushNextRaf()).toBe(true);
    expect(calls).toBe(2);
    expect(h.flushNextRaf()).toBe(true);
    expect(onPaintCommitted).toHaveBeenCalledTimes(1);
    expect(h.visibilityListenerCount()).toBe(0);
  });

  it('cleans up visibilitychange listener and prevents zombie revival when onBeforePaintInRaf throws', () => {
    const h = createVisibleRafHarness('visible');
    const onPaintCommitted = vi.fn();
    const onError = vi.fn();
    let calls = 0;

    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => {
        calls += 1;
        throw new Error('render boom');
      },
      onPaintCommitted,
      onError,
    });

    expect(h.visibilityListenerCount()).toBe(1);
    expect(() => h.flushNextRaf()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(h.visibilityListenerCount()).toBe(0);
    expect(h.rafQueue.size).toBe(0);
    expect(onPaintCommitted).not.toHaveBeenCalled();

    h.setVisibility('hidden');
    h.setVisibility('visible');
    expect(h.rafQueue.size).toBe(0);
    expect(calls).toBe(1);
  });

  it('still cleans up visibilitychange listener and prevents zombie revival when onBeforePaintInRaf throws without onError', () => {
    const h = createVisibleRafHarness('visible');
    let calls = 0;

    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => {
        calls += 1;
        throw new Error('uncaught boom');
      },
      onPaintCommitted: vi.fn(),
    });

    expect(h.visibilityListenerCount()).toBe(1);
    expect(() => h.flushNextRaf()).toThrow('uncaught boom');
    expect(h.visibilityListenerCount()).toBe(0);
    expect(h.rafQueue.size).toBe(0);

    h.setVisibility('hidden');
    h.setVisibility('visible');
    expect(h.rafQueue.size).toBe(0);
    expect(calls).toBe(1);
  });

  it('bounds consecutive onBeforePaintInRaf false retries to prevent unbounded rAF spinloop', () => {
    const h = createVisibleRafHarness('visible');
    const onBeforePaintInRaf = vi.fn(() => false);
    const onPaintCommitted = vi.fn();
    const onRetryLimitExceeded = vi.fn();

    waitForVisiblePaintCommit({
      onBeforePaintInRaf,
      onPaintCommitted,
      onRetryLimitExceeded,
      maxBeforePaintRetries: 5,
    });

    let flushed = 0;
    while (h.flushNextRaf() && flushed < 50) {
      flushed += 1;
    }

    expect(flushed).toBe(5);
    expect(onBeforePaintInRaf).toHaveBeenCalledTimes(5);
    expect(onRetryLimitExceeded).toHaveBeenCalledWith(5);
    expect(onPaintCommitted).not.toHaveBeenCalled();
    expect(h.rafQueue.size).toBe(0);
    expect(h.visibilityListenerCount()).toBe(0);
  });

  it('stops immediately on explicit abort outcome and commits on unveil outcome', () => {
    const h = createVisibleRafHarness('visible');
    vi.stubGlobal('MessageChannel', undefined);

    const onAborted = vi.fn();
    const onCommitted = vi.fn();
    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => 'abort',
      onPaintCommitted: onCommitted,
      onAbortedBeforeCommit: onAborted,
    });

    expect(h.flushNextRaf()).toBe(true);
    expect(onAborted).toHaveBeenCalledTimes(1);
    expect(onCommitted).not.toHaveBeenCalled();
    expect(h.rafQueue.size).toBe(0);
    expect(h.visibilityListenerCount()).toBe(0);

    let step = 0;
    const onUnveilCommit = vi.fn();
    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => {
        step += 1;
        return step < 2 ? 'retry' : 'unveil';
      },
      onPaintCommitted: onUnveilCommit,
    });

    expect(h.flushNextRaf()).toBe(true);
    expect(h.flushNextRaf()).toBe(true);
    expect(onUnveilCommit).not.toHaveBeenCalled();
    expect(h.flushNextRaf()).toBe(true);
    expect(onUnveilCommit).toHaveBeenCalledTimes(1);
    expect(h.visibilityListenerCount()).toBe(0);
  });

  it('uses second-frame rAF in deferAfterSpinnerPaintOrHidden when visible and MessageChannel is unavailable, and flushes on hidden', async () => {
    const h = createVisibleRafHarness('visible');
    vi.stubGlobal('MessageChannel', undefined);

    const work = vi.fn();
    deferAfterSpinnerPaintOrHidden(work);
    expect(h.flushNextRaf()).toBe(true);
    await Promise.resolve();
    expect(work).not.toHaveBeenCalled();
    expect(h.requestRaf).toHaveBeenCalledTimes(2);
    expect(h.flushNextRaf()).toBe(true);
    expect(work).toHaveBeenCalledTimes(1);
    expect(h.visibilityListenerCount()).toBe(0);

    const hiddenWork = vi.fn();
    deferAfterSpinnerPaintOrHidden(hiddenWork);
    expect(h.flushNextRaf()).toBe(true);
    expect(hiddenWork).not.toHaveBeenCalled();
    h.setVisibility('hidden');
    await Promise.resolve();
    expect(hiddenWork).toHaveBeenCalledTimes(1);
    expect(h.visibilityListenerCount()).toBe(0);
  });

  it('aborts and re-arms cleanly if document becomes hidden during onBeforePaintInRaf, handles onPaintCommitted throw without leaks, and guards synchronous cancel()', () => {
    const h = createVisibleRafHarness('visible');
    vi.stubGlobal('MessageChannel', undefined);

    const onAborted = vi.fn();
    const onCommitted = vi.fn();
    let hideOnce = true;
    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => {
        if (hideOnce) {
          hideOnce = false;
          h.setVisibility('hidden');
        }
        return 'unveil';
      },
      onPaintCommitted: onCommitted,
      onAbortedBeforeCommit: onAborted,
    });

    expect(h.flushNextRaf()).toBe(true);
    expect(onAborted).toHaveBeenCalledTimes(1);
    expect(onCommitted).not.toHaveBeenCalled();
    expect(h.visibilityListenerCount()).toBe(1);

    h.setVisibility('visible');
    expect(h.flushNextRaf()).toBe(true);
    expect(h.flushNextRaf()).toBe(true);
    expect(onCommitted).toHaveBeenCalledTimes(1);
    expect(h.visibilityListenerCount()).toBe(0);

    const onError = vi.fn();
    waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => 'unveil',
      onPaintCommitted: () => {
        throw new Error('commit-hook-boom');
      },
      onError,
    });
    expect(h.flushNextRaf()).toBe(true);
    expect(() => h.flushNextRaf()).not.toThrow();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(h.visibilityListenerCount()).toBe(0);

    const committedAfterSelfCancel = vi.fn();
    let cancelSelf: (() => void) | null = null;
    cancelSelf = waitForVisiblePaintCommit({
      onBeforePaintInRaf: () => {
        cancelSelf?.();
        return 'unveil';
      },
      onPaintCommitted: committedAfterSelfCancel,
    });
    expect(h.flushNextRaf()).toBe(true);
    expect(h.rafQueue.size).toBe(0);
    expect(committedAfterSelfCancel).not.toHaveBeenCalled();
    expect(h.visibilityListenerCount()).toBe(0);
  });
});

describe('waitForPhysicsNotSolving fail-closed watchdog (H9)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects fail-closed on AbortSignal.timeout and cleans up subscription', async () => {
    const controller = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    const listeners = new Set<Parameters<PhysicsMachine['subscribe']>[0]>();
    const fakeMachine: Pick<PhysicsMachine, 'status' | 'subscribe'> = {
      status: () => 'solving',
      subscribe: (fn) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    };

    const pending = waitForPhysicsNotSolving(fakeMachine, 250);
    expect(timeoutSpy).toHaveBeenCalledWith(250);
    expect(listeners.size).toBe(1);

    controller.abort(new DOMException('Timeout', 'TimeoutError'));

    await expect(pending).rejects.toThrow('Physics solver remained in solving state past 250 ms');
    expect(listeners.size).toBe(0);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });

  it('removes abort listener on normal completion before timeout', async () => {
    const controller = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');
    let currentStatus: 'solving' | 'ready' = 'solving';
    const listeners = new Set<Parameters<PhysicsMachine['subscribe']>[0]>();
    const fakeMachine: Pick<PhysicsMachine, 'status' | 'subscribe'> = {
      status: () => currentStatus,
      subscribe: (fn) => {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
    };

    const pending = waitForPhysicsNotSolving(fakeMachine, 1000);
    expect(listeners.size).toBe(1);

    currentStatus = 'ready';
    for (const fn of [...listeners]) {
      fn({} as Parameters<typeof fn>[0]);
    }

    await expect(pending).resolves.toBeUndefined();
    expect(listeners.size).toBe(0);
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});
