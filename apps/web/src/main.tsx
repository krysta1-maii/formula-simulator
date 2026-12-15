import { createEffect, createRoot } from 'solid-js';
import { render } from 'solid-js/web';
import './ui/styles/index.css';
import App from './App';
import { createWorkstationStore } from './app/composition/workstation';
import { resolveBrowserStorage } from './domain/persistence/storage';
import { reportDesktopMilestone } from './platform/desktop/tauri-ipc';

const HARNESS_ENABLED =
  import.meta.env.DEV
  || import.meta.env.VITE_FS01_HARNESS === '1'
  || import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1';

const BENIGN_RESIZE_OBSERVER_RE =
  /ResizeObserver loop (?:completed with undelivered notifications|limit exceeded)/i;

let store: ReturnType<typeof createWorkstationStore> | null = null;
let bootFailureReported = false;
let disposeAppReadyWatch: (() => void) | null = null;

const isAppReady = (): boolean => {
  if (!store) return false;
  try {
    return store.appReady();
  } catch {
    return false;
  }
};

const isAbortErrorLike = (value: unknown): boolean => {
  if (!value || typeof value !== 'object') return false;
  const rec = value as { readonly name?: unknown; readonly code?: unknown };
  return rec.name === 'AbortError' || rec.code === 20;
};

const extractBootFailureMessage = (source: unknown): string => {
  if (typeof source === 'string' && source.trim().length > 0) {
    return source.trim();
  }
  if (source instanceof Error && source.message.trim().length > 0) {
    return source.message.trim();
  }
  if (source && typeof source === 'object') {
    const rec = source as {
      readonly message?: unknown;
      readonly error?: unknown;
      readonly reason?: unknown;
    };
    if (rec.error !== undefined) {
      const fromError = extractBootFailureMessage(rec.error);
      if (fromError !== 'Unexpected startup failure') return fromError;
    }
    if (rec.reason !== undefined) {
      const fromReason = extractBootFailureMessage(rec.reason);
      if (fromReason !== 'Unexpected startup failure') return fromReason;
    }
    if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
      return rec.message.trim();
    }
  }
  return 'Unexpected startup failure';
};

const isBenignBootNoiseEvent = (event: Event | undefined): boolean => {
  if (!event || typeof event !== 'object') return false;
  const rec = event as {
    readonly message?: unknown;
    readonly error?: unknown;
    readonly reason?: unknown;
  };
  if (isAbortErrorLike(rec.error) || isAbortErrorLike(rec.reason)) {
    return true;
  }
  const candidates: unknown[] = [
    rec.message,
    rec.error instanceof Error
      ? rec.error.message
      : (rec.error as { readonly message?: unknown } | undefined)?.message,
    typeof rec.error === 'string' ? rec.error : undefined,
    rec.reason instanceof Error
      ? rec.reason.message
      : (rec.reason as { readonly message?: unknown } | undefined)?.message,
    typeof rec.reason === 'string' ? rec.reason : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && BENIGN_RESIZE_OBSERVER_RE.test(candidate)) {
      return true;
    }
  }
  return false;
};

const detachBootFailureListeners = (): void => {
  const disposeWatch = disposeAppReadyWatch;
  disposeAppReadyWatch = null;
  disposeWatch?.();
  if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') {
    return;
  }
  window.removeEventListener('error', onUncaughtBootFailure);
  window.removeEventListener('unhandledrejection', onUncaughtBootFailure);
};

const attachAppReadyCleanup = (
  createdStore: ReturnType<typeof createWorkstationStore>,
): void => {
  if (isAppReady()) {
    detachBootFailureListeners();
    return;
  }
  createRoot((dispose) => {
    disposeAppReadyWatch = dispose;
    createEffect(() => {
      if (createdStore.appReady()) {
        detachBootFailureListeners();
      }
    });
  });
};

const reportUncaughtBootFailure = (errorOrEvent?: unknown): void => {
  if (bootFailureReported || isAppReady()) {
    detachBootFailureListeners();
    return;
  }
  bootFailureReported = true;
  detachBootFailureListeners();
  if (store && typeof store.reportBootFailure === 'function') {
    try {
      store.reportBootFailure(extractBootFailureMessage(errorOrEvent));
      return;
    } catch {
    }
  }
  const webElapsedMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  if (typeof performance !== 'undefined' && typeof performance.mark === 'function') {
    try {
      performance.mark('fs01-boot-failed');
    } catch {
    }
  }
  let transport: string | null = null;
  let backend: string | null = null;
  let gpuAdapterInfo: string | null = null;
  if (store) {
    try {
      transport = store.transportMode();
      const activeBackend = store.viewport.activeBackend();
      backend = activeBackend === 'initializing' ? null : activeBackend;
      const adapterName = store.viewport.graphicsTelemetry().adapterName || null;
      gpuAdapterInfo =
        adapterName !== null && adapterName !== 'Initializing GPU Adapter' ? adapterName : null;
    } catch {
    }
  }
  void reportDesktopMilestone({
    milestone: 'fs01-boot-failed',
    webElapsedMs,
    transport,
    backend,
    gpuAdapterInfo,
  });
};

function onUncaughtBootFailure(event?: Event): void {
  if (isBenignBootNoiseEvent(event)) {
    return;
  }
  reportUncaughtBootFailure(event);
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('error', onUncaughtBootFailure);
  window.addEventListener('unhandledrejection', onUncaughtBootFailure);
}

try {
  const root = document.getElementById('app');
  if (!root) {
    throw new Error('Missing #app mount root');
  }
  const createdStore = createWorkstationStore({
    storage: resolveBrowserStorage(),
    attachGlobals: HARNESS_ENABLED,
  });
  store = createdStore;
  attachAppReadyCleanup(createdStore);

  root.replaceChildren();
  render(() => <App store={createdStore} />, root);
  createdStore.markShellMounted();

  void createdStore.boot().catch((error: unknown) => {
    if (!createdStore.bootError()) {
      const msg = error instanceof Error ? error.message : String(error);
      createdStore.showToast(`物理内核初始化失败：${msg}`, 5000);
    }
  });
} catch (error) {
  reportUncaughtBootFailure(error);
  throw error;
}
