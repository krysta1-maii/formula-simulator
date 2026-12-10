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

export type PwaUpdateStatus =
  | 'none'
  | 'installing'
  | 'waiting'
  | 'activating'
  | 'activated';

export interface PwaRegistrationSnapshot {
  readonly state: PwaRegistrationState;
  readonly reason: ServiceWorkerGateReason | 'registered' | 'error';
  readonly swUrl: string;
  readonly scope: string;
  readonly appReadyObservedAtMs: number | null;
  readonly registerCalledAtMs: number | null;
  readonly registeredAtMs: number | null;
  readonly updateStatus: PwaUpdateStatus;
  readonly updateAvailable: boolean;
  readonly controllerChangedAtMs: number | null;
  readonly error: string | null;
}

export interface ServiceWorkerRegisterContainerLike {
  readonly controller?: ServiceWorker | null;
  register(
    scriptURL: string | URL,
    options?: RegistrationOptions,
  ): Promise<ServiceWorkerRegistration>;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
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
    dispatchEvent?: (event: Event) => boolean;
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
  readonly onUpdateAvailable?: (
    snapshot: PwaRegistrationSnapshot,
    applyUpdate: () => Promise<boolean>,
  ) => void;
  readonly onControllerChange?: (snapshot: PwaRegistrationSnapshot) => void;
}

export interface DeferredSwRegistrationHandle {
  readonly getSnapshot: () => PwaRegistrationSnapshot;
  readonly applyUpdate: () => Promise<boolean>;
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
    updateStatus: 'none',
    updateAvailable: false,
    controllerChangedAtMs: null,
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
      applyUpdate: async () => false,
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
      applyUpdate: async () => false,
      dispose: () => {},
    };
  }

  let disposed = false;
  let scheduled = false;
  let delayTimerId: ReturnType<typeof setTimeout> | null = null;
  let idleCallbackId: number | null = null;
  let activeRegistration: ServiceWorkerRegistration | null = null;
  let waitingWorker: ServiceWorker | null = null;
  let trackedInstallingWorker: ServiceWorker | null = null;
  let trackedInstallingListener: (() => void) | null = null;
  let updateFoundListener: (() => void) | null = null;
  let controllerChangeAttached = false;

  const detachInstallingListener = () => {
    if (trackedInstallingWorker && trackedInstallingListener) {
      if (typeof trackedInstallingWorker.removeEventListener === 'function') {
        trackedInstallingWorker.removeEventListener('statechange', trackedInstallingListener);
      }
    }
    trackedInstallingWorker = null;
    trackedInstallingListener = null;
  };

  const applyUpdate = async (): Promise<boolean> => {
    if (disposed) return false;
    if (snapshot.updateStatus === 'activating') return false;
    const target = activeRegistration?.waiting ?? waitingWorker;
    if (!target || typeof target.postMessage !== 'function') {
      return false;
    }
    waitingWorker = target;
    publish({
      ...snapshot,
      updateStatus: 'activating',
      updateAvailable: true,
    });
    target.postMessage({ type: 'FS01_SW_SKIP_WAITING' });
    return true;
  };

  const markUpdateWaiting = (worker: ServiceWorker) => {
    if (disposed) return;
    waitingWorker = worker;
    publish({
      ...snapshot,
      updateStatus: 'waiting',
      updateAvailable: true,
    });
    options.onUpdateAvailable?.(snapshot, applyUpdate);
    if (win && typeof win.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      try {
        win.dispatchEvent(new CustomEvent('fs01-sw-update-available', { detail: { snapshot } }));
      } catch {
      }
    }
  };

  const onControllerChange = () => {
    if (disposed) return;
    waitingWorker = null;
    publish({
      ...snapshot,
      updateStatus: 'activated',
      updateAvailable: false,
      controllerChangedAtMs: now(),
    });
    options.onControllerChange?.(snapshot);
  };

  const watchInstallingWorker = (worker: ServiceWorker, reg: ServiceWorkerRegistration) => {
    detachInstallingListener();
    trackedInstallingWorker = worker;
    const handleStateChange = () => {
      if (disposed || trackedInstallingWorker !== worker) return;
      if (worker.state === 'installed') {
        detachInstallingListener();
        if (swContainer.controller) {
          markUpdateWaiting(reg.waiting ?? worker);
        }
      } else if (worker.state === 'redundant') {
        detachInstallingListener();
        if (snapshot.updateStatus === 'installing') {
          publish({
            ...snapshot,
            updateStatus: 'none',
            updateAvailable: false,
          });
        }
      }
    };
    trackedInstallingListener = handleStateChange;
    if (worker.state === 'installed') {
      handleStateChange();
      return;
    }
    if (swContainer.controller) {
      publish({
        ...snapshot,
        updateStatus: 'installing',
      });
    }
    if (typeof worker.addEventListener === 'function') {
      worker.addEventListener('statechange', handleStateChange);
    }
  };

  const bindRegistrationLifecycle = (reg: ServiceWorkerRegistration) => {
    activeRegistration = reg;
    if (!controllerChangeAttached && typeof swContainer.addEventListener === 'function') {
      controllerChangeAttached = true;
      swContainer.addEventListener('controllerchange', onControllerChange);
    }
    if (reg && typeof reg.addEventListener === 'function') {
      updateFoundListener = () => {
        if (disposed) return;
        const installing = reg.installing;
        if (installing) {
          watchInstallingWorker(installing, reg);
        }
      };
      reg.addEventListener('updatefound', updateFoundListener);
    }
    if (reg?.waiting && swContainer.controller) {
      markUpdateWaiting(reg.waiting);
    } else if (reg?.installing) {
      watchInstallingWorker(reg.installing, reg);
    }
  };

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
      .then((registration) => {
        if (disposed) return;
        publish({
          ...snapshot,
          state: 'registered',
          reason: 'registered',
          registeredAtMs: now(),
          error: null,
        });
        if (registration) {
          bindRegistrationLifecycle(registration);
        }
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
    applyUpdate,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      detachInstallingListener();
      if (activeRegistration && updateFoundListener && typeof activeRegistration.removeEventListener === 'function') {
        activeRegistration.removeEventListener('updatefound', updateFoundListener);
      }
      updateFoundListener = null;
      activeRegistration = null;
      waitingWorker = null;
      if (controllerChangeAttached && typeof swContainer.removeEventListener === 'function') {
        swContainer.removeEventListener('controllerchange', onControllerChange);
        controllerChangeAttached = false;
      }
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
