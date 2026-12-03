import {
  ProtocolException,
  validateSweepRequest,
  type NumericSetupPath,
  type ProtocolError,
  type RevisionToken,
  type SweepCellEvent,
  type SweepEventSink,
  type SweepMetric,
  type SweepRequestV1,
  type SweepResultV1,
  type SweepTrimCell,
} from '@fs01/protocol';
import { TauriBinaryChannel, tauriInvoke, mapDesktopError } from './tauri-ipc';
import { saveNativeSweepParquet, type FileSaveResponse } from './file-dialogs';

export const SWEEP_FRAME_CELL_BATCH = 0x01;
export const SWEEP_FRAME_FINAL_RESULT = 0x02;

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
  readonly physicsConfigHash: string;
  readonly experimentConfigHash: string;
  readonly sweepRequestHash: string;
  readonly seed: number;
  readonly baseRevisions: RevisionToken;
  readonly baseInputEventSeq: number;
  readonly error: ProtocolError | null;
}

const textDecoder = new TextDecoder();

function align8(offset: number): number {
  return (offset + 7) & ~7;
}

function asCellStatus(code: number): SweepCellEvent['status'] {
  if (code === 0 || code === 1 || code === 2 || code === 3 || code === 4 || code === 5) {
    return code;
  }
  return 5;
}

/** Decodes a binary `0x01` cell batch frame sent by `apps/desktop/src-tauri/src/sweep_host.rs`. */
export function decodeSweepCellBatchFrame(buffer: ArrayBuffer): DecodedSweepCellBatch {
  const view = new DataView(buffer);
  if (buffer.byteLength < 16 || view.getUint8(0) !== SWEEP_FRAME_CELL_BATCH) {
    throw new ProtocolException('E_INTERNAL', 'Invalid binary sweep cell batch frame header');
  }
  const cellCount = view.getUint16(2, true);
  const completedCount = view.getUint32(4, true);
  const totalCount = view.getUint32(8, true);
  const metricCount = view.getUint32(12, true);
  const recordBytes = 8 + metricCount * 8;
  const expectedBytes = 16 + cellCount * recordBytes;
  if (buffer.byteLength < expectedBytes) {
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

/** Decodes a binary `0x02` final `SweepResultV1` frame preserving exact IEEE-754 bit patterns. */
export function decodeSweepFinalResultFrame(buffer: ArrayBuffer): SweepResultV1 {
  const view = new DataView(buffer);
  if (buffer.byteLength < 56 || view.getUint8(0) !== SWEEP_FRAME_FINAL_RESULT) {
    throw new ProtocolException('E_INTERNAL', 'Invalid binary sweep final result frame header');
  }

  const statusByte = view.getUint8(1);
  const status: SweepResultV1['status'] =
    statusByte === 0 ? 'completed' : statusByte === 1 ? 'cancelled' : 'failed';
  const nx = view.getUint32(4, true);
  const ny = view.getUint32(8, true);
  const metricCount = view.getUint32(12, true);
  const completedCount = view.getUint32(16, true);
  const totalSteps = view.getUint32(20, true);
  const activeSteps = view.getUint32(24, true);
  const tailSteps = view.getUint32(28, true);
  const sampleStride = view.getUint32(32, true);
  const stepHz = view.getUint32(36, true);
  const durationS = view.getFloat64(40, true);
  const metaLen = view.getUint32(48, true);

  let offset = 56;
  if (offset + metaLen > buffer.byteLength) {
    throw new ProtocolException('E_INTERNAL', 'Truncated sweep final metadata JSON');
  }
  const metaJsonStr = textDecoder.decode(new Uint8Array(buffer, offset, metaLen));
  const meta = JSON.parse(metaJsonStr) as FinalResultMetaJson;
  offset = align8(offset + metaLen);

  const total = nx * ny;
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
  offset = align8(offset + total * 2);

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
  offset = align8(offset + total);

  const metrics: SweepResultV1['metrics'] = new Array(metricCount);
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

  return {
    runId: meta.runId,
    status,
    axes: [
      { ...meta.axes[0], values: xValues },
      { ...meta.axes[1], values: yValues },
    ],
    metrics,
    cellStatus,
    cellTrim,
    physicsConfigHash: meta.physicsConfigHash,
    experimentConfigHash: meta.experimentConfigHash,
    sweepRequestHash: meta.sweepRequestHash,
    durationS,
    stepHz: stepHz as SweepResultV1['stepHz'],
    seed: meta.seed,
    totalSteps,
    activeSteps,
    tailSteps,
    sampleStride,
    completedCount,
    error: meta.error ?? null,
    baseRevisions: meta.baseRevisions,
    baseInputEventSeq: meta.baseInputEventSeq,
  };
}

export interface NativeSweepRunner {
  readonly activeRunId: string | null;
  readonly isDisposed: boolean;
  startSweep(request: SweepRequestV1, sink: SweepEventSink): Promise<SweepResultV1>;
  cancelSweep(runId: string): Promise<void>;
  releaseResult(runId: string): Promise<void>;
  exportParquet(runId: string, suggestedName?: string, directPath?: string): Promise<FileSaveResponse>;
  dispose(): Promise<void>;
}

export interface TauriNativeSweepRunnerOptions {
  /** Maximum time `cancelSweep()` waits for the active run Promise to settle before force-cleaning. */
  readonly cancelSettleTimeoutMs?: number;
}

const DEFAULT_CANCEL_SETTLE_TIMEOUT_MS = 5_000;

/**
 * Tauri v2 `tauri-hybrid` native Rayon sweep runner streaming cell updates and
 * the final `SweepResultV1` over a pure binary `ipc::Channel`.
 */
export class TauriNativeSweepRunner implements NativeSweepRunner {
  private currentRunId: string | null = null;
  private activeChannel: TauriBinaryChannel<ArrayBuffer> | null = null;
  private activePromise: Promise<SweepResultV1> | null = null;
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

  async startSweep(request: SweepRequestV1, sink: SweepEventSink): Promise<SweepResultV1> {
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

    const runPromise = new Promise<SweepResultV1>((resolve, reject) => {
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
              finish(() => reject(new ProtocolException('E_INTERNAL', 'Native sweep binary channel ended before final result')));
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
    await tauriInvoke<boolean>('fs01_sweep_cancel', { runId }).catch(() => false);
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
      await tauriInvoke<boolean>('fs01_sweep_cancel', { runId: run }).catch(() => false);
    }
  }
}
