import {
  EPISODE_TERMINATION_KINDS,
  PROTOCOL_ERROR_CODES,
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asProtocolException,
  type BoundaryConditionV1,
  type EpisodeTerminationKind,
  type ExcitationFunctionsV1,
  type ManeuverSummaryV1,
  type PhysicsInputV1,
  type ProtocolErrorCode,
  type StepHz,
  type TelemetrySampleStride,
} from '@fs01/protocol';
import {
  getRuntimeDesktopHostBridge,
  isRuntimeDesktopHost,
} from './desktop-host-bridge';
import {
  formatWasmErrorMessage,
  getProductionBindings,
  type WasmBindings,
} from './wasm/adapter';

let presetCompareDesktopSeq = 0;

function toCompareProtocolException(
  error: unknown,
  fallbackCode: ProtocolErrorCode = 'E_INTERNAL',
): ProtocolException {
  if (error instanceof ProtocolException) return error;
  if (typeof error === 'object' && error !== null) {
    const candidate = error as { code?: unknown; errorCode?: unknown; message?: unknown; fatal?: unknown };
    const rawCode = typeof candidate.code === 'string'
      ? candidate.code
      : (typeof candidate.errorCode === 'string' ? candidate.errorCode : null);
    const msg = formatWasmErrorMessage(error);
    if (rawCode && (PROTOCOL_ERROR_CODES as readonly string[]).includes(rawCode)) {
      return new ProtocolException(rawCode as ProtocolErrorCode, msg, {
        ...(typeof candidate.fatal === 'boolean' ? { fatal: candidate.fatal } : {}),
        cause: error,
      });
    }
    if (typeof candidate.message === 'string' && candidate.message.length > 0) {
      return new ProtocolException(fallbackCode, msg, {
        ...(typeof candidate.fatal === 'boolean' ? { fatal: candidate.fatal } : {}),
        cause: error,
      });
    }
  }
  return asProtocolException(error, fallbackCode);
}

async function getPresetWasmBindings(): Promise<WasmBindings> {
  return getProductionBindings();
}

export const PRESET_COMPARE_MAGIC = 0x31305346 as const;
export const PRESET_COMPARE_VERSION = 2 as const;
export const PRESET_COMPARE_HEADER_BYTES = 32 as const;

export interface PresetCompareEntry {
  id: string;
  label: string;
  input: Partial<PhysicsInputV1> | PhysicsInputV1;
}

export interface PresetCompareRequest {
  presets: PresetCompareEntry[];
  boundary?: BoundaryConditionV1 | null;
  excitation?: ExcitationFunctionsV1 | null;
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
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  truncatedByStop: boolean;
  totalDistanceM: number;
  summary: ManeuverSummaryV1 | null;
}

export interface PresetCompareItemResult {
  id: string;
  label: string;
  sampleCount: number;
  durationS: number;
  terminationKind: EpisodeTerminationKind;
  settlingTimeS: number | null;
  truncatedByStop: boolean;
  totalDistanceM: number;
  summary: ManeuverSummaryV1 | null;
  words: Float64Array;
}

export interface PresetCompareResult {
  version: number;
  stride: TelemetrySampleStride;
  sampleHz: 100;
  stepHz: StepHz;
  buffer: ArrayBuffer;
  items: PresetCompareItemResult[];
}

export interface PresetCompareDesktopOptions {
  readonly timeoutMs?: number;
  readonly runId?: string;
  readonly signal?: AbortSignal;
}

export interface PresetCompareOptions {
  preferBackend?: 'auto' | 'tauri' | 'wasm';
  bindings?: WasmBindings;
  timeoutMs?: number;
  runId?: string;
  signal?: AbortSignal;
}

export function isTauriDesktopRuntime(): boolean {
  return isRuntimeDesktopHost();
}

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
    if (
      typeof meta.terminationKind !== 'string'
      || !(EPISODE_TERMINATION_KINDS as readonly string[]).includes(meta.terminationKind)
    ) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Preset "${meta.id}" has invalid terminationKind`,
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
      terminationKind: meta.terminationKind,
      settlingTimeS: typeof meta.settlingTimeS === 'number' && Number.isFinite(meta.settlingTimeS)
        ? meta.settlingTimeS
        : null,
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

export async function cancelPresetComparisonDesktop(runId: string): Promise<boolean> {
  const trimmed = typeof runId === 'string' ? runId.trim() : '';
  if (!trimmed) {
    throw new ProtocolException('E_BAD_MESSAGE', 'runId must be a non-empty string');
  }
  const bridge = getRuntimeDesktopHostBridge();
  if (!bridge || !bridge.isDesktopHost()) {
    throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC is unavailable');
  }
  const sessionToken = bridge.getSessionToken?.();
  try {
    const cancelled = await bridge.invoke<boolean>('fs01_cancel_preset_comparison', {
      runId: trimmed,
      ...(sessionToken ? { sessionToken } : {}),
    });
    return Boolean(cancelled);
  } catch (error) {
    throw toCompareProtocolException(error, 'E_IO');
  }
}

export async function runPresetComparisonDesktop(
  request: PresetCompareRequest,
  timeoutMsOrOptions?: number | PresetCompareDesktopOptions,
): Promise<PresetCompareResult> {
  const bridge = getRuntimeDesktopHostBridge();
  if (!bridge || !bridge.isDesktopHost()) {
    throw new ProtocolException('E_UNSUPPORTED', 'Tauri desktop IPC is unavailable');
  }
  const desktopOpts: PresetCompareDesktopOptions = typeof timeoutMsOrOptions === 'number'
    ? { timeoutMs: timeoutMsOrOptions }
    : (timeoutMsOrOptions ?? {});
  const timeoutMs = desktopOpts.timeoutMs;
  const signal = desktopOpts.signal;
  if (signal?.aborted) {
    throw new ProtocolException('E_CANCELLED', 'Preset comparison cancelled');
  }
  const trimmedRunId = typeof desktopOpts.runId === 'string' ? desktopOpts.runId.trim() : '';
  const runId = trimmedRunId.length > 0 ? trimmedRunId : `fs01-cmp-desktop-${++presetCompareDesktopSeq}`;
  const sessionToken = bridge.getSessionToken?.();

  let cancelSent = false;
  const triggerHostCancel = (): void => {
    if (cancelSent) return;
    cancelSent = true;
    void cancelPresetComparisonDesktop(runId).catch(() => undefined);
  };
  if (signal) {
    signal.addEventListener('abort', triggerHostCancel, { once: true });
  }

  let raw: unknown;
  try {
    raw = await bridge.invoke(
      'fs01_run_preset_comparison',
      {
        requestJson: JSON.stringify(request),
        runId,
        ...(sessionToken ? { sessionToken } : {}),
      },
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    );
  } catch (error) {
    const mapped = toCompareProtocolException(error, 'E_IO');
    if (signal?.aborted) {
      triggerHostCancel();
      throw new ProtocolException('E_CANCELLED', 'Preset comparison cancelled', { cause: error });
    }
    if (mapped.details?.timedOut === true) {
      triggerHostCancel();
    }
    throw mapped;
  } finally {
    if (signal) {
      signal.removeEventListener('abort', triggerHostCancel);
    }
  }
  if (signal?.aborted) {
    throw new ProtocolException('E_CANCELLED', 'Preset comparison cancelled');
  }
  if (raw instanceof ArrayBuffer || raw instanceof Uint8Array) {
    return decodePresetComparisonBinary(raw);
  }
  if (Array.isArray(raw)) {
    return decodePresetComparisonBinary(new Uint8Array(raw as number[]));
  }
  throw new ProtocolException('E_BAD_MESSAGE', 'Unexpected Tauri preset comparison response type');
}

export async function runPresetComparison(
  request: PresetCompareRequest,
  options: PresetCompareOptions = {},
): Promise<PresetCompareResult> {
  const prefer = options.preferBackend ?? 'auto';
  if (
    prefer === 'tauri'
    || (prefer === 'auto' && !options.bindings && isTauriDesktopRuntime())
  ) {
    return runPresetComparisonDesktop(request, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.runId !== undefined ? { runId: options.runId } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  }
  return runPresetComparisonWasm(request, options.bindings);
}
