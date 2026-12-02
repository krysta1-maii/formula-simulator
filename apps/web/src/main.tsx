import { render } from 'solid-js/web';
import './styles/workbench.css';
import App from './App';
import { DetachedOscilloscopeApp, isDetachedOscilloscopeWindow } from './desktop';
import { scheduleDeferredServiceWorkerRegistration } from './pwa';
import { getWorkbenchStore } from './stores/workbench';

const root = document.getElementById('app');

if (isDetachedOscilloscopeWindow()) {
  // Lightweight detached oscilloscope mount: skip getWorkbenchStore() so secondary
  // window never allocates duplicate OscilloscopeSeries(6000) buffers or SweepController.
  if (root) {
    render(() => <DetachedOscilloscopeApp />, root);
  }
} else {
  const store = getWorkbenchStore();

  // Boot the dedicated PhysicsWorker immediately in parallel with SolidJS mount & R2 assets.
  void store.bootWorker().catch((error) => {
    // bootWorker() records store.bootError so .viewport-error-banner surfaces it in the UI.
    if (!store.bootError()) {
      const msg = error instanceof Error ? error.message : String(error);
      store.showToast(`物理内核初始化失败：${msg}`, 5000);
    }
  });

  if (root) {
    render(() => <App />, root);
    store.markShellMounted();
  }

  if (typeof window !== 'undefined') {
    const onResize = () => store.updateViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize, { passive: true });
    // Contract v5.4 §8.6.4 / R5-G07: register Service Worker strictly after fs01-app-ready
    // during idle time, and explicitly skip under Tauri desktop hosts.
    scheduleDeferredServiceWorkerRegistration();
  }
}

// Retain entry-point exports for worker/sweep tooling bundles.
export { createPhysicsWorkerClient } from './runtime';
export { SweepWorkerPool } from './runtime/SweepWorkerPool';
export { createWasmSweepWorkerAdapter } from './wasm/sweep-pool-adapter';
