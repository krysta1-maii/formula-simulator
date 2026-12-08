import { render } from 'solid-js/web';
import './ui/styles/index.css';
import App from './App';
import { scheduleDeferredServiceWorkerRegistration } from './platform/pwa';
import { createWorkstationStore } from './app/composition/workstation';

const root = document.getElementById('app');
const store = createWorkstationStore({
  storage: typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null,
  attachGlobals: true,
});

void store.bootWorker().catch((error: unknown) => {
  if (!store.bootError()) {
    const msg = error instanceof Error ? error.message : String(error);
    store.showToast(`物理内核初始化失败：${msg}`, 5000);
  }
});

if (root) {
  render(() => <App store={store} />, root);
  store.markShellMounted();
}

if (typeof window !== 'undefined') {
  scheduleDeferredServiceWorkerRegistration();
}

export { createPhysicsWorkerClient } from './runtime/worker-client';
export { SweepWorkerPool } from './runtime/sweep-worker-pool';
export { createWasmSweepWorkerAdapter } from './runtime/wasm/sweep-pool-adapter';
