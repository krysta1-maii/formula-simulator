import {
  PROTOCOL_ERROR_CODES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asProtocolException,
  type ConditionV3,
  type ExcitationProgramV1,
  type InputPatch,
  type InputV3,
  type ManeuverSummaryV1,
  type ProtocolErrorCode,
  type RigConfigV3,
  type StepHz,
  type TelemetrySampleStride,
} from '@fs01/protocol';
import {
  compileProductionWasmModule,
  getProductionBindings,
  type WasmBindings,
} from './wasm/adapter';

const DEFAULT_WORKER_COMPARE_TIMEOUT_MS = 30_000;
let presetCompareRequestSeq = 0;

function toCompareProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode = 'E_INTERNAL',
): ProtocolException {
  if (error instanceof ProtocolException) return error;
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; errorCode?: unknown; message?: unknown };
    const rawCode = typeof candidate.code === 'string'
      ? candidate.code
      : (typeof candidate.errorCode === 'string' ? candidate.errorCode : null);
    if (rawCode && (PROTOCOL_ERROR_CODES as readonly string[]).includes(rawCode)) {
      const msg = typeof candidate.message === 'string'
        ? candidate.message
        : (error instanceof Error ? error.message : String(error));
      return new ProtocolException(rawCode as ProtocolErrorCode, msg, { cause: error });
    }
  }
  return asProtocolException(error, fallbackCode);
}

async function getPresetWasmBindings(): Promise<WasmBindings> {
  return getProductionBindings();
}

/** Minimal Worker-compatible endpoint for `__fs01PresetCompareId` Transferable RPC. */
export interface PresetCompareWorkerLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener?(
    type: 'message' | 'error' | 'messageerror',
    listener: (event: MessageEvent<unknown> | ErrorEvent) => void,
  ): void;
  removeEventListener?(
    type: 'message' | 'error' | 'messageerror',
    listener: (event: MessageEvent<unknown> | ErrorEvent) => void,
  ): void;
  onmessage?: ((event: MessageEvent<unknown>) => void) | null;
  onerror?: ((event: ErrorEvent) => void) | null;
  onmessageerror?: ((event: MessageEvent<unknown>) => void) | null;
  terminate?(): void;
}

export interface PresetCompareWorkerClientOptions {
  readonly worker?: PresetCompareWorkerLike;
  readonly workerFactory?: () => PresetCompareWorkerLike;
  readonly timeoutMs?: number;
}

export interface PresetCompareWorkerClient {
  run(request: PresetCompareRequest, timeoutMs?: number): Promise<PresetCompareResult>;
  dispose(): void;
}

/** Little-endian ASCII `"FS01"` header magic for pure binary preset comparison payloads. */
export const PRESET_COMPARE_MAGIC = 0x31305346 as const;
export const PRESET_COMPARE_VERSION = 1 as const;
export const PRESET_COMPARE_HEADER_BYTES = 32 as const;

export interface PresetCompareEntry {
  id: string;
  label: string;
  config: Partial<RigConfigV3> | RigConfigV3;
}

export interface PresetCompareRequest {
  presets: PresetCompareEntry[];
  condition?: Partial<ConditionV3> | null;
  input?: InputPatch | InputV3;
  program?: ExcitationProgramV1 | null;
  durationS?: number | null;
  stepHz?: StepHz;
  seed?: number;
}

interface PresetCompareWireItemMeta {
  id: string;
  label: string;
  sampleCount: number;
  wordOffset: number;
  durationS: number;
  truncatedByStop: boolean;
  totalDistanceM: number;
  summary: ManeuverSummaryV1 | null;
}

export interface PresetCompareItemResult {
  id: string;
  label: string;
  sampleCount: number;
  durationS: number;
  truncatedByStop: boolean;
  totalDistanceM: number;
  summary: ManeuverSummaryV1 | null;
  /** Zero-copy view into the 8-byte-aligned binary buffer (`sampleCount * stride` f64 words). */
  words: Float64Array;
}

export interface PresetCompareResult {
  version: number;
  stride: TelemetrySampleStride;
  sampleHz: 100;
  stepHz: StepHz;
  /** Backing Transferable ArrayBuffer holding header, compact metadata, and aligned f64 arrays. */
  buffer: ArrayBuffer;
  items: PresetCompareItemResult[];
}

export interface PresetCompareOptions {
  preferBackend?: 'auto' | 'tauri' | 'worker' | 'wasm';
  bindings?: WasmBindings;
  /** Optional explicit Worker endpoint for Transferable `__fs01PresetCompareId` RPC. */
  worker?: PresetCompareWorkerLike;
  /** Optional Worker factory (defaults to spawning `workers/physics.worker.ts` in browser mode). */
  workerFactory?: () => PresetCompareWorkerLike;
  /** Worker RPC timeout in ms (defaults to 30_000). */
  timeoutMs?: number;
}

export function isTauriDesktopRuntime(): boolean {
  return typeof globalThis !== 'undefined'
    && typeof (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ === 'object'
    && (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ !== null;
}

/**
 * Decodes the pure binary `FS01` preset comparison response emitted by both the WASM
 * `run_preset_comparison` export and the Tauri `fs01_run_preset_comparison` command
 * (`InvokeResponseBody::Raw`). Zero float arrays cross JSON; each preset's `words` is a
 * zero-copy `Float64Array` view directly over the 8-byte-aligned `ArrayBuffer`.
 */
export function decodePresetComparisonBinary(input: ArrayBuffer | Uint8Array): PresetCompareResult {
  const bytes = input instanceof Uint8Array
    ? (input.byteOffset === 0 && input.byteLength === input.buffer.byteLength && input.buffer instanceof ArrayBuffer
      ? input
      : input.slice())
    : new Uint8Array(input);
  const buffer = bytes.buffer as ArrayBuffer;

  if (bytes.byteLength < PRESET_COMPARE_HEADER_BYTES) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Preset comparison binary payload is truncated');
  }
  const view = new DataView(buffer, 0, PRESET_COMPARE_HEADER_BYTES);
  const magic = view.getUint32(0, true);
  if (magic !== PRESET_COMPARE_MAGIC) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid preset comparison magic: 0x${magic.toString(16)}`);
  }
  const version = view.getUint32(4, true);
  if (version !== PRESET_COMPARE_VERSION) {
    throw new ProtocolException('E_PROTOCOL_VERSION', `Unsupported preset comparison binary version: ${version}`);
  }
  const presetCount = view.getUint32(8, true);
  const stride = view.getUint32(12, true);
  const sampleHz = view.getUint32(16, true);
  const stepHz = view.getUint32(20, true);
  const metaLen = view.getUint32(24, true);
  const totalWords = view.getUint32(28, true);

  if (presetCount < 1 || presetCount > 4) {
    throw new ProtocolException('E_BAD_MESSAGE', `Preset comparison count must be in 1..4, got ${presetCount}`);
  }
  if (stride !== TELEMETRY_SAMPLE_V6_WORD_COUNT) {
    throw new ProtocolException('E_BAD_MESSAGE', `Expected 84-f64 telemetry stride, got ${stride}`);
  }
  if (sampleHz !== 100 || (stepHz !== 500 && stepHz !== 1000 && stepHz !== 2000)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid sampleHz/stepHz (${sampleHz}/${stepHz})`);
  }

  const headerAndMeta = PRESET_COMPARE_HEADER_BYTES + metaLen;
  if (headerAndMeta > bytes.byteLength) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Preset comparison metadata exceeds payload bounds (${headerAndMeta} > ${bytes.byteLength})`,
    );
  }
  const dataOffset = Math.ceil(headerAndMeta / 8) * 8;
  const expectedBytes = dataOffset + totalWords * 8;
  if (!Number.isSafeInteger(expectedBytes) || buffer.byteLength !== expectedBytes) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Preset comparison byteLength mismatch: expected ${expectedBytes}, got ${buffer.byteLength}`,
    );
  }

  const metaJson = new TextDecoder().decode(bytes.subarray(PRESET_COMPARE_HEADER_BYTES, headerAndMeta));
  let metas: PresetCompareWireItemMeta[];
  try {
    metas = JSON.parse(metaJson) as PresetCompareWireItemMeta[];
  } catch (error) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Preset comparison metadata JSON is invalid', { cause: error });
  }
  if (!Array.isArray(metas) || metas.length !== presetCount) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Preset comparison metadata count mismatch');
  }

  const items: PresetCompareItemResult[] = metas.map((meta) => {
    if (
      !meta
      || typeof meta !== 'object'
      || !Number.isSafeInteger(meta.sampleCount)
      || meta.sampleCount < 0
      || !Number.isSafeInteger(meta.wordOffset)
      || meta.wordOffset < 0
    ) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Preset "${typeof meta?.id === 'string' ? meta.id : 'unknown'}" has invalid sampleCount or wordOffset`,
      );
    }
    const wordLen = meta.sampleCount * stride;
    if (!Number.isSafeInteger(wordLen) || meta.wordOffset + wordLen > totalWords) {
      throw new ProtocolException('E_BAD_MESSAGE', `Preset "${meta.id}" word range exceeds payload`);
    }
    const byteOffset = dataOffset + meta.wordOffset * 8;
    const words = new Float64Array(buffer, byteOffset, wordLen);
    return {
      id: meta.id,
      label: meta.label,
      sampleCount: meta.sampleCount,
      durationS: meta.durationS,
      truncatedByStop: meta.truncatedByStop,
      totalDistanceM: meta.totalDistanceM,
      summary: meta.summary,
      words,
    };
  });

  return {
    version,
    stride: TELEMETRY_SAMPLE_V6_WORD_COUNT,
    sampleHz: 100,
    stepHz,
    buffer,
    items,
  };
}

interface PendingCompareEntry {
  readonly resolve: (result: PresetCompareResult) => void;
  readonly reject: (error: ProtocolException) => void;
  readonly timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Creates a reusable client over the `physics.worker.ts` `__fs01PresetCompareId`
 * Transferable `ArrayBuffer` channel so browser batch comparisons stay completely
 * off the UI main thread (0 ms main-thread physics).
 */
export function createPresetCompareWorkerClient(
  options: PresetCompareWorkerClientOptions = {},
): PresetCompareWorkerClient {
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_WORKER_COMPARE_TIMEOUT_MS;
  const externalWorker = options.worker ?? null;
  let worker: PresetCompareWorkerLike | null = null;
  let ownsWorker = false;
  let disposed = false;
  let moduleSettled = false;
  let queuedMessages: unknown[] | null = null;
  const pending = new Map<string, PendingCompareEntry>();

  let prevOnMessage: ((event: MessageEvent<unknown>) => void) | null = null;
  let prevOnError: ((event: ErrorEvent) => void) | null = null;
  let prevOnMessageError: ((event: MessageEvent<unknown>) => void) | null = null;
  let attachedViaEvents = false;

  const failAllPending = (error: ProtocolException): void => {
    const entries = [...pending.values()];
    pending.clear();
    for (const entry of entries) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(error);
    }
  };

  const handleMessage = (event: MessageEvent<unknown> | ErrorEvent): void => {
    const data = (event as MessageEvent<unknown>).data as {
      __fs01PresetCompareId?: unknown;
      buffer?: unknown;
      error?: unknown;
      errorCode?: unknown;
    } | null;
    if (!data || typeof data !== 'object' || typeof data.__fs01PresetCompareId !== 'string') {
      if (!attachedViaEvents && prevOnMessage) {
        prevOnMessage(event as MessageEvent<unknown>);
      }
      return;
    }
    const entry = pending.get(data.__fs01PresetCompareId);
    if (!entry) return;
    pending.delete(data.__fs01PresetCompareId);
    if (entry.timer !== null) clearTimeout(entry.timer);

    if (typeof data.error === 'string') {
      const rawCode = typeof data.errorCode === 'string'
        && (PROTOCOL_ERROR_CODES as readonly string[]).includes(data.errorCode)
        ? (data.errorCode as ProtocolErrorCode)
        : 'E_INTERNAL';
      entry.reject(new ProtocolException(rawCode, data.error));
      return;
    }
    if (data.buffer instanceof ArrayBuffer || data.buffer instanceof Uint8Array) {
      try {
        entry.resolve(decodePresetComparisonBinary(data.buffer));
      } catch (error) {
        entry.reject(toCompareProtocolException(error, 'E_BAD_MESSAGE'));
      }
      return;
    }
    entry.reject(new ProtocolException('E_BAD_MESSAGE', 'Worker preset comparison response missing binary buffer'));
  };

  const handleError = (event: MessageEvent<unknown> | ErrorEvent): void => {
    const errEvent = event as ErrorEvent;
    const message = errEvent?.message || 'Physics worker crashed during preset comparison';
    const err = new ProtocolException('E_INTERNAL', message, { cause: errEvent?.error ?? errEvent });
    if (ownsWorker) {
      teardownWorker(true);
    }
    failAllPending(err);
    if (!attachedViaEvents && prevOnError) {
      prevOnError(errEvent);
    }
  };

  const handleMessageError = (event: MessageEvent<unknown> | ErrorEvent): void => {
    const err = new ProtocolException('E_BAD_MESSAGE', 'Physics worker preset comparison message deserialization failed');
    if (ownsWorker) {
      teardownWorker(true);
    }
    failAllPending(err);
    if (!attachedViaEvents && prevOnMessageError) {
      prevOnMessageError(event as MessageEvent<unknown>);
    }
  };

  const detachListeners = (target: PresetCompareWorkerLike): void => {
    if (attachedViaEvents && typeof target.removeEventListener === 'function') {
      target.removeEventListener('message', handleMessage);
      target.removeEventListener('error', handleError);
      target.removeEventListener('messageerror', handleMessageError);
    } else if (!attachedViaEvents) {
      if (target.onmessage === handleMessage) target.onmessage = prevOnMessage;
      if (target.onerror === handleError) target.onerror = prevOnError;
      if (target.onmessageerror === handleMessageError) target.onmessageerror = prevOnMessageError;
    }
    prevOnMessage = null;
    prevOnError = null;
    prevOnMessageError = null;
    attachedViaEvents = false;
  };

  const teardownWorker = (terminateOwned: boolean): void => {
    const current = worker;
    worker = null;
    queuedMessages = null;
    moduleSettled = false;
    if (!current) return;
    detachListeners(current);
    if (terminateOwned && ownsWorker) {
      try {
        current.terminate?.();
      } catch {
        // Ignore terminate failures during teardown.
      }
    }
    ownsWorker = false;
  };

  const ensureWorker = (): PresetCompareWorkerLike => {
    if (worker) return worker;
    let target: PresetCompareWorkerLike;
    let shouldPrecompile = false;
    if (externalWorker) {
      target = externalWorker;
      ownsWorker = false;
    } else if (options.workerFactory) {
      target = options.workerFactory();
      ownsWorker = true;
    } else {
      if (typeof Worker === 'undefined') {
        throw new ProtocolException('E_UNSUPPORTED', 'Web Worker is unavailable in this environment');
      }
      target = new Worker(new URL('./workers/physics.worker.ts', import.meta.url), { type: 'module' });
      ownsWorker = true;
      shouldPrecompile = true;
    }

    worker = target;
    if (typeof target.addEventListener === 'function' && typeof target.removeEventListener === 'function') {
      attachedViaEvents = true;
      target.addEventListener('message', handleMessage);
      target.addEventListener('error', handleError);
      target.addEventListener('messageerror', handleMessageError);
    } else {
      attachedViaEvents = false;
      prevOnMessage = target.onmessage ?? null;
      prevOnError = target.onerror ?? null;
      prevOnMessageError = target.onmessageerror ?? null;
      target.onmessage = handleMessage;
      target.onerror = handleError;
      target.onmessageerror = handleMessageError;
    }

    if (shouldPrecompile) {
      moduleSettled = false;
      queuedMessages = [];
      void compileProductionWasmModule().then(
        (module) => {
          moduleSettled = true;
          if (disposed || worker !== target) {
            queuedMessages = null;
            return;
          }
          target.postMessage({ __fs01WasmModule: module });
          const pendingMsgs = queuedMessages;
          queuedMessages = null;
          if (pendingMsgs) {
            for (const msg of pendingMsgs) {
              target.postMessage(msg);
            }
          }
        },
        () => {
          moduleSettled = true;
          const pendingMsgs = queuedMessages;
          queuedMessages = null;
          if (pendingMsgs && !disposed && worker === target) {
            for (const msg of pendingMsgs) {
              target.postMessage(msg);
            }
          }
        },
      );
    } else {
      moduleSettled = true;
      queuedMessages = null;
    }

    return target;
  };

  return {
    run(request: PresetCompareRequest, timeoutMs = defaultTimeoutMs): Promise<PresetCompareResult> {
      if (disposed) {
        return Promise.reject(new ProtocolException('E_DISPOSED', 'Preset compare worker client is disposed'));
      }
      let target: PresetCompareWorkerLike;
      let requestJson: string;
      try {
        target = ensureWorker();
        requestJson = JSON.stringify(request);
      } catch (error) {
        return Promise.reject(toCompareProtocolException(error, 'E_BAD_MESSAGE'));
      }

      const id = `fs01-cmp-${++presetCompareRequestSeq}`;
      return new Promise<PresetCompareResult>((resolve, reject) => {
        const timer = Number.isFinite(timeoutMs) && timeoutMs > 0
          ? setTimeout(() => {
              if (!pending.delete(id)) return;
              reject(new ProtocolException('E_INTERNAL', `Preset comparison worker request timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
        pending.set(id, { resolve, reject, timer });
        const payload = { __fs01PresetCompareId: id, requestJson };
        try {
          if (!moduleSettled && queuedMessages) {
            queuedMessages.push(payload);
          } else {
            target.postMessage(payload);
          }
        } catch (error) {
          if (pending.delete(id) && timer !== null) clearTimeout(timer);
          reject(toCompareProtocolException(error, 'E_INTERNAL'));
        }
      });
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      failAllPending(new ProtocolException('E_DISPOSED', 'Preset compare worker client was disposed'));
      teardownWorker(true);
    },
  };
}

let sharedWorkerClient: PresetCompareWorkerClient | null = null;

/** Disposes the module-level browser preset comparison worker (if instantiated). */
export function disposePresetCompareWorker(): void {
  if (sharedWorkerClient) {
    sharedWorkerClient.dispose();
    sharedWorkerClient = null;
  }
}

/**
 * Runs batch preset comparison off the UI main thread via the physics Worker's
 * `__fs01PresetCompareId` Transferable `ArrayBuffer` channel.
 */
export async function runPresetComparisonWorker(
  request: PresetCompareRequest,
  options: PresetCompareWorkerClientOptions = {},
): Promise<PresetCompareResult> {
  if (options.worker || options.workerFactory) {
    const client = createPresetCompareWorkerClient(options);
    try {
      return await client.run(request, options.timeoutMs);
    } finally {
      client.dispose();
    }
  }
  if (!sharedWorkerClient) {
    sharedWorkerClient = createPresetCompareWorkerClient(
      options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {},
    );
  }
  return sharedWorkerClient.run(request, options.timeoutMs);
}

/**
 * Runs batch preset comparison directly via WASM bindings (intended for Node/unit-test
 * environments when no Web Worker is available or explicit `bindings` are provided).
 */
export async function runPresetComparisonWasm(
  request: PresetCompareRequest,
  bindings?: WasmBindings,
): Promise<PresetCompareResult> {
  try {
    const wasm = bindings ?? await getPresetWasmBindings();
    const raw = wasm.run_preset_comparison(JSON.stringify(request));
    const copy = raw.slice();
    return decodePresetComparisonBinary(copy.buffer);
  } catch (error) {
    throw toCompareProtocolException(error, 'E_INTERNAL');
  }
}

/** Runs batch preset comparison on the Tauri native `rayon` host via `InvokeResponseBody::Raw`. */
export async function runPresetComparisonDesktop(
  request: PresetCompareRequest,
): Promise<PresetCompareResult> {
  const internals = (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ as
    | { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> }
    | undefined;
  if (!internals || typeof internals.invoke !== 'function') {
    throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC is unavailable');
  }
  let raw: unknown;
  try {
    raw = await internals.invoke('fs01_run_preset_comparison', {
      requestJson: JSON.stringify(request),
    });
  } catch (error) {
    throw toCompareProtocolException(error, 'E_IO');
  }
  if (raw instanceof ArrayBuffer || raw instanceof Uint8Array) {
    return decodePresetComparisonBinary(raw);
  }
  if (Array.isArray(raw)) {
    return decodePresetComparisonBinary(new Uint8Array(raw as number[]));
  }
  throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected Tauri preset comparison response type');
}

/**
 * Unified dual-host binary batch preset comparison entrypoint.
 * Uses Tauri native `rayon` (`InvokeResponseBody::Raw`) on desktop, the physics Worker
 * Transferable `ArrayBuffer` channel in browsers (0 ms main-thread physics), and direct
 * WASM bindings only as an explicit Node/unit-test fallback.
 */
export async function runPresetComparison(
  request: PresetCompareRequest,
  options: PresetCompareOptions = {},
): Promise<PresetCompareResult> {
  const prefer = options.preferBackend ?? 'auto';
  if (
    prefer === 'tauri'
    || (prefer === 'auto' && !options.bindings && !options.worker && !options.workerFactory && isTauriDesktopRuntime())
  ) {
    return runPresetComparisonDesktop(request);
  }
  if (
    prefer === 'worker'
    || (prefer === 'auto' && !options.bindings && (options.worker !== undefined || options.workerFactory !== undefined || typeof Worker !== 'undefined'))
  ) {
    return runPresetComparisonWorker(request, {
      ...(options.worker !== undefined ? { worker: options.worker } : {}),
      ...(options.workerFactory !== undefined ? { workerFactory: options.workerFactory } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  }
  return runPresetComparisonWasm(request, options.bindings);
}
