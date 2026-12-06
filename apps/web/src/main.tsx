import { render } from 'solid-js/web';
import { OSCILLOSCOPE_PALETTE } from '@fs01/oscilloscope';
import './ui/styles/index.css';
import App from './App';
import { DetachedOscilloscopeApp } from './ui/components/DetachedOscilloscopeApp';
import {
  createDetachedOscilloscopeController,
  isDetachedOscilloscopeWindow,
} from './platform/desktop';
import { scheduleDeferredServiceWorkerRegistration } from './platform/pwa';
import { getWorkstationStore } from './app/composition/workstation';

const root = document.getElementById('app');

if (isDetachedOscilloscopeWindow()) {
  if (root) {
    render(
      () => (
        <DetachedOscilloscopeApp
          palette={OSCILLOSCOPE_PALETTE}
          createController={createDetachedOscilloscopeController}
        />
      ),
      root,
    );
  }
} else {
  const store = getWorkstationStore();

  void store.bootWorker().catch((error) => {
    if (!store.bootError()) {
      const msg = error instanceof Error ? error.message : String(error);
      store.showToast(`物理内核初始化失败：${msg}`, 5000);
    }
  });

  if (root) {
    render(() => <App store={store} palette={OSCILLOSCOPE_PALETTE} />, root);
    store.markShellMounted();
  }

  if (typeof window !== 'undefined') {
    scheduleDeferredServiceWorkerRegistration();
  }
}

// Retain entry-point exports for worker/sweep tooling bundles.
export { createPhysicsWorkerClient } from './runtime/worker-client';
export { SweepWorkerPool } from './runtime/sweep-worker-pool';
export { createWasmSweepWorkerAdapter } from './runtime/wasm/sweep-pool-adapter';
