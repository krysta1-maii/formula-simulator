import { ProtocolException } from '@fs01/protocol';
import {
  createWasmPhysicsAdapter,
  getProductionBindings,
  setPrecompiledWasmModule,
} from '../wasm/adapter';
import { PhysicsWorkerRuntime, type WorkerHost } from '../worker-runtime';

const nativeHost = globalThis as unknown as WorkerHost;
let runtimeHandler: ((event: MessageEvent) => void) | null = null;
let liveTimer: ReturnType<typeof setInterval> | null = null;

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

function stopLiveTimer(): void {
  if (liveTimer !== null) {
    clearInterval(liveTimer);
    liveTimer = null;
  }
}

function ensureLiveTimer(): void {
  if (liveTimer !== null) return;
  // A dedicated Worker owns the live clock. Every displayed frame comes from the
  // committed WASM instance; no JavaScript-side physics or frameSeq is synthesized.
  let previousTime = performance.now();
  liveTimer = setInterval(() => {
    const now = performance.now();
    const frameDtSeconds = (now - previousTime) / 1000;
    previousTime = now;
    if (runtime.isStopped || !adapter.isClockRunning()) {
      stopLiveTimer();
      return;
    }
    if (!runtime.isReady || adapter.isEpisodeSolving()) return;
    try {
      if (adapter.advance(frameDtSeconds) > 0) {
        runtime.publishLatest();
        runtime.publishTelemetrySamples();
      }
    } catch (error) {
      stopLiveTimer();
      runtime.reportBackgroundError(error);
    }
  }, 1000 / 60);
}

const adapter = createWasmPhysicsAdapter({
  onRunningChange(running) {
    if (running) {
      ensureLiveTimer();
    } else {
      stopLiveTimer();
    }
  },
});
const runtime = new PhysicsWorkerRuntime(host, adapter);

nativeHost.onmessage = (event: MessageEvent) => {
  const data = event.data as {
    __fs01WasmModule?: unknown;
    __fs01PresetCompareId?: unknown;
    requestJson?: unknown;
  } | null;
  if (data && typeof data === 'object'
      && '__fs01WasmModule' in data && data.__fs01WasmModule instanceof WebAssembly.Module) {
    setPrecompiledWasmModule(data.__fs01WasmModule);
    return;
  }
  if (data && typeof data === 'object'
      && typeof data.__fs01PresetCompareId === 'string'
      && typeof data.requestJson === 'string') {
    const id = data.__fs01PresetCompareId;
    const requestJson = data.requestJson;
    void (async () => {
      try {
        let buffer: ArrayBuffer;
        if (runtime.isReady) {
          buffer = adapter.runPresetComparisonBinary(requestJson);
        } else {
          const bindings = await getProductionBindings();
          const raw = bindings.run_preset_comparison(requestJson);
          buffer = raw.slice().buffer;
        }
        nativeHost.postMessage({ __fs01PresetCompareId: id, buffer }, [buffer]);
      } catch (error) {
        const errorCode = error instanceof ProtocolException
          ? error.code
          : (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined);
        nativeHost.postMessage({
          __fs01PresetCompareId: id,
          error: error instanceof Error ? error.message : String(error),
          ...(errorCode ? { errorCode } : {}),
        });
      }
    })();
    return;
  }
  runtimeHandler?.(event);
};
