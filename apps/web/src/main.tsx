import { render } from 'solid-js/web';
import App from './App';
import { getWorkbenchStore } from './stores/workbench';

const store = getWorkbenchStore();

// Boot the dedicated PhysicsWorker immediately in parallel with SolidJS mount & R2 assets.
void store.bootWorker().catch((error) => {
  // bootWorker() records store.bootError so .viewport-error-banner surfaces it in the UI.
  if (!store.bootError()) {
    const msg = error instanceof Error ? error.message : String(error);
    store.showToast(`物理内核初始化失败：${msg}`, 5000);
  }
});

const root = document.getElementById('app');
if (root) {
  render(() => <App />, root);
  store.markShellMounted();
}

if (typeof window !== 'undefined') {
  const onResize = () => store.updateViewportWidth(window.innerWidth);
  window.addEventListener('resize', onResize, { passive: true });
}

// Retain entry-point exports for worker/sweep tooling bundles.
export { createPhysicsWorkerClient } from './runtime';
export { SweepWorkerPool } from './runtime/SweepWorkerPool';
export { createWasmSweepWorkerAdapter } from './wasm/sweep-pool-adapter';
