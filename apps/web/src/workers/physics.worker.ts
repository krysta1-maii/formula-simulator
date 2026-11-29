import { createWasmPhysicsAdapter } from '../wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../worker-runtime';

const adapter = createWasmPhysicsAdapter();
const runtime = new PhysicsWorkerRuntime(globalThis as unknown as WorkerHost, adapter);

// A dedicated Worker owns the live clock. Every displayed frame comes from the
// committed WASM instance; no JavaScript-side physics or frameSeq is synthesized.
let previousTime = performance.now();
const timer = setInterval(() => {
  const now = performance.now();
  const frameDtSeconds = (now - previousTime) / 1000;
  previousTime = now;
  if (runtime.isStopped) {
    clearInterval(timer);
    return;
  }
  if (!runtime.isReady) return;
  try {
    if (adapter.advance(frameDtSeconds) > 0) runtime.publishLatest();
  } catch (error) {
    clearInterval(timer);
    runtime.reportBackgroundError(error);
  }
}, 1000 / 60);
