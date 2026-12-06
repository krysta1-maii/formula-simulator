import {
  ProtocolException,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  type ConditionV3,
  type ExcitationProgramV1,
  type InputPatch,
  type InputV3,
  type ManeuverSummaryV1,
  type RigConfigV3,
  type StepHz,
  type TelemetrySampleStride,
} from '@fs01/protocol';
import {
  compileProductionWasmModule,
  instantiateWasmModule,
  type WasmBindings,
} from './wasm/adapter';

let cachedPresetWasmBindings: Promise<WasmBindings> | null = null;

async function getPresetWasmBindings(): Promise<WasmBindings> {
  if (!cachedPresetWasmBindings) {
    cachedPresetWasmBindings = compileProductionWasmModule().then((mod) => instantiateWasmModule(mod));
  }
  return cachedPresetWasmBindings;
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
  preferBackend?: 'auto' | 'tauri' | 'wasm';
  bindings?: WasmBindings;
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

  if (stride !== TELEMETRY_SAMPLE_V6_WORD_COUNT) {
    throw new ProtocolException('E_BAD_MESSAGE', `Expected 84-f64 telemetry stride, got ${stride}`);
  }
  if (sampleHz !== 100 || (stepHz !== 500 && stepHz !== 1000 && stepHz !== 2000)) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid sampleHz/stepHz (${sampleHz}/${stepHz})`);
  }

  const headerAndMeta = PRESET_COMPARE_HEADER_BYTES + metaLen;
  const dataOffset = (headerAndMeta + 7) & ~7;
  const expectedBytes = dataOffset + totalWords * 8;
  if (buffer.byteLength !== expectedBytes) {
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
    const wordLen = meta.sampleCount * stride;
    if (meta.wordOffset < 0 || meta.wordOffset + wordLen > totalWords) {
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

/** Runs batch preset comparison via WASM `run_preset_comparison`, returning a Transferable-backed result. */
export async function runPresetComparisonWasm(
  request: PresetCompareRequest,
  bindings?: WasmBindings,
): Promise<PresetCompareResult> {
  const wasm = bindings ?? await getPresetWasmBindings();
  const raw = wasm.run_preset_comparison(JSON.stringify(request));
  const copy = raw.slice();
  return decodePresetComparisonBinary(copy.buffer);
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
  const raw = await internals.invoke('fs01_run_preset_comparison', {
    requestJson: JSON.stringify(request),
  });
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
 * Uses Tauri native `rayon` (`InvokeResponseBody::Raw`) on desktop and WASM binary transfer on web.
 */
export async function runPresetComparison(
  request: PresetCompareRequest,
  options: PresetCompareOptions = {},
): Promise<PresetCompareResult> {
  const prefer = options.preferBackend ?? 'auto';
  if (prefer === 'tauri' || (prefer === 'auto' && !options.bindings && isTauriDesktopRuntime())) {
    return runPresetComparisonDesktop(request);
  }
  return runPresetComparisonWasm(request, options.bindings);
}
