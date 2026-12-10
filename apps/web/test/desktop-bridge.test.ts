import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FS01_REPLAY_CONTRACT_ID,
  PROTOCOL_ERROR_CODES,
  compileTrackGeometrySnapshot,
  createDefaultPhysicsInputV1,
  encodeEpisodeBundle,
  encodeReplayContainer,
  type EpisodeBundleV2,
  type EpisodeSolveRequest,
  type SweepRequest,
  type SweepResult,
} from '@fs01/protocol';
import {
  SWEEP_FINAL_FRAME_VERSION,
  SWEEP_FRAME_CELL_BATCH,
  SWEEP_FRAME_FINAL_RESULT,
  TauriBinaryChannel,
  TauriNativeSweepRunner,
  cancelEpisodeBundleTauri,
  decodeEpisodeReplayTauri,
  decodeOpenReplayBinaryResponse,
  decodeSweepCellBatchFrame,
  decodeSweepFinalResultFrame,
  evaluateFeasibilityTauri,
  exportEpisodeReplayTauri,
  getDesktopSessionToken,
  isTauriDesktop,
  mapDesktopError,
  openNativeReplayFile,
  saveNativeBinaryFile,
  solveEpisodeBundleTauri,
  tauriListen,
  type NativeSweepRunner,
} from '../src/platform/desktop';
import { resetDesktopSessionTokenForTests } from '../src/platform/desktop/tauri-ipc';
import { createSweepController } from '../src/domain/sweep/controller';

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

function buildFinalSweepFrameV2(result: SweepResult): ArrayBuffer {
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
  const statusEnd = align8(axesEnd + total * 2);
  const trimEnd = align8(statusEnd + total * 16 + total);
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

  it('decodes binary sweep cell batch and v2 final SweepResult preserving NaN bits', () => {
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

    const expected: SweepResult = {
      runId: 'native-run-1',
      status: 'completed',
      axes: [
        { path: 'setup.torsionRateF', start: 1100, end: 1900, count: 2, values: [1100, 1900] },
        { path: 'setup.torsionRateR', start: 1200, end: 2000, count: 2, values: [1200, 2000] },
      ],
      metrics: [
        { metric: 'cplvN', values: new Float64Array([101.5, 102.5, Number.NaN, 104.5]) },
        { metric: 'settlingTimeS', values: new Float64Array([0.65, 0.72, 0.88, 0.91]) },
      ],
      cellStatus: new Uint16Array([0, 0, 1, 0]),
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

    const encoded = buildFinalSweepFrameV2(expected);
    const decoded = decodeSweepFinalResultFrame(encoded);
    expect(decoded.runId).toBe('native-run-1');
    expect(decoded.status).toBe('completed');
    expect(decoded.inputHash).toBe('a'.repeat(64));
    expect(Array.from(decoded.cellStatus)).toEqual([0, 0, 1, 0]);
    expect(decoded.cellTrim[0]!.limitAxle).toBe('front');
    expect(decoded.cellTrim[1]!.limitAxle).toBe('rear');
    expect(decoded.cellTrim[2]!.limitAxle).toBeNull();
    expect(Number.isNaN(decoded.cellTrim[2]!.achievedLatG)).toBe(true);
    expect(decoded.metrics[0]!.values[0]).toBe(101.5);
    expect(Number.isNaN(decoded.metrics[0]!.values[2])).toBe(true);
    expect(decoded.metrics[1]!.metric).toBe('settlingTimeS');
    expect(decoded.metrics[1]!.values[3]).toBe(0.91);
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

  it('wires Tauri v2 episode, feasibility, and FS01RPL6 export/decode IPC commands cleanly', async () => {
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
          telemetryF64: new Float64Array(84),
        },
      ],
    });

    const replayBuffer = encodeReplayContainer(
      {
        formatMajor: 2,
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
      if (cmd === 'fs01_evaluate_feasibility_and_slices') {
        return {
          feasible: true,
          violations: [],
          slices: [],
          evalDurationMs: 0.8,
        };
      }
      if (cmd === 'fs01_export_episode_replay') {
        return replayBuffer.slice(0);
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
    expect(bundle.version).toBe(2);
    expect(bundle.episodeEpoch).toBe(7);
    expect(bundle.tracks[0]!.terminationKind).toBe('steady_point');

    const cancelled = await cancelEpisodeBundleTauri(7);
    expect(cancelled).toBe(true);

    const report = await evaluateFeasibilityTauri({ input, parameterRanges: [] });
    expect(report.feasible).toBe(true);

    const exported = await exportEpisodeReplayTauri({
      input,
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'none',
    });
    expect(exported.format).toBe('fs01replay');
    expect(exported.compression).toBe('none');
    expect(new TextDecoder().decode(new Uint8Array(exported.data).slice(0, 8))).toBe('FS01RPL6');

    const decoded = await decodeEpisodeReplayTauri({
      episodeEpoch: 7,
      data: exported.data,
      fileName: 'tauri-clip.fs01replay',
    });
    expect(decoded.version).toBe(2);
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
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        setTimeout(() => {
          mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrameV2(finalRes) });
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
        const req = args.request as SweepRequest;
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        channels.set(req.runId, { ch, req });
        if (req.runId === 'restart-run-2') {
          setTimeout(() => {
            mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrameV2(makeRes(req, 'completed', 256)) });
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
              message: buildFinalSweepFrameV2(makeRes(entry.req, 'cancelled', 12)),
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
        const req = args.request as SweepRequest;
        const ch = args.onEvent as TauriBinaryChannel<ArrayBuffer>;
        if (req.runId === 'after-timeout-2') {
          setTimeout(() => {
            mock.emitCallback(ch.id, { index: 0, message: buildFinalSweepFrameV2(makeRes(req, 'completed', 256)) });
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
