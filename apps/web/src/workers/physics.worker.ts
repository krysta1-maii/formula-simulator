import { createWasmPhysicsAdapter, setPrecompiledWasmModule } from '../wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../worker-runtime';

const nativeHost = globalThis as unknown as WorkerHost;
let runtimeHandler: ((event: MessageEvent) => void) | null = null;

const host: WorkerHost = {
  get onmessage() {
    return runtimeHandler;
  },
  set onmessage(handler) {
    runtimeHandler = handler;
  },
  postMessage(message: unknown, transfer?: Transferable[]) {
    if (transfer !== undefined) {
      nativeHost.postMessage(message, transfer);
    } else {
      nativeHost.postMessage(message);
    }
  },
};

nativeHost.onmessage = (event: MessageEvent) => {
  const data = event.data as { __fs01WasmModule?: unknown } | null;
  if (
    data
    && typeof data === 'object'
    && '__fs01WasmModule' in data
    && data.__fs01WasmModule instanceof WebAssembly.Module
  ) {
    setPrecompiledWasmModule(data.__fs01WasmModule);
    return;
  }
  runtimeHandler?.(event);
};

const adapter = createWasmPhysicsAdapter();
const runtime = new PhysicsWorkerRuntime(host, adapter);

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
    if (adapter.advance(frameDtSeconds) > 0) {
      runtime.publishLatest();
      runtime.publishTelemetrySamples();
    }
  } catch (error) {
    clearInterval(timer);
    runtime.reportBackgroundError(error);
  }
}, 1000 / 60);
