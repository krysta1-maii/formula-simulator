import {
  PhysicsWorkerClient, ProtocolException,
  type PhysicsBackend, type PhysicsWorkerClientOptions,
  type SweepRequestV1, type SweepResultV1, type WorkerEndpoint,
} from '@fs01/protocol';
import { compileProductionWasmModule } from './wasm/adapter';
import { isTauriDesktop } from '../platform/desktop/tauri-ipc';

export type Fs01RuntimeMode = 'tauri-hybrid' | 'web';

export function getRuntimeMode(): Fs01RuntimeMode {
  return isTauriDesktop() ? 'tauri-hybrid' : 'web';
}

export { isTauriDesktop };

/**
 * Registers a completed pooled SweepResultV1 on a live PhysicsBackend via the
 * formal serialized `sweepRegisterResult` protocol channel, enabling atomic
 * `client.applySweepCell(...)`.
 */
export async function registerPooledSweepResult(
  client: PhysicsBackend & Partial<Pick<PhysicsWorkerClient, 'registerSweepResult'>>,
  request: SweepRequestV1,
  result: SweepResultV1,
  options?: { crossBackend?: boolean },
): Promise<void> {
  if (typeof client.registerSweepResult !== 'function') {
    throw new ProtocolException(
      'E_UNSUPPORTED',
      'Live backend does not support registerSweepResult',
    );
  }
  await client.registerSweepResult(request, result, options);
}

export function createPhysicsWorkerClient(options: PhysicsWorkerClientOptions = {}): PhysicsWorkerClient {
  let target: Worker | null = new Worker(new URL('./workers/physics.worker.ts', import.meta.url), { type: 'module' });
  let terminated = false;
  let moduleSettled = false;
  let queued: Array<{ message: unknown; transfer?: Transferable[] }> | null = [];
  let clientMessageHandler: WorkerEndpoint['onmessage'] = null;

  const dispatch = (message: unknown, transfer?: Transferable[]): void => {
    if (!target || terminated) return;
    if (transfer !== undefined) {
      target.postMessage(message, transfer);
    } else {
      target.postMessage(message);
    }
  };

  target.onmessage = (event: MessageEvent<unknown>) => {
    clientMessageHandler?.(event);
  };

  void compileProductionWasmModule().then(
    (module) => {
      moduleSettled = true;
      if (terminated || !target) {
        queued = null;
        return;
      }
      target.postMessage({ __fs01WasmModule: module });
      const pending = queued;
      queued = null;
      if (pending) {
        for (const item of pending) {
          dispatch(item.message, item.transfer);
        }
      }
    },
    () => {
      moduleSettled = true;
      const pending = queued;
      queued = null;
      if (pending && !terminated && target) {
        for (const item of pending) {
          dispatch(item.message, item.transfer);
        }
      }
    },
  );

  const endpoint: WorkerEndpoint = {
    postMessage(message: unknown, transfer?: Transferable[]): void {
      if (terminated || !target) return;
      if (!moduleSettled && queued) {
        queued.push(transfer !== undefined ? { message, transfer } : { message });
        return;
      }
      dispatch(message, transfer);
    },
    terminate(): void {
      if (terminated) return;
      terminated = true;
      queued = null;
      clientMessageHandler = null;
      const current = target;
      target = null;
      if (current) {
        current.onmessage = null;
        current.onerror = null;
        current.onmessageerror = null;
        current.terminate();
      }
    },
    set onmessage(handler: WorkerEndpoint['onmessage']) {
      clientMessageHandler = handler;
    },
    set onerror(handler: WorkerEndpoint['onerror']) {
      if (target) target.onerror = handler;
    },
    set onmessageerror(handler: WorkerEndpoint['onmessageerror']) {
      if (target) target.onmessageerror = handler;
    },
  };

  return new PhysicsWorkerClient(endpoint, options);
}
