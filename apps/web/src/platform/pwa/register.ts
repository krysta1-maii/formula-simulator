import {
  readCurrentHostEnvironment,
  shouldRegisterServiceWorker,
  type HostEnvironmentLike,
  type ServiceWorkerGateReason,
} from './host';

export type PwaRegistrationState =
  | 'waiting-app-ready'
  | 'scheduled-idle'
  | 'registering'
  | 'registered'
  | 'skipped'
  | 'failed';

export interface PwaRegistrationSnapshot {
  readonly state: PwaRegistrationState;
  readonly reason: ServiceWorkerGateReason | 'registered' | 'error';
  readonly swUrl: string;
  readonly scope: string;
  readonly appReadyObservedAtMs: number | null;
  readonly registerCalledAtMs: number | null;
  readonly registeredAtMs: number | null;
  readonly error: string | null;
}

export interface ServiceWorkerRegisterContainerLike {
  register(
    scriptURL: string | URL,
    options?: RegistrationOptions,
  ): Promise<ServiceWorkerRegistration>;
}

export interface DeferredSwRegistrationOptions {
  readonly swUrl?: string;
  readonly scope?: string;
  readonly minDelayAfterAppReadyMs?: number;
  readonly idleTimeoutMs?: number;
  readonly env?: HostEnvironmentLike | null;
  readonly windowTarget?: {
    addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void;
    removeEventListener(type: string, listener: () => void): void;
    requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
    cancelIdleCallback?: (id: number) => void;
    __FS01_BOOT__?: { appReadyMs?: number | null | undefined } | undefined;
    __FS01_PWA__?: PwaRegistrationSnapshot | undefined;
  } | null;
  readonly serviceWorker?: ServiceWorkerRegisterContainerLike | null;
  readonly now?: () => number;
  readonly setTimeoutFn?: typeof setTimeout;
  readonly clearTimeoutFn?: typeof clearTimeout;
  readonly onStateChange?: (snapshot: PwaRegistrationSnapshot) => void;
}

export interface DeferredSwRegistrationHandle {
  readonly getSnapshot: () => PwaRegistrationSnapshot;
  readonly dispose: () => void;
}

function defaultNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function hasAppReadyAlreadyFired(
  win: DeferredSwRegistrationOptions['windowTarget'],
): boolean {
  if (win && typeof win.__FS01_BOOT__?.appReadyMs === 'number') {
    return true;
  }
  if (typeof performance !== 'undefined' && typeof performance.getEntriesByName === 'function') {
    try {
      return performance.getEntriesByName('fs01-app-ready').length > 0;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Contract v5.4 §8.6.4 / R5-G07:
 * 1. Never call `navigator.serviceWorker.register()` before `fs01-app-ready`.
 * 2. Once `fs01-app-ready` is achieved, defer registration to a subsequent
 *    macrotask + idle slice (`requestIdleCallback` with bounded timeout fallback)
 *    so `fs01-shell-ready` and initial 3D frame delivery remain completely untouched.
 * 3. Explicitly skip under Tauri hosts (`tauri:`, `tauri.localhost`, `__TAURI_INTERNALS__`).
 */
export function scheduleDeferredServiceWorkerRegistration(
  options: DeferredSwRegistrationOptions = {},
): DeferredSwRegistrationHandle {
  const swUrl = options.swUrl ?? '/sw.js';
  const scope = options.scope ?? '/';
  const minDelayMs = Math.max(1, options.minDelayAfterAppReadyMs ?? 50);
  const idleTimeoutMs = Math.max(50, options.idleTimeoutMs ?? 400);
  const now = options.now ?? defaultNow;
  const setTimeoutFn = options.setTimeoutFn ?? globalThis.setTimeout.bind(globalThis);
  const clearTimeoutFn = options.clearTimeoutFn ?? globalThis.clearTimeout.bind(globalThis);
  const win = options.windowTarget !== undefined
    ? options.windowTarget
    : (typeof window !== 'undefined'
      ? (window as unknown as NonNullable<DeferredSwRegistrationOptions['windowTarget']>)
      : null);

  let snapshot: PwaRegistrationSnapshot = {
    state: 'waiting-app-ready',
    reason: 'ok',
    swUrl,
    scope,
    appReadyObservedAtMs: null,
    registerCalledAtMs: null,
    registeredAtMs: null,
    error: null,
  };

  const publish = (next: PwaRegistrationSnapshot) => {
    snapshot = next;
    if (win) {
      win.__FS01_PWA__ = next;
    }
    options.onStateChange?.(next);
  };

  const env = options.env !== undefined ? options.env : readCurrentHostEnvironment();
  const gate = shouldRegisterServiceWorker(env);
  if (!gate.allowed) {
    publish({
      ...snapshot,
      state: 'skipped',
      reason: gate.reason,
    });
    return {
      getSnapshot: () => snapshot,
      dispose: () => {},
    };
  }

  const swContainer = options.serviceWorker !== undefined
    ? options.serviceWorker
    : (typeof navigator !== 'undefined' ? navigator.serviceWorker : null);
  if (!swContainer || typeof swContainer.register !== 'function') {
    publish({
      ...snapshot,
      state: 'skipped',
      reason: 'unsupported-api',
    });
    return {
      getSnapshot: () => snapshot,
      dispose: () => {},
    };
  }

  let disposed = false;
  let scheduled = false;
  let delayTimerId: ReturnType<typeof setTimeout> | null = null;
  let idleCallbackId: number | null = null;

  const runRegistration = () => {
    if (disposed) return;
    idleCallbackId = null;
    const calledAt = now();
    publish({
      ...snapshot,
      state: 'registering',
      registerCalledAtMs: calledAt,
    });
    let pending: Promise<ServiceWorkerRegistration>;
    try {
      pending = Promise.resolve(swContainer.register(swUrl, { scope, updateViaCache: 'none' }));
    } catch (err: unknown) {
      pending = Promise.reject(err);
    }
    void pending
      .then(() => {
        if (disposed) return;
        publish({
          ...snapshot,
          state: 'registered',
          reason: 'registered',
          registeredAtMs: now(),
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (disposed) return;
        const message = err instanceof Error ? err.message : String(err);
        publish({
          ...snapshot,
          state: 'failed',
          reason: 'error',
          error: message,
        });
      });
  };

  const onAppReady = () => {
    if (disposed || scheduled) return;
    scheduled = true;
    const observedAt = now();
    publish({
      ...snapshot,
      state: 'scheduled-idle',
      appReadyObservedAtMs: observedAt,
    });

    delayTimerId = setTimeoutFn(() => {
      delayTimerId = null;
      if (disposed) return;
      if (win && typeof win.requestIdleCallback === 'function') {
        idleCallbackId = win.requestIdleCallback(runRegistration, { timeout: idleTimeoutMs });
      } else {
        runRegistration();
      }
    }, minDelayMs);
  };

  publish(snapshot);

  if (hasAppReadyAlreadyFired(win)) {
    onAppReady();
  } else if (win) {
    win.addEventListener('fs01-app-ready', onAppReady, { once: true });
  }

  return {
    getSnapshot: () => snapshot,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      if (win) {
        win.removeEventListener('fs01-app-ready', onAppReady);
      }
      if (delayTimerId !== null) {
        clearTimeoutFn(delayTimerId);
        delayTimerId = null;
      }
      if (idleCallbackId !== null && win && typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleCallbackId);
        idleCallbackId = null;
      }
    },
  };
}
