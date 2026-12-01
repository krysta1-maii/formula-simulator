import {
  PhysicsWorkerClient, ProtocolException,
  type PhysicsWorkerClientOptions, type ProtocolErrorCode,
  type SweepRequestV1, type SweepResultV1, type WorkerEndpoint,
} from '@fs01/protocol';
import { compileProductionWasmModule } from './wasm/adapter';

type SweepRegisterFn = (request: SweepRequestV1, result: SweepResultV1) => Promise<void>;

const sweepRegistrars = new WeakMap<PhysicsWorkerClient, SweepRegisterFn>();

/**
 * Registers a completed pooled SweepResultV1 on a live PhysicsWorker created by
 * `createPhysicsWorkerClient()`, enabling atomic `client.applySweepCell(...)`.
 */
export async function registerPooledSweepResult(
  client: PhysicsWorkerClient,
  request: SweepRequestV1,
  result: SweepResultV1,
): Promise<void> {
  const registrar = sweepRegistrars.get(client);
  if (!registrar) {
    throw new ProtocolException(
      'E_UNSUPPORTED',
      'Live client does not expose a pooled sweep registration bridge',
    );
  }
  await registrar(request, result);
}

export function createPhysicsWorkerClient(options: PhysicsWorkerClientOptions = {}): PhysicsWorkerClient {
  let target: Worker | null = new Worker(new URL('./workers/physics.worker.ts', import.meta.url), { type: 'module' });
  let terminated = false;
  let moduleSettled = false;
  let queued: Array<{ message: unknown; transfer?: Transferable[] }> | null = [];
  let clientMessageHandler: WorkerEndpoint['onmessage'] = null;
  let nextSidebandId = 0;
  const pendingSideband = new Map<number, { resolve: () => void; reject: (err: unknown) => void }>();

  const dispatch = (message: unknown, transfer?: Transferable[]): void => {
    if (!target || terminated) return;
    if (transfer !== undefined) {
      target.postMessage(message, transfer);
    } else {
      target.postMessage(message);
    }
  };

  target.onmessage = (event: MessageEvent<unknown>) => {
    const data = event.data as {
      __fs01RegisterSweepResultAck?: {
        id: number;
        ok: boolean;
        code?: ProtocolErrorCode;
        message?: string;
      };
    } | null;
    if (data && typeof data === 'object' && '__fs01RegisterSweepResultAck' in data && data.__fs01RegisterSweepResultAck) {
      const ack = data.__fs01RegisterSweepResultAck;
      const entry = pendingSideband.get(ack.id);
      if (entry) {
        pendingSideband.delete(ack.id);
        if (ack.ok) {
          entry.resolve();
        } else {
          entry.reject(new ProtocolException(ack.code ?? 'E_INTERNAL', ack.message ?? 'Sweep registration failed'));
        }
      }
      return;
    }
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
      for (const [, entry] of pendingSideband) {
        entry.reject(new ProtocolException('E_DISPOSED', 'Worker terminated during sweep registration'));
      }
      pendingSideband.clear();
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

  const client = new PhysicsWorkerClient(endpoint, options);
  sweepRegistrars.set(client, (request, result) => {
    if (terminated || !target) {
      return Promise.reject(new ProtocolException('E_DISPOSED', 'Worker is terminated'));
    }
    const id = ++nextSidebandId;
    return new Promise<void>((resolve, reject) => {
      pendingSideband.set(id, { resolve, reject });
      const msg = { __fs01RegisterSweepResult: { id, request, result } };
      if (!moduleSettled && queued) {
        queued.push({ message: msg });
      } else {
        dispatch(msg);
      }
    });
  });

  return client;
}
