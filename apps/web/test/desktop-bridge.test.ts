import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FS01_REPLAY_CONTRACT_ID,
  PROTOCOL_ERROR_CODES,
  ProtocolException,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type FeasibilityReportV1,
  type ParameterFeasibilitySliceV1,
  type ParameterRangeSpecV1,
  type SweepCellOutcomeCode,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import { encodeEpisodeBundle } from '../../../packages/protocol/src/episode-bundle';
import { encodeReplayContainer } from '../../../packages/protocol/src/replay-codec';
import {
  HttpDevNativeSweepRunner,
  SWEEP_FINAL_FRAME_VERSION,
  SWEEP_FRAME_CELL_BATCH,
  SWEEP_FRAME_FINAL_RESULT,
  TauriBinaryChannel,
  TauriNativeSweepRunner,
  cancelEpisodeBundleTauri,
  cancelPlantFeasibilityTauri,
  createHttpDevNativeSweepRunnerFactory,
  createTauriAsyncFeasibilityPort,
  decodeEpisodeReplayTauri,
  decodeOpenReplayBinaryResponse,
  decodeSweepCellBatchFrame,
  decodeSweepFinalResultFrame,
  evaluatePlantFeasibilityTauri,
  getDesktopSessionToken,
  getDevSweepEndpoint,
  hasDevSweepEndpoint,
  isTauriDesktop,
  mapDesktopError,
  openNativeReplayFile,
  reportDesktopMilestone,
  saveNativeBinaryFile,
  solveEpisodeBundleTauri,
  tauriListen,
  type NativeSweepRunner,
} from '../src/platform/desktop';
import { resetDesktopSessionTokenForTests } from '../src/platform/desktop/tauri-ipc';
import { createWorkstationEpisodeSolverHost } from '../src/app/composition/platform-ports';
import { createWorkstationStore } from '../src/app/composition/workstation';
import { createSweepController } from '../src/domain/sweep/controller';
import { makeSelfTestReport } from '../../../packages/protocol/test/fixtures';

function installMockTauriInternals() {
  const callbacks = new Map<number, (payload: unknown) => void>();
  let nextId = 1;
  const invokeSpy = vi.fn();

  const internals = {
    invoke: invokeSpy,
    transformCallback: (cb: (payload: unknown) => void, once?: boolean) => {
      const id = nextId++;
      callbacks.set(id, (payload) => {
        if (once) callbacks.delete(id);
        cb(payload);
      });
      return id;
    },
    unregisterCallback: (id: number) => {
      callbacks.delete(id);
    },
  };

  (globalThis as unknown as { window?: Record<string, unknown> }).window = {
    ...(globalThis as unknown as { window?: Record<string, unknown> }).window,
    __TAURI_INTERNALS__: internals,
    location: { protocol: 'tauri:', hostname: 'localhost', search: '' },
  };

  return {
    callbacks,
    invokeSpy,
    emitCallback(id: number, payload: unknown) {
      callbacks.get(id)?.(payload);
    },
  };
}

function uninstallMockTauriInternals() {
  const win = (globalThis as unknown as { window?: Record<string, unknown> }).window;
  if (win) {
    delete win.__TAURI_INTERNALS__;
    delete win.__FS01_DEV_SWEEP_ENDPOINT__;
  }
  delete (globalThis as unknown as Record<string, unknown>).__FS01_DEV_SWEEP_ENDPOINT__;
}

function buildCellBatchFrame(
  completedCount: number,
  totalCount: number,
  cells: ReadonlyArray<{
    readonly cellIndex: number;
    readonly status: number;
    readonly outcome?: number;
    readonly metrics: readonly number[];
  }>,
): ArrayBuffer {
  const metricCount = cells[0]?.metrics.length ?? 0;
  const recordBytes = 8 + metricCount * 8;
  const buf = new ArrayBuffer(16 + cells.length * recordBytes);
  const view = new DataView(buf);
  view.setUint8(0, SWEEP_FRAME_CELL_BATCH);
  view.setUint8(1, 0);
  view.setUint16(2, cells.length, true);
  view.setUint32(4, completedCount, true);
  view.setUint32(8, totalCount, true);
  view.setUint32(12, metricCount, true);
  let off = 16;
  for (const cell of cells) {
    view.setUint32(off, cell.cellIndex, true);
    view.setUint16(off + 4, cell.status, true);
    view.setUint8(off + 6, cell.outcome ?? 0);
    view.setUint8(off + 7, 0);
    off += 8;
    for (let m = 0; m < metricCount; m += 1) {
      view.setFloat64(off + m * 8, cell.metrics[m]!, true);
    }
    off += metricCount * 8;
  }
  return buf;
}

function wrapLengthPrefixedFrames(frames: readonly ArrayBuffer[]): Uint8Array {
  let totalBytes = 0;
  for (const frame of frames) {
    totalBytes += 4 + frame.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let off = 0;
  for (const frame of frames) {
    view.setUint32(off, frame.byteLength, true);
    off += 4;
    out.set(new Uint8Array(frame), off);
    off += frame.byteLength;
  }
  return out;
}

function buildFinalSweepFrameV3(result: SweepResult): ArrayBuffer {
  const nx = result.axes[0].count;
  const ny = result.axes[1].count;
  const total = nx * ny;
  const metricCount = result.metrics.length;
  const metaJson = new TextEncoder().encode(JSON.stringify({
    runId: result.runId,
    axes: [
      { path: result.axes[0].path, start: result.axes[0].start, end: result.axes[0].end, count: nx },
      { path: result.axes[1].path, start: result.axes[1].start, end: result.axes[1].end, count: ny },
    ],
    metrics: result.metrics.map((m) => m.metric),
    inputHash: result.inputHash,
    sweepRequestHash: result.sweepRequestHash,
    seed: result.seed,
    error: result.error,
  }));

  const align8 = (n: number) => (n + 7) & ~7;
  const metaEnd = align8(32 + metaJson.byteLength);
  const axesEnd = metaEnd + (nx + ny) * 8;
  const statusOutcomeEnd = align8(axesEnd + total * 3);
  const trimEnd = align8(statusOutcomeEnd + total * 16 + total);
  const totalBytes = trimEnd + metricCount * total * 8;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  view.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
  view.setUint8(1, result.status === 'completed' ? 0 : result.status === 'cancelled' ? 1 : 2);
  view.setUint16(2, SWEEP_FINAL_FRAME_VERSION, true);
  view.setUint32(4, nx, true);
  view.setUint32(8, ny, true);
  view.setUint32(12, metricCount, true);
  view.setUint32(16, result.completedCount, true);
  view.setUint32(20, result.stepHz, true);
  view.setUint32(24, metaJson.byteLength, true);
  view.setUint32(28, 0, true);
  u8.set(metaJson, 32);

  let off = metaEnd;
  for (let i = 0; i < nx; i += 1) {
    view.setFloat64(off + i * 8, result.axes[0].values[i]!, true);
  }
  off += nx * 8;
  for (let i = 0; i < ny; i += 1) {
    view.setFloat64(off + i * 8, result.axes[1].values[i]!, true);
  }
  off += ny * 8;
  for (let i = 0; i < total; i += 1) {
    view.setUint16(off + i * 2, result.cellStatus[i]!, true);
  }
  off += total * 2;
  for (let i = 0; i < total; i += 1) {
    view.setUint8(off + i, result.cellOutcome[i]!);
  }
  off = statusOutcomeEnd;
  for (let i = 0; i < total; i += 1) {
    view.setFloat64(off + i * 8, result.cellTrim[i]!.achievedLatG, true);
  }
  off += total * 8;
  for (let i = 0; i < total; i += 1) {
    view.setFloat64(off + i * 8, result.cellTrim[i]!.maxLatG, true);
  }
  off += total * 8;
  for (let i = 0; i < total; i += 1) {
    const axle = result.cellTrim[i]!.limitAxle;
    view.setUint8(off + i, axle === 'front' ? 1 : axle === 'rear' ? 2 : 0);
  }
  off = trimEnd;
  for (const series of result.metrics) {
    for (let i = 0; i < total; i += 1) {
      view.setFloat64(off + i * 8, series.values[i]!, true);
    }
    off += total * 8;
  }
  return buf;
}

describe('v0.11.0 Tauri Desktop Hybrid Bridge', () => {
  afterEach(() => {
    uninstallMockTauriInternals();
    vi.restoreAllMocks();
  });

  it('TauriBinaryChannel delivers out-of-order packets in index order and unregisters on end', () => {
    const mock = installMockTauriInternals();
    expect(isTauriDesktop()).toBe(true);

    const received: number[] = [];
    let ended = false;
    const ch = new TauriBinaryChannel<number>(
      (msg) => received.push(msg),
      () => { ended = true; },
    );

    expect(ch.toJSON()).toBe(`__CHANNEL__:${ch.id}`);
    expect(mock.callbacks.has(ch.id)).toBe(true);

    mock.emitCallback(ch.id, { index: 2, message: 200 });
    expect(received).toEqual([]);
    mock.emitCallback(ch.id, { index: 0, message: 100 });
    expect(received).toEqual([100]);
    mock.emitCallback(ch.id, { index: 3, end: true });
    expect(ended).toBe(false);
    mock.emitCallback(ch.id, { index: 1, message: 150 });
    expect(received).toEqual([100, 150, 200]);
    expect(ended).toBe(true);
    expect(mock.callbacks.has(ch.id)).toBe(false);
  });

  it('TauriBinaryChannel surfaces explicit E_INTERNAL stall error and closes when a head-of-line gap never resolves', async () => {
    const mock = installMockTauriInternals();
    const received: number[] = [];
    let ended = false;
    let resolveErr!: (err: ProtocolException) => void;
    const errPromise = new Promise<ProtocolException>((resolve) => {
      resolveErr = resolve;
    });
    const onerror = vi.fn((err: ProtocolException) => {
      resolveErr(err);
    });

    const ch = new TauriBinaryChannel<number>(
      (msg) => received.push(msg),
      () => { ended = true; },
      { onerror, gapTimeoutMs: 40 },
    );

    mock.emitCallback(ch.id, { index: 0, message: 100 });
    mock.emitCallback(ch.id, { index: 2, message: 200 });
    mock.emitCallback(ch.id, { index: 3, end: true });
    expect(received).toEqual([100]);
    expect(ended).toBe(false);
    expect(mock.callbacks.has(ch.id)).toBe(true);

    const err = await errPromise;
    expect(onerror).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ProtocolException);
    expect(err.code).toBe('E_INTERNAL');
    expect(err.message).toContain('packet index 1');
    expect(err.details).toMatchObject({
      stalled: true,
      channelId: ch.id,
      missingIndex: 1,
      pendingCount: 2,
      hasQueuedEnd: true,
      gapTimeoutMs: 40,
    });
    expect(ch.error).toBe(err);
    expect(ended).toBe(false);
    expect(mock.callbacks.has(ch.id)).toBe(false);

    mock.emitCallback(ch.id, { index: 1, message: 150 });
    expect(received).toEqual([100]);
  });

  it('TauriBinaryChannel falls back to onend and records stall error when onerror is unset', async () => {
    const mock = installMockTauriInternals();
    const received: number[] = [];
    let resolveEnded!: () => void;
    const endedPromise = new Promise<void>((resolve) => {
      resolveEnded = resolve;
    });

    const ch = new TauriBinaryChannel<number>(
      (msg) => received.push(msg),
      () => { resolveEnded(); },
      { gapTimeoutMs: 40 },
    );

    mock.emitCallback(ch.id, { index: 1, message: 200 });
    mock.emitCallback(ch.id, { index: 2, end: true });

    await endedPromise;
    expect(received).toEqual([]);
    expect(ch.error).toBeInstanceOf(ProtocolException);
    expect(ch.error?.code).toBe('E_INTERNAL');
    expect(ch.error?.details).toMatchObject({
      stalled: true,
      channelId: ch.id,
      missingIndex: 0,
      pendingCount: 2,
      hasQueuedEnd: true,
      gapTimeoutMs: 40,
    });
    expect(mock.callbacks.has(ch.id)).toBe(false);
  });

  it('TauriBinaryChannel disarms and resets its gap watchdog when missing indices arrive before timeout', async () => {
    const mock = installMockTauriInternals();
    const received: number[] = [];
    let ended = false;
    const errors: ProtocolException[] = [];

    const ch = new TauriBinaryChannel<number>(
      (msg) => received.push(msg),
      () => { ended = true; },
      {
        onerror: (err) => { errors.push(err); },
        gapTimeoutMs: 200,
      },
    );

    mock.emitCallback(ch.id, { index: 1, message: 10 });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    mock.emitCallback(ch.id, { index: 0, message: 0 });
    mock.emitCallback(ch.id, { index: 3, message: 30 });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    mock.emitCallback(ch.id, { index: 2, message: 20 });
    mock.emitCallback(ch.id, { index: 4, end: true });

    expect(received).toEqual([0, 10, 20, 30]);
    expect(ended).toBe(true);
    expect(mock.callbacks.has(ch.id)).toBe(false);

    await new Promise<void>((resolve) => setTimeout(resolve, 230));
    expect(errors).toEqual([]);
    expect(ch.error).toBeNull();
  });

  it('reportDesktopMilestone forwards smoke-* step milestones with optional timeoutMs and swallows rejections', async () => {
    const mock = installMockTauriInternals();
    const record = {
      spawnToShellReadyMs: 120,
      spawnToAppReadyMs: 240,
      webShellReadyMs: 100,
      webAppReadyMs: 210,
      transport: 'tauri-hybrid',
      backend: 'webgl2',
      deferredNoHwGpu: true,
      gpuAdapterInfo: 'SwiftShader',
    };
    mock.invokeSpy.mockResolvedValueOnce(record);

    const res = await reportDesktopMilestone(
      { milestone: 'smoke-sweep-start', webElapsedMs: 315.5 },
      { timeoutMs: 2_000 },
    );
    expect(res).toEqual(record);
    expect(mock.invokeSpy).toHaveBeenCalledWith(
      'fs01_report_milestone',
      { payload: { milestone: 'smoke-sweep-start', webElapsedMs: 315.5 } },
      undefined,
    );

    mock.invokeSpy.mockRejectedValueOnce(new Error('ipc unavailable'));
    const failed = await reportDesktopMilestone(
      { milestone: 'smoke-error:test', webElapsedMs: 320 },
      { timeoutMs: 2_000 },
    );
    expect(failed).toBeNull();
  });

  it('decodes binary sweep cell batch and v3 final SweepResult preserving orthogonal outcome and NaN bits', () => {
    const batchBuf = new ArrayBuffer(16 + 8 + 2 * 8);
    const bv = new DataView(batchBuf);
    bv.setUint8(0, SWEEP_FRAME_CELL_BATCH);
    bv.setUint16(2, 1, true);
    bv.setUint32(4, 3, true);
    bv.setUint32(8, 4, true);
    bv.setUint32(12, 2, true);
    bv.setUint32(16, 2, true);
    bv.setUint16(20, 0, true);
    bv.setUint8(22, 4);
    bv.setUint8(23, 0);
    bv.setFloat64(24, 42.25, true);
    bv.setFloat64(32, Number.NaN, true);

    const batch = decodeSweepCellBatchFrame(batchBuf);
    expect(batch.completedCount).toBe(3);
    expect(batch.totalCount).toBe(4);
    expect(batch.cells).toHaveLength(1);
    expect(batch.cells[0]!.cellIndex).toBe(2);
    expect(batch.cells[0]!.outcome).toBe(4);
    expect(batch.cells[0]!.metrics[0]).toBe(42.25);
    expect(Number.isNaN(batch.cells[0]!.metrics[1])).toBe(true);

    const expected: SweepResult = {
      runId: 'native-run-1',
      status: 'completed',
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 2, values: [1100, 1900] },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 2, values: [1200, 2000] },
      ],
      metrics: [
        { metric: 'cplvN', values: new Float64Array([101.5, 102.5, Number.NaN, 104.5]) },
        { metric: 'settlingTimeS', values: new Float64Array([0.65, Number.NaN, Number.NaN, 0.91]) },
        { metric: 'trimLatGAbs', values: new Float64Array([1.5, 1.6, Number.NaN, 1.7]) },
        { metric: 'peakSteerCorrectionDeg', values: new Float64Array([1.2, 8.4, Number.NaN, 0.5]) },
        { metric: 'peakLateralDriftM', values: new Float64Array([0.08, 1.45, Number.NaN, 0.03]) },
      ],
      cellStatus: new Uint16Array([0, 0, 1, 0]),
      cellOutcome: new Uint8Array([0, 4, 5, 1]),
      cellTrim: [
        { achievedLatG: 1.5, maxLatG: 2.1, limitAxle: 'front' },
        { achievedLatG: 1.6, maxLatG: 2.2, limitAxle: 'rear' },
        { achievedLatG: Number.NaN, maxLatG: Number.NaN, limitAxle: null },
        { achievedLatG: 1.7, maxLatG: 2.3, limitAxle: null },
      ],
      inputHash: 'a'.repeat(64),
      sweepRequestHash: 'c'.repeat(64),
      stepHz: 500,
      seed: 0,
      completedCount: 4,
      error: null,
    };

    const encoded = buildFinalSweepFrameV3(expected);
    const decoded = decodeSweepFinalResultFrame(encoded);
    expect(decoded.runId).toBe('native-run-1');
    expect(decoded.status).toBe('completed');
    expect(decoded.inputHash).toBe('a'.repeat(64));
    expect(Array.from(decoded.cellStatus)).toEqual([0, 0, 1, 0]);
    expect(Array.from(decoded.cellOutcome)).toEqual([0, 4, 5, 1]);
    expect(decoded.cellTrim[0]!.limitAxle).toBe('front');
    expect(decoded.cellTrim[1]!.limitAxle).toBe('rear');
    expect(decoded.cellTrim[2]!.limitAxle).toBeNull();
    expect(Number.isNaN(decoded.cellTrim[2]!.achievedLatG)).toBe(true);
    expect(decoded.metrics[0]!.values[0]).toBe(101.5);
    expect(Number.isNaN(decoded.metrics[0]!.values[2])).toBe(true);
    expect(decoded.metrics[1]!.metric).toBe('settlingTimeS');
    expect(Number.isNaN(decoded.metrics[1]!.values[1])).toBe(true);
    expect(Number.isNaN(decoded.metrics[1]!.values[2])).toBe(true);
    expect(decoded.metrics[1]!.values[3]).toBe(0.91);
    expect(decoded.metrics[2]!.metric).toBe('trimLatGAbs');
    expect(decoded.metrics[3]!.metric).toBe('peakSteerCorrectionDeg');
    expect(decoded.metrics[3]!.values[1]).toBe(8.4);
    expect(decoded.metrics[4]!.metric).toBe('peakLateralDriftM');
    expect(decoded.metrics[4]!.values[1]).toBe(1.45);
  });

  it('rejects malformed 0x01 binary sweep cell batch frames immediately with E_BAD_MESSAGE', () => {
    const expectBadMessage = (fn: () => unknown) => {
      let caught: unknown = null;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProtocolException);
      expect((caught as ProtocolException).code).toBe('E_BAD_MESSAGE');
    };

    const makeBatchHeader = (
      cellCount: number,
      completedCount: number,
      totalCount: number,
      metricCount: number,
      byteLength = 16,
    ): ArrayBuffer => {
      const buf = new ArrayBuffer(byteLength);
      const view = new DataView(buf);
      view.setUint8(0, SWEEP_FRAME_CELL_BATCH);
      view.setUint8(1, 0);
      view.setUint16(2, cellCount, true);
      view.setUint32(4, completedCount, true);
      view.setUint32(8, totalCount, true);
      view.setUint32(12, metricCount, true);
      return buf;
    };

    expectBadMessage(() => decodeSweepCellBatchFrame(new ArrayBuffer(15)));

    const wrongTag = makeBatchHeader(0, 0, 4, 1);
    new DataView(wrongTag).setUint8(0, SWEEP_FRAME_FINAL_RESULT);
    expectBadMessage(() => decodeSweepCellBatchFrame(wrongTag));

    expectBadMessage(() => decodeSweepCellBatchFrame(makeBatchHeader(0, 0, 0, 1)));
    expectBadMessage(() => decodeSweepCellBatchFrame(makeBatchHeader(0, 0, 4, 0)));
    expectBadMessage(() => decodeSweepCellBatchFrame(makeBatchHeader(0, 0, 4, 65)));
    expectBadMessage(() => decodeSweepCellBatchFrame(makeBatchHeader(0, 5, 4, 1)));

    const cellCountExceedsTotal = buildCellBatchFrame(4, 4, [
      { cellIndex: 0, status: 0, metrics: [1.0] },
      { cellIndex: 1, status: 0, metrics: [2.0] },
    ]);
    new DataView(cellCountExceedsTotal).setUint32(8, 1, true);
    new DataView(cellCountExceedsTotal).setUint32(4, 1, true);
    expectBadMessage(() => decodeSweepCellBatchFrame(cellCountExceedsTotal));

    const cellCountExceedsCompleted = buildCellBatchFrame(1, 4, [
      { cellIndex: 0, status: 0, metrics: [1.0] },
      { cellIndex: 1, status: 0, metrics: [2.0] },
    ]);
    expectBadMessage(() => decodeSweepCellBatchFrame(cellCountExceedsCompleted));

    const validSingle = buildCellBatchFrame(1, 4, [{ cellIndex: 0, status: 0, metrics: [1.0, 2.0] }]);
    expectBadMessage(() => decodeSweepCellBatchFrame(validSingle.slice(0, validSingle.byteLength - 4)));

    const trailingBytes = new ArrayBuffer(validSingle.byteLength + 8);
    new Uint8Array(trailingBytes).set(new Uint8Array(validSingle));
    expectBadMessage(() => decodeSweepCellBatchFrame(trailingBytes));

    const indexEqualsTotal = buildCellBatchFrame(1, 4, [{ cellIndex: 4, status: 0, metrics: [1.0] }]);
    expectBadMessage(() => decodeSweepCellBatchFrame(indexEqualsTotal));

    const indexAboveTotal = buildCellBatchFrame(1, 4, [{ cellIndex: 99, status: 0, metrics: [1.0] }]);
    expectBadMessage(() => decodeSweepCellBatchFrame(indexAboveTotal));

    const duplicateCellIndex = buildCellBatchFrame(2, 4, [
      { cellIndex: 2, status: 0, metrics: [1.0, 2.0] },
      { cellIndex: 2, status: 1, metrics: [3.0, 4.0] },
    ]);
    expectBadMessage(() => decodeSweepCellBatchFrame(duplicateCellIndex));

    const unknownStatusSix = buildCellBatchFrame(1, 4, [{ cellIndex: 0, status: 6, metrics: [1.0] }]);
    expectBadMessage(() => decodeSweepCellBatchFrame(unknownStatusSix));

    const unknownStatusMax = buildCellBatchFrame(1, 4, [{ cellIndex: 0, status: 0xffff, metrics: [1.0] }]);
    expectBadMessage(() => decodeSweepCellBatchFrame(unknownStatusMax));

    const unknownOutcomeEight = buildCellBatchFrame(1, 4, [{ cellIndex: 0, status: 0, outcome: 8, metrics: [1.0] }]);
    expectBadMessage(() => decodeSweepCellBatchFrame(unknownOutcomeEight));

    const unknownOutcomePending = buildCellBatchFrame(1, 4, [{ cellIndex: 0, status: 3, outcome: 255, metrics: [Number.NaN] }]);
    expectBadMessage(() => decodeSweepCellBatchFrame(unknownOutcomePending));

    const posInfMetric = buildCellBatchFrame(1, 4, [
      { cellIndex: 0, status: 0, metrics: [Number.POSITIVE_INFINITY] },
    ]);
    expectBadMessage(() => decodeSweepCellBatchFrame(posInfMetric));

    const negInfMetric = buildCellBatchFrame(1, 4, [
      { cellIndex: 0, status: 2, outcome: 7, metrics: [Number.NEGATIVE_INFINITY] },
    ]);
    expectBadMessage(() => decodeSweepCellBatchFrame(negInfMetric));

    for (const badPair of [
      { status: 0, outcome: 5 },
      { status: 0, outcome: 6 },
      { status: 0, outcome: 7 },
      { status: 1, outcome: 0 },
      { status: 1, outcome: 4 },
      { status: 1, outcome: 7 },
      { status: 2, outcome: 0 },
      { status: 2, outcome: 5 },
      { status: 3, outcome: 0 },
      { status: 4, outcome: 0 },
      { status: 4, outcome: 5 },
      { status: 5, outcome: 0 },
      { status: 5, outcome: 7 },
    ]) {
      const badComboBatch = buildCellBatchFrame(1, 4, [
        { cellIndex: 0, status: badPair.status, outcome: badPair.outcome, metrics: [Number.NaN] },
      ]);
      expectBadMessage(() => decodeSweepCellBatchFrame(badComboBatch));
    }

    const progressOnly = decodeSweepCellBatchFrame(makeBatchHeader(0, 0, 4, 1));
    expect(progressOnly.completedCount).toBe(0);
    expect(progressOnly.totalCount).toBe(4);
    expect(progressOnly.metricCount).toBe(1);
    expect(progressOnly.cells).toEqual([]);

    const allValidStatuses = decodeSweepCellBatchFrame(
      buildCellBatchFrame(8, 8, [
        { cellIndex: 0, status: 0, outcome: 0, metrics: [1.0] },
        { cellIndex: 1, status: 0, outcome: 1, metrics: [1.5] },
        { cellIndex: 2, status: 0, outcome: 2, metrics: [2.0] },
        { cellIndex: 3, status: 0, outcome: 3, metrics: [2.5] },
        { cellIndex: 4, status: 0, outcome: 4, metrics: [3.0] },
        { cellIndex: 5, status: 1, outcome: 5, metrics: [Number.NaN] },
        { cellIndex: 6, status: 4, outcome: 6, metrics: [Number.NaN] },
        { cellIndex: 7, status: 2, outcome: 7, metrics: [Number.NaN] },
      ]),
    );
    expect(allValidStatuses.cells.map((c) => c.status)).toEqual([0, 0, 0, 0, 0, 1, 4, 2]);
    expect(allValidStatuses.cells.map((c) => c.outcome)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('rejects malformed 0x02 binary sweep final result frames immediately with E_BAD_MESSAGE', async () => {
    const expectBadMessage = (fn: () => unknown) => {
      let caught: unknown = null;
      try {
        fn();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ProtocolException);
      expect((caught as ProtocolException).code).toBe('E_BAD_MESSAGE');
    };

    const makeValidFinal = (): SweepResult => ({
      runId: 'final-bounds-1',
      status: 'completed',
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 2, values: [1100, 1900] },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 2, values: [1200, 2000] },
      ],
      metrics: [
        { metric: 'cplvN', values: new Float64Array([101.5, 102.5, Number.NaN, 104.5]) },
        { metric: 'settlingTimeS', values: new Float64Array([0.65, Number.NaN, Number.NaN, 0.91]) },
      ],
      cellStatus: new Uint16Array([0, 0, 1, 0]),
      cellOutcome: new Uint8Array([0, 4, 5, 1]),
      cellTrim: [
        { achievedLatG: 1.5, maxLatG: 2.1, limitAxle: 'front' },
        { achievedLatG: 1.6, maxLatG: 2.2, limitAxle: 'rear' },
        { achievedLatG: Number.NaN, maxLatG: Number.NaN, limitAxle: null },
        { achievedLatG: 1.7, maxLatG: 2.3, limitAxle: null },
      ],
      inputHash: 'a'.repeat(64),
      sweepRequestHash: 'c'.repeat(64),
      stepHz: 500,
      seed: 0,
      completedCount: 4,
      error: null,
    });

    const baseFrame = buildFinalSweepFrameV3(makeValidFinal());
    const cloneFrame = () => baseFrame.slice(0);
    const align8 = (n: number) => (n + 7) & ~7;
    const baseView = new DataView(baseFrame);
    const metaLen = baseView.getUint32(24, true);
    const metaEnd = align8(32 + metaLen);
    const axesEnd = metaEnd + (2 + 2) * 8;
    const outcomeOff = axesEnd + 4 * 2;
    const statusEnd = align8(axesEnd + 4 * 3);
    const trimEnd = align8(statusEnd + 4 * 16 + 4);

    expectBadMessage(() => decodeSweepFinalResultFrame(new ArrayBuffer(31)));

    const badTag = cloneFrame();
    new DataView(badTag).setUint8(0, SWEEP_FRAME_CELL_BATCH);
    expectBadMessage(() => decodeSweepFinalResultFrame(badTag));

    const badFinalStatus = cloneFrame();
    new DataView(badFinalStatus).setUint8(1, 3);
    expectBadMessage(() => decodeSweepFinalResultFrame(badFinalStatus));

    const badVersion = cloneFrame();
    new DataView(badVersion).setUint16(2, 2, true);
    let versionErr: unknown = null;
    try {
      decodeSweepFinalResultFrame(badVersion);
    } catch (err) {
      versionErr = err;
    }
    expect(versionErr).toBeInstanceOf(ProtocolException);
    expect((versionErr as ProtocolException).code).toBe('E_PROTOCOL_VERSION');

    const zeroNx = cloneFrame();
    new DataView(zeroNx).setUint32(4, 0, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(zeroNx));

    const zeroNy = cloneFrame();
    new DataView(zeroNy).setUint32(8, 0, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(zeroNy));

    const zeroMetricCount = cloneFrame();
    new DataView(zeroMetricCount).setUint32(12, 0, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(zeroMetricCount));

    const hugeMetricCount = cloneFrame();
    new DataView(hugeMetricCount).setUint32(12, 65, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(hugeMetricCount));

    const completedExceedsTotal = cloneFrame();
    new DataView(completedExceedsTotal).setUint32(16, 5, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(completedExceedsTotal));

    const completedUnderTotal = cloneFrame();
    new DataView(completedUnderTotal).setUint32(16, 3, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(completedUnderTotal));

    expectBadMessage(() => decodeSweepFinalResultFrame(baseFrame.slice(0, baseFrame.byteLength - 4)));

    const trailingBytes = new ArrayBuffer(baseFrame.byteLength + 8);
    new Uint8Array(trailingBytes).set(new Uint8Array(baseFrame));
    expectBadMessage(() => decodeSweepFinalResultFrame(trailingBytes));

    const zeroMetaLen = cloneFrame();
    new DataView(zeroMetaLen).setUint32(24, 0, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(zeroMetaLen));

    const corruptMetaJson = cloneFrame();
    new Uint8Array(corruptMetaJson)[32] = 0x58;
    expectBadMessage(() => decodeSweepFinalResultFrame(corruptMetaJson));

    const badMetaCounts = makeValidFinal();
    const badMetaFrame = buildFinalSweepFrameV3({
      ...badMetaCounts,
      axes: [
        { ...badMetaCounts.axes[0], count: 1, values: [1100] },
        badMetaCounts.axes[1],
      ],
      metrics: [
        { metric: 'cplvN', values: new Float64Array([101.5, 102.5]) },
        { metric: 'settlingTimeS', values: new Float64Array([0.65, 0.72]) },
      ],
      cellStatus: new Uint16Array([0, 0]),
      cellOutcome: new Uint8Array([0, 0]),
      cellTrim: [
        { achievedLatG: 1.5, maxLatG: 2.1, limitAxle: 'front' },
        { achievedLatG: 1.6, maxLatG: 2.2, limitAxle: 'rear' },
      ],
      completedCount: 2,
    });
    expectBadMessage(() => decodeSweepFinalResultFrame(badMetaFrame));

    const unknownCellStatus = cloneFrame();
    new DataView(unknownCellStatus).setUint16(axesEnd + 2, 6, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(unknownCellStatus));

    const unknownCellStatusMax = cloneFrame();
    new DataView(unknownCellStatusMax).setUint16(axesEnd, 0xffff, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(unknownCellStatusMax));

    const cancelledInCompleted = cloneFrame();
    new DataView(cancelledInCompleted).setUint16(axesEnd + 4, 3, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(cancelledInCompleted));

    const unknownOutcome = cloneFrame();
    new DataView(unknownOutcome).setUint8(outcomeOff + 1, 8);
    expectBadMessage(() => decodeSweepFinalResultFrame(unknownOutcome));

    const pendingOutcomeInCompleted = cloneFrame();
    new DataView(pendingOutcomeInCompleted).setUint8(outcomeOff + 2, 255);
    expectBadMessage(() => decodeSweepFinalResultFrame(pendingOutcomeInCompleted));

    const okWithTrimOutcome = cloneFrame();
    new DataView(okWithTrimOutcome).setUint8(outcomeOff + 0, 5);
    expectBadMessage(() => decodeSweepFinalResultFrame(okWithTrimOutcome));

    const trimWithSettledOutcome = cloneFrame();
    new DataView(trimWithSettledOutcome).setUint8(outcomeOff + 2, 0);
    expectBadMessage(() => decodeSweepFinalResultFrame(trimWithSettledOutcome));

    const cancelledWithSettledOutcome = cloneFrame();
    new DataView(cancelledWithSettledOutcome).setUint8(1, 1);
    new DataView(cancelledWithSettledOutcome).setUint16(axesEnd + 4, 3, true);
    new DataView(cancelledWithSettledOutcome).setUint8(outcomeOff + 2, 0);
    expectBadMessage(() => decodeSweepFinalResultFrame(cancelledWithSettledOutcome));

    const cancelledWithInvalidPending = cloneFrame();
    new DataView(cancelledWithInvalidPending).setUint8(1, 1);
    new DataView(cancelledWithInvalidPending).setUint16(axesEnd + 4, 4, true);
    new DataView(cancelledWithInvalidPending).setUint8(outcomeOff + 2, 255);
    expectBadMessage(() => decodeSweepFinalResultFrame(cancelledWithInvalidPending));

    const finiteSettlingOnDeparted = cloneFrame();
    new DataView(finiteSettlingOnDeparted).setFloat64(trimEnd + 4 * 8 + 1 * 8, 5.0, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(finiteSettlingOnDeparted));

    const unknownLimitAxleThree = cloneFrame();
    new DataView(unknownLimitAxleThree).setUint8(statusEnd + 4 * 16 + 1, 3);
    expectBadMessage(() => decodeSweepFinalResultFrame(unknownLimitAxleThree));

    const unknownLimitAxleMax = cloneFrame();
    new DataView(unknownLimitAxleMax).setUint8(statusEnd + 4 * 16 + 2, 255);
    expectBadMessage(() => decodeSweepFinalResultFrame(unknownLimitAxleMax));

    const nonFiniteX = cloneFrame();
    new DataView(nonFiniteX).setFloat64(metaEnd, Number.NaN, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(nonFiniteX));

    const nonFiniteY = cloneFrame();
    new DataView(nonFiniteY).setFloat64(metaEnd + 2 * 8, Number.POSITIVE_INFINITY, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(nonFiniteY));

    const nanOkTrim = cloneFrame();
    new DataView(nanOkTrim).setFloat64(statusEnd, Number.NaN, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(nanOkTrim));

    const infFailedTrim = cloneFrame();
    new DataView(infFailedTrim).setFloat64(statusEnd + 4 * 8 + 2 * 8, Number.POSITIVE_INFINITY, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(infFailedTrim));

    const nanOkMetric = cloneFrame();
    new DataView(nanOkMetric).setFloat64(trimEnd, Number.NaN, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(nanOkMetric));

    const infFailedMetric = cloneFrame();
    new DataView(infFailedMetric).setFloat64(trimEnd + 2 * 8, Number.NEGATIVE_INFINITY, true);
    expectBadMessage(() => decodeSweepFinalResultFrame(infFailedMetric));

    const mock = installMockTauriInternals();
    const runner = new TauriNativeSweepRunner();
    const onCellSpy = vi.fn();
    const onProgressSpy = vi.fn();
    const malformedBatch = buildCellBatchFrame(1, 256, [{ cellIndex: 0, status: 7, metrics: [1.0] }]);
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          mock.emitCallback(ch.id, { index: 0, message: malformedBatch });
        }, 5);
        return { runId: 'malformed-stream-1', totalCells: 256, backend: 'tauri-hybrid-rayon' };
      }
      return true;
    });
    const req: SweepRequest = {
      runId: 'malformed-stream-1',
      base: createDefaultPhysicsInputV1(),
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 16 },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 16 },
      ],
      metrics: ['cplvN'],
      stepHz: 500,
      seed: 0,
    };
    await expect(
      runner.startSweep(req, { onCell: onCellSpy, onProgress: onProgressSpy }),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BAD_MESSAGE',
    });
    expect(onCellSpy).not.toHaveBeenCalled();
    expect(onProgressSpy).not.toHaveBeenCalled();
    await runner.dispose();
  });

  it('createSweepController uses native runner, applies cell patches to SetupV1, and exports Parquet', async () => {
    const baseInput = createDefaultPhysicsInputV1();
    const appliedPatches: Array<Partial<typeof baseInput.setup>> = [];

    const mockNativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      async startSweep(req, sink) {
        const total = req.axes[0].count * req.axes[1].count;
        const metrics = req.metrics.map((metric, mIdx) => ({
          metric,
          values: Float64Array.from({ length: total }, (_, i) => 100 + mIdx + i * 0.1),
        }));
        sink?.onCell?.({ runId: req.runId, cellIndex: 0, metrics: metrics.map((m) => m.values[0]!), status: 0 });
        sink?.onProgress?.({ runId: req.runId, completedCount: total, total, lastCellIndex: total - 1 });
        return {
          runId: req.runId,
          status: 'completed',
          axes: [
            { ...req.axes[0], values: Array.from({ length: req.axes[0].count }, (_, i) => req.axes[0].start + i) },
            { ...req.axes[1], values: Array.from({ length: req.axes[1].count }, (_, i) => req.axes[1].start + i) },
          ],
          metrics,
          cellStatus: new Uint16Array(total),
          cellOutcome: new Uint8Array(total),
          cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
          inputHash: 'p'.repeat(64),
          sweepRequestHash: 's'.repeat(64),
          stepHz: req.stepHz,
          seed: req.seed,
          completedCount: total,
          error: null,
        };
      },
      async cancelSweep() {},
      async releaseResult() {},
      async exportParquet() {
        return { saved: true, path: '/tmp/test.parquet', byteLength: 4096 };
      },
      async dispose() {},
    };

    const controller = createSweepController(
      {
        getPhysicsInput: () => baseInput,
        applySetupPatch: (patch) => {
          appliedPatches.push(patch);
        },
        showToast: () => undefined,
      },
      {
        nativeSweepRunner: mockNativeRunner,
      },
    );

    expect(controller.hasNativeSweep).toBe(true);
    controller.setGridSize('16x16');
    const res = await controller.startSweep();
    expect(res?.status).toBe('completed');

    const summary = await controller.applyCell(1, 2);
    expect(summary).not.toBeNull();
    expect(summary!.ix).toBe(1);
    expect(summary!.iy).toBe(2);
    expect(appliedPatches).toHaveLength(1);

    const parquet = await controller.exportParquet('demo.parquet', '/tmp/test.parquet');
    expect(parquet.saved).toBe(true);
    await controller.dispose();
  });

  it('enforces InvokeBody::Raw binary file I/O with FS01RPL6 magic and rejects .parquet open with E_UNSUPPORTED', async () => {
    const mock = installMockTauriInternals();

    mock.invokeSpy.mockResolvedValueOnce({ saved: true, path: '/tmp/out.fs01replay', byteLength: 12 });
    const rawPayload = new Uint8Array([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x36, 1, 2, 3, 4]);
    const saved = await saveNativeBinaryFile('fs01replay', rawPayload, 'demo.fs01replay');
    expect(saved.saved).toBe(true);
    const [cmd, body, opts] = mock.invokeSpy.mock.calls[0]!;
    expect(cmd).toBe('fs01_save_binary_file');
    expect(body).toBeInstanceOf(Uint8Array);
    expect((opts as { headers: Record<string, string> }).headers['x-fs01-format']).toBe('fs01replay');

    const nameBytes = new TextEncoder().encode('clip.fs01replay');
    const openBuf = new ArrayBuffer(5 + nameBytes.byteLength + rawPayload.byteLength);
    const ov = new DataView(openBuf);
    ov.setUint8(0, 0);
    ov.setUint32(1, nameBytes.byteLength, true);
    new Uint8Array(openBuf, 5, nameBytes.byteLength).set(nameBytes);
    new Uint8Array(openBuf, 5 + nameBytes.byteLength).set(rawPayload);
    const parsed = decodeOpenReplayBinaryResponse(openBuf);
    expect(parsed.cancelled).toBe(false);
    expect(parsed.fileName).toBe('clip.fs01replay');
    expect(parsed.data?.byteLength).toBe(rawPayload.byteLength);

    mock.invokeSpy.mockRejectedValueOnce({
      code: 'E_UNSUPPORTED',
      message: 'Contract forbids opening .parquet as replay',
      fatal: false,
    });
    await expect(openNativeReplayFile('/tmp/bad.parquet')).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_UNSUPPORTED',
    });
  });

  it('wires Tauri v2 episode and FS01RPL6 decode IPC commands cleanly', async () => {
    const mock = installMockTauriInternals();
    const input = createDefaultPhysicsInputV1();
    const fs02Buffer = encodeEpisodeBundle({
      episodeEpoch: 7,
      sourceKind: 'live-experiment',
      mode: 'steady_trim',
      stepHz: 500,
      sampleHz: 100,
      tracks: [
        {
          id: 'active',
          label: 'Active',
          sampleCount: 1,
          activeExcitationDurationS: 0,
          totalDurationS: 0,
          terminationKind: 'steady_point',
          settlingTimeS: null,
          truncatedDistanceM: null,
          divergedAtSample: null,
          failureReason: null,
          geometrySnapshot: compileTrackGeometrySnapshot(input),
          staticFeatures: null,
          summary: null,
          framesF64: new Float64Array(174),
          telemetryF64: new Float64Array(87),
        },
      ],
    });

    const replayBuffer = encodeReplayContainer(
      {
        formatMajor: 3,
        formatMinor: 0,
        contract: FS01_REPLAY_CONTRACT_ID,
        appVersion: '0.11.0',
        createdAt: '2026-12-09T00:00:00.000Z',
        stepHz: 500,
        sampleHz: 100,
        seed: 0,
        input,
        inputHash: 'a'.repeat(64),
        terminationKind: 'steady_point',
        activeExcitationDurationS: 0,
        totalDurationS: 0,
        settlingTimeS: null,
        sampleCount: 1,
        thermalModel: 'brake-disc-v1',
        initialTrim: null,
        staticFeatures: null,
        summary: null,
      },
      fs02Buffer,
    );

    mock.invokeSpy.mockImplementation(async (cmd: string) => {
      if (cmd === 'fs01_solve_episode_bundle' || cmd === 'fs01_decode_episode_replay') {
        return fs02Buffer.slice(0);
      }
      if (cmd === 'fs01_cancel_episode_bundle') {
        return true;
      }
      return null;
    });

    const req: EpisodeSolveRequest = {
      episodeEpoch: 7,
      tracks: [{ id: 'active', label: 'Active', vehicle: input.vehicle, setup: input.setup }],
      boundary: input.boundary,
      excitation: null,
      stepHz: 500,
      seed: 0,
      chunkSamples: 32,
    };
    const bundle: EpisodeBundleV2 = await solveEpisodeBundleTauri(req);
    expect(bundle.version).toBe(3);
    expect(bundle.episodeEpoch).toBe(7);
    expect(bundle.tracks[0]!.terminationKind).toBe('steady_point');

    const cancelled = await cancelEpisodeBundleTauri(7);
    expect(cancelled).toBe(true);

    const decoded = await decodeEpisodeReplayTauri({
      episodeEpoch: 7,
      data: replayBuffer.slice(0),
      fileName: 'tauri-clip.fs01replay',
    });
    expect(decoded.version).toBe(3);
    expect(decoded.episodeEpoch).toBe(7);

    const token = getDesktopSessionToken();
    expect(token.length).toBeGreaterThan(8);
    const solveCall = mock.invokeSpy.mock.calls.find(([cmd]) => cmd === 'fs01_solve_episode_bundle');
    expect((solveCall?.[1] as Record<string, unknown>)?.sessionToken).toBe(token);
    const cancelCall = mock.invokeSpy.mock.calls.find(([cmd]) => cmd === 'fs01_cancel_episode_bundle');
    expect((cancelCall?.[1] as Record<string, unknown>)?.sessionToken).toBe(token);
    const decodeCall = mock.invokeSpy.mock.calls.find(([cmd]) => cmd === 'fs01_decode_episode_replay');
    expect(((decodeCall?.[2] as { headers?: Record<string, string> })?.headers ?? {})['x-fs01-session-token']).toBe(token);

    resetDesktopSessionTokenForTests();
    const rotated = getDesktopSessionToken();
    expect(rotated).not.toBe(token);
  });

  it('TauriNativeSweepRunner streams cell batches and resolves final v2 result over binary channel', async () => {
    const mock = installMockTauriInternals();
    const baseInput = createDefaultPhysicsInputV1();
    const runner = new TauriNativeSweepRunner();

    const req: SweepRequest = {
      runId: 'stream-1',
      base: baseInput,
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 16 },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 16 },
      ],
      metrics: ['cplvN', 'settlingTimeS'],
      stepHz: 500,
      seed: 0,
    };

    const totalCells = 16 * 16;
    const finalRes: SweepResult = {
      runId: req.runId,
      status: 'completed',
      axes: [
        { ...req.axes[0], values: Array.from({ length: 16 }, (_, i) => 1100 + (800 * i) / 15) },
        { ...req.axes[1], values: Array.from({ length: 16 }, (_, i) => 1200 + (800 * i) / 15) },
      ],
      metrics: [
        { metric: 'cplvN', values: Float64Array.from({ length: totalCells }, (_, i) => 10 + i) },
        { metric: 'settlingTimeS', values: Float64Array.from({ length: totalCells }, () => 0.45) },
      ],
      cellStatus: new Uint16Array(totalCells),
      cellOutcome: new Uint8Array(totalCells),
      cellTrim: Array.from({ length: totalCells }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
      inputHash: '1'.repeat(64),
      sweepRequestHash: '3'.repeat(64),
      stepHz: 500,
      seed: 0,
      completedCount: totalCells,
      error: null,
    };

    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        expect(typeof args.requestJson).toBe('string');
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrameV3(finalRes) });
          mock.emitCallback(ch.id, { index: 1, end: true });
        }, 5);
        return { runId: req.runId, totalCells, backend: 'tauri-hybrid-rayon' };
      }
      return true;
    });

    const got = await runner.startSweep(req, {
      onCell: () => undefined,
      onProgress: () => undefined,
    });
    expect(got.runId).toBe('stream-1');
    expect(got.completedCount).toBe(totalCells);
    expect(got.metrics[0]!.values[totalCells - 1]).toBe(10 + totalCells - 1);
    expect(got.metrics[1]!.values[0]).toBe(0.45);
    await runner.dispose();
  });

  it('TauriNativeSweepRunner cancelSweep awaits settlement so immediate restart never throws E_BUSY', async () => {
    const mock = installMockTauriInternals();
    const baseInput = createDefaultPhysicsInputV1();
    const runner = new TauriNativeSweepRunner({ cancelSettleTimeoutMs: 500 });

    const makeReq = (runId: string): SweepRequest => ({
      runId,
      base: baseInput,
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 16 },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 16 },
      ],
      metrics: ['cplvN'],
      stepHz: 500,
      seed: 0,
    });

    const makeRes = (req: SweepRequest, status: SweepResult['status'], completedCount: number): SweepResult => {
      const total = req.axes[0].count * req.axes[1].count;
      return {
        runId: req.runId,
        status,
        axes: [
          { ...req.axes[0], values: Array.from({ length: 16 }, (_, i) => 1100 + (800 * i) / 15) },
          { ...req.axes[1], values: Array.from({ length: 16 }, (_, i) => 1200 + (800 * i) / 15) },
        ],
        metrics: [{ metric: 'cplvN', values: Float64Array.from({ length: total }, (_, i) => i) }],
        cellStatus: new Uint16Array(total),
        cellOutcome: new Uint8Array(total),
        cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
        inputHash: '1'.repeat(64),
        sweepRequestHash: '3'.repeat(64),
        stepHz: 500,
        seed: 0,
        completedCount,
        error: null,
      };
    };

    const channels = new Map<string, { ch: TauriBinaryChannel<ArrayBuffer>; req: SweepRequest }>();
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const req = JSON.parse(String(args.requestJson)) as SweepRequest;
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        channels.set(req.runId, { ch, req });
        if (req.runId === 'restart-run-2') {
          setTimeout(() => {
            mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrameV3(makeRes(req, 'completed', 256)) });
            mock.emitCallback(ch.id, { index: 1, end: true });
          }, 5);
        }
        return { runId: req.runId, totalCells: 256, backend: 'tauri-hybrid-rayon' };
      }
      if (cmd === 'fs01_sweep_cancel') {
        const runId = args.runId as string;
        const entry = channels.get(runId);
        if (entry) {
          setTimeout(() => {
            mock.emitCallback(entry.ch.id, {
              index: 0,
              message: buildFinalSweepFrameV3(makeRes(entry.req, 'cancelled', 12)),
            });
            mock.emitCallback(entry.ch.id, { index: 1, end: true });
          }, 20);
        }
        return true;
      }
      return true;
    });

    const sink = { onCell: () => undefined, onProgress: () => undefined };
    const req1 = makeReq('restart-run-1');
    const req2 = makeReq('restart-run-2');

    const run1Promise = runner.startSweep(req1, sink);
    expect(runner.activeRunId).toBe('restart-run-1');

    await runner.cancelSweep('restart-run-1');
    expect(runner.activeRunId).toBeNull();

    const res2 = await runner.startSweep(req2, sink);
    const res1 = await run1Promise;
    expect(res1.status).toBe('cancelled');
    expect(res1.completedCount).toBe(12);
    expect(res2.runId).toBe('restart-run-2');
    expect(res2.status).toBe('completed');

    const timeoutRunner = new TauriNativeSweepRunner({ cancelSettleTimeoutMs: 25 });
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const req = JSON.parse(String(args.requestJson)) as SweepRequest;
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        if (req.runId === 'after-timeout-2') {
          setTimeout(() => {
            mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrameV3(makeRes(req, 'completed', 256)) });
            mock.emitCallback(ch.id, { index: 1, end: true });
          }, 5);
        }
        return { runId: req.runId, totalCells: 256, backend: 'tauri-hybrid-rayon' };
      }
      return true;
    });

    const hungRun = timeoutRunner.startSweep(makeReq('hung-run-1'), sink);
    const hungAssertion = expect(hungRun).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_CANCELLED',
    });
    await timeoutRunner.cancelSweep('hung-run-1');
    expect(timeoutRunner.activeRunId).toBeNull();
    await hungAssertion;

    const recovered = await timeoutRunner.startSweep(makeReq('after-timeout-2'), sink);
    expect(recovered.status).toBe('completed');

    await runner.dispose();
    await timeoutRunner.dispose();
  });

  it('TauriNativeSweepRunner dispose settles pending startSweep with ProtocolException(E_DISPOSED)', async () => {
    const mock = installMockTauriInternals();
    const baseInput = createDefaultPhysicsInputV1();
    const runner = new TauriNativeSweepRunner();

    mock.invokeSpy.mockImplementation(async (cmd: string) => {
      if (cmd === 'fs01_sweep_start') {
        return { runId: 'dispose-run-1', totalCells: 256, backend: 'tauri-hybrid-rayon' };
      }
      return true;
    });

    const req: SweepRequest = {
      runId: 'dispose-run-1',
      base: baseInput,
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 16 },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 16 },
      ],
      metrics: ['cplvN'],
      stepHz: 500,
      seed: 0,
    };

    const pending = runner.startSweep(req, {
      onCell: () => undefined,
      onProgress: () => undefined,
    });
    const rejectionExpectation = expect(pending).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_DISPOSED',
    });

    await runner.dispose();
    expect(runner.isDisposed).toBe(true);
    expect(runner.activeRunId).toBeNull();
    await rejectionExpectation;
  });

  it('tauriListen unregisters callback on rejection and mapDesktopError aligns with PROTOCOL_ERROR_CODES', async () => {
    const mock = installMockTauriInternals();
    mock.invokeSpy.mockRejectedValueOnce({
      code: 'E_UNSUPPORTED',
      message: 'listen denied',
      fatal: false,
    });

    await expect(tauriListen('fs01:test-event', () => undefined)).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_UNSUPPORTED',
    });
    expect(mock.callbacks.size).toBe(0);

    for (const code of PROTOCOL_ERROR_CODES) {
      expect(mapDesktopError({ code, message: 'msg' }).code).toBe(code);
    }
    expect(mapDesktopError({ code: 'E_INVALID_CONFIG', message: 'bogus' }).code).toBe('E_INTERNAL');
    expect(mapDesktopError('E_INVALID_CONFIG: bogus').code).toBe('E_INTERNAL');
  });

  it('saveNativeBinaryFile supports png format via InvokeBody::Raw', async () => {
    const mock = installMockTauriInternals();
    mock.invokeSpy.mockResolvedValueOnce({ saved: true, path: '/tmp/poster.png', byteLength: 12 });

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const res = await saveNativeBinaryFile('png', pngBytes, 'fs01-rig.png');
    expect(res.saved).toBe(true);
    const [cmd, body, opts] = mock.invokeSpy.mock.calls[0]!;
    expect(cmd).toBe('fs01_save_binary_file');
    expect(body).toBeInstanceOf(Uint8Array);
    expect((opts as { headers: Record<string, string> }).headers['x-fs01-format']).toBe('png');
  });
});

describe('HTTP Dev Native Sweep Bridge Runner', () => {
  afterEach(() => {
    uninstallMockTauriInternals();
    vi.restoreAllMocks();
  });

  const makeReq = (runId: string): SweepRequest => ({
    runId,
    base: createDefaultPhysicsInputV1(),
    axes: [
      { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 16 },
      { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 16 },
    ],
    metrics: ['cplvN', 'settlingTimeS'],
    stepHz: 500,
    seed: 0,
  });

  const makeRes = (
    req: SweepRequest,
    status: SweepResult['status'],
    completedCount: number,
  ): SweepResult => {
    const total = req.axes[0].count * req.axes[1].count;
    const cellStatus = new Uint16Array(total);
    cellStatus[1] = 1;
    const cellOutcome = new Uint8Array(total);
    cellOutcome[1] = 5;
    return {
      runId: req.runId,
      status,
      axes: [
        { ...req.axes[0], values: Array.from({ length: 16 }, (_, i) => 1100 + (800 * i) / 15) },
        { ...req.axes[1], values: Array.from({ length: 16 }, (_, i) => 1200 + (800 * i) / 15) },
      ],
      metrics: [
        { metric: 'cplvN', values: Float64Array.from({ length: total }, (_, i) => (i === 1 ? Number.NaN : 10 + i)) },
        { metric: 'settlingTimeS', values: Float64Array.from({ length: total }, (_, i) => (i === 1 ? Number.NaN : 0.42)) },
      ],
      cellStatus,
      cellOutcome,
      cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
      inputHash: '1'.repeat(64),
      sweepRequestHash: '3'.repeat(64),
      stepHz: 500,
      seed: 0,
      completedCount,
      error: null,
    };
  };

  it('detects injected __FS01_DEV_SWEEP_ENDPOINT__ and enables nativeSweep without Tauri host pollution', async () => {
    uninstallMockTauriInternals();
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      location: { protocol: 'http:', hostname: '127.0.0.1', search: '' },
    };
    expect(getDevSweepEndpoint()).toBeNull();
    expect(hasDevSweepEndpoint()).toBe(false);
    expect(isTauriDesktop()).toBe(false);

    (globalThis as unknown as { window: Record<string, unknown> }).window.__FS01_DEV_SWEEP_ENDPOINT__ =
      '/__fs01_dev_sweep///';
    expect(getDevSweepEndpoint()).toBe('/__fs01_dev_sweep');
    expect(hasDevSweepEndpoint()).toBe(true);
    expect(isTauriDesktop()).toBe(false);

    const store = createWorkstationStore({ autoStart: false });
    expect(store.capabilities().nativeSweep).toBe(true);
    expect(store.capabilities().nativeFileDialog).toBe(false);
    expect(store.sweep.hasNativeSweep).toBe(true);
    await store.dispose();

    const overriddenStore = createWorkstationStore({
      autoStart: false,
      capabilities: { nativeSweep: false },
    });
    expect(overriddenStore.capabilities().nativeSweep).toBe(false);
    expect(overriddenStore.sweep.hasNativeSweep).toBe(false);
    await overriddenStore.dispose();
  });

  it('decodes incremental multi-chunk [u32 LE len][0x01/0x02] ReadableStream across arbitrary chunk boundaries', async () => {
    const req = makeReq('http-stream-1');
    const finalRes = makeRes(req, 'completed', 256);
    const batch1 = buildCellBatchFrame(2, 256, [
      { cellIndex: 0, status: 0, outcome: 0, metrics: [10.5, 0.42] },
      { cellIndex: 1, status: 1, outcome: 5, metrics: [Number.NaN, Number.NaN] },
    ]);
    const batch2 = buildCellBatchFrame(3, 256, [
      { cellIndex: 2, status: 0, outcome: 4, metrics: [12.5, Number.NaN] },
    ]);
    const finalFrame = buildFinalSweepFrameV3(finalRes);
    const fullBytes = wrapLengthPrefixedFrames([batch1, batch2, finalFrame]);

    const splits = [2, 5, 19, 4 + batch1.byteLength + 1, 4 + batch1.byteLength + 11, 4 + batch1.byteLength + 4 + batch2.byteLength + 7];
    const chunks: Uint8Array[] = [];
    let cursor = 0;
    for (const point of splits) {
      chunks.push(fullBytes.slice(cursor, point));
      if (point === 19) chunks.push(new Uint8Array(0));
      cursor = point;
    }
    chunks.push(fullBytes.slice(cursor));

    const fetchSpy = vi.fn<typeof fetch>(async (url, init) => {
      expect(url).toBe('/__fs01_dev_sweep/start');
      expect(init?.method).toBe('POST');
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(chunk);
          }
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    });

    const factory = createHttpDevNativeSweepRunnerFactory('/__fs01_dev_sweep/', { fetchImpl: fetchSpy });
    const runner = factory();
    const cellEvents: Array<{ cellIndex: number; status: number; outcome: SweepCellOutcomeCode | undefined; metrics: number[] }> = [];
    const progressEvents: Array<{ completedCount: number; total: number; lastCellIndex: number | null }> = [];

    const result = await runner.startSweep(req, {
      onCell: (ev) => cellEvents.push({ cellIndex: ev.cellIndex, status: ev.status, outcome: ev.outcome, metrics: ev.metrics }),
      onProgress: (ev) =>
        progressEvents.push({
          completedCount: ev.completedCount,
          total: ev.total,
          lastCellIndex: ev.lastCellIndex,
        }),
    });

    expect(cellEvents).toHaveLength(3);
    expect(cellEvents[0]).toEqual({ cellIndex: 0, status: 0, outcome: 0, metrics: [10.5, 0.42] });
    expect(cellEvents[1]!.cellIndex).toBe(1);
    expect(cellEvents[1]!.status).toBe(1);
    expect(cellEvents[1]!.outcome).toBe(5);
    expect(Number.isNaN(cellEvents[1]!.metrics[0])).toBe(true);
    expect(cellEvents[2]!.cellIndex).toBe(2);
    expect(cellEvents[2]!.status).toBe(0);
    expect(cellEvents[2]!.outcome).toBe(4);
    expect(cellEvents[2]!.metrics[0]).toBe(12.5);
    expect(Number.isNaN(cellEvents[2]!.metrics[1])).toBe(true);
    expect(progressEvents).toEqual([
      { completedCount: 2, total: 256, lastCellIndex: 1 },
      { completedCount: 3, total: 256, lastCellIndex: 2 },
    ]);
    expect(result.runId).toBe('http-stream-1');
    expect(result.status).toBe('completed');
    expect(result.completedCount).toBe(256);
    expect(Number.isNaN(result.metrics[0]!.values[1])).toBe(true);
    expect(result.metrics[0]!.values[255]).toBe(265);
    expect(runner.activeRunId).toBeNull();
    await runner.dispose();
  });

  it('supports mid-run cancel settlement without premature abort and handles cancel timeout cleanly', async () => {
    const req1 = makeReq('http-cancel-1');
    const req2 = makeReq('http-cancel-2');
    let streamController1: ReadableStreamDefaultController<Uint8Array> | null = null;
    let start1Aborted = false;
    const controlCalls: Array<{ url: string; body: unknown }> = [];

    const fetchSpy = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target === '/__fs01_dev_sweep/start') {
        const parsed = JSON.parse(String(init?.body)) as SweepRequest;
        if (parsed.runId === 'http-cancel-1') {
          init?.signal?.addEventListener('abort', () => {
            start1Aborted = true;
          });
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              streamController1 = controller;
              controller.enqueue(
                wrapLengthPrefixedFrames([
                  buildCellBatchFrame(16, 256, [{ cellIndex: 0, status: 0, metrics: [10, 0.42] }]),
                ]),
              );
            },
          });
          return new Response(stream, { status: 200 });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(wrapLengthPrefixedFrames([buildFinalSweepFrameV3(makeRes(parsed, 'completed', 256))]));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (target === '/__fs01_dev_sweep/cancel') {
        const body = JSON.parse(String(init?.body)) as { runId: string };
        controlCalls.push({ url: target, body });
        if (body.runId === 'http-cancel-1' && streamController1) {
          setTimeout(() => {
            streamController1!.enqueue(
              wrapLengthPrefixedFrames([buildFinalSweepFrameV3(makeRes(req1, 'cancelled', 16))]),
            );
            streamController1!.close();
          }, 15);
        }
        return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
      }
      if (target === '/__fs01_dev_sweep/release') {
        controlCalls.push({ url: target, body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ released: false }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const runner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      cancelSettleTimeoutMs: 500,
      fetchImpl: fetchSpy,
    });
    const sink = { onCell: () => undefined, onProgress: () => undefined };

    const run1Promise = runner.startSweep(req1, sink);
    expect(runner.activeRunId).toBe('http-cancel-1');
    await runner.cancelSweep('http-cancel-1');
    expect(start1Aborted).toBe(false);
    expect(runner.activeRunId).toBeNull();

    const res1 = await run1Promise;
    expect(res1.status).toBe('cancelled');
    expect(res1.completedCount).toBe(16);

    const res2 = await runner.startSweep(req2, sink);
    expect(res2.status).toBe('completed');
    expect(res2.runId).toBe('http-cancel-2');

    await runner.releaseResult('http-cancel-2');
    expect(controlCalls).toEqual([
      { url: '/__fs01_dev_sweep/cancel', body: { runId: 'http-cancel-1' } },
      { url: '/__fs01_dev_sweep/release', body: { runId: 'http-cancel-2' } },
    ]);

    await expect(runner.exportParquet('http-cancel-2')).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_UNSUPPORTED',
    });
    await runner.dispose();

    let hungAborted = false;
    const hungFetch = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/start')) {
        init?.signal?.addEventListener('abort', () => {
          hungAborted = true;
        });
        const stream = new ReadableStream<Uint8Array>({
          start() {
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
    });

    const timeoutRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      cancelSettleTimeoutMs: 25,
      fetchImpl: hungFetch,
    });
    const hungPromise = timeoutRunner.startSweep(makeReq('http-hung-1'), sink);
    const hungExpect = expect(hungPromise).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_CANCELLED',
    });
    await timeoutRunner.cancelSweep('http-hung-1');
    expect(hungAborted).toBe(true);
    expect(timeoutRunner.activeRunId).toBeNull();
    await hungExpect;
    await timeoutRunner.dispose();
  });

  it('handles HTTP errors, truncated streams, and dispose cancellation cleanly', async () => {
    const sink = { onCell: () => undefined, onProgress: () => undefined };

    const busyRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      fetchImpl: vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ code: 'E_BUSY', message: 'busy sweep' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })),
    });
    await expect(busyRunner.startSweep(makeReq('err-busy'), sink)).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BUSY',
    });
    expect(busyRunner.activeRunId).toBeNull();

    const invalidRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      fetchImpl: vi.fn<typeof fetch>(async () =>
        new Response(JSON.stringify({ code: 'E_SWEEP_INVALID', message: 'bad axis' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })),
    });
    await expect(invalidRunner.startSweep(makeReq('err-invalid'), sink)).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_SWEEP_INVALID',
    });

    const truncatedRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      fetchImpl: vi.fn<typeof fetch>(async () => {
        const onlyBatch = wrapLengthPrefixedFrames([
          buildCellBatchFrame(1, 256, [{ cellIndex: 0, status: 0, metrics: [1, 2] }]),
        ]);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(onlyBatch);
            controller.enqueue(new Uint8Array([0x10, 0x00]));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }),
    });
    await expect(truncatedRunner.startSweep(makeReq('err-trunc'), sink)).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_INTERNAL',
    });
    expect(truncatedRunner.activeRunId).toBeNull();

    const cancelOnDispose: string[] = [];
    let disposeAborted = false;
    const disposeRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      fetchImpl: vi.fn<typeof fetch>(async (url, init) => {
        if (String(url).endsWith('/start')) {
          init?.signal?.addEventListener('abort', () => {
            disposeAborted = true;
          });
          return new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 200 });
        }
        if (String(url).endsWith('/cancel')) {
          cancelOnDispose.push((JSON.parse(String(init?.body)) as { runId: string }).runId);
        }
        return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
      }),
    });

    const pendingDispose = disposeRunner.startSweep(makeReq('dispose-http-1'), sink);
    const disposeExpect = expect(pendingDispose).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_DISPOSED',
    });
    await disposeRunner.dispose();
    expect(disposeRunner.isDisposed).toBe(true);
    expect(disposeRunner.activeRunId).toBeNull();
    expect(disposeAborted).toBe(true);
    expect(cancelOnDispose).toEqual(['dispose-http-1']);
    await disposeExpect;
  });

  it.skipIf(process.platform === 'win32')(
    'createDevSweepBridge flushes headers on ready ack, aborts stream without swallowing stderr on crash, coalesces drain listeners, and forwards raw JSON bytes',
    async () => {
      const bridgeModUrl = new URL('../../../tools/lib/dev-sweep-bridge.mjs', import.meta.url).href;
      const { createDevSweepBridge } = (await import(bridgeModUrl)) as {
        createDevSweepBridge: (opts: {
          binPath: string;
          requireBin?: boolean;
          onStderrError?: (info: { runId: string; code: number | null; signal: string | null; stderr: string }) => void;
        }) => {
          prefix: string;
          handleRequest: (
            req: IncomingMessage,
            res: ServerResponse,
            ctx: { url: URL; method: string },
          ) => Promise<boolean>;
          close: () => Promise<void>;
        };
      };

      const tempDir = mkdtempSync(join(tmpdir(), 'fs01-dev-sweep-bridge-'));
      const fakeCliPath = join(tempDir, 'fake-parity-cli.mjs');
      writeFileSync(
        fakeCliPath,
        [
          '#!/usr/bin/env node',
          "import { once } from 'node:events';",
          'const args = process.argv.slice(2);',
          'const ackReady = args.includes("--ack-ready");',
          'let line = "";',
          'process.stdin.setEncoding("utf8");',
          'for await (const chunk of process.stdin) {',
          '  line += chunk;',
          '  const nl = line.indexOf("\\n");',
          '  if (nl !== -1) {',
          '    line = line.slice(0, nl);',
          '    break;',
          '  }',
          '}',
          'if (line.indexOf(\'"runId"\') !== line.lastIndexOf(\'"runId"\')) {',
          '  process.stderr.write(JSON.stringify({ code: "E_SWEEP_INVALID", message: "duplicate key `runId` in JSON object" }) + "\\n");',
          '  process.exit(2);',
          '}',
          'if (line.includes(\'"mode":"hold-after-ack"\')) {',
          '  if (ackReady) {',
          '    const ack = Buffer.alloc(4, 0);',
          '    process.stdout.write(ack);',
          '  }',
          '  await new Promise((r) => setTimeout(r, 250));',
          '  const payload = Buffer.from([0x01, 0, 0, 0, 0, 0, 0, 0, 4, 0, 0, 0, 1, 0, 0, 0]);',
          '  const header = Buffer.alloc(4);',
          '  header.writeUInt32LE(payload.length, 0);',
          '  process.stdout.write(Buffer.concat([header, payload]));',
          '  await new Promise((r) => setTimeout(r, 40));',
          '  process.stderr.write("FATAL simulated mid-sweep panic\\n");',
          '  process.exit(1);',
          '}',
          'if (line.includes(\'"mode":"backpressure-burst"\')) {',
          '  if (ackReady) process.stdout.write(Buffer.alloc(4, 0));',
          '  const chunk = Buffer.alloc(65536, 0x01);',
          '  for (let i = 0; i < 24; i += 1) {',
          '    const ok = process.stdout.write(chunk);',
          '    if (!ok) await once(process.stdout, "drain");',
          '  }',
          '  process.exit(0);',
          '}',
          'process.exit(0);',
        ].join('\n'),
        'utf8',
      );
      chmodSync(fakeCliPath, 0o755);

      const stderrEvents: Array<{ runId: string; code: number | null; signal: string | null; stderr: string }> = [];
      const bridge = createDevSweepBridge({
        binPath: fakeCliPath,
        requireBin: true,
        onStderrError: (info) => stderrEvents.push(info),
      });
      let maxDrainListeners = 0;
      const server = createServer((req, res) => {
        const origOnce = res.once.bind(res);
        res.once = ((event: string | symbol, listener: (...args: unknown[]) => void) => {
          const out = origOnce(event, listener);
          if (event === 'drain') {
            maxDrainListeners = Math.max(maxDrainListeners, res.listenerCount('drain'));
          }
          return out;
        }) as typeof res.once;
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        void bridge.handleRequest(req, res, { url, method: req.method ?? 'GET' });
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}${bridge.prefix}`;

      try {
        const dupResp = await fetch(`${baseUrl}/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"runId":"first-id","runId":"second-id"}',
        });
        expect(dupResp.status).toBe(400);
        const dupJson = (await dupResp.json()) as { code: string; message: string };
        expect(dupJson.code).toBe('E_SWEEP_INVALID');
        expect(dupJson.message).toContain('duplicate key');

        const t0 = performance.now();
        const crashResp = await fetch(`${baseUrl}/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"runId":"crash-after-ack","mode":"hold-after-ack"}',
        });
        const headerElapsedMs = performance.now() - t0;
        expect(crashResp.status).toBe(200);
        expect(headerElapsedMs).toBeLessThan(180);

        await expect(crashResp.arrayBuffer()).rejects.toThrow();
        await vi.waitFor(() => expect(stderrEvents.length).toBe(1));
        expect(stderrEvents[0]!.code).toBe(1);
        expect(stderrEvents[0]!.stderr).toContain('FATAL simulated mid-sweep panic');

        const burstResp = await fetch(`${baseUrl}/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"runId":"burst-1","mode":"backpressure-burst"}',
        });
        expect(burstResp.status).toBe(200);
        const reader = burstResp.body!.getReader();
        await new Promise((r) => setTimeout(r, 80));
        let totalRead = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (value) totalRead += value.byteLength;
          if (done) break;
        }
        expect(totalRead).toBe(24 * 65536);
        expect(maxDrainListeners).toBeLessThanOrEqual(1);
      } finally {
        await bridge.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  it('enforces HOST-01 same-origin loopback dev sweep endpoint, splits nativeParquetExport capability, and routes desktop runSelfTests via fs01_run_self_tests', async () => {
    uninstallMockTauriInternals();
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      location: { protocol: 'https:', hostname: 'sim.example.com', origin: 'https://sim.example.com', search: '' },
      __FS01_DEV_SWEEP_ENDPOINT__: '/__fs01_dev_sweep',
    };
    expect(getDevSweepEndpoint()).toBeNull();

    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      location: { protocol: 'http:', hostname: '127.0.0.1', port: '4173', origin: 'http://127.0.0.1:4173', search: '' },
      __FS01_DEV_SWEEP_ENDPOINT__: 'https://evil.example.com/__fs01_dev_sweep',
    };
    expect(getDevSweepEndpoint()).toBeNull();

    (globalThis as unknown as { window: Record<string, unknown> }).window.__FS01_DEV_SWEEP_ENDPOINT__ =
      '//evil.example.com/__fs01_dev_sweep';
    expect(getDevSweepEndpoint()).toBeNull();

    (globalThis as unknown as { window: Record<string, unknown> }).window.__FS01_DEV_SWEEP_ENDPOINT__ =
      '/__fs01_dev_sweep/../admin';
    expect(getDevSweepEndpoint()).toBeNull();

    (globalThis as unknown as { window: Record<string, unknown> }).window.__FS01_DEV_SWEEP_ENDPOINT__ =
      'http://127.0.0.1:9999/__fs01_dev_sweep';
    expect(getDevSweepEndpoint()).toBeNull();

    expect(() => new HttpDevNativeSweepRunner('https://evil.example.com/__fs01_dev_sweep')).toThrow();

    (globalThis as unknown as { window: Record<string, unknown> }).window.__FS01_DEV_SWEEP_ENDPOINT__ =
      '/__fs01_dev_sweep';
    expect(getDevSweepEndpoint()).toBe('/__fs01_dev_sweep');

    const devStore = createWorkstationStore({ autoStart: false });
    expect(devStore.capabilities().nativeSweep).toBe(true);
    expect((devStore.capabilities() as { nativeParquetExport?: boolean }).nativeParquetExport).toBe(false);
    expect((devStore.sweep as { hasNativeParquetExport?: boolean }).hasNativeParquetExport).toBe(false);
    await devStore.dispose();

    const mock = installMockTauriInternals();
    mock.invokeSpy.mockImplementation(async (cmd: string) => {
      if (cmd === 'fs01_run_self_tests') {
        return JSON.stringify(makeSelfTestReport(30));
      }
      throw new Error(`Unexpected IPC command: ${cmd}`);
    });
    const desktopHost = createWorkstationEpisodeSolverHost({ preferBackend: 'tauri' });
    const report = await desktopHost.runSelfTests!(createDefaultPhysicsInputV1());
    expect(report.allPass).toBe(true);
    expect(report.passed).toBe(30);
    expect(mock.invokeSpy).toHaveBeenCalledWith(
      'fs01_run_self_tests',
      expect.objectContaining({ requestJson: expect.any(String) }),
      undefined,
    );
    await desktopHost.dispose?.();
  });
});

describe('D2 native sweep binary frame validation against active request', () => {
  afterEach(() => {
    uninstallMockTauriInternals();
    vi.restoreAllMocks();
  });

  const makeAxisValues = (start: number, end: number, count: number): number[] => {
    const denom = count - 1;
    const values = Array.from({ length: count }, (_, i) => start + ((end - start) * i) / denom);
    values[0] = start;
    values[count - 1] = end;
    return values;
  };

  const makeValidationReq = (runId: string): SweepRequest => ({
    runId,
    base: createDefaultPhysicsInputV1(),
    axes: [
      { path: 'setup.torsionRateF', start: 1100, end: 1700, count: 4 },
      { path: 'setup.torsionRateR', start: 1200, end: 1800, count: 3 },
    ],
    metrics: ['cplvN', 'settlingTimeS'],
    stepHz: 1000,
    seed: 42,
  });

  const makeMatchingResult = (
    req: SweepRequest,
    overrides: Partial<SweepResult> = {},
  ): SweepResult => {
    const axes = overrides.axes ?? [
      { ...req.axes[0], values: makeAxisValues(req.axes[0].start, req.axes[0].end, req.axes[0].count) },
      { ...req.axes[1], values: makeAxisValues(req.axes[1].start, req.axes[1].end, req.axes[1].count) },
    ];
    const total = axes[0].count * axes[1].count;
    const metricIds = overrides.metrics
      ? overrides.metrics.map((m) => m.metric)
      : req.metrics;
    const metrics = overrides.metrics ?? metricIds.map((metric, mIdx) => ({
      metric,
      values: Float64Array.from({ length: total }, (_, i) => 10 + mIdx + i * 0.5),
    }));
    return {
      runId: req.runId,
      status: 'completed',
      axes,
      metrics,
      cellStatus: new Uint16Array(total),
      cellOutcome: new Uint8Array(total),
      cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0.4, maxLatG: 1.8, limitAxle: null })),
      inputHash: '1'.repeat(64),
      sweepRequestHash: '2'.repeat(64),
      stepHz: req.stepHz,
      seed: req.seed,
      completedCount: total,
      error: null,
      ...overrides,
    };
  };

  const runTauriFrames = async (
    req: SweepRequest,
    frames: readonly ArrayBuffer[],
    mutateRequestAfterStart = false,
  ) => {
    const mock = installMockTauriInternals();
    const runner = new TauriNativeSweepRunner();
    const onCell = vi.fn();
    const onProgress = vi.fn();
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          frames.forEach((frame, idx) => {
            mock.emitCallback(ch.id, { index: idx, message: frame });
          });
          mock.emitCallback(ch.id, { index: frames.length, end: true });
        }, 0);
        return { runId: req.runId, totalCells: req.axes[0].count * req.axes[1].count, backend: 'tauri-hybrid-rayon' };
      }
      return true;
    });
    const promise = runner.startSweep(req, { onCell, onProgress });
    if (mutateRequestAfterStart) {
      (req.metrics as string[]).reverse();
      (req.axes[0] as { start: number }).start = 9999;
    }
    return { runner, promise, onCell, onProgress };
  };

  const runHttpFrames = async (
    req: SweepRequest,
    frames: readonly ArrayBuffer[],
    mutateRequestAfterStart = false,
  ) => {
    uninstallMockTauriInternals();
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173', search: '' },
    };
    const payload = wrapLengthPrefixedFrames(frames);
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload);
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    });
    const runner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', { fetchImpl: fetchSpy });
    const onCell = vi.fn();
    const onProgress = vi.fn();
    const promise = runner.startSweep(req, { onCell, onProgress });
    if (mutateRequestAfterStart) {
      (req.metrics as string[]).reverse();
      (req.axes[1] as { end: number }).end = 9999;
    }
    return { runner, promise, onCell, onProgress };
  };

  it('accepts matching 0x01 batch and 0x02 final frames on both runners even if caller mutates request afterwards', async () => {
    const tauriReq = makeValidationReq('d2-ok-tauri');
    const tauriFinal = makeMatchingResult(tauriReq);
    const tauriBatch = buildCellBatchFrame(2, 12, [
      { cellIndex: 0, status: 0, metrics: [10.0, 11.0] },
      { cellIndex: 1, status: 0, metrics: [10.5, 11.5] },
    ]);
    const tauriRun = await runTauriFrames(
      tauriReq,
      [tauriBatch, buildFinalSweepFrameV3(tauriFinal)],
      true,
    );
    const tauriGot = await tauriRun.promise;
    expect(tauriGot.runId).toBe('d2-ok-tauri');
    expect(tauriGot.seed).toBe(42);
    expect(tauriGot.stepHz).toBe(1000);
    expect(tauriRun.onCell).toHaveBeenCalledTimes(2);
    expect(tauriRun.onProgress).toHaveBeenCalledTimes(1);
    expect(tauriRun.runner.activeRunId).toBeNull();
    await tauriRun.runner.dispose();

    const httpReq = makeValidationReq('d2-ok-http');
    const httpFinal = makeMatchingResult(httpReq);
    const httpBatch = buildCellBatchFrame(1, 12, [
      { cellIndex: 0, status: 0, metrics: [10.0, 11.0] },
    ]);
    const httpRun = await runHttpFrames(
      httpReq,
      [httpBatch, buildFinalSweepFrameV3(httpFinal)],
      true,
    );
    const httpGot = await httpRun.promise;
    expect(httpGot.runId).toBe('d2-ok-http');
    expect(httpGot.metrics.map((m) => m.metric)).toEqual(['cplvN', 'settlingTimeS']);
    expect(httpRun.onCell).toHaveBeenCalledTimes(1);
    expect(httpRun.onProgress).toHaveBeenCalledTimes(1);
    expect(httpRun.runner.activeRunId).toBeNull();
    await httpRun.runner.dispose();
  });

  it('rejects 0x01 cell batch totalCount and metricCount mismatches immediately with E_BAD_MESSAGE before notifying sink', async () => {
    const badBatches: Array<{ label: string; frame: ArrayBuffer }> = [
      {
        label: 'totalCount-too-large',
        frame: buildCellBatchFrame(1, 16, [{ cellIndex: 0, status: 0, metrics: [1.0, 2.0] }]),
      },
      {
        label: 'totalCount-too-small',
        frame: buildCellBatchFrame(1, 6, [{ cellIndex: 0, status: 0, metrics: [1.0, 2.0] }]),
      },
      {
        label: 'metricCount-fewer',
        frame: buildCellBatchFrame(1, 12, [{ cellIndex: 0, status: 0, metrics: [1.0] }]),
      },
      {
        label: 'metricCount-greater',
        frame: buildCellBatchFrame(1, 12, [{ cellIndex: 0, status: 0, metrics: [1.0, 2.0, 3.0] }]),
      },
    ];

    for (const item of badBatches) {
      const tauriReq = makeValidationReq(`d2-batch-tauri-${item.label}`);
      const tauriRun = await runTauriFrames(tauriReq, [item.frame]);
      await expect(tauriRun.promise).rejects.toMatchObject({
        name: 'ProtocolError',
        code: 'E_BAD_MESSAGE',
      });
      expect(tauriRun.onCell).not.toHaveBeenCalled();
      expect(tauriRun.onProgress).not.toHaveBeenCalled();
      expect(tauriRun.runner.activeRunId).toBeNull();
      await tauriRun.runner.dispose();

      const httpReq = makeValidationReq(`d2-batch-http-${item.label}`);
      const httpRun = await runHttpFrames(httpReq, [item.frame]);
      await expect(httpRun.promise).rejects.toMatchObject({
        name: 'ProtocolError',
        code: 'E_BAD_MESSAGE',
      });
      expect(httpRun.onCell).not.toHaveBeenCalled();
      expect(httpRun.onProgress).not.toHaveBeenCalled();
      expect(httpRun.runner.activeRunId).toBeNull();
      await httpRun.runner.dispose();
    }
  });

  it('rejects 0x02 final frame mismatches for runId, seed, stepHz, metrics order/count, and both axes paths/ranges with E_BAD_MESSAGE', async () => {
    const buildMismatchCases = (req: SweepRequest): Array<{ label: string; frame: ArrayBuffer }> => [
      {
        label: 'runId',
        frame: buildFinalSweepFrameV3(makeMatchingResult(req, { runId: `${req.runId}-other` })),
      },
      {
        label: 'seed',
        frame: buildFinalSweepFrameV3(makeMatchingResult(req, { seed: req.seed + 1 })),
      },
      {
        label: 'stepHz',
        frame: buildFinalSweepFrameV3(makeMatchingResult(req, { stepHz: 500 })),
      },
      {
        label: 'metrics-order',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            metrics: [
              { metric: 'settlingTimeS', values: Float64Array.from({ length: 12 }, (_, i) => i) },
              { metric: 'cplvN', values: Float64Array.from({ length: 12 }, (_, i) => i) },
            ],
          }),
        ),
      },
      {
        label: 'metrics-count',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            metrics: [{ metric: 'cplvN', values: Float64Array.from({ length: 12 }, (_, i) => i) }],
          }),
        ),
      },
      {
        label: 'axis0-path',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { path: 'setup.damperRateF', start: 1100, end: 1700, count: 4, values: makeAxisValues(1100, 1700, 4) },
              { ...req.axes[1], values: makeAxisValues(1200, 1800, 3) },
            ],
          }),
        ),
      },
      {
        label: 'axis1-path',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { ...req.axes[0], values: makeAxisValues(1100, 1700, 4) },
              { path: 'setup.damperRateR', start: 1200, end: 1800, count: 3, values: makeAxisValues(1200, 1800, 3) },
            ],
          }),
        ),
      },
      {
        label: 'axes-swapped',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { ...req.axes[1], values: makeAxisValues(1200, 1800, 3) },
              { ...req.axes[0], values: makeAxisValues(1100, 1700, 4) },
            ],
          }),
        ),
      },
      {
        label: 'axis0-start',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { path: 'setup.torsionRateF', start: 1150, end: 1700, count: 4, values: makeAxisValues(1150, 1700, 4) },
              { ...req.axes[1], values: makeAxisValues(1200, 1800, 3) },
            ],
          }),
        ),
      },
      {
        label: 'axis0-end',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { path: 'setup.torsionRateF', start: 1100, end: 1750, count: 4, values: makeAxisValues(1100, 1750, 4) },
              { ...req.axes[1], values: makeAxisValues(1200, 1800, 3) },
            ],
          }),
        ),
      },
      {
        label: 'axis1-start',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { ...req.axes[0], values: makeAxisValues(1100, 1700, 4) },
              { path: 'setup.torsionRateR', start: 1250, end: 1800, count: 3, values: makeAxisValues(1250, 1800, 3) },
            ],
          }),
        ),
      },
      {
        label: 'axis1-end',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { ...req.axes[0], values: makeAxisValues(1100, 1700, 4) },
              { path: 'setup.torsionRateR', start: 1200, end: 1850, count: 3, values: makeAxisValues(1200, 1850, 3) },
            ],
          }),
        ),
      },
      {
        label: 'axes-counts-same-total',
        frame: buildFinalSweepFrameV3(
          makeMatchingResult(req, {
            axes: [
              { path: 'setup.torsionRateF', start: 1100, end: 1700, count: 3, values: makeAxisValues(1100, 1700, 3) },
              { path: 'setup.torsionRateR', start: 1200, end: 1800, count: 4, values: makeAxisValues(1200, 1800, 4) },
            ],
          }),
        ),
      },
    ];

    const sampleCases = buildMismatchCases(makeValidationReq('probe'));
    for (let i = 0; i < sampleCases.length; i += 1) {
      const label = sampleCases[i]!.label;

      const tauriReq = makeValidationReq(`d2-final-tauri-${label}`);
      const tauriCase = buildMismatchCases(tauriReq)[i]!;
      const tauriRun = await runTauriFrames(tauriReq, [tauriCase.frame]);
      await expect(tauriRun.promise).rejects.toMatchObject({
        name: 'ProtocolError',
        code: 'E_BAD_MESSAGE',
      });
      expect(tauriRun.runner.activeRunId).toBeNull();
      await tauriRun.runner.dispose();

      const httpReq = makeValidationReq(`d2-final-http-${label}`);
      const httpCase = buildMismatchCases(httpReq)[i]!;
      const httpRun = await runHttpFrames(httpReq, [httpCase.frame]);
      await expect(httpRun.promise).rejects.toMatchObject({
        name: 'ProtocolError',
        code: 'E_BAD_MESSAGE',
      });
      expect(httpRun.runner.activeRunId).toBeNull();
      await httpRun.runner.dispose();
    }
  });
});

describe('D5 WASM adapter singleton binding idempotency', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recovers from initial instantiation failure and idempotently reuses one singleton binding without __wbg_set_wasm cross-talk', async () => {
    vi.resetModules();
    const adapter = await import('../src/runtime/wasm/adapter');
    const wasmBytes = Uint8Array.from(
      readFileSync(new URL('../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url)),
    );
    const wasmModule = await WebAssembly.compile(wasmBytes);

    await expect(
      adapter.instantiateWasmBindings(new Uint8Array([0, 1, 2, 3])),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_WASM_INIT',
    });

    const instantiateSpy = vi.spyOn(WebAssembly, 'instantiate');
    adapter.setPrecompiledWasmModule(wasmModule);

    const [b1, b2, b3] = await Promise.all([
      adapter.instantiateWasmBindings(wasmBytes),
      adapter.instantiateWasmModule(wasmModule),
      adapter.getProductionBindings(),
    ]);
    const b4 = await adapter.instantiateWasmBindings(wasmBytes);
    const b5 = await adapter.instantiateWasmModule(wasmModule);
    const b6 = await adapter.getProductionBindings();

    expect(instantiateSpy).toHaveBeenCalledTimes(1);
    expect(b2).toBe(b1);
    expect(b3).toBe(b1);
    expect(b4).toBe(b1);
    expect(b5).toBe(b1);
    expect(b6).toBe(b1);
    expect(b1.memory).toBeInstanceOf(WebAssembly.Memory);
    expect(Object.getPrototypeOf(b1)).toBe(Object.prototype);
    expect('__wbg_set_wasm' in b1).toBe(false);

    const input = createDefaultPhysicsInputV1();
    const jobId = b1.create_episode_job(
      JSON.stringify({
        episodeEpoch: 99,
        tracks: [{ id: 'base', label: 'Base', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: null,
        stepHz: 500,
        seed: 0,
      }),
    );

    const bAfterJob = await adapter.instantiateWasmBindings(wasmBytes);
    expect(bAfterJob).toBe(b1);
    expect(instantiateSpy).toHaveBeenCalledTimes(1);

    const stepJson = b1.step_episode_job(jobId, 32, null, null);
    expect(JSON.parse(stepJson).done).toBe(true);
    const bundleBytes = b1.finish_episode_job(jobId);
    expect(bundleBytes.byteLength).toBeGreaterThan(0);
  }, 30_000);

  it('TauriNativeSweepRunner and HttpDevNativeSweepRunner forward normalized validated SweepRequest on Object.freeze legacy input missing driver', async () => {
    const fullBase = createDefaultPhysicsInputV1();
    const { driver: _omitted, ...legacyBase } = fullBase;
    const frozenLegacyReq = Object.freeze({
      runId: 'frozen-legacy-driver-sweep',
      base: Object.freeze({ ...legacyBase }),
      axes: Object.freeze([
        Object.freeze({ path: 'setup.torsionRateF' as const, start: 1100, end: 1900, count: 2 }),
        Object.freeze({ path: 'setup.torsionRateR' as const, start: 1200, end: 2000, count: 2 }),
      ]),
      metrics: Object.freeze(['cplvN' as const]),
      stepHz: 500 as const,
      seed: 0,
    }) as unknown as SweepRequest;

    const totalCells = 4;
    const finalRes: SweepResult = {
      runId: frozenLegacyReq.runId,
      status: 'completed',
      axes: [
        { ...frozenLegacyReq.axes[0], values: [1100, 1900] },
        { ...frozenLegacyReq.axes[1], values: [1200, 2000] },
      ],
      metrics: [{ metric: 'cplvN', values: Float64Array.from([10, 11, 12, 13]) }],
      cellStatus: new Uint16Array(totalCells),
      cellOutcome: new Uint8Array(totalCells),
      cellTrim: Array.from({ length: totalCells }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
      inputHash: '1'.repeat(64),
      sweepRequestHash: '3'.repeat(64),
      stepHz: 500,
      seed: 0,
      completedCount: totalCells,
      error: null,
    };

    const mock = installMockTauriInternals();
    let tauriSentJson = '';
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        tauriSentJson = String(args.requestJson);
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrameV3(finalRes) });
          mock.emitCallback(ch.id, { index: 1, end: true });
        }, 5);
        return { runId: frozenLegacyReq.runId, totalCells, backend: 'tauri-hybrid-rayon' };
      }
      return true;
    });
    const tauriRunner = new TauriNativeSweepRunner();
    await tauriRunner.startSweep(frozenLegacyReq, { onCell: () => undefined, onProgress: () => undefined });
    await tauriRunner.dispose();
    const tauriPayload = JSON.parse(tauriSentJson) as { base?: { driver?: unknown } };
    expect(tauriPayload.base?.driver).toEqual(fullBase.driver);
    expect('driver' in frozenLegacyReq.base).toBe(false);

    uninstallMockTauriInternals();
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      location: { protocol: 'http:', hostname: '127.0.0.1', search: '' },
    };

    let httpSentJson = '';
    const frameBuf = buildFinalSweepFrameV3(finalRes);
    const framed = new Uint8Array(4 + frameBuf.byteLength);
    new DataView(framed.buffer).setUint32(0, frameBuf.byteLength, true);
    framed.set(new Uint8Array(frameBuf), 4);
    const fetchSpy = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).endsWith('/start')) {
        httpSentJson = String(init?.body ?? '');
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(framed);
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response(JSON.stringify({ released: true }), { status: 200 });
    });
    const httpRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', { fetchImpl: fetchSpy });
    await httpRunner.startSweep(frozenLegacyReq, { onCell: () => undefined, onProgress: () => undefined });
    await httpRunner.dispose();
    const httpPayload = JSON.parse(httpSentJson) as { base?: { driver?: unknown } };
    expect(httpPayload.base?.driver).toEqual(fullBase.driver);
    expect('driver' in frozenLegacyReq.base).toBe(false);
  });
});

describe('Native sweep bad-frame and premature-end backend cancellation', () => {
  afterEach(() => {
    uninstallMockTauriInternals();
    vi.restoreAllMocks();
  });

  it('cancels active native sweep backend immediately on malformed 0x01 frame and premature stream end', async () => {
    const req: SweepRequest = {
      runId: 'bad-frame-cancel-tauri',
      base: createDefaultPhysicsInputV1(),
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 4 },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 4 },
      ],
      metrics: ['cplvN'],
      stepHz: 500,
      seed: 0,
    };

    const mock = installMockTauriInternals();
    const expectedSessionToken = getDesktopSessionToken();
    const tauriCancels: Array<{ runId: unknown; sessionToken: unknown }> = [];
    const malformedBatch = buildCellBatchFrame(1, 16, [{ cellIndex: 0, status: 7, metrics: [1.0] }]);
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          mock.emitCallback(ch.id, { index: 0, message: malformedBatch });
        }, 5);
        return { runId: req.runId, totalCells: 16, backend: 'tauri-hybrid-rayon' };
      }
      if (cmd === 'fs01_sweep_cancel') {
        tauriCancels.push({ runId: args.runId, sessionToken: args.sessionToken });
        return true;
      }
      return true;
    });

    const tauriRunner = new TauriNativeSweepRunner();
    const onCell = vi.fn();
    const onProgress = vi.fn();
    await expect(
      tauriRunner.startSweep(req, { onCell, onProgress }),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BAD_MESSAGE',
    });
    expect(onCell).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
    expect(tauriRunner.activeRunId).toBeNull();
    expect(tauriCancels).toEqual([
      { runId: 'bad-frame-cancel-tauri', sessionToken: expectedSessionToken },
    ]);

    const tauriEndCancelsBefore = tauriCancels.length;
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          mock.emitCallback(ch.id, { index: 0, end: true });
        }, 5);
        return { runId: 'premature-end-tauri', totalCells: 16, backend: 'tauri-hybrid-rayon' };
      }
      if (cmd === 'fs01_sweep_cancel') {
        tauriCancels.push({ runId: args.runId, sessionToken: args.sessionToken });
        return true;
      }
      return true;
    });
    await expect(
      tauriRunner.startSweep({ ...req, runId: 'premature-end-tauri' }, { onCell, onProgress }),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_INTERNAL',
    });
    expect(tauriCancels.slice(tauriEndCancelsBefore)).toEqual([
      { runId: 'premature-end-tauri', sessionToken: expectedSessionToken },
    ]);
    await tauriRunner.dispose();

    uninstallMockTauriInternals();
    (globalThis as unknown as { window?: Record<string, unknown> }).window = {
      location: { protocol: 'http:', hostname: '127.0.0.1', origin: 'http://127.0.0.1:4173', search: '' },
    };

    const httpCancels: string[] = [];
    let httpStartAborted = false;
    const httpFetchSpy = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target === '/__fs01_dev_sweep/start') {
        init?.signal?.addEventListener('abort', () => {
          httpStartAborted = true;
        });
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(wrapLengthPrefixedFrames([malformedBatch]));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }
      if (target === '/__fs01_dev_sweep/cancel') {
        const body = JSON.parse(String(init?.body)) as { runId: string };
        httpCancels.push(body.runId);
        return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });

    const httpRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      fetchImpl: httpFetchSpy,
    });
    const httpOnCell = vi.fn();
    const httpOnProgress = vi.fn();
    await expect(
      httpRunner.startSweep(
        { ...req, runId: 'bad-frame-cancel-http' },
        { onCell: httpOnCell, onProgress: httpOnProgress },
      ),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BAD_MESSAGE',
    });
    expect(httpOnCell).not.toHaveBeenCalled();
    expect(httpOnProgress).not.toHaveBeenCalled();
    expect(httpRunner.activeRunId).toBeNull();
    expect(httpStartAborted).toBe(true);
    expect(httpCancels).toEqual(['bad-frame-cancel-http']);

    const busyHttpCancels: string[] = [];
    const busyFetchSpy = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      if (target === '/__fs01_dev_sweep/start') {
        return new Response(JSON.stringify({ code: 'E_BUSY', message: 'busy' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (target === '/__fs01_dev_sweep/cancel') {
        busyHttpCancels.push((JSON.parse(String(init?.body)) as { runId: string }).runId);
        return new Response(JSON.stringify({ cancelled: true }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    });
    const busyHttpRunner = new HttpDevNativeSweepRunner('/__fs01_dev_sweep', {
      fetchImpl: busyFetchSpy,
    });
    await expect(
      busyHttpRunner.startSweep(
        { ...req, runId: 'busy-start-no-cancel' },
        { onCell: httpOnCell, onProgress: httpOnProgress },
      ),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BUSY',
    });
    expect(busyHttpCancels).toEqual([]);
    await httpRunner.dispose();
    await busyHttpRunner.dispose();
  });
});

describe('WEB-10d: Tauri Native Plant Feasibility IPC Bridge (native-feasibility.ts)', () => {
  afterEach(() => {
    uninstallMockTauriInternals();
    resetDesktopSessionTokenForTests();
    vi.restoreAllMocks();
  });

  const makeSampleRanges = (): ParameterRangeSpecV1[] => [
    { path: 'setup.torsionRateF', min: 600, max: 3200 },
    { path: 'setup.torsionRateR', min: 700, max: 3400 },
  ];

  const makeSampleSlices = (): ParameterFeasibilitySliceV1[] => [
    {
      path: 'setup.torsionRateF',
      intervals: [[800, 2900]],
      bestApproachValue: 1650,
      minViolationMargin: 0,
    },
    {
      path: 'setup.torsionRateR',
      intervals: [[900, 3100]],
      bestApproachValue: 1850,
      minViolationMargin: 0,
    },
  ];

  const makeSampleReport = (
    slices: ParameterFeasibilitySliceV1[] = makeSampleSlices(),
  ): FeasibilityReportV1 => ({
    feasible: true,
    violations: [],
    slices,
  });

  it('(a) pre-aborted AbortSignal rejects with AbortError without invoking fs01_evaluate_plant_feasibility', async () => {
    const mock = installMockTauriInternals();
    mock.invokeSpy.mockImplementation(async (cmd: string) => {
      if (cmd === 'fs01_cancel_plant_feasibility') {
        throw { code: 'E_INTERNAL', message: 'cancel transport ignored', fatal: false };
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    const input = createDefaultPhysicsInputV1();
    const expectedToken = getDesktopSessionToken();

    const ac1 = new AbortController();
    ac1.abort();
    const addSpy1 = vi.spyOn(ac1.signal, 'addEventListener');
    await expect(
      evaluatePlantFeasibilityTauri({
        revision: 3,
        input,
        parameterRanges: makeSampleRanges(),
        signal: ac1.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(addSpy1).not.toHaveBeenCalled();

    const port = createTauriAsyncFeasibilityPort();
    const ac2 = new AbortController();
    ac2.abort();
    const onSliceBatch = vi.fn();
    await expect(
      port.scanPlantSlices({
        revision: 4,
        input,
        ranges: makeSampleRanges(),
        signal: ac2.signal,
        onSliceBatch,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(onSliceBatch).not.toHaveBeenCalled();

    const ac3 = new AbortController();
    ac3.abort();
    await expect(
      port.checkPlantPoint({
        revision: 5,
        input,
        signal: ac3.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });

    const evalCalls = mock.invokeSpy.mock.calls.filter(([cmd]) => cmd === 'fs01_evaluate_plant_feasibility');
    expect(evalCalls).toHaveLength(0);

    const cancelCalls = mock.invokeSpy.mock.calls.filter(([cmd]) => cmd === 'fs01_cancel_plant_feasibility');
    expect(cancelCalls).toHaveLength(3);
    expect(cancelCalls.map(([, args]) => args)).toEqual([
      { revision: 3, sessionToken: expectedToken },
      { revision: 4, sessionToken: expectedToken },
      { revision: 5, sessionToken: expectedToken },
    ]);
  });

  it('(b) mid-flight AbortController.abort() sends fs01_cancel_plant_feasibility, settles with AbortError, and cleans up abort listener', async () => {
    const mock = installMockTauriInternals();
    const input = createDefaultPhysicsInputV1();
    const ranges = makeSampleRanges();
    const expectedToken = getDesktopSessionToken();

    let resolveInFlight!: (val: unknown) => void;
    const cancelInvocations: Array<Record<string, unknown>> = [];

    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_evaluate_plant_feasibility') {
        return new Promise((resolve) => {
          resolveInFlight = resolve;
        });
      }
      if (cmd === 'fs01_cancel_plant_feasibility') {
        cancelInvocations.push(args);
        return true;
      }
      throw new Error(`Unexpected command ${cmd}`);
    });

    const ac = new AbortController();
    const addSpy = vi.spyOn(ac.signal, 'addEventListener');
    const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
    const onSliceBatch = vi.fn();
    const port = createTauriAsyncFeasibilityPort();

    const pending = port.scanPlantSlices({
      revision: 17,
      input,
      ranges,
      signal: ac.signal,
      onSliceBatch,
    });

    expect(mock.invokeSpy).toHaveBeenCalledWith(
      'fs01_evaluate_plant_feasibility',
      expect.objectContaining({
        revision: 17,
        sessionToken: expectedToken,
        requestJson: expect.any(String),
      }),
      undefined,
    );
    const evalCallArgs = mock.invokeSpy.mock.calls.find(
      ([cmd]) => cmd === 'fs01_evaluate_plant_feasibility',
    )?.[1] as { requestJson: string };
    const decodedReq = JSON.parse(evalCallArgs.requestJson) as { parameterRanges: ParameterRangeSpecV1[] };
    expect(decodedReq.parameterRanges).toEqual(ranges);

    expect(addSpy).toHaveBeenCalledTimes(1);
    const registeredListener = addSpy.mock.calls[0]![1];

    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    expect(cancelInvocations).toEqual([{ revision: 17, sessionToken: expectedToken }]);
    expect(removeSpy).toHaveBeenCalledWith('abort', registeredListener);
    expect(onSliceBatch).not.toHaveBeenCalled();

    resolveInFlight({
      cancelled: false,
      revision: 17,
      report: makeSampleReport(),
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(onSliceBatch).not.toHaveBeenCalled();

    const cancelledSpecific = await cancelPlantFeasibilityTauri(42);
    expect(cancelledSpecific).toBe(true);
    const cancelledAll = await cancelPlantFeasibilityTauri();
    expect(cancelledAll).toBe(true);
    const cancelledNull = await cancelPlantFeasibilityTauri(null);
    expect(cancelledNull).toBe(true);
    expect(cancelInvocations.slice(1)).toEqual([
      { revision: 42, sessionToken: expectedToken },
      { revision: null, sessionToken: expectedToken },
      { revision: null, sessionToken: expectedToken },
    ]);

    for (const badRev of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(cancelPlantFeasibilityTauri(badRev)).rejects.toMatchObject({
        name: 'ProtocolError',
        code: 'E_BAD_MESSAGE',
      });
    }
  });

  it('(c) handles backend { cancelled: true } response, E_CANCELLED rejection, and non-cancel backend errors cleanly', async () => {
    const mock = installMockTauriInternals();
    const input = createDefaultPhysicsInputV1();
    const ranges = makeSampleRanges();
    const port = createTauriAsyncFeasibilityPort();

    mock.invokeSpy.mockResolvedValueOnce({
      cancelled: true,
      revision: 9,
      report: null,
    });
    const ac1 = new AbortController();
    const addSpy1 = vi.spyOn(ac1.signal, 'addEventListener');
    const removeSpy1 = vi.spyOn(ac1.signal, 'removeEventListener');
    const onSliceBatch1 = vi.fn();

    await expect(
      port.scanPlantSlices({
        revision: 9,
        input,
        ranges,
        signal: ac1.signal,
        onSliceBatch: onSliceBatch1,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(onSliceBatch1).not.toHaveBeenCalled();
    expect(removeSpy1).toHaveBeenCalledWith('abort', addSpy1.mock.calls[0]![1]);
    expect(
      mock.invokeSpy.mock.calls.filter(([cmd]) => cmd === 'fs01_cancel_plant_feasibility'),
    ).toHaveLength(0);

    mock.invokeSpy.mockRejectedValueOnce({
      code: 'E_CANCELLED',
      message: 'preempted by newer revision',
      fatal: false,
    });
    const ac2 = new AbortController();
    const addSpy2 = vi.spyOn(ac2.signal, 'addEventListener');
    const removeSpy2 = vi.spyOn(ac2.signal, 'removeEventListener');
    await expect(
      evaluatePlantFeasibilityTauri({
        revision: 10,
        input,
        parameterRanges: [],
        signal: ac2.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(removeSpy2).toHaveBeenCalledWith('abort', addSpy2.mock.calls[0]![1]);

    mock.invokeSpy.mockRejectedValueOnce({
      code: 'E_INTERNAL',
      message: 'native rayon pool error',
      fatal: false,
    });
    const ac3 = new AbortController();
    const addSpy3 = vi.spyOn(ac3.signal, 'addEventListener');
    const removeSpy3 = vi.spyOn(ac3.signal, 'removeEventListener');
    const onSliceBatch3 = vi.fn();
    await expect(
      port.scanPlantSlices({
        revision: 11,
        input,
        ranges,
        signal: ac3.signal,
        onSliceBatch: onSliceBatch3,
      }),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_INTERNAL',
      message: 'native rayon pool error',
    });
    expect(onSliceBatch3).not.toHaveBeenCalled();
    expect(removeSpy3).toHaveBeenCalledWith('abort', addSpy3.mock.calls[0]![1]);
  });

  it('(d) rejects revision mismatch on both completed and cancelled backend responses with E_BAD_MESSAGE', async () => {
    const mock = installMockTauriInternals();
    const input = createDefaultPhysicsInputV1();
    const ranges = makeSampleRanges();
    const port = createTauriAsyncFeasibilityPort();

    mock.invokeSpy.mockResolvedValueOnce({
      cancelled: false,
      revision: 22,
      report: makeSampleReport(),
    });
    const ac1 = new AbortController();
    const addSpy1 = vi.spyOn(ac1.signal, 'addEventListener');
    const removeSpy1 = vi.spyOn(ac1.signal, 'removeEventListener');
    const onSliceBatch = vi.fn();

    await expect(
      port.scanPlantSlices({
        revision: 21,
        input,
        ranges,
        signal: ac1.signal,
        onSliceBatch,
      }),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BAD_MESSAGE',
      message: expect.stringContaining('revision mismatch: expected 21, got 22'),
    });
    expect(onSliceBatch).not.toHaveBeenCalled();
    expect(removeSpy1).toHaveBeenCalledWith('abort', addSpy1.mock.calls[0]![1]);

    mock.invokeSpy.mockResolvedValueOnce({
      cancelled: true,
      revision: 19,
      report: null,
    });
    const ac2 = new AbortController();
    await expect(
      evaluatePlantFeasibilityTauri({
        revision: 21,
        input,
        parameterRanges: [],
        signal: ac2.signal,
      }),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BAD_MESSAGE',
      message: expect.stringContaining('revision mismatch: expected 21, got 19'),
    });

    const ac3 = new AbortController();
    for (const invalidRev of [-1, 3.14, Number.NaN]) {
      await expect(
        port.scanPlantSlices({
          revision: invalidRev,
          input,
          ranges,
          signal: ac3.signal,
          onSliceBatch,
        }),
      ).rejects.toMatchObject({
        name: 'ProtocolError',
        code: 'E_BAD_MESSAGE',
      });
    }
    expect(onSliceBatch).not.toHaveBeenCalled();
  });

  it('(e) rejects malformed IPC frames, schema-invalid reports, and bad request ranges with ProtocolException', async () => {
    const mock = installMockTauriInternals();
    const input = createDefaultPhysicsInputV1();
    const ranges = makeSampleRanges();
    const port = createTauriAsyncFeasibilityPort();
    const onSliceBatch = vi.fn();

    const malformedPayloads: readonly unknown[] = [
      null,
      undefined,
      'not-an-object',
      123,
      { revision: 5, report: makeSampleReport() },
      { cancelled: 'false', revision: 5, report: makeSampleReport() },
      { cancelled: false, report: makeSampleReport() },
      { cancelled: false, revision: -1, report: makeSampleReport() },
      { cancelled: false, revision: 5.5, report: makeSampleReport() },
      { cancelled: false, revision: 5, report: null },
      { cancelled: false, revision: 5 },
      {
        cancelled: false,
        revision: 5,
        report: {
          feasible: true,
          violations: [
            {
              id: 'plant.bad',
              margin: 1,
              unit: 'mm',
              message: 'contradictory violation',
              involvedPaths: ['setup.torsionRateF'],
            },
          ],
          slices: [],
        },
      },
      {
        cancelled: false,
        revision: 5,
        report: {
          feasible: false,
          violations: [],
          slices: [],
        },
      },
      {
        cancelled: false,
        revision: 5,
        report: {
          feasible: true,
          violations: [],
          slices: [
            {
              path: 'setup.torsionRateF',
              intervals: [[2400, 1200]],
              bestApproachValue: 1600,
              minViolationMargin: 0,
            },
          ],
        },
      },
      {
        cancelled: false,
        revision: 5,
        report: {
          feasible: true,
          violations: [],
          slices: [
            {
              path: 'setup.torsionRateF',
              intervals: [[800, 2400]],
              bestApproachValue: Number.NaN,
              minViolationMargin: 0,
            },
          ],
        },
      },
    ];

    for (const payload of malformedPayloads) {
      mock.invokeSpy.mockResolvedValueOnce(payload);
      const ac = new AbortController();
      const addSpy = vi.spyOn(ac.signal, 'addEventListener');
      const removeSpy = vi.spyOn(ac.signal, 'removeEventListener');
      await expect(
        port.scanPlantSlices({
          revision: 5,
          input,
          ranges,
          signal: ac.signal,
          onSliceBatch,
        }),
      ).rejects.toMatchObject({
        name: 'ProtocolError',
        code: 'E_BAD_MESSAGE',
      });
      expect(removeSpy).toHaveBeenCalledWith('abort', addSpy.mock.calls[0]![1]);
    }
    expect(onSliceBatch).not.toHaveBeenCalled();

    const invokeCountBeforeBadReq = mock.invokeSpy.mock.calls.length;
    const acBadReq = new AbortController();
    await expect(
      evaluatePlantFeasibilityTauri({
        revision: 6,
        input,
        parameterRanges: [{ path: 'setup.torsionRateF', min: 3000, max: 1000 }],
        signal: acBadReq.signal,
      }),
    ).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_BAD_CONFIG',
    });
    expect(mock.invokeSpy.mock.calls.length).toBe(invokeCountBeforeBadReq);
  });

  it('(f) delivers onSliceBatch on completion, short-circuits empty ranges, skips empty slices, and cleans up abort listeners', async () => {
    const mock = installMockTauriInternals();
    const input = createDefaultPhysicsInputV1();
    const ranges = makeSampleRanges();
    const expectedSlices = makeSampleSlices();
    const expectedToken = getDesktopSessionToken();
    const port = createTauriAsyncFeasibilityPort();

    const emptyBatchSpy = vi.fn();
    const acEmpty = new AbortController();
    const emptyResult = await port.scanPlantSlices({
      revision: 1,
      input,
      ranges: [],
      signal: acEmpty.signal,
      onSliceBatch: emptyBatchSpy,
    });
    expect(emptyResult).toEqual([]);
    expect(emptyBatchSpy).not.toHaveBeenCalled();
    expect(mock.invokeSpy).not.toHaveBeenCalled();

    mock.invokeSpy.mockResolvedValueOnce({
      cancelled: false,
      revision: 2,
      report: makeSampleReport([]),
    });
    const acPoint = new AbortController();
    const addPointSpy = vi.spyOn(acPoint.signal, 'addEventListener');
    const removePointSpy = vi.spyOn(acPoint.signal, 'removeEventListener');
    const pointReport = await port.checkPlantPoint({
      revision: 2,
      input,
      signal: acPoint.signal,
    });
    expect(pointReport.feasible).toBe(true);
    expect(pointReport.slices).toEqual([]);
    expect(removePointSpy).toHaveBeenCalledWith('abort', addPointSpy.mock.calls[0]![1]);
    const pointCallArgs = mock.invokeSpy.mock.calls[0]![1] as {
      revision: number;
      requestJson: string;
      sessionToken: string;
    };
    expect(pointCallArgs.revision).toBe(2);
    expect(pointCallArgs.sessionToken).toBe(expectedToken);
    expect(JSON.parse(pointCallArgs.requestJson).parameterRanges).toEqual([]);

    mock.invokeSpy.mockResolvedValueOnce({
      cancelled: false,
      revision: 3,
      report: makeSampleReport(expectedSlices),
    });
    const acScan = new AbortController();
    const addScanSpy = vi.spyOn(acScan.signal, 'addEventListener');
    const removeScanSpy = vi.spyOn(acScan.signal, 'removeEventListener');
    const onSliceBatch = vi.fn();
    const scanned = await port.scanPlantSlices({
      revision: 3,
      input,
      ranges,
      signal: acScan.signal,
      onSliceBatch,
    });
    expect(scanned).toEqual(expectedSlices);
    expect(onSliceBatch).toHaveBeenCalledTimes(1);
    expect(onSliceBatch).toHaveBeenCalledWith(expectedSlices);
    expect(removeScanSpy).toHaveBeenCalledWith('abort', addScanSpy.mock.calls[0]![1]);

    mock.invokeSpy.mockResolvedValueOnce({
      cancelled: false,
      revision: 4,
      report: makeSampleReport([]),
    });
    const acZeroSlices = new AbortController();
    const zeroSliceBatchSpy = vi.fn();
    const zeroSlices = await port.scanPlantSlices({
      revision: 4,
      input,
      ranges,
      signal: acZeroSlices.signal,
      onSliceBatch: zeroSliceBatchSpy,
    });
    expect(zeroSlices).toEqual([]);
    expect(zeroSliceBatchSpy).not.toHaveBeenCalled();

    let rejectOnErr!: (err: unknown) => void;
    mock.invokeSpy.mockImplementationOnce(
      () => new Promise((_resolve, reject) => {
        rejectOnErr = reject;
      }),
    );
    const acErr = new AbortController();
    const addErrSpy = vi.spyOn(acErr.signal, 'addEventListener');
    const removeErrSpy = vi.spyOn(acErr.signal, 'removeEventListener');
    const errBatchSpy = vi.fn();
    const errPromise = port.scanPlantSlices({
      revision: 5,
      input,
      ranges,
      signal: acErr.signal,
      onSliceBatch: errBatchSpy,
    });
    rejectOnErr(new Error('ipc channel disconnected'));
    await expect(errPromise).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_INTERNAL',
    });
    expect(errBatchSpy).not.toHaveBeenCalled();
    expect(removeErrSpy).toHaveBeenCalledWith('abort', addErrSpy.mock.calls[0]![1]);
  });
});
