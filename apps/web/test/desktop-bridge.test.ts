import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROTOCOL_ERROR_CODES,
  type PhysicsWorkerClient,
  type SweepRequestV1,
  type SweepResultV1,
} from '@fs01/protocol';
import {
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_SAMPLE_STRIDE,
  OscilloscopeSeries,
} from '@fs01/oscilloscope';
import {
  OSC_FRAME_BASELINE_A,
  OSC_FRAME_FULL_SNAPSHOT,
  OSC_FRAME_LIVE_BATCH,
  SWEEP_FRAME_CELL_BATCH,
  SWEEP_FRAME_FINAL_RESULT,
  TauriBinaryChannel,
  TauriNativeSweepRunner,
  decodeOpenReplayBinaryResponse,
  decodeOscBinaryFrame,
  decodeSweepCellBatchFrame,
  decodeSweepFinalResultFrame,
  isTauriDesktop,
  mapDesktopError,
  openNativeReplayFile,
  packSeriesChronologicalBytes,
  pushOscBaselineABinary,
  pushOscLiveBatchBinary,
  saveNativeBinaryFile,
  tauriListen,
  type NativeSweepRunner,
} from '../src/platform/desktop';
import { createDefaultRigConfig } from '../src/domain/persistence/defaults';
import { createReplayOscilloscopeController } from '../src/domain/replay/controller';
import { createSweepController } from '../src/domain/sweep/controller';
import { createDesktopOscBridge } from '../src/app/composition/platform-ports';
import { createWorkbenchStore } from '../src/app/composition/workbench';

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
  }
}

function buildFinalSweepFrame(result: SweepResultV1): ArrayBuffer {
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
    physicsConfigHash: result.physicsConfigHash,
    experimentConfigHash: result.experimentConfigHash,
    sweepRequestHash: result.sweepRequestHash,
    seed: result.seed,
    baseRevisions: result.baseRevisions,
    baseInputEventSeq: result.baseInputEventSeq,
    error: result.error,
  }));

  const align8 = (n: number) => (n + 7) & ~7;
  const metaEnd = align8(56 + metaJson.byteLength);
  const axesEnd = metaEnd + (nx + ny) * 8;
  const statusEnd = align8(axesEnd + total * 2);
  const trimEnd = align8(statusEnd + total * 16 + total);
  const totalBytes = trimEnd + metricCount * total * 8;

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  const u8 = new Uint8Array(buf);
  view.setUint8(0, SWEEP_FRAME_FINAL_RESULT);
  view.setUint8(1, result.status === 'completed' ? 0 : result.status === 'cancelled' ? 1 : 2);
  view.setUint32(4, nx, true);
  view.setUint32(8, ny, true);
  view.setUint32(12, metricCount, true);
  view.setUint32(16, result.completedCount, true);
  view.setUint32(20, result.totalSteps, true);
  view.setUint32(24, result.activeSteps, true);
  view.setUint32(28, result.tailSteps, true);
  view.setUint32(32, result.sampleStride, true);
  view.setUint32(36, result.stepHz, true);
  view.setFloat64(40, result.durationS, true);
  view.setUint32(48, metaJson.byteLength, true);
  u8.set(metaJson, 56);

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
  off = statusEnd;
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

describe('R5-1 Tauri Desktop Hybrid Bridge', () => {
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

    // Deliver index 2, then 0, then end@3, then 1 => must deliver 0, 1, 2 then end!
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

  it('decodes binary sweep cell batch and final SweepResultV1 preserving NaN bits', () => {
    // 1. Cell batch frame (tag 0x01)
    const batchBuf = new ArrayBuffer(16 + 8 + 2 * 8);
    const bv = new DataView(batchBuf);
    bv.setUint8(0, SWEEP_FRAME_CELL_BATCH);
    bv.setUint16(2, 1, true);
    bv.setUint32(4, 3, true);
    bv.setUint32(8, 4, true);
    bv.setUint32(12, 2, true);
    bv.setUint32(16, 2, true);
    bv.setUint16(20, 0, true);
    bv.setFloat64(24, 42.25, true);
    bv.setFloat64(32, Number.NaN, true);

    const batch = decodeSweepCellBatchFrame(batchBuf);
    expect(batch.completedCount).toBe(3);
    expect(batch.totalCount).toBe(4);
    expect(batch.cells).toHaveLength(1);
    expect(batch.cells[0]!.cellIndex).toBe(2);
    expect(batch.cells[0]!.metrics[0]).toBe(42.25);
    expect(Number.isNaN(batch.cells[0]!.metrics[1])).toBe(true);

    // 2. Final result frame (tag 0x02)
    const expected: SweepResultV1 = {
      runId: 'native-run-1',
      status: 'completed',
      axes: [
        { path: 'setup.wheelRateF', start: 140, end: 180, count: 2, values: [140, 180] },
        { path: 'setup.wheelRateR', start: 120, end: 160, count: 2, values: [120, 160] },
      ],
      metrics: [
        { metric: 'cplvN', values: new Float64Array([101.5, 102.5, Number.NaN, 104.5]) },
        { metric: 'minRideHeightMm', values: new Float64Array([24.1, 24.2, 24.3, 24.4]) },
      ],
      cellStatus: new Uint16Array([0, 0, 1, 0]),
      cellTrim: [
        { achievedLatG: 1.5, maxLatG: 2.1, limitAxle: 'front' },
        { achievedLatG: 1.6, maxLatG: 2.2, limitAxle: 'rear' },
        { achievedLatG: Number.NaN, maxLatG: Number.NaN, limitAxle: null },
        { achievedLatG: 1.7, maxLatG: 2.3, limitAxle: null },
      ],
      physicsConfigHash: 'a'.repeat(64),
      experimentConfigHash: 'b'.repeat(64),
      sweepRequestHash: 'c'.repeat(64),
      durationS: 0.4,
      stepHz: 500,
      seed: 0,
      totalSteps: 200,
      activeSteps: 0,
      tailSteps: 0,
      sampleStride: 5,
      completedCount: 4,
      error: null,
      baseRevisions: { geometryRevision: 1, setupRevision: 2 },
      baseInputEventSeq: 7,
    };

    const encoded = buildFinalSweepFrame(expected);
    const decoded = decodeSweepFinalResultFrame(encoded);
    expect(decoded.runId).toBe('native-run-1');
    expect(decoded.status).toBe('completed');
    expect(Array.from(decoded.cellStatus)).toEqual([0, 0, 1, 0]);
    expect(decoded.cellTrim[0]!.limitAxle).toBe('front');
    expect(decoded.cellTrim[1]!.limitAxle).toBe('rear');
    expect(decoded.cellTrim[2]!.limitAxle).toBeNull();
    expect(Number.isNaN(decoded.cellTrim[2]!.achievedLatG)).toBe(true);
    expect(decoded.metrics[0]!.values[0]).toBe(101.5);
    expect(Number.isNaN(decoded.metrics[0]!.values[2])).toBe(true);
    expect(decoded.metrics[1]!.values[3]).toBe(24.4);
  });

  it('createSweepController uses native runner with crossBackend=true and <1e-6 sweepApply', async () => {
    const cfg = createDefaultRigConfig();
    const registeredCalls: Array<{ crossBackend?: boolean }> = [];

    const mockNativeRunner: NativeSweepRunner = {
      activeRunId: null,
      isDisposed: false,
      async startSweep(req, sink) {
        const total = req.axes[0].count * req.axes[1].count;
        const metrics = req.metrics.map((metric, mIdx) => ({
          metric,
          values: Float64Array.from({ length: total }, (_, i) => 100 + mIdx + i * 0.1),
        }));
        sink.onCell({ runId: req.runId, cellIndex: 0, metrics: metrics.map((m) => m.values[0]!), status: 0 });
        sink.onProgress({ runId: req.runId, completedCount: total, total, lastCellIndex: total - 1 });
        return {
          runId: req.runId,
          status: 'completed',
          axes: [
            { ...req.axes[0], values: Array.from({ length: req.axes[0].count }, (_, i) => req.axes[0].start + i) },
            { ...req.axes[1], values: Array.from({ length: req.axes[1].count }, (_, i) => req.axes[1].start + i) },
          ],
          metrics,
          cellStatus: new Uint16Array(total),
          cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
          physicsConfigHash: 'p'.repeat(64),
          experimentConfigHash: 'e'.repeat(64),
          sweepRequestHash: 's'.repeat(64),
          durationS: req.durationS,
          stepHz: req.stepHz,
          seed: req.seed,
          totalSteps: 200,
          activeSteps: 0,
          tailSteps: 0,
          sampleStride: 5,
          completedCount: total,
          error: null,
          baseRevisions: req.baseRevisions,
          baseInputEventSeq: req.baseInputEventSeq,
        };
      },
      async cancelSweep() {},
      async releaseResult() {},
      async exportParquet() {
        return { saved: true, path: '/tmp/test.parquet', byteLength: 4096 };
      },
      async dispose() {},
    };

    const fakeLiveClient = {
      isReady: true,
      async applySweepCell(req: { cellIndex: number }) {
        // Simulate 2e-9 cross-backend ULP delta between native fdlibm and JSC libm (< 1e-6).
        return {
          revisions: { geometryRevision: 1, setupRevision: 2 },
          cellIndex: req.cellIndex,
          metrics: Array.from({ length: 11 }, (_, mIdx) => 100 + mIdx + req.cellIndex * 0.1 + 2e-9),
          totalSteps: 200,
          sampleCount: 40,
        };
      },
      async captureSnapshot() {
        return {
          replay: {
            currentInput: cfg.input,
            physicsConfigHash: 'q'.repeat(64),
            experimentConfigHash: 'r'.repeat(64),
            inputEventSeq: 1,
          },
        };
      },
    } as unknown as PhysicsWorkerClient;

    const controller = createSweepController(
      {
        getClient: () => fakeLiveClient,
        getSpec: () => cfg.spec,
        getSetup: () => cfg.setup,
        getCondition: () => cfg.condition,
        getView: () => cfg.view,
        getRevisions: () => ({ geometryRevision: 1, setupRevision: 1 }),
        getPhysicsConfigHash: () => 'p'.repeat(64),
        getInputEventSeq: () => 0,
        onSweepApplied: () => undefined,
        showToast: () => undefined,
      },
      {
        nativeSweepRunner: mockNativeRunner,
        registerSweepResult: (_req, _res, opts) => {
          registeredCalls.push(opts ?? {});
        },
      },
    );

    expect(controller.isNativeBackend()).toBe(true);
    controller.setGridSize('16x16');
    const res = await controller.startSweep({ durationS: 0.4 });
    expect(res?.status).toBe('completed');
    expect(registeredCalls).toEqual([{ crossBackend: true }]);

    const summary = await controller.applyCell(1, 2);
    expect(summary).not.toBeNull();
    expect(summary!.crossBackend).toBe(true);
    expect(summary!.bitExact).toBe(false);
    expect(summary!.withinTolerance).toBe(true);
    expect(summary!.maxAbsDiff).toBeLessThan(1e-6);

    const parquet = await controller.exportParquet('/tmp/test.parquet');
    expect(parquet?.saved).toBe(true);
    await controller.dispose();
  });

  it('enforces InvokeBody::Raw binary file I/O and rejects .parquet open with E_UNSUPPORTED', async () => {
    const mock = installMockTauriInternals();

    // Save replay uses Uint8Array raw body (never JSON)
    mock.invokeSpy.mockResolvedValueOnce({ saved: true, path: '/tmp/out.fs01replay', byteLength: 12 });
    const rawPayload = new Uint8Array([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35, 1, 2, 3, 4]);
    const saved = await saveNativeBinaryFile('fs01replay', rawPayload, 'demo.fs01replay');
    expect(saved.saved).toBe(true);
    const [cmd, body, opts] = mock.invokeSpy.mock.calls[0]!;
    expect(cmd).toBe('fs01_save_binary_file');
    expect(body).toBeInstanceOf(Uint8Array);
    expect((opts as { headers: Record<string, string> }).headers['x-fs01-format']).toBe('fs01replay');

    // Open replay decodes binary framing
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

    // Host rejecting .parquet open maps cleanly to ProtocolException('E_UNSUPPORTED')
    mock.invokeSpy.mockRejectedValueOnce({
      code: 'E_UNSUPPORTED',
      message: 'Contract §8.6.2 forbids opening .parquet as replay',
      fatal: false,
    });
    await expect(openNativeReplayFile('/tmp/bad.parquet')).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_UNSUPPORTED',
    });
  });

  it('encodes and decodes 6,000-frame oscilloscope ring snapshots and Pin A purely in binary', async () => {
    const mock = installMockTauriInternals();
    mock.invokeSpy.mockResolvedValue(4);

    // Wrapped ring chronological packing
    const series = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
    const batch1 = new Float64Array(4_500 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 4_500; i += 1) batch1[i * OSCILLOSCOPE_SAMPLE_STRIDE] = i + 1;
    const batch2 = new Float64Array(2_500 * OSCILLOSCOPE_SAMPLE_STRIDE);
    for (let i = 0; i < 2_500; i += 1) batch2[i * OSCILLOSCOPE_SAMPLE_STRIDE] = 4_501 + i;
    series.appendBatch(batch1, 4_500, true);
    series.appendBatch(batch2, 2_500, false);

    const stride = OSCILLOSCOPE_SAMPLE_STRIDE;
    const packed = packSeriesChronologicalBytes(series);
    expect(packed.byteLength).toBe(6_000 * stride * 8); // exact 6000 * 84 * 8 = 4,032,000 B
    const unpackedF64 = new Float64Array(packed.buffer);
    expect(unpackedF64[0]).toBe(1001);
    expect(unpackedF64[(6_000 - 1) * stride]).toBe(7000);

    // Live batch push uses raw Uint8Array (zero JSON)
    await pushOscLiveBatchBinary(batch2.subarray(0, 4 * stride), 4, false, 0);
    const [cmd, rawBody, opts] = mock.invokeSpy.mock.calls[0]!;
    expect(cmd).toBe('fs01_osc_push_binary');
    expect(rawBody).toBeInstanceOf(Uint8Array);
    expect((rawBody as Uint8Array).byteLength).toBe(4 * stride * 8);
    expect((opts as { headers: Record<string, string> }).headers['x-fs01-osc-kind']).toBe('live-batch');

    // Decode live batch frame (0x01)
    const liveBuf = new ArrayBuffer(16 + 2 * stride * 8);
    const lv = new DataView(liveBuf);
    lv.setUint8(0, OSC_FRAME_LIVE_BATCH);
    lv.setUint8(1, 1);
    lv.setUint32(4, 2, true);
    lv.setUint32(8, 3, true);
    lv.setFloat64(16, 99, true);
    const decodedLive = decodeOscBinaryFrame(liveBuf);
    expect(decodedLive.kind).toBe('live-batch');
    if (decodedLive.kind === 'live-batch') {
      expect(decodedLive.reset).toBe(true);
      expect(decodedLive.sampleCount).toBe(2);
      expect(decodedLive.droppedCount).toBe(3);
      expect(decodedLive.words[0]).toBe(99);
    }

    // Decode full snapshot frame (0x02)
    const snapBuf = new ArrayBuffer(16 + packed.byteLength);
    const sv = new DataView(snapBuf);
    sv.setUint8(0, OSC_FRAME_FULL_SNAPSHOT);
    sv.setUint8(1, 0);
    sv.setUint32(4, 6_000, true);
    sv.setUint32(8, 5, true);
    new Uint8Array(snapBuf, 16).set(packed);
    const decodedSnap = decodeOscBinaryFrame(snapBuf);
    expect(decodedSnap.kind).toBe('full-snapshot');
    if (decodedSnap.kind === 'full-snapshot') {
      expect(decodedSnap.sampleCount).toBe(6_000);
      expect(decodedSnap.words[0]).toBe(1001);
      expect(decodedSnap.words[(6_000 - 1) * stride]).toBe(7000);
    }

    // Decode Pin A baseline frame (0x03)
    const label = new TextEncoder().encode('Pin A Test');
    const headerPadded = (8 + label.byteLength + 7) & ~7;
    const baseBuf = new ArrayBuffer(headerPadded + stride * 8);
    const baseView = new DataView(baseBuf);
    baseView.setUint8(0, OSC_FRAME_BASELINE_A);
    baseView.setUint16(2, label.byteLength, true);
    baseView.setUint32(4, 1, true);
    new Uint8Array(baseBuf, 8, label.byteLength).set(label);
    baseView.setFloat64(headerPadded, 777, true);
    const decodedBase = decodeOscBinaryFrame(baseBuf);
    expect(decodedBase.kind).toBe('baseline-a');
    if (decodedBase.kind === 'baseline-a') {
      expect(decodedBase.label).toBe('Pin A Test');
      expect(decodedBase.sampleCount).toBe(1);
      expect(decodedBase.words[0]).toBe(777);
    }
  });

  it('TauriNativeSweepRunner streams cell batches and resolves final result over binary channel', async () => {
    const mock = installMockTauriInternals();
    const cfg = createDefaultRigConfig();
    const runner = new TauriNativeSweepRunner();

    const req: SweepRequestV1 = {
      runId: 'stream-1',
      base: { spec: cfg.spec, setup: cfg.setup, condition: cfg.condition, input: cfg.input },
      baseRevisions: { geometryRevision: 1, setupRevision: 1 },
      baseInputEventSeq: 0,
      axes: [
        { path: 'setup.wheelRateF', start: 140, end: 180, count: 16 },
        { path: 'setup.wheelRateR', start: 120, end: 160, count: 16 },
      ],
      metrics: ['cplvN'],
      durationS: 0.2,
      stepHz: 500,
      seed: 0,
      tailPolicy: 'preset',
    };

    const totalCells = 16 * 16;
    const finalRes: SweepResultV1 = {
      runId: req.runId,
      status: 'completed',
      axes: [
        { ...req.axes[0], values: Array.from({ length: 16 }, (_, i) => 140 + (40 * i) / 15) },
        { ...req.axes[1], values: Array.from({ length: 16 }, (_, i) => 120 + (40 * i) / 15) },
      ],
      metrics: [{ metric: 'cplvN', values: Float64Array.from({ length: totalCells }, (_, i) => 10 + i) }],
      cellStatus: new Uint16Array(totalCells),
      cellTrim: Array.from({ length: totalCells }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
      physicsConfigHash: '1'.repeat(64),
      experimentConfigHash: '2'.repeat(64),
      sweepRequestHash: '3'.repeat(64),
      durationS: 0.2,
      stepHz: 500,
      seed: 0,
      totalSteps: 100,
      activeSteps: 0,
      tailSteps: 0,
      sampleStride: 5,
      completedCount: totalCells,
      error: null,
      baseRevisions: req.baseRevisions,
      baseInputEventSeq: 0,
    };

    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrame(finalRes) });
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
    await runner.dispose();
  });

  it('TauriNativeSweepRunner cancelSweep awaits settlement so immediate restart never throws E_BUSY', async () => {
    const mock = installMockTauriInternals();
    const cfg = createDefaultRigConfig();
    const runner = new TauriNativeSweepRunner({ cancelSettleTimeoutMs: 500 });

    const makeReq = (runId: string): SweepRequestV1 => ({
      runId,
      base: { spec: cfg.spec, setup: cfg.setup, condition: cfg.condition, input: cfg.input },
      baseRevisions: { geometryRevision: 1, setupRevision: 1 },
      baseInputEventSeq: 0,
      axes: [
        { path: 'setup.wheelRateF', start: 140, end: 180, count: 16 },
        { path: 'setup.wheelRateR', start: 120, end: 160, count: 16 },
      ],
      metrics: ['cplvN'],
      durationS: 0.2,
      stepHz: 500,
      seed: 0,
      tailPolicy: 'preset',
    });

    const makeRes = (req: SweepRequestV1, status: SweepResultV1['status'], completedCount: number): SweepResultV1 => {
      const total = req.axes[0].count * req.axes[1].count;
      return {
        runId: req.runId,
        status,
        axes: [
          { ...req.axes[0], values: Array.from({ length: 16 }, (_, i) => 140 + (40 * i) / 15) },
          { ...req.axes[1], values: Array.from({ length: 16 }, (_, i) => 120 + (40 * i) / 15) },
        ],
        metrics: [{ metric: 'cplvN', values: Float64Array.from({ length: total }, (_, i) => i) }],
        cellStatus: new Uint16Array(total),
        cellTrim: Array.from({ length: total }, () => ({ achievedLatG: 0, maxLatG: 0, limitAxle: null })),
        physicsConfigHash: '1'.repeat(64),
        experimentConfigHash: '2'.repeat(64),
        sweepRequestHash: '3'.repeat(64),
        durationS: req.durationS,
        stepHz: 500,
        seed: 0,
        totalSteps: 100,
        activeSteps: 0,
        tailSteps: 0,
        sampleStride: 5,
        completedCount,
        error: null,
        baseRevisions: req.baseRevisions,
        baseInputEventSeq: 0,
      };
    };

    const channels = new Map<string, { ch: TauriBinaryChannel<ArrayBuffer>; req: SweepRequestV1 }>();
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const req = args.request as SweepRequestV1;
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        channels.set(req.runId, { ch, req });
        if (req.runId === 'restart-run-2') {
          setTimeout(() => {
            mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrame(makeRes(req, 'completed', 256)) });
            mock.emitCallback(ch.id, { index: 1, end: true });
          }, 5);
        }
        return { runId: req.runId, totalCells: 256, backend: 'tauri-hybrid-rayon' };
      }
      if (cmd === 'fs01_sweep_cancel') {
        const runId = args.runId as string;
        const entry = channels.get(runId);
        if (entry) {
          // Simulate host Rayon workers taking 20ms after cancel RPC to emit final cancelled frame.
          setTimeout(() => {
            mock.emitCallback(entry.ch.id, {
              index: 0,
              message: buildFinalSweepFrame(makeRes(entry.req, 'cancelled', 12)),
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

    // Immediate restart after cancelSweep must NEVER throw E_BUSY.
    const res2 = await runner.startSweep(req2, sink);
    const res1 = await run1Promise;
    expect(res1.status).toBe('cancelled');
    expect(res1.completedCount).toBe(12);
    expect(res2.runId).toBe('restart-run-2');
    expect(res2.status).toBe('completed');

    // Also verify safety fallback timeout when host never responds to cancel.
    const timeoutRunner = new TauriNativeSweepRunner({ cancelSettleTimeoutMs: 25 });
    mock.invokeSpy.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === 'fs01_sweep_start') {
        const req = args.request as SweepRequestV1;
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        if (req.runId === 'after-timeout-2') {
          setTimeout(() => {
            mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrame(makeRes(req, 'completed', 256)) });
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
    const cfg = createDefaultRigConfig();
    const runner = new TauriNativeSweepRunner();

    mock.invokeSpy.mockImplementation(async (cmd: string) => {
      if (cmd === 'fs01_sweep_start') {
        return { runId: 'dispose-run-1', totalCells: 256, backend: 'tauri-hybrid-rayon' };
      }
      return true;
    });

    const req: SweepRequestV1 = {
      runId: 'dispose-run-1',
      base: { spec: cfg.spec, setup: cfg.setup, condition: cfg.condition, input: cfg.input },
      baseRevisions: { geometryRevision: 1, setupRevision: 1 },
      baseInputEventSeq: 0,
      axes: [
        { path: 'setup.wheelRateF', start: 140, end: 180, count: 16 },
        { path: 'setup.wheelRateR', start: 120, end: 160, count: 16 },
      ],
      metrics: ['cplvN'],
      durationS: 0.2,
      stepHz: 500,
      seed: 0,
      tailPolicy: 'preset',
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

  it('pushOscBaselineABinary percent-encodes middle-dot (·) and Chinese labels in x-fs01-label', async () => {
    const mock = installMockTauriInternals();
    mock.invokeSpy.mockResolvedValue(2);

    const series = new OscilloscopeSeries(OSCILLOSCOPE_CAPACITY);
    const words = new Float64Array(2 * OSCILLOSCOPE_SAMPLE_STRIDE);
    words[0] = 1;
    words[OSCILLOSCOPE_SAMPLE_STRIDE] = 2;
    series.appendBatch(words, 2, true);

    const label = '基准配置 · 高下压力 (前软/后硬)';
    await pushOscBaselineABinary(label, series);

    const [cmd, body, opts] = mock.invokeSpy.mock.calls[0]!;
    expect(cmd).toBe('fs01_osc_push_binary');
    expect(body).toBeInstanceOf(Uint8Array);
    expect((body as Uint8Array).byteLength).toBe(2 * OSCILLOSCOPE_SAMPLE_STRIDE * 8);
    const headers = (opts as { headers: Record<string, string> }).headers;
    expect(headers['x-fs01-osc-kind']).toBe('baseline-a');
    expect(headers['x-fs01-label']).toBe(encodeURIComponent(label));
    expect(headers['x-fs01-label']).toContain('%C2%B7');
    // Strictly ASCII header value so Fetch/WebView Headers never throws TypeError.
    expect(/^[\x20-\x7E]*$/.test(headers['x-fs01-label']!)).toBe(true);
    expect(decodeURIComponent(headers['x-fs01-label']!)).toBe(label);
  });

  it('replay controller serializes and coalesces detached live-batch binary pushes under backpressure', async () => {
    const mock = installMockTauriInternals();

    const resolvers: Array<() => void> = [];
    const observedCalls: Array<{
      seqs: number[];
      reset: string;
      dropped: string;
    }> = [];
    let inFlightCount = 0;
    let maxInFlight = 0;

    mock.invokeSpy.mockImplementation((cmd: string, body: unknown, opts?: { headers?: Record<string, string> }) => {
      if (cmd !== 'fs01_osc_push_binary') return Promise.resolve(true);
      inFlightCount += 1;
      maxInFlight = Math.max(maxInFlight, inFlightCount);

      const u8 = body as Uint8Array;
      const f64 = new Float64Array(u8.buffer, u8.byteOffset, u8.byteLength / 8);
      const count = f64.length / OSCILLOSCOPE_SAMPLE_STRIDE;
      const seqs: number[] = [];
      for (let i = 0; i < count; i += 1) {
        seqs.push(f64[i * OSCILLOSCOPE_SAMPLE_STRIDE]!);
      }
      observedCalls.push({
        seqs,
        reset: opts?.headers?.['x-fs01-reset'] ?? '0',
        dropped: opts?.headers?.['x-fs01-dropped'] ?? '0',
      });

      return new Promise<number>((resolve) => {
        resolvers.push(() => {
          inFlightCount -= 1;
          resolve(count);
        });
      });
    });

    const makeBatch = (startSeq: number, count: number, reset: boolean, droppedCount: number) => {
      const words = new Float64Array(count * OSCILLOSCOPE_SAMPLE_STRIDE);
      for (let i = 0; i < count; i += 1) {
        words[i * OSCILLOSCOPE_SAMPLE_STRIDE] = startSeq + i;
      }
      return { words, sampleCount: count, reset, droppedCount };
    };

    const drainedQueue = [
      makeBatch(1, 2, true, 0),
      makeBatch(3, 2, false, 1),
      makeBatch(5, 2, false, 2),
    ];

    const fakeClient = {
      isReady: true,
      drainTelemetrySamples: () => drainedQueue.shift() ?? null,
    } as unknown as PhysicsWorkerClient;

    const controller = createReplayOscilloscopeController({
      getClient: () => fakeClient,
      getUnits: () => 'N',
      getSetupLabel: () => '基准 · Setup',
      getReplaySession: () => null,
      setReplaySession: () => undefined,
      setRunning: () => undefined,
      pullLatestFrame: () => false,
      showToast: () => undefined,
      isOscDetached: () => true,
      oscBridge: createDesktopOscBridge(),
    });

    const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Trigger 3 back-to-back rAF drains while IPC call #1 is still pending.
    controller.drainFromBackend();
    controller.drainFromBackend();
    controller.drainFromBackend();

    await flushMicrotasks();

    expect(observedCalls).toHaveLength(1);
    expect(observedCalls[0]).toEqual({ seqs: [1, 2], reset: '1', dropped: '0' });
    expect(maxInFlight).toBe(1);

    // Complete first IPC call; queued batches 2 and 3 must coalesce into a single ordered second push.
    resolvers.shift()!();
    await flushMicrotasks();

    expect(observedCalls).toHaveLength(2);
    expect(observedCalls[1]).toEqual({ seqs: [3, 4, 5, 6], reset: '0', dropped: '3' });
    expect(maxInFlight).toBe(1);

    // While call #2 is still in flight, queue a normal batch followed by a reset batch:
    // the reset batch must discard the stale pre-reset queued samples.
    drainedQueue.push(makeBatch(7, 2, false, 0), makeBatch(100, 1, true, 0));
    controller.drainFromBackend();
    controller.drainFromBackend();
    resolvers.shift()!();
    await flushMicrotasks();

    expect(observedCalls).toHaveLength(3);
    expect(observedCalls[2]).toEqual({ seqs: [100], reset: '1', dropped: '0' });
    expect(maxInFlight).toBe(1);

    resolvers.shift()!();
    await flushMicrotasks();
    controller.dispose();
  });

  it('P2-3: tauriListen unregisters callback when plugin:event|listen rejects and mapDesktopError aligns with PROTOCOL_ERROR_CODES', async () => {
    const mock = installMockTauriInternals();
    mock.invokeSpy.mockRejectedValueOnce({
      code: 'E_UNSUPPORTED',
      message: 'listen denied',
      fatal: false,
    });

    await expect(tauriListen('fs01:osc-control', () => undefined)).rejects.toMatchObject({
      name: 'ProtocolError',
      code: 'E_UNSUPPORTED',
    });
    // Callback MUST be cleaned up in catch branch (zero leak).
    expect(mock.callbacks.size).toBe(0);

    // Every frozen protocol error code maps cleanly; non-existent E_INVALID_CONFIG falls back to E_INTERNAL.
    for (const code of PROTOCOL_ERROR_CODES) {
      expect(mapDesktopError({ code, message: 'msg' }).code).toBe(code);
    }
    expect(mapDesktopError({ code: 'E_INVALID_CONFIG', message: 'bogus' }).code).toBe('E_INTERNAL');
    expect(mapDesktopError('E_INVALID_CONFIG: bogus').code).toBe('E_INTERNAL');
  });

  it('P2-4: saveNativeBinaryFile supports png format via InvokeBody::Raw', async () => {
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

  it('P2-5: ensureDesktopOscListeners deduplicates concurrent popout calls, rolls back on open failure, and syncUnits/playback broadcast sendOscControl', async () => {
    const mock = installMockTauriInternals();
    let listenCount = 0;
    const oscControlMessages: Array<Record<string, unknown>> = [];
    let failOpenWindow = false;
    let firstListenResolve: ((id: number) => void) | null = null;
    const triggerFirstListen = (id: number) => {
      firstListenResolve?.(id);
    };

    mock.invokeSpy.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === 'plugin:event|listen') {
        listenCount += 1;
        if (listenCount === 1) {
          return new Promise<number>((resolve) => {
            firstListenResolve = resolve;
          });
        }
        return Promise.resolve(listenCount);
      }
      if (cmd === 'plugin:event|unlisten') return Promise.resolve(null);
      if (cmd === 'fs01_osc_push_binary') return Promise.resolve(0);
      if (cmd === 'fs01_osc_send_control') {
        oscControlMessages.push((args?.message ?? {}) as Record<string, unknown>);
        return Promise.resolve(null);
      }
      if (cmd === 'fs01_osc_open_window') {
        if (failOpenWindow) return Promise.reject({ code: 'E_INTERNAL', message: 'window open failed' });
        return Promise.resolve(true);
      }
      if (cmd === 'fs01_osc_close_window') return Promise.resolve(true);
      return Promise.resolve(true);
    });

    const fakeClient = {
      isReady: true,
      isRunning: true,
      control: vi.fn(async () => ({ revisions: { geometryRevision: 1, setupRevision: 1 }, inputEventSeq: 0 })),
      readLatestFrame: () => null,
      drainTelemetrySamples: () => null,
      dispose: vi.fn(async () => undefined),
    } as unknown as PhysicsWorkerClient;

    const store = createWorkbenchStore({
      storage: null,
      clientFactory: () => fakeClient,
      autoStart: false,
    });

    // Inject ready fake client by stubbing init
    (fakeClient as unknown as { init: () => Promise<unknown> }).init = async () => ({
      protocolVersion: 5,
      sessionId: 'test',
      transport: 'transferable',
      config: createDefaultRigConfig(),
      revisions: { geometryRevision: 1, setupRevision: 1 },
      physicsConfigHash: 'a'.repeat(64),
      experimentConfigHash: 'b'.repeat(64),
      staticFeatures: null,
      warnings: [],
    });
    await store.bootWorker();

    try {
      // 1. Concurrent popout calls must share a single inflight ensureDesktopOscListeners promise (exactly 2 listens total, not 4).
      failOpenWindow = true;
      const p1 = store.popoutOscilloscope().catch((e) => e);
      const p2 = store.popoutOscilloscope().catch((e) => e);
      await Promise.resolve();
      triggerFirstListen(1);
      const [err1, err2] = await Promise.all([p1, p2]);
      expect(err1).toBeInstanceOf(Error);
      expect(err2).toBeInstanceOf(Error);
      expect(listenCount).toBe(2);
      // Failed open window MUST roll back oscilloscopeDetached to false!
      expect(store.oscilloscopeDetached()).toBe(false);

      // 2. Successful popout sets detached=true, then syncUnits & playback controls broadcast sendOscControl.
      failOpenWindow = false;
      await store.popoutOscilloscope();
      expect(store.oscilloscopeDetached()).toBe(true);
      expect(listenCount).toBe(2); // Already registered, no duplicates!

      oscControlMessages.length = 0;
      store.updateView({ units: 'kg' });
      expect(oscControlMessages.some((m) => m.action === 'units' && m.units === 'kg')).toBe(true);

      oscControlMessages.length = 0;
      await store.pause();
      expect(oscControlMessages.some((m) => m.action === 'sync-state' && m.running === false)).toBe(true);

      oscControlMessages.length = 0;
      await store.play();
      expect(oscControlMessages.some((m) => m.action === 'sync-state' && m.running === true)).toBe(true);

      oscControlMessages.length = 0;
      await store.stepFrame('forward');
      expect(oscControlMessages.some((m) => m.action === 'sync-state' && m.running === false)).toBe(true);

      oscControlMessages.length = 0;
      await store.resetSimulation();
      expect(oscControlMessages.some((m) => m.action === 'sync-state' && m.cursorIndex === null)).toBe(true);
    } finally {
      await store.dispose();
    }
  });
});
