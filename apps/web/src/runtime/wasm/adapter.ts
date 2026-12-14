import {
  PROTOCOL_ERROR_CODES,
  PROTOCOL_VERSION,
  ProtocolException,
  type ProtocolErrorCode,
} from '@fs01/protocol';
import * as generatedBindings from '../../../../../crates/fs01-wasm/pkg/fs01_wasm_bg.js';

const GENERATED_WASM_URL = new URL(
  '../../../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
);
const GENERATED_IMPORT_MODULE = './fs01_wasm_bg.js';

export interface WasmBindings {
  readonly memory: WebAssembly.Memory;
  init(): number;
  evaluate_feasibility_and_slices(requestJson: string): string;
  evaluate_plant_feasibility?(requestJson: string): string;
  evaluate_excitation_preview(requestJson: string): string;
  compute_input_hash(inputJson: string, stepHz?: number | null, seed?: number | null): string;
  create_episode_job(requestJson: string): number;
  step_episode_job(
    jobId: number,
    chunkSamples: number,
    outFrames?: Float64Array | null,
    outTelemetry?: Float64Array | null,
  ): string;
  finish_episode_job(jobId: number): Uint8Array;
  cancel_episode_job(jobId: number): boolean;
  export_episode_replay(requestJson: string): Uint8Array;
  decode_replay_to_episode_bundle(
    bytes: Uint8Array | number[],
    episodeEpoch: number,
    fileName?: string | null,
  ): Uint8Array;
  run_self_tests(inputJson: string, stepHz?: number | null, seed?: number | null): string;
}

interface GeneratedBindings extends WasmBindings {
  __wbg_set_wasm(exports: WebAssembly.Exports): void;
}

const generated = generatedBindings as unknown as GeneratedBindings;
let singletonBindingsPromise: Promise<WasmBindings> | null = null;
let cachedProductionBindings: WasmBindings | null = null;
const productionBindingsReadyListeners = new Set<(bindings: WasmBindings) => void>();
let precompiledWasmModule: WebAssembly.Module | null = null;
let compiledModulePromise: Promise<WebAssembly.Module> | null = null;

export function getCachedProductionBindings(): WasmBindings | null {
  return cachedProductionBindings;
}

export function onProductionBindingsReady(
  listener: (bindings: WasmBindings) => void,
): () => void {
  if (cachedProductionBindings) {
    listener(cachedProductionBindings);
    return () => {};
  }
  productionBindingsReadyListeners.add(listener);
  return () => {
    productionBindingsReadyListeners.delete(listener);
  };
}

export function setPrecompiledWasmModule(module: WebAssembly.Module): void {
  precompiledWasmModule = module;
}

function createWasmImports(): WebAssembly.Imports {
  return {
    [GENERATED_IMPORT_MODULE]: generated,
  } as unknown as WebAssembly.Imports;
}

function finishInstantiate(instance: WebAssembly.Instance): WasmBindings {
  const exports = instance.exports as WebAssembly.Exports & { __wbindgen_start(): void };
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory)) {
    throw new Error('fs01-wasm does not export its WebAssembly.Memory');
  }
  generated.__wbg_set_wasm(exports);
  exports.__wbindgen_start();
  const bindings: WasmBindings = {
    memory,
    init: generated.init,
    evaluate_feasibility_and_slices: generated.evaluate_feasibility_and_slices,
    ...(typeof generated.evaluate_plant_feasibility === 'function'
      ? { evaluate_plant_feasibility: generated.evaluate_plant_feasibility }
      : {}),
    evaluate_excitation_preview: generated.evaluate_excitation_preview,
    compute_input_hash: generated.compute_input_hash,
    create_episode_job: generated.create_episode_job,
    step_episode_job: generated.step_episode_job,
    finish_episode_job: generated.finish_episode_job,
    cancel_episode_job: generated.cancel_episode_job,
    export_episode_replay: generated.export_episode_replay,
    decode_replay_to_episode_bundle: generated.decode_replay_to_episode_bundle,
    run_self_tests: generated.run_self_tests,
  };
  const protocolVersion = bindings.init();
  if (protocolVersion !== PROTOCOL_VERSION) {
    throw new ProtocolException(
      'E_PROTOCOL_VERSION',
      `WASM protocol ${protocolVersion} does not match expected protocol ${PROTOCOL_VERSION}`,
    );
  }
  cachedProductionBindings = bindings;
  if (productionBindingsReadyListeners.size > 0) {
    const snapshot = [...productionBindingsReadyListeners];
    productionBindingsReadyListeners.clear();
    for (const listener of snapshot) {
      try {
        listener(bindings);
      } catch {
      }
    }
  }
  return bindings;
}

function ensureSingletonBindings(
  instantiate: () => Promise<WebAssembly.Instance>,
  operation: string,
): Promise<WasmBindings> {
  if (singletonBindingsPromise) {
    return singletonBindingsPromise;
  }
  const pending: Promise<WasmBindings> = Promise.resolve()
    .then(() => instantiate())
    .then((instance) => finishInstantiate(instance))
    .catch((error) => {
      if (singletonBindingsPromise === pending) {
        singletonBindingsPromise = null;
      }
      throw toProtocolException(error, 'E_WASM_INIT', operation);
    });
  singletonBindingsPromise = pending;
  return pending;
}

export function instantiateWasmModule(module: WebAssembly.Module): Promise<WasmBindings> {
  return ensureSingletonBindings(
    () => WebAssembly.instantiate(module, createWasmImports()),
    'instantiate',
  );
}

export function instantiateWasmBindings(bytes: BufferSource): Promise<WasmBindings> {
  return ensureSingletonBindings(async () => {
    const { instance } = await WebAssembly.instantiate(bytes, createWasmImports());
    return instance;
  }, 'instantiate');
}

async function loadCompiledProductionModule(): Promise<WebAssembly.Module> {
  const response = await fetch(GENERATED_WASM_URL);
  if (!response.ok) {
    throw new Error(`WASM fetch failed with HTTP ${response.status}`);
  }
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(response.clone());
    } catch {
    }
  }
  return await WebAssembly.compile(await response.arrayBuffer());
}

export function compileProductionWasmModule(): Promise<WebAssembly.Module> {
  if (!compiledModulePromise) {
    compiledModulePromise = loadCompiledProductionModule().catch((error) => {
      compiledModulePromise = null;
      throw toProtocolException(error, 'E_WASM_INIT', 'compile');
    });
  }
  return compiledModulePromise;
}

export function getProductionBindings(): Promise<WasmBindings> {
  return ensureSingletonBindings(async () => {
    const module = precompiledWasmModule ?? await compileProductionWasmModule();
    return await WebAssembly.instantiate(module, createWasmImports());
  }, 'load');
}

export function parseWasmJson<T>(json: string): T {
  try {
    return JSON.parse(json, (_key, value: unknown) => {
      if (
        typeof value !== 'object'
        || value === null
        || Array.isArray(value)
        || !Object.prototype.hasOwnProperty.call(value, '$f64')
      ) {
        return value;
      }
      const tagged = value as Record<string, unknown>;
      if (Object.keys(tagged).length !== 1 || typeof tagged.$f64 !== 'string') {
        throw new ProtocolException('E_BAD_MESSAGE', 'Invalid WASM $f64 value');
      }
      switch (tagged.$f64) {
        case '-0': return -0;
        case 'NaN': return Number.NaN;
        case '+Infinity': return Number.POSITIVE_INFINITY;
        case '-Infinity': return Number.NEGATIVE_INFINITY;
        default: throw new ProtocolException('E_BAD_MESSAGE', `Unknown WASM $f64 tag: ${tagged.$f64}`);
      }
    }) as T;
  } catch (error) {
    if (error instanceof ProtocolException) throw error;
    throw new ProtocolException('E_INTERNAL', 'WASM returned invalid JSON', { cause: error });
  }
}

export function formatWasmErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; message?: unknown; error?: unknown };
    if (typeof candidate.message === 'string' && candidate.message.length > 0) {
      return candidate.message;
    }
    if (typeof candidate.error === 'string' && candidate.error.length > 0) {
      return candidate.error;
    }
    if (typeof candidate.code === 'string' && candidate.code.length > 0) {
      return candidate.code;
    }
  }
  return String(error);
}

export function toWasmProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode,
  operation = 'wasm',
  sessionId?: string | null,
  requestId?: string | null,
): ProtocolException {
  return toProtocolException(error, fallbackCode, operation, sessionId, requestId);
}

function toProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode,
  operation: string,
  sessionId?: string | null,
  requestId?: string | null,
): ProtocolException {
  if (error instanceof ProtocolException) {
    if (
      (error.sessionId ?? sessionId) === error.sessionId
      && (error.requestId ?? requestId) === error.requestId
    ) {
      return error;
    }
    return new ProtocolException(error.code, error.message, {
      sessionId: error.sessionId ?? sessionId ?? null,
      requestId: error.requestId ?? requestId ?? null,
      fatal: error.fatal,
      details: error.details,
      cause: error,
    });
  }
  const candidate = typeof error === 'object' && error !== null
    ? (error as { code?: unknown; errorCode?: unknown; message?: unknown; fatal?: unknown; details?: unknown })
    : null;
  const wasmCode = typeof candidate?.code === 'string'
    ? candidate.code
    : (typeof candidate?.errorCode === 'string' ? candidate.errorCode : null);
  const supported = Boolean(
    wasmCode && (PROTOCOL_ERROR_CODES as readonly string[]).includes(wasmCode),
  );
  const code = supported ? (wasmCode as ProtocolErrorCode) : fallbackCode;
  const message = formatWasmErrorMessage(error);
  const suppliedDetails = typeof candidate?.details === 'object'
    && candidate.details !== null
    && !Array.isArray(candidate.details)
    ? (candidate.details as Record<string, unknown>)
    : {};
  return new ProtocolException(code, message, {
    sessionId: sessionId ?? null,
    requestId: requestId ?? null,
    ...(typeof candidate?.fatal === 'boolean' && supported ? { fatal: candidate.fatal } : {}),
    details: { ...suppliedDetails, operation, ...(wasmCode ? { wasmCode } : {}) },
    cause: error,
  });
}
