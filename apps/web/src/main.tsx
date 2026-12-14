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

let store: ReturnType<typeof createWorkstationStore> | null = null;
let bootFailureReported = false;

const isAppReady = (): boolean => {
  if (!store) return false;
  try {
    return store.appReady();
  } catch {
    return false;
  }
};

const detachBootFailureListeners = (): void => {
  if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') {
    return;
  }
  window.removeEventListener('error', onUncaughtBootFailure);
  window.removeEventListener('unhandledrejection', onUncaughtBootFailure);
};

const reportUncaughtBootFailure = (): void => {
  if (bootFailureReported || isAppReady()) {
    detachBootFailureListeners();
    return;
  }
  bootFailureReported = true;
  detachBootFailureListeners();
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

function onUncaughtBootFailure(): void {
  reportUncaughtBootFailure();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('error', onUncaughtBootFailure);
  window.addEventListener('unhandledrejection', onUncaughtBootFailure);
}

try {
  const root = document.getElementById('app');
  const createdStore = createWorkstationStore({
    storage: resolveBrowserStorage(),
    attachGlobals: HARNESS_ENABLED,
  });
  store = createdStore;

  if (root) {
    root.replaceChildren();
    render(() => <App store={createdStore} />, root);
    createdStore.markShellMounted();
  }

  void createdStore.boot().catch((error: unknown) => {
    if (!createdStore.bootError()) {
      const msg = error instanceof Error ? error.message : String(error);
      createdStore.showToast(`物理内核初始化失败：${msg}`, 5000);
    }
  });
} catch (error) {
  reportUncaughtBootFailure();
  throw error;
}
