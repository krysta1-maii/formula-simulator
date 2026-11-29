import { createPhysicsWorkerClient } from './runtime';

const app = document.querySelector<HTMLElement>('#app');
if (app) app.textContent = 'FS-01 physics transport';

// Kept as an entry-point export so bundlers retain the versioned Worker chunk.
export { createPhysicsWorkerClient };
export { SweepWorkerPool } from './runtime/SweepWorkerPool';
export { createWasmSweepWorkerAdapter } from './wasm/sweep-pool-adapter';
