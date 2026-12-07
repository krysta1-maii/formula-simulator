import { ProtocolException } from '@fs01/protocol';
import { createPhysicsWorkerClient } from '../../runtime/worker-client';
import { SweepWorkerPool, type SweepPoolClient } from '../../runtime/sweep-worker-pool';
import { WasmSweepWorkerAdapter } from '../../runtime/wasm/sweep-pool-adapter';
import type { WasmBindings } from '../../runtime/wasm/adapter';
import type { SweepPoolFactory, SweepPoolRunner } from '../../domain/sweep/controller';

export const STALE_APP_VERSION_PROMPT =
  '检测到新版本已就绪，请先导出保存当前实验后刷新页面' as const;

const NON_LOAD_PROTOCOL_CODES = new Set([
  'E_BAD_CONFIG',
  'E_BAD_MESSAGE',
  'E_SWEEP_INVALID',
  'E_BUSY',
  'E_DISPOSED',
  'E_CANCELLED',
  'E_STALE_REVISION',
  'E_UNSUPPORTED',
  'E_NUMERICS',
]);

const CROSS_VERSION_LOAD_PATTERN =
  /\b404\b|not\s+found|failed\s+to\s+fetch|failed\s+to\s+load|dynamically\s+imported\s+module|importing\s+a\s+module\s+script\s+failed|chunkloaderror|importscripts|networkerror|script\s+error|physics\s+worker\s+error|episode\s+worker\s+error/i;

function extractErrorTexts(error: unknown, depth = 0): string[] {
  if (depth > 3 || error == null) return [];
  if (typeof error === 'string') return [error];
  if (typeof error !== 'object') return [String(error)];
  const texts: string[] = [];
  const rec = error as Record<string, unknown>;
  if (typeof rec.name === 'string') texts.push(rec.name);
  if (typeof rec.message === 'string') texts.push(rec.message);
  if (typeof rec.status === 'number') texts.push(String(rec.status));
  if (rec.details && typeof rec.details === 'object') {
    texts.push(...extractErrorTexts(rec.details, depth + 1));
  }
  if ('cause' in rec && rec.cause !== undefined) {
    texts.push(...extractErrorTexts(rec.cause, depth + 1));
  }
  return texts;
}

/**
 * Returns `true` when an error thrown during lazy Worker / WASM startup matches a
 * cross-version deployment 404 or stale hashed chunk fetch failure (HOST-03).
 */
export function isCrossVersionWorkerLoadError(error: unknown): boolean {
  if (error instanceof ProtocolException) {
    if (NON_LOAD_PROTOCOL_CODES.has(error.code)) return false;
    if (error.details && (error.details as { staleVersionRecovery?: unknown }).staleVersionRecovery === true) {
      return true;
    }
    if (error.code === 'E_WASM_INIT') return true;
  }
  if (typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404) {
    return true;
  }
  const combined = extractErrorTexts(error).join(' ');
  return CROSS_VERSION_LOAD_PATTERN.test(combined);
}

/**
 * Converts a cross-version Worker / WASM 404 load failure into an actionable
 * recovery `ProtocolException` guiding the user to export/save before reloading.
 */
export function toCrossVersionWorkerLoadError(error: unknown): ProtocolException {
  if (
    error instanceof ProtocolException
    && error.message.includes(STALE_APP_VERSION_PROMPT)
  ) {
    return error;
  }
  const originalMessage = error instanceof Error ? error.message : String(error);
  return new ProtocolException('E_WASM_INIT', STALE_APP_VERSION_PROMPT, {
    fatal: false,
    details: {
      staleVersionRecovery: true,
      originalMessage,
    },
    cause: error,
  });
}

export interface DefaultSweepPoolFactoryOptions {
  /** Optional custom factory for sweep pool Worker clients (used by unit tests). */
  readonly sweepClientFactory?: () => SweepPoolClient;
  /** Optional custom WASM bindings loader for WasmSweepWorkerAdapter (used by unit tests). */
  readonly loadBindings?: () => Promise<WasmBindings>;
  /** Optional callback notified whenever cross-version 404/chunk load failure is detected. */
  readonly onStaleVersionDetected?: (prompt: string, cause: unknown) => void;
}

/**
 * Composition-root factory that binds the runtime `SweepWorkerPool` +
 * `WasmSweepWorkerAdapter` implementation to the domain `SweepPoolFactory` port,
 * with HOST-03 cross-version 404 / lazy Worker load recovery prompts.
 */
export function createDefaultSweepPoolFactory(
  options: DefaultSweepPoolFactoryOptions = {},
): SweepPoolFactory {
  const handleLoadError = (error: unknown): never => {
    if (isCrossVersionWorkerLoadError(error)) {
      options.onStaleVersionDetected?.(STALE_APP_VERSION_PROMPT, error);
      throw toCrossVersionWorkerLoadError(error);
    }
    throw error;
  };

  const createClient = (): SweepPoolClient => {
    try {
      return options.sweepClientFactory
        ? options.sweepClientFactory()
        : createPhysicsWorkerClient({ requestTimeoutMs: 60_000, disposeTimeoutMs: 5_000 });
    } catch (error) {
      return handleLoadError(error);
    }
  };

  return ({ concurrency, view }): SweepPoolRunner => {
    const clients = Array.from({ length: concurrency }, () => createClient());
    const adapter = new WasmSweepWorkerAdapter(
      options.loadBindings ? { loadBindings: options.loadBindings } : {},
    );
    const pool = new SweepWorkerPool(clients, adapter, {
      concurrency,
      sessionIdPrefix: 'carpet-sweep',
      replaceWorkerClient: () => createClient(),
      view,
    });
    return {
      get activeRunId() {
        return pool.activeRunId;
      },
      get isDisposed() {
        return pool.isDisposed;
      },
      get hasBrokenWorker() {
        return pool.hasBrokenWorker;
      },
      async startSweep(request, sink) {
        try {
          return await pool.startSweep(request, sink);
        } catch (error) {
          return handleLoadError(error);
        }
      },
      cancelSweep: (runId) => pool.cancelSweep(runId),
      releaseResult: (runId) => pool.releaseResult(runId),
      dispose: () => pool.dispose(),
    };
  };
}
