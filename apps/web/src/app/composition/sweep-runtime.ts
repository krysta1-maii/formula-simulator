import { createPhysicsWorkerClient } from '../../runtime/worker-client';
import { SweepWorkerPool, type SweepPoolClient } from '../../runtime/sweep-worker-pool';
import { WasmSweepWorkerAdapter } from '../../runtime/wasm/sweep-pool-adapter';
import type { WasmBindings } from '../../runtime/wasm/adapter';
import type { SweepPoolFactory, SweepPoolRunner } from '../../domain/sweep/controller';

export interface DefaultSweepPoolFactoryOptions {
  /** Optional custom factory for sweep pool Worker clients (used by unit tests). */
  readonly sweepClientFactory?: () => SweepPoolClient;
  /** Optional custom WASM bindings loader for WasmSweepWorkerAdapter (used by unit tests). */
  readonly loadBindings?: () => Promise<WasmBindings>;
}

/**
 * Composition-root factory that binds the runtime `SweepWorkerPool` +
 * `WasmSweepWorkerAdapter` implementation to the domain `SweepPoolFactory` port.
 */
export function createDefaultSweepPoolFactory(
  options: DefaultSweepPoolFactoryOptions = {},
): SweepPoolFactory {
  const createClient = (): SweepPoolClient =>
    options.sweepClientFactory
      ? options.sweepClientFactory()
      : createPhysicsWorkerClient({ requestTimeoutMs: 60_000, disposeTimeoutMs: 5_000 });

  return ({ concurrency, view }): SweepPoolRunner => {
    const clients = Array.from({ length: concurrency }, () => createClient());
    const adapter = new WasmSweepWorkerAdapter(
      options.loadBindings ? { loadBindings: options.loadBindings } : {},
    );
    return new SweepWorkerPool(clients, adapter, {
      concurrency,
      sessionIdPrefix: 'carpet-sweep',
      replaceWorkerClient: () => createClient(),
      view,
    });
  };
}
