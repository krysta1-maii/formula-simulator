import { render } from 'solid-js/web';
import './ui/styles/index.css';
import App from './App';
import { scheduleDeferredServiceWorkerRegistration } from './platform/pwa';
import { createWorkstationStore } from './app/composition/workstation';
import { resolveBrowserStorage } from './domain/persistence/storage';

const root = document.getElementById('app');
const store = createWorkstationStore({
  storage: resolveBrowserStorage(),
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
