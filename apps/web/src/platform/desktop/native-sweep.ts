import {
  ProtocolException,
  isSettledSweepCellOutcome,
  validateSweepRequest,
  validateSweepResult,
  type NumericSetupPath,
  type ProtocolError,
  type SweepCellEvent,
  type SweepCellOutcomeCode,
  type SweepEventSink,
  type SweepMetric,
  type SweepRequest,
  type SweepResult,
  type SweepTrimCell,
} from '@fs01/protocol';
import {
  TauriBinaryChannel,
  getDesktopSessionToken,
  isTauriDesktop,
  mapDesktopError,
  tauriInvoke,
} from './tauri-ipc';
import { saveNativeSweepParquet, type FileSaveResponse } from './file-dialogs';

export const SWEEP_FRAME_CELL_BATCH = 0x01;
export const SWEEP_FRAME_FINAL_RESULT = 0x02;
export const SWEEP_FINAL_FRAME_VERSION = 3;

declare const __FS01_TAURI_PRODUCTION_BUILD__: boolean | undefined;

const HARNESS_ENABLED =
  import.meta.env.DEV
  || import.meta.env.VITE_FS01_HARNESS === '1'
  || import.meta.env.VITE_FS01_DESKTOP_SMOKE === '1';

declare global {
  interface Window {
    __FS01_DEV_SWEEP_ENDPOINT__?: string;
  }
}

function isTauriProductionBundleBuild(): boolean {
  return typeof __FS01_TAURI_PRODUCTION_BUILD__ === 'boolean' && __FS01_TAURI_PRODUCTION_BUILD__;
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === '127.0.0.1'
    || normalized === 'localhost'
    || normalized === '::1'
    || normalized === '[::1]'
  );
}

function isSafeDevEndpointPath(pathname: string): boolean {
  if (!pathname.startsWith('/') || pathname.startsWith('//') || pathname.length <= 1) {
    return false;
  }
  if (!/^\/[A-Za-z0-9._~/-]+$/.test(pathname) || pathname.includes('//')) {
    return false;
  }
  const segments = pathname.split('/');
  return !segments.some((seg) => seg === '.' || seg === '..');
}

export function validateDevSweepEndpoint(rawEndpoint: string): string {
  if (HARNESS_ENABLED) {
    if (isTauriProductionBundleBuild() || isTauriDesktop()) {
      throw new ProtocolException(
        'E_UNSUPPORTED',
        'Dev HTTP sweep bridge is forbidden inside Tauri desktop builds and runtimes',
      );
    }
    if (typeof window !== 'undefined' && window.location) {
      const loc = window.location;
      const proto = typeof loc.protocol === 'string' ? loc.protocol.toLowerCase() : '';
      const host = typeof loc.hostname === 'string' ? loc.hostname.toLowerCase() : '';
      if (
        (proto !== 'http:' && proto !== 'https:')
        || host === 'tauri.localhost'
        || host.endsWith('.tauri.localhost')
        || !isLoopbackHostname(host)
      ) {
        throw new ProtocolException(
          'E_BAD_CONFIG',
          'Dev HTTP sweep bridge requires an http/https loopback page origin',
        );
      }
    }

    const trimmed = rawEndpoint.trim();
    if (
      trimmed.length === 0
      || trimmed.startsWith('//')
      || trimmed.includes('\\')
      || trimmed.includes('?')
      || trimmed.includes('#')
    ) {
      throw new ProtocolException('E_BAD_CONFIG', 'Dev sweep endpoint must be a same-origin loopback path');
    }

    if (trimmed.startsWith('/')) {
      const collapsed = trimmed.replace(/\/+$/, '');
      if (!isSafeDevEndpointPath(collapsed)) {
        throw new ProtocolException('E_BAD_CONFIG', 'Invalid dev sweep endpoint relative path');
      }
      return collapsed;
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new ProtocolException('E_BAD_CONFIG', 'Malformed dev sweep endpoint URL');
    }
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username.length > 0
      || parsed.password.length > 0
      || parsed.search.length > 0
      || parsed.hash.length > 0
      || !isLoopbackHostname(parsed.hostname)
    ) {
      throw new ProtocolException('E_BAD_CONFIG', 'Dev sweep endpoint URL must target a loopback origin');
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    if (!isSafeDevEndpointPath(cleanPath)) {
      throw new ProtocolException('E_BAD_CONFIG', 'Dev sweep endpoint URL must specify a non-root safe path');
    }
    if (typeof window !== 'undefined' && window.location) {
      const loc = window.location;
      if (typeof loc.origin === 'string' && loc.origin.length > 0 && loc.origin !== 'null') {
        if (parsed.origin !== loc.origin) {
          throw new ProtocolException('E_BAD_CONFIG', 'Dev sweep endpoint URL must match current loopback origin');
        }
      } else {
        const locProto = typeof loc.protocol === 'string' ? loc.protocol.toLowerCase() : '';
        const locHost = typeof loc.hostname === 'string' ? loc.hostname.toLowerCase() : '';
        const locPort = typeof loc.port === 'string' ? loc.port : '';
        if (
          parsed.protocol.toLowerCase() !== locProto
          || parsed.hostname.toLowerCase() !== locHost
          || (locPort.length > 0 && parsed.port !== locPort)
        ) {
          throw new ProtocolException('E_BAD_CONFIG', 'Dev sweep endpoint URL must match current loopback host');
        }
      }
    }
    return `${parsed.origin}${cleanPath}`;
  }
  throw new ProtocolException(
    'E_UNSUPPORTED',
    'Dev HTTP sweep bridge is disabled in production builds',
  );
}

export function getDevSweepEndpoint(): string | null {
  if (HARNESS_ENABLED) {
    if (isTauriProductionBundleBuild() || isTauriDesktop()) {
      return null;
    }
    let raw: unknown;
    if (typeof window !== 'undefined' && typeof window.__FS01_DEV_SWEEP_ENDPOINT__ === 'string') {
      raw = window.__FS01_DEV_SWEEP_ENDPOINT__;
    } else if (typeof globalThis !== 'undefined') {
      raw = (globalThis as Record<string, unknown>).__FS01_DEV_SWEEP_ENDPOINT__;
    }
    if (typeof raw !== 'string') return null;
    try {
      return validateDevSweepEndpoint(raw);
    } catch {
      return null;
    }
  }
  return null;
}

export function hasDevSweepEndpoint(): boolean {
  if (HARNESS_ENABLED) {
    return getDevSweepEndpoint() !== null;
  }
  return false;
}

export interface DecodedSweepCellBatch {
  readonly completedCount: number;
  readonly totalCount: number;
  readonly metricCount: number;
  readonly cells: ReadonlyArray<{
    readonly cellIndex: number;
    readonly status: SweepCellEvent['status'];
    readonly outcome: SweepCellOutcomeCode;
    readonly metrics: number[];
  }>;
}

interface FinalResultMetaJson {
  readonly runId: string;
  readonly axes: readonly [
    { readonly path: NumericSetupPath; readonly start: number; readonly end: number; readonly count: number },
    { readonly path: NumericSetupPath; readonly start: number; readonly end: number; readonly count: number },
  ];
  readonly metrics: readonly SweepMetric[];
  readonly inputHash: string;
  readonly sweepRequestHash: string;
  readonly seed: number;
  readonly error: ProtocolError | null;
}

const textDecoder = new TextDecoder();

function align8(offset: number): number {
  const rem = offset % 8;
  return rem === 0 ? offset : offset + (8 - rem);
}

function parseCellStatus(code: number, context: string): SweepCellEvent['status'] {
  if (code === 0 || code === 1 || code === 2 || code === 3 || code === 4 || code === 5) {
    return code;
  }
  throw new ProtocolException('E_BAD_MESSAGE', `Invalid binary sweep cell status ${code} in ${context}`);
}

function parseCellOutcome(code: number, context: string): SweepCellOutcomeCode {
  if (
    code === 0
    || code === 1
    || code === 2
    || code === 3
    || code === 4
    || code === 5
    || code === 6
    || code === 7
  ) {
    return code;
  }
  throw new ProtocolException('E_BAD_MESSAGE', `Invalid binary sweep cell outcome ${code} in ${context}`);
}

function parseLimitAxle(code: number, cellIndex: number): SweepTrimCell['limitAxle'] {
  if (code === 0) return null;
  if (code === 1) return 'front';
  if (code === 2) return 'rear';
  throw new ProtocolException(
    'E_BAD_MESSAGE',
    `Invalid binary sweep limitAxle byte ${code} at cell ${cellIndex}`,
  );
}

function assertBinarySampleValue(value: number, allowNaN: boolean, context: string): number {
  if (!Number.isFinite(value) && !(allowNaN && Number.isNaN(value))) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid non-finite binary sweep value in ${context}`);
  }
  return value;
}

function safeMulInt(a: number, b: number): number | null {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < 0) {
    return null;
  }
  const prod = a * b;
  if (!Number.isSafeInteger(prod)) {
    return null;
  }
  if (a > 0 && prod / a !== b) {
    return null;
  }
  return prod;
}

export function decodeSweepCellBatchFrame(buffer: ArrayBuffer): DecodedSweepCellBatch {
  const view = new DataView(buffer);
  if (buffer.byteLength < 16 || view.getUint8(0) !== SWEEP_FRAME_CELL_BATCH) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid binary sweep cell batch frame header');
  }
  const cellCount = view.getUint16(2, true);
  const completedCount = view.getUint32(4, true);
  const totalCount = view.getUint32(8, true);
  const metricCount = view.getUint32(12, true);
  if (totalCount === 0) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid binary sweep cell batch totalCount: must be > 0');
  }
  const metricBytesPerCell = safeMulInt(metricCount, 8);
  if (metricCount === 0 || metricBytesPerCell === null || metricCount > 64) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid binary sweep cell batch metricCount: ${metricCount}`);
  }
  if (completedCount > totalCount) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid binary sweep cell batch completedCount (${completedCount}) exceeds totalCount (${totalCount})`,
    );
  }
  if (cellCount > totalCount) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid binary sweep cell batch cellCount (${cellCount}) exceeds totalCount (${totalCount})`,
    );
  }
  if (cellCount > completedCount) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid binary sweep cell batch cellCount (${cellCount}) exceeds completedCount (${completedCount})`,
    );
  }
  const recordBytes = 8 + metricBytesPerCell;
  const payloadBytes = safeMulInt(cellCount, recordBytes);
  const expectedBytes = payloadBytes === null ? null : 16 + payloadBytes;
  if (
    !Number.isSafeInteger(recordBytes)
    || expectedBytes === null
    || !Number.isSafeInteger(expectedBytes)
    || buffer.byteLength < expectedBytes
  ) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Truncated binary sweep cell batch frame');
  }
  if (buffer.byteLength !== expectedBytes) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Binary sweep cell batch frame size mismatch (expected ${expectedBytes} bytes, got ${buffer.byteLength})`,
    );
  }

  const cells: Array<{
    readonly cellIndex: number;
    readonly status: SweepCellEvent['status'];
    readonly outcome: SweepCellOutcomeCode;
    readonly metrics: number[];
  }> = new Array(cellCount);
  const seenCellIndices = new Set<number>();

  let offset = 16;
  for (let i = 0; i < cellCount; i += 1) {
    const cellIndex = view.getUint32(offset, true);
    if (cellIndex >= totalCount) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid binary sweep cell index ${cellIndex} for totalCount ${totalCount}`,
      );
    }
    if (seenCellIndices.has(cellIndex)) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Duplicate binary sweep cell index ${cellIndex} within batch`,
      );
    }
    seenCellIndices.add(cellIndex);
    const status = parseCellStatus(view.getUint16(offset + 4, true), `cell batch entry ${i}`);
    const outcome = parseCellOutcome(view.getUint8(offset + 6), `cell batch entry ${i}`);
    offset += 8;
    const metrics = new Array<number>(metricCount);
    for (let m = 0; m < metricCount; m += 1) {
      metrics[m] = assertBinarySampleValue(
        view.getFloat64(offset + m * 8, true),
        true,
        `batch cell ${cellIndex} metric[${m}]`,
      );
    }
    offset += metricCount * 8;
    cells[i] = { cellIndex, status, outcome, metrics };
  }

  return { completedCount, totalCount, metricCount, cells };
}

export function decodeSweepFinalResultFrame(buffer: ArrayBuffer): SweepResult {
  const view = new DataView(buffer);
  if (buffer.byteLength < 32 || view.getUint8(0) !== SWEEP_FRAME_FINAL_RESULT) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Invalid binary sweep final result frame header');
  }

  const statusByte = view.getUint8(1);
  if (statusByte !== 0 && statusByte !== 1 && statusByte !== 2) {
    throw new ProtocolException('E_BAD_MESSAGE', `Invalid binary sweep final status byte ${statusByte}`);
  }
  const status: SweepResult['status'] =
    statusByte === 0 ? 'completed' : statusByte === 1 ? 'cancelled' : 'failed';
  const version = view.getUint16(2, true);
  if (version !== SWEEP_FINAL_FRAME_VERSION) {
    throw new ProtocolException(
      'E_PROTOCOL_VERSION',
      `Unsupported binary sweep final frame version ${version}; expected ${SWEEP_FINAL_FRAME_VERSION}`,
    );
  }
  const nx = view.getUint32(4, true);
  const ny = view.getUint32(8, true);
  const metricCount = view.getUint32(12, true);
  const completedCount = view.getUint32(16, true);
  const stepHz = view.getUint32(20, true);
  const metaLen = view.getUint32(24, true);

  const total = safeMulInt(nx, ny);
  if (total === null) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Binary sweep final frame dimensions (${nx}x${ny}) overflow safe integer range`,
    );
  }
  if (total === 0) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid binary sweep final frame totalCount (${nx}x${ny}): must be > 0`,
    );
  }
  if (metricCount === 0 || metricCount > 64) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid binary sweep final frame metricCount: ${metricCount}`,
    );
  }
  if (completedCount > total) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid binary sweep final frame completedCount (${completedCount}) exceeds totalCount (${total})`,
    );
  }

  let offset = 32;
  if (metaLen === 0 || !Number.isSafeInteger(offset + metaLen) || offset + metaLen > buffer.byteLength) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Truncated sweep final metadata JSON');
  }
  const metaEnd = align8(offset + metaLen);
  const axesCount = nx + ny;
  const axesBytes = safeMulInt(axesCount, 8);
  const statusOutcomeBytes = safeMulInt(total, 3);
  const trimFloatBytes = safeMulInt(total, 16);
  const metricValuesCount = safeMulInt(metricCount, total);
  const metricBytes = metricValuesCount === null ? null : safeMulInt(metricValuesCount, 8);
  if (
    !Number.isSafeInteger(metaEnd)
    || axesBytes === null
    || statusOutcomeBytes === null
    || trimFloatBytes === null
    || metricBytes === null
  ) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Binary sweep final frame payload size overflow');
  }
  const axesEnd = metaEnd + axesBytes;
  const statusOutcomeEnd = align8(axesEnd + statusOutcomeBytes);
  const trimRawEnd = statusOutcomeEnd + trimFloatBytes + total;
  const trimEnd = Number.isSafeInteger(trimRawEnd) ? align8(trimRawEnd) : Number.POSITIVE_INFINITY;
  const requiredBytes = trimEnd + metricBytes;
  if (
    !Number.isSafeInteger(axesEnd)
    || !Number.isSafeInteger(statusOutcomeEnd)
    || !Number.isSafeInteger(trimEnd)
    || !Number.isSafeInteger(requiredBytes)
    || requiredBytes > buffer.byteLength
  ) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Truncated binary sweep final result frame (expected at least ${requiredBytes} bytes, got ${buffer.byteLength})`,
    );
  }
  if (buffer.byteLength !== requiredBytes) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Binary sweep final result frame size mismatch (expected ${requiredBytes} bytes, got ${buffer.byteLength})`,
    );
  }
  if (status === 'completed' && completedCount !== total) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Invalid binary sweep final frame completedCount (${completedCount}) must equal totalCount (${total}) when status is completed`,
    );
  }

  const metaJsonStr = textDecoder.decode(new Uint8Array(buffer, offset, metaLen));
  let meta: FinalResultMetaJson;
  try {
    meta = JSON.parse(metaJsonStr) as FinalResultMetaJson;
  } catch {
    throw new ProtocolException('E_BAD_MESSAGE', 'Malformed binary sweep final metadata JSON');
  }
  if (
    !meta
    || typeof meta !== 'object'
    || Array.isArray(meta)
    || !Array.isArray(meta.axes)
    || meta.axes.length !== 2
    || typeof meta.axes[0] !== 'object'
    || meta.axes[0] === null
    || typeof meta.axes[1] !== 'object'
    || meta.axes[1] === null
    || meta.axes[0].count !== nx
    || meta.axes[1].count !== ny
    || !Array.isArray(meta.metrics)
    || meta.metrics.length !== metricCount
  ) {
    throw new ProtocolException('E_BAD_MESSAGE', 'Binary sweep final metadata does not match frame header');
  }
  offset = metaEnd;

  const xValues = new Array<number>(nx);
  for (let i = 0; i < nx; i += 1) {
    xValues[i] = assertBinarySampleValue(view.getFloat64(offset + i * 8, true), false, `final xValues[${i}]`);
  }
  offset += nx * 8;

  const yValues = new Array<number>(ny);
  for (let i = 0; i < ny; i += 1) {
    yValues[i] = assertBinarySampleValue(view.getFloat64(offset + i * 8, true), false, `final yValues[${i}]`);
  }
  offset += ny * 8;

  const cellStatus = new Uint16Array(total);
  for (let i = 0; i < total; i += 1) {
    const statusCode = parseCellStatus(
      view.getUint16(offset + i * 2, true),
      `final result cellStatus[${i}]`,
    );
    if (status === 'completed' && statusCode === 3) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid cancelled cell status at cell ${i} in completed sweep final result`,
      );
    }
    cellStatus[i] = statusCode;
  }
  offset += total * 2;

  const cellOutcome = new Uint8Array(total);
  for (let i = 0; i < total; i += 1) {
    const outcomeCode = view.getUint8(offset + i);
    const cellStatusCode = cellStatus[i]!;
    const isPendingOutcome =
      outcomeCode === 255
      && status !== 'completed'
      && (cellStatusCode === 3 || cellStatusCode === 4 || cellStatusCode === 5);
    if (outcomeCode > 7 && !isPendingOutcome) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Invalid binary sweep cell outcome ${outcomeCode} at cell ${i} in final result`,
      );
    }
    cellOutcome[i] = outcomeCode;
  }
  offset = statusOutcomeEnd;

  const achievedLatG = new Float64Array(total);
  for (let i = 0; i < total; i += 1) {
    achievedLatG[i] = assertBinarySampleValue(
      view.getFloat64(offset + i * 8, true),
      cellStatus[i]! !== 0,
      `final achievedLatG[${i}]`,
    );
  }
  offset += total * 8;

  const maxLatG = new Float64Array(total);
  for (let i = 0; i < total; i += 1) {
    maxLatG[i] = assertBinarySampleValue(
      view.getFloat64(offset + i * 8, true),
      cellStatus[i]! !== 0,
      `final maxLatG[${i}]`,
    );
  }
  offset += total * 8;

  const cellTrim: SweepTrimCell[] = new Array(total);
  for (let i = 0; i < total; i += 1) {
    const code = view.getUint8(offset + i);
    cellTrim[i] = {
      achievedLatG: achievedLatG[i]!,
      maxLatG: maxLatG[i]!,
      limitAxle: parseLimitAxle(code, i),
    };
  }
  offset = trimEnd;

  const metrics: SweepResult['metrics'] = new Array(metricCount);
  for (let m = 0; m < metricCount; m += 1) {
    const metricId = meta.metrics[m]!;
    const isSettlingSeries = metricId === 'settlingTimeS';
    const values = new Float64Array(total);
    for (let i = 0; i < total; i += 1) {
      const rawVal = view.getFloat64(offset + i * 8, true);
      if (isSettlingSeries) {
        const isSettledOk = cellStatus[i]! === 0 && isSettledSweepCellOutcome(cellOutcome[i]!);
        if (isSettledOk) {
          values[i] = assertBinarySampleValue(rawVal, false, `final metrics[${m}][${i}]`);
        } else if (!Number.isNaN(rawVal)) {
          throw new ProtocolException(
            'E_BAD_MESSAGE',
            `Non-settled settlingTimeS at cell ${i} must be NaN in binary sweep final result`,
          );
        } else {
          values[i] = rawVal;
        }
      } else {
        values[i] = assertBinarySampleValue(
          rawVal,
          cellStatus[i]! !== 0,
          `final metrics[${m}][${i}]`,
        );
      }
    }
    offset += total * 8;
    metrics[m] = {
      metric: metricId,
      values,
    };
  }

  try {
    return validateSweepResult({
      runId: meta.runId,
      status,
      axes: [
        { ...meta.axes[0], values: xValues },
        { ...meta.axes[1], values: yValues },
      ],
      metrics,
      cellStatus,
      cellOutcome,
      cellTrim,
      inputHash: meta.inputHash,
      sweepRequestHash: meta.sweepRequestHash,
      stepHz: stepHz as SweepResult['stepHz'],
      seed: meta.seed,
      completedCount,
      error: meta.error ?? null,
    });
  } catch (error) {
    if (error instanceof ProtocolException && error.code !== 'E_BAD_MESSAGE') {
      throw new ProtocolException('E_BAD_MESSAGE', error.message, {
        details: error.details,
        cause: error,
      });
    }
    throw error;
  }
}

export interface NativeSweepRunner {
  readonly activeRunId: string | null;
  readonly isDisposed: boolean;
  readonly supportsParquetExport?: boolean;
  startSweep(request: SweepRequest, sink: SweepEventSink): Promise<SweepResult>;
  cancelSweep(runId: string): Promise<void>;
  releaseResult(runId: string): Promise<void>;
  exportParquet(runId: string, suggestedName?: string, directPath?: string): Promise<FileSaveResponse>;
  dispose(): Promise<void>;
}

export interface TauriNativeSweepRunnerOptions {
  readonly cancelSettleTimeoutMs?: number;
}

export interface HttpDevNativeSweepRunnerOptions {
  readonly cancelSettleTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

const DEFAULT_CANCEL_SETTLE_TIMEOUT_MS = 5_000;
const MAX_SWEEP_STREAM_FRAME_BYTES = 64 * 1024 * 1024;

interface ExpectedSweepRequest {
  readonly runId: string;
  readonly seed: number;
  readonly stepHz: SweepRequest['stepHz'];
  readonly metrics: readonly SweepMetric[];
  readonly totalCount: number;
  readonly axes: readonly [
    { readonly path: NumericSetupPath; readonly start: number; readonly end: number; readonly count: number },
    { readonly path: NumericSetupPath; readonly start: number; readonly end: number; readonly count: number },
  ];
}

function snapshotSweepRequest(request: SweepRequest): ExpectedSweepRequest {
  const axis0 = request.axes[0];
  const axis1 = request.axes[1];
  return {
    runId: request.runId,
    seed: request.seed,
    stepHz: request.stepHz,
    metrics: [...request.metrics],
    totalCount: axis0.count * axis1.count,
    axes: [
      { path: axis0.path, start: axis0.start, end: axis0.end, count: axis0.count },
      { path: axis1.path, start: axis1.start, end: axis1.end, count: axis1.count },
    ],
  };
}

function assertSweepResultMatchesRequest(
  result: SweepResult,
  expected: ExpectedSweepRequest,
): void {
  if (result.runId !== expected.runId) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Binary sweep final result runId (${result.runId}) does not match request (${expected.runId})`,
    );
  }
  if (result.seed !== expected.seed) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Binary sweep final result seed (${result.seed}) does not match request (${expected.seed})`,
    );
  }
  if (result.stepHz !== expected.stepHz) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Binary sweep final result stepHz (${result.stepHz}) does not match request (${expected.stepHz})`,
    );
  }
  if (result.metrics.length !== expected.metrics.length) {
    throw new ProtocolException(
      'E_BAD_MESSAGE',
      `Binary sweep final result metric count (${result.metrics.length}) does not match request (${expected.metrics.length})`,
    );
  }
  for (let i = 0; i < expected.metrics.length; i += 1) {
    if (result.metrics[i]!.metric !== expected.metrics[i]) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Binary sweep final result metric[${i}] (${result.metrics[i]!.metric}) does not match request (${expected.metrics[i]})`,
      );
    }
  }
  for (let i = 0; i < 2; i += 1) {
    const gotAxis = result.axes[i]!;
    const reqAxis = expected.axes[i]!;
    if (
      gotAxis.path !== reqAxis.path
      || gotAxis.count !== reqAxis.count
      || gotAxis.start !== reqAxis.start
      || gotAxis.end !== reqAxis.end
    ) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Binary sweep final result axis[${i}] (${gotAxis.path} [${gotAxis.start}, ${gotAxis.end}] x${gotAxis.count}) does not match request (${reqAxis.path} [${reqAxis.start}, ${reqAxis.end}] x${reqAxis.count})`,
      );
    }
  }
}

function dispatchSweepBinaryFrame(
  buffer: ArrayBuffer,
  expected: ExpectedSweepRequest,
  sink: SweepEventSink,
  strictTag = false,
): SweepResult | null {
  if (buffer.byteLength === 0) return null;
  const tag = new DataView(buffer).getUint8(0);
  if (tag === SWEEP_FRAME_CELL_BATCH) {
    const batch = decodeSweepCellBatchFrame(buffer);
    if (batch.totalCount !== expected.totalCount) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Binary sweep cell batch totalCount (${batch.totalCount}) does not match request (${expected.totalCount})`,
      );
    }
    if (batch.metricCount !== expected.metrics.length) {
      throw new ProtocolException(
        'E_BAD_MESSAGE',
        `Binary sweep cell batch metricCount (${batch.metricCount}) does not match request (${expected.metrics.length})`,
      );
    }
    let lastCellIndex: number | null = null;
    for (const cell of batch.cells) {
      lastCellIndex = cell.cellIndex;
      sink.onCell({
        runId: expected.runId,
        cellIndex: cell.cellIndex,
        metrics: cell.metrics,
        status: cell.status,
        outcome: cell.outcome,
      });
    }
    sink.onProgress({
      runId: expected.runId,
      completedCount: batch.completedCount,
      total: batch.totalCount,
      lastCellIndex,
    });
    return null;
  }
  if (tag === SWEEP_FRAME_FINAL_RESULT) {
    const result = decodeSweepFinalResultFrame(buffer);
    assertSweepResultMatchesRequest(result, expected);
    return result;
  }
  if (strictTag) {
    throw new ProtocolException('E_INTERNAL', `Unexpected binary sweep frame tag 0x${tag.toString(16)}`);
  }
  return null;
}

export class TauriNativeSweepRunner implements NativeSweepRunner {
  readonly supportsParquetExport = true;
  private currentRunId: string | null = null;
  private activeChannel: TauriBinaryChannel<ArrayBuffer> | null = null;
  private activePromise: Promise<SweepResult> | null = null;
  private activeSettleReject: ((err: ProtocolException) => void) | null = null;
  private activeRunToken: symbol | null = null;
  private disposed = false;
  private readonly cancelSettleTimeoutMs: number;

  constructor(options?: TauriNativeSweepRunnerOptions) {
    const rawTimeout = options?.cancelSettleTimeoutMs;
    this.cancelSettleTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : DEFAULT_CANCEL_SETTLE_TIMEOUT_MS;
  }

  get activeRunId(): string | null {
    return this.currentRunId;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  async startSweep(request: SweepRequest, sink: SweepEventSink): Promise<SweepResult> {
    if (this.disposed) {
      throw new ProtocolException('E_DISPOSED', 'TauriNativeSweepRunner is disposed');
    }
    const validated = validateSweepRequest(request);
    if (this.currentRunId) {
      throw new ProtocolException('E_BUSY', `Sweep ${this.currentRunId} is already active`);
    }

    const expectedRequest = snapshotSweepRequest(validated);
    const runId = expectedRequest.runId;
    const sessionToken = getDesktopSessionToken();
    const token = Symbol(runId);
    this.currentRunId = runId;
    this.activeRunToken = token;

    const runPromise = new Promise<SweepResult>((resolve, reject) => {
      let settled = false;
      let channel: TauriBinaryChannel<ArrayBuffer> | null = null;
      const cancelBackendRun = () => {
        void tauriInvoke<boolean>('fs01_sweep_cancel', {
          runId,
          sessionToken,
        }).catch(() => false);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (this.activeRunToken === token) {
          this.currentRunId = null;
          this.activeChannel = null;
          this.activePromise = null;
          this.activeSettleReject = null;
          this.activeRunToken = null;
        }
        channel?.close();
        fn();
      };

      this.activeSettleReject = (err: ProtocolException) => {
        finish(() => reject(err));
      };

      try {
        channel = new TauriBinaryChannel<ArrayBuffer>(
          (raw) => {
            if (settled) return;
            const buffer: ArrayBuffer | null = raw instanceof ArrayBuffer
              ? raw
              : ArrayBuffer.isView(raw)
                ? new Uint8Array(
                    (raw as ArrayBufferView).buffer,
                    (raw as ArrayBufferView).byteOffset,
                    (raw as ArrayBufferView).byteLength,
                  ).slice().buffer
                : null;
            if (!buffer || buffer.byteLength === 0) return;

            try {
              const result = dispatchSweepBinaryFrame(buffer, expectedRequest, sink);
              if (result !== null) {
                finish(() => resolve(result));
              }
            } catch (err) {
              const mapped = mapDesktopError(err);
              finish(() => {
                cancelBackendRun();
                reject(mapped);
              });
            }
          },
          () => {
            if (!settled) {
              finish(() => {
                cancelBackendRun();
                reject(
                  new ProtocolException(
                    'E_INTERNAL',
                    'Native sweep binary channel ended before final result',
                  ),
                );
              });
            }
          },
        );
        this.activeChannel = channel;
      } catch (err) {
        finish(() => reject(mapDesktopError(err)));
        return;
      }

      void tauriInvoke('fs01_sweep_start', {
        requestJson: JSON.stringify(validated),
        onEvent: channel,
        sessionToken,
      }).catch((err) => {
        finish(() => reject(mapDesktopError(err)));
      });
    });

    if (this.activeRunToken === token) {
      this.activePromise = runPromise;
    }
    return runPromise;
  }

  async cancelSweep(runId: string): Promise<void> {
    if (!runId) return;
    const targetToken = this.currentRunId === runId ? this.activeRunToken : null;
    const pending = targetToken ? this.activePromise : null;
    await tauriInvoke<boolean>('fs01_sweep_cancel', {
      runId,
      sessionToken: getDesktopSessionToken(),
    }).catch(() => false);
    if (!targetToken || !pending || this.activeRunToken !== targetToken) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const outcome = await Promise.race([
        pending.then(
          () => 'settled' as const,
          () => 'settled' as const,
        ),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.cancelSettleTimeoutMs);
        }),
      ]);
      if (outcome === 'timeout' && this.activeRunToken === targetToken) {
        this.activeSettleReject?.(
          new ProtocolException(
            'E_CANCELLED',
            `Native sweep ${runId} cancel timed out waiting for host settlement`,
          ),
        );
      }
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  async releaseResult(runId: string): Promise<void> {
    if (!runId) return;
    await tauriInvoke<boolean>('fs01_sweep_release', { runId }).catch(() => false);
  }

  async exportParquet(
    runId: string,
    suggestedName?: string,
    directPath?: string,
  ): Promise<FileSaveResponse> {
    return saveNativeSweepParquet(runId, suggestedName, directPath);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const run = this.currentRunId;
    const rejectPending = this.activeSettleReject;
    if (rejectPending) {
      rejectPending(new ProtocolException('E_DISPOSED', 'TauriNativeSweepRunner disposed while sweep active'));
    } else {
      this.currentRunId = null;
      this.activeChannel?.close();
      this.activeChannel = null;
      this.activePromise = null;
      this.activeRunToken = null;
    }
    if (run) {
      await tauriInvoke<boolean>('fs01_sweep_cancel', {
        runId: run,
        sessionToken: getDesktopSessionToken(),
      }).catch(() => false);
    }
  }
}

export class HttpDevNativeSweepRunner implements NativeSweepRunner {
  readonly supportsParquetExport = false;
  private readonly endpoint: string;
  private readonly cancelSettleTimeoutMs: number;
  private readonly fetchImpl: typeof fetch | null;
  private currentRunId: string | null = null;
  private activeAbort: AbortController | null = null;
  private activePromise: Promise<SweepResult> | null = null;
  private activeSettleReject: ((err: ProtocolException) => void) | null = null;
  private activeRunToken: symbol | null = null;
  private disposed = false;

  constructor(endpoint: string, options?: HttpDevNativeSweepRunnerOptions) {
    this.endpoint = validateDevSweepEndpoint(endpoint);
    const rawTimeout = options?.cancelSettleTimeoutMs;
    this.cancelSettleTimeoutMs =
      typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
        ? rawTimeout
        : DEFAULT_CANCEL_SETTLE_TIMEOUT_MS;
    this.fetchImpl = options?.fetchImpl ?? null;
  }

  get activeRunId(): string | null {
    return this.currentRunId;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  private resolveFetch(): typeof fetch {
    const fn = this.fetchImpl ?? globalThis.fetch;
    if (typeof fn !== 'function') {
      throw new ProtocolException('E_UNSUPPORTED', 'fetch API is unavailable for dev sweep runner');
    }
    return fn;
  }

  private async postControl(subpath: '/cancel' | '/release', payload: { readonly runId: string }): Promise<void> {
    const fetchFn = this.resolveFetch();
    await fetchFn(`${this.endpoint}${subpath}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  private async readHttpError(response: Response): Promise<ProtocolException> {
    let text = '';
    try {
      text = (await response.text()).trim();
    } catch {
      text = '';
    }
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === 'object') {
          const rec = parsed as Record<string, unknown>;
          if (typeof rec.code === 'string' && typeof rec.message === 'string') {
            return mapDesktopError(parsed);
          }
        }
      } catch {
      }
    }
    const fallbackCode =
      response.status === 409
        ? 'E_BUSY'
        : response.status === 400
          ? 'E_BAD_MESSAGE'
          : response.status === 503
            ? 'E_UNSUPPORTED'
            : 'E_IO';
    return new ProtocolException(
      fallbackCode,
      text || `Dev sweep bridge returned HTTP ${response.status}`,
    );
  }

  async startSweep(request: SweepRequest, sink: SweepEventSink): Promise<SweepResult> {
    if (this.disposed) {
      throw new ProtocolException('E_DISPOSED', 'HttpDevNativeSweepRunner is disposed');
    }
    const validated = validateSweepRequest(request);
    if (this.currentRunId) {
      throw new ProtocolException('E_BUSY', `Sweep ${this.currentRunId} is already active`);
    }

    const fetchFn = this.resolveFetch();
    const expectedRequest = snapshotSweepRequest(validated);
    const runId = expectedRequest.runId;
    const token = Symbol(runId);
    const abortController = new AbortController();
    this.currentRunId = runId;
    this.activeRunToken = token;
    this.activeAbort = abortController;

    const runPromise = new Promise<SweepResult>((resolve, reject) => {
      let settled = false;
      let streamOpened = false;
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
      const cancelBackendRun = () => {
        abortController.abort();
        void this.postControl('/cancel', { runId }).catch(() => undefined);
      };

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (this.activeRunToken === token) {
          this.currentRunId = null;
          this.activeAbort = null;
          this.activePromise = null;
          this.activeSettleReject = null;
          this.activeRunToken = null;
        }
        const activeReader = reader;
        reader = null;
        if (activeReader) {
          void activeReader.cancel().catch(() => undefined);
        }
        fn();
      };

      this.activeSettleReject = (err: ProtocolException) => {
        finish(() => reject(err));
      };

      void (async () => {
        try {
          const response = await fetchFn(`${this.endpoint}/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(validated),
            signal: abortController.signal,
          });
          if (settled) return;
          if (!response.ok) {
            const err = await this.readHttpError(response);
            finish(() => reject(err));
            return;
          }
          streamOpened = true;

          let stash = new Uint8Array(0);
          const consumeChunk = (chunk: Uint8Array): SweepResult | null => {
            if (chunk.byteLength === 0) return null;
            let buf: Uint8Array;
            if (stash.byteLength === 0) {
              buf = chunk;
            } else {
              buf = new Uint8Array(stash.byteLength + chunk.byteLength);
              buf.set(stash, 0);
              buf.set(chunk, stash.byteLength);
            }
            let offset = 0;
            while (buf.byteLength - offset >= 4) {
              const frameLen = new DataView(
                buf.buffer,
                buf.byteOffset + offset,
                4,
              ).getUint32(0, true);
              if (frameLen === 0 || frameLen > MAX_SWEEP_STREAM_FRAME_BYTES) {
                throw new ProtocolException(
                  'E_INTERNAL',
                  `Invalid binary sweep stream frame length ${frameLen}`,
                );
              }
              if (buf.byteLength - offset - 4 < frameLen) {
                break;
              }
              const frameBytes = buf.slice(offset + 4, offset + 4 + frameLen);
              offset += 4 + frameLen;
              const finalResult = dispatchSweepBinaryFrame(frameBytes.buffer, expectedRequest, sink, true);
              if (finalResult !== null) {
                stash = new Uint8Array(0);
                return finalResult;
              }
            }
            stash = offset < buf.byteLength ? buf.slice(offset) : new Uint8Array(0);
            return null;
          };

          if (response.body) {
            reader = response.body.getReader();
            while (!settled) {
              const { done, value } = await reader.read();
              if (settled) return;
              if (value && value.byteLength > 0) {
                const finalResult = consumeChunk(value);
                if (finalResult !== null) {
                  finish(() => resolve(finalResult));
                  return;
                }
              }
              if (done) {
                break;
              }
            }
          } else {
            const raw = new Uint8Array(await response.arrayBuffer());
            if (settled) return;
            const finalResult = consumeChunk(raw);
            if (finalResult !== null) {
              finish(() => resolve(finalResult));
              return;
            }
          }

          if (!settled) {
            finish(() => {
              cancelBackendRun();
              reject(
                new ProtocolException(
                  'E_INTERNAL',
                  stash.byteLength > 0
                    ? 'Truncated binary sweep HTTP stream before final result'
                    : 'Native dev sweep HTTP stream ended before final result',
                ),
              );
            });
          }
        } catch (err) {
          if (settled) return;
          if (this.disposed) {
            finish(() =>
              reject(
                new ProtocolException(
                  'E_DISPOSED',
                  'HttpDevNativeSweepRunner disposed while sweep active',
                ),
              ));
            return;
          }
          if (err instanceof ProtocolException) {
            finish(() => {
              if (streamOpened) {
                cancelBackendRun();
              }
              reject(err);
            });
            return;
          }
          if (err && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError') {
            finish(() =>
              reject(new ProtocolException('E_CANCELLED', `Dev native sweep ${runId} aborted`)));
            return;
          }
          finish(() => {
            if (streamOpened) {
              cancelBackendRun();
            }
            reject(mapDesktopError(err));
          });
        }
      })();
    });

    if (this.activeRunToken === token) {
      this.activePromise = runPromise;
    }
    return runPromise;
  }

  async cancelSweep(runId: string): Promise<void> {
    if (!runId) return;
    const targetToken = this.currentRunId === runId ? this.activeRunToken : null;
    const pending = targetToken ? this.activePromise : null;
    await this.postControl('/cancel', { runId }).catch(() => undefined);
    if (!targetToken || !pending || this.activeRunToken !== targetToken) {
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const outcome = await Promise.race([
        pending.then(
          () => 'settled' as const,
          () => 'settled' as const,
        ),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), this.cancelSettleTimeoutMs);
        }),
      ]);
      if (outcome === 'timeout' && this.activeRunToken === targetToken) {
        this.activeAbort?.abort();
        this.activeSettleReject?.(
          new ProtocolException(
            'E_CANCELLED',
            `Dev native sweep ${runId} cancel timed out waiting for host settlement`,
          ),
        );
      }
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }

  async releaseResult(runId: string): Promise<void> {
    if (!runId) return;
    await this.postControl('/release', { runId }).catch(() => undefined);
  }

  async exportParquet(
    _runId: string,
    _suggestedName?: string,
    _directPath?: string,
  ): Promise<FileSaveResponse> {
    throw new ProtocolException('E_UNSUPPORTED', 'Native Parquet export requires Tauri desktop host');
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const run = this.currentRunId;
    const abort = this.activeAbort;
    const rejectPending = this.activeSettleReject;
    abort?.abort();
    if (rejectPending) {
      rejectPending(
        new ProtocolException('E_DISPOSED', 'HttpDevNativeSweepRunner disposed while sweep active'),
      );
    } else {
      this.currentRunId = null;
      this.activeAbort = null;
      this.activePromise = null;
      this.activeRunToken = null;
    }
    if (run) {
      await this.postControl('/cancel', { runId: run }).catch(() => undefined);
    }
  }
}

export function createHttpDevNativeSweepRunnerFactory(
  endpoint: string,
  options?: HttpDevNativeSweepRunnerOptions,
): () => NativeSweepRunner {
  if (HARNESS_ENABLED) {
    return () => new HttpDevNativeSweepRunner(endpoint, options);
  }
  throw new ProtocolException(
    'E_UNSUPPORTED',
    'Dev HTTP sweep bridge is disabled in production builds',
  );
}
