import {
  ProtocolException,
  validateSweepRequest,
  validateSweepResult,
  type NumericSetupPath,
  type ProtocolError,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepMetric,
  type SweepRequest,
  type SweepResult,
  type SweepTrimCell,
} from '@fs01/protocol';
import { TauriBinaryChannel, getDesktopSessionToken, tauriInvoke, mapDesktopError } from './tauri-ipc';
import { saveNativeSweepParquet, type FileSaveResponse } from './file-dialogs';

export const SWEEP_FRAME_CELL_BATCH = 0x01;
export const SWEEP_FRAME_FINAL_RESULT = 0x02;
export const SWEEP_FINAL_FRAME_VERSION = 2;

export interface DecodedSweepCellBatch {
  readonly completedCount: number;
  readonly totalCount: number;
  readonly metricCount: number;
  readonly cells: ReadonlyArray<{
    readonly cellIndex: number;
    readonly status: SweepCellEvent['status'];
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

function asCellStatus(code: number): SweepCellEvent['status'] {
  if (code === 0 || code === 1 || code === 2 || code === 3 || code === 4 || code === 5) {
    return code;
  }
  return 5;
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
    throw new ProtocolException('E_INTERNAL', 'Invalid binary sweep cell batch frame header');
  }
  const cellCount = view.getUint16(2, true);
  const completedCount = view.getUint32(4, true);
  const totalCount = view.getUint32(8, true);
  const metricCount = view.getUint32(12, true);
  const metricBytesPerCell = safeMulInt(metricCount, 8);
  if (metricBytesPerCell === null || metricCount > 64) {
    throw new ProtocolException('E_INTERNAL', 'Invalid binary sweep cell batch metric count');
  }
  const recordBytes = 8 + metricBytesPerCell;
  const payloadBytes = safeMulInt(cellCount, recordBytes);
  if (
    !Number.isSafeInteger(recordBytes)
    || payloadBytes === null
    || !Number.isSafeInteger(16 + payloadBytes)
    || buffer.byteLength < 16 + payloadBytes
  ) {
    throw new ProtocolException('E_INTERNAL', 'Truncated binary sweep cell batch frame');
  }

  const cells: Array<{
    readonly cellIndex: number;
    readonly status: SweepCellEvent['status'];
    readonly metrics: number[];
  }> = new Array(cellCount);

  let offset = 16;
  for (let i = 0; i < cellCount; i += 1) {
    const cellIndex = view.getUint32(offset, true);
    const status = asCellStatus(view.getUint16(offset + 4, true));
    offset += 8;
    const metrics = new Array<number>(metricCount);
    for (let m = 0; m < metricCount; m += 1) {
      metrics[m] = view.getFloat64(offset + m * 8, true);
    }
    offset += metricCount * 8;
    cells[i] = { cellIndex, status, metrics };
  }

  return { completedCount, totalCount, metricCount, cells };
}

export function decodeSweepFinalResultFrame(buffer: ArrayBuffer): SweepResult {
  const view = new DataView(buffer);
  if (buffer.byteLength < 32 || view.getUint8(0) !== SWEEP_FRAME_FINAL_RESULT) {
    throw new ProtocolException('E_INTERNAL', 'Invalid binary sweep final result frame header');
  }

  const statusByte = view.getUint8(1);
  if (statusByte !== 0 && statusByte !== 1 && statusByte !== 2) {
    throw new ProtocolException('E_INTERNAL', `Invalid binary sweep final status byte ${statusByte}`);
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
      'E_INTERNAL',
      `Binary sweep final frame dimensions (${nx}x${ny}) overflow safe integer range`,
    );
  }

  let offset = 32;
  if (!Number.isSafeInteger(offset + metaLen) || offset + metaLen > buffer.byteLength) {
    throw new ProtocolException('E_INTERNAL', 'Truncated sweep final metadata JSON');
  }
  const metaEnd = align8(offset + metaLen);
  const axesCount = nx + ny;
  const axesBytes = safeMulInt(axesCount, 8);
  const statusBytes = safeMulInt(total, 2);
  const trimFloatBytes = safeMulInt(total, 16);
  const metricValuesCount = safeMulInt(metricCount, total);
  const metricBytes = metricValuesCount === null ? null : safeMulInt(metricValuesCount, 8);
  if (
    !Number.isSafeInteger(metaEnd)
    || axesBytes === null
    || statusBytes === null
    || trimFloatBytes === null
    || metricBytes === null
  ) {
    throw new ProtocolException('E_INTERNAL', 'Binary sweep final frame payload size overflow');
  }
  const axesEnd = metaEnd + axesBytes;
  const statusEnd = align8(axesEnd + statusBytes);
  const trimEnd = align8(statusEnd + trimFloatBytes + total);
  const requiredBytes = trimEnd + metricBytes;
  if (
    !Number.isSafeInteger(axesEnd)
    || !Number.isSafeInteger(statusEnd)
    || !Number.isSafeInteger(trimEnd)
    || !Number.isSafeInteger(requiredBytes)
    || requiredBytes > buffer.byteLength
  ) {
    throw new ProtocolException(
      'E_INTERNAL',
      `Truncated binary sweep final result frame (expected at least ${requiredBytes} bytes, got ${buffer.byteLength})`,
    );
  }

  const metaJsonStr = textDecoder.decode(new Uint8Array(buffer, offset, metaLen));
  let meta: FinalResultMetaJson;
  try {
    meta = JSON.parse(metaJsonStr) as FinalResultMetaJson;
  } catch {
    throw new ProtocolException('E_INTERNAL', 'Malformed binary sweep final metadata JSON');
  }
  if (
    !meta
    || typeof meta !== 'object'
    || !Array.isArray(meta.axes)
    || meta.axes.length !== 2
    || !Array.isArray(meta.metrics)
    || meta.metrics.length !== metricCount
  ) {
    throw new ProtocolException('E_INTERNAL', 'Binary sweep final metadata does not match frame header');
  }
  offset = metaEnd;

  const xValues = new Array<number>(nx);
  for (let i = 0; i < nx; i += 1) {
    xValues[i] = view.getFloat64(offset + i * 8, true);
  }
  offset += nx * 8;

  const yValues = new Array<number>(ny);
  for (let i = 0; i < ny; i += 1) {
    yValues[i] = view.getFloat64(offset + i * 8, true);
  }
  offset += ny * 8;

  const cellStatus = new Uint16Array(total);
  for (let i = 0; i < total; i += 1) {
    cellStatus[i] = view.getUint16(offset + i * 2, true);
  }
  offset = statusEnd;

  const achievedLatG = new Float64Array(total);
  for (let i = 0; i < total; i += 1) {
    achievedLatG[i] = view.getFloat64(offset + i * 8, true);
  }
  offset += total * 8;

  const maxLatG = new Float64Array(total);
  for (let i = 0; i < total; i += 1) {
    maxLatG[i] = view.getFloat64(offset + i * 8, true);
  }
  offset += total * 8;

  const cellTrim: SweepTrimCell[] = new Array(total);
  for (let i = 0; i < total; i += 1) {
    const code = view.getUint8(offset + i);
    cellTrim[i] = {
      achievedLatG: achievedLatG[i]!,
      maxLatG: maxLatG[i]!,
      limitAxle: code === 1 ? 'front' : code === 2 ? 'rear' : null,
    };
  }
  offset = trimEnd;

  const metrics: SweepResult['metrics'] = new Array(metricCount);
  for (let m = 0; m < metricCount; m += 1) {
    const values = new Float64Array(total);
    for (let i = 0; i < total; i += 1) {
      values[i] = view.getFloat64(offset + i * 8, true);
    }
    offset += total * 8;
    metrics[m] = {
      metric: meta.metrics[m]!,
      values,
    };
  }

  return validateSweepResult({
    runId: meta.runId,
    status,
    axes: [
      { ...meta.axes[0], values: xValues },
      { ...meta.axes[1], values: yValues },
    ],
    metrics,
    cellStatus,
    cellTrim,
    inputHash: meta.inputHash,
    sweepRequestHash: meta.sweepRequestHash,
    stepHz: stepHz as SweepResult['stepHz'],
    seed: meta.seed,
    completedCount,
    error: meta.error ?? null,
  });
}

export interface NativeSweepRunner {
  readonly activeRunId: string | null;
  readonly isDisposed: boolean;
  startSweep(request: SweepRequest, sink: SweepEventSink): Promise<SweepResult>;
  cancelSweep(runId: string): Promise<void>;
  releaseResult(runId: string): Promise<void>;
  exportParquet(runId: string, suggestedName?: string, directPath?: string): Promise<FileSaveResponse>;
  dispose(): Promise<void>;
}

export interface TauriNativeSweepRunnerOptions {
  readonly cancelSettleTimeoutMs?: number;
}

const DEFAULT_CANCEL_SETTLE_TIMEOUT_MS = 5_000;

export class TauriNativeSweepRunner implements NativeSweepRunner {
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
    validateSweepRequest(request);
    if (this.currentRunId) {
      throw new ProtocolException('E_BUSY', `Sweep ${this.currentRunId} is already active`);
    }

    const runId = request.runId;
    const token = Symbol(runId);
    this.currentRunId = runId;
    this.activeRunToken = token;

    const runPromise = new Promise<SweepResult>((resolve, reject) => {
      let settled = false;
      let channel: TauriBinaryChannel<ArrayBuffer> | null = null;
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
              const tag = new DataView(buffer).getUint8(0);
              if (tag === SWEEP_FRAME_CELL_BATCH) {
                const batch = decodeSweepCellBatchFrame(buffer);
                let lastCellIndex: number | null = null;
                for (const cell of batch.cells) {
                  lastCellIndex = cell.cellIndex;
                  sink.onCell({
                    runId,
                    cellIndex: cell.cellIndex,
                    metrics: cell.metrics,
                    status: cell.status,
                  });
                }
                sink.onProgress({
                  runId,
                  completedCount: batch.completedCount,
                  total: batch.totalCount,
                  lastCellIndex,
                });
              } else if (tag === SWEEP_FRAME_FINAL_RESULT) {
                const result = decodeSweepFinalResultFrame(buffer);
                finish(() => resolve(result));
              }
            } catch (err) {
              finish(() => reject(mapDesktopError(err)));
            }
          },
          () => {
            if (!settled) {
              finish(() =>
                reject(
                  new ProtocolException(
                    'E_INTERNAL',
                    'Native sweep binary channel ended before final result',
                  ),
                ));
            }
          },
        );
        this.activeChannel = channel;
      } catch (err) {
        finish(() => reject(mapDesktopError(err)));
        return;
      }

      void tauriInvoke('fs01_sweep_start', {
        request,
        onEvent: channel,
        sessionToken: getDesktopSessionToken(),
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
