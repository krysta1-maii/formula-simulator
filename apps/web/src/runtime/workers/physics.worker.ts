import { ProtocolException } from '@fs01/protocol';
import {
  createWasmPhysicsAdapter,
  formatWasmErrorMessage,
  getProductionBindings,
  setPrecompiledWasmModule,
} from '../wasm/adapter';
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

const adapter = createWasmPhysicsAdapter();
const runtime = new PhysicsWorkerRuntime(host, adapter);

nativeHost.onmessage = (event: MessageEvent) => {
  const data = event.data as {
    __fs01WasmModule?: unknown;
    __fs01PresetCompareId?: unknown;
    requestJson?: unknown;
  } | null;
  if (
    data
    && typeof data === 'object'
    && '__fs01WasmModule' in data
    && data.__fs01WasmModule instanceof WebAssembly.Module
  ) {
    setPrecompiledWasmModule(data.__fs01WasmModule);
    return;
  }
  if (
    data
    && typeof data === 'object'
    && typeof data.__fs01PresetCompareId === 'string'
    && typeof data.requestJson === 'string'
  ) {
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
          : (typeof error === 'object'
              && error !== null
              && typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined);
        const errorFatal = error instanceof ProtocolException
          ? error.fatal
          : (typeof error === 'object'
              && error !== null
              && typeof (error as { fatal?: unknown }).fatal === 'boolean'
            ? (error as { fatal: boolean }).fatal
            : undefined);
        nativeHost.postMessage({
          __fs01PresetCompareId: id,
          error: formatWasmErrorMessage(error),
          ...(errorCode ? { errorCode } : {}),
          ...(errorFatal !== undefined ? { errorFatal } : {}),
        });
      }
    })();
    return;
  }
  runtimeHandler?.(event);
};
