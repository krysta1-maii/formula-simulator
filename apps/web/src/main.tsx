import { render } from 'solid-js/web';
import './ui/styles/index.css';
import App from './App';
import { createWorkstationStore } from './app/composition/workstation';
import { resolveBrowserStorage } from './domain/persistence/storage';

const HARNESS_ENABLED =
  import.meta.env.DEV
  || import.meta.env.VITE_FS01_HARNESS === '1'
  || import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1';

const root = document.getElementById('app');
const store = createWorkstationStore({
  storage: resolveBrowserStorage(),
  attachGlobals: HARNESS_ENABLED,
});

void store.boot().catch((error: unknown) => {
  if (!store.bootError()) {
    const msg = error instanceof Error ? error.message : String(error);
    store.showToast(`物理内核初始化失败：${msg}`, 5000);
  }
});

if (root) {
  root.replaceChildren();
  render(() => <App store={store} />, root);
  store.markShellMounted();
}
