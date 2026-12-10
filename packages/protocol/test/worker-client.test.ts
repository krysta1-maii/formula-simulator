import { describe, expect, it, vi } from 'vitest';
import type { ProtocolErrorCode } from '../src/backend';
import {
  compileTrackGeometrySnapshot,
  encodeEpisodeBundle,
} from '../src/episode-bundle';
import { ProtocolException, asProtocolException } from '../src/errors';
import {
  FRAME_PAIR_WORD_COUNT,
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
} from '../src/frame-layout';
import {
  WORKER_PROTOCOL,
  type WorkerRequest,
  type WorkerRequestType,
  type WorkerResponseType,
} from '../src/messages';
import {
  MAX_TIMED_OUT_REQUEST_IDS,
  PhysicsWorkerClient,
  type PhysicsWorkerClientOptions,
  type WorkerEndpoint,
} from '../src/worker-client';
import { WorkerSessionLifecycle } from '../src/worker-lifecycle';
import {
  HASH_A,
  makeFeasibilityReport,
  makeInit,
  makePhysicsInput,
  makeReady,
  makeReplayExportResult,
  makeSelfTestReport,
  makeStaticFeatures,
  makeSweepRequest,
  makeSweepResult,
} from './fixtures';

function makeDummyBundleBuffer(episodeEpoch = 1): ArrayBuffer {
  const input = makePhysicsInput();
  return encodeEpisodeBundle({
    episodeEpoch,
    mode: 'steady_trim',
    sourceKind: 'live-experiment',
    stepHz: 500,
    tracks: [
      {
        id: 'live',
        label: 'Live',
        sampleCount: 1,
        terminationKind: 'steady_point',
        settlingTimeS: null,
        activeExcitationDurationS: 0,
        totalDurationS: 0,
        divergedAtSample: null,
        failureReason: null,
        geometrySnapshot: compileTrackGeometrySnapshot(input),
        staticFeatures: makeStaticFeatures(),
        summary: null,
        framesF64: new Float64Array(FRAME_PAIR_WORD_COUNT),
        telemetryF64: new Float64Array(TELEMETRY_SAMPLE_V6_WORD_COUNT),
      },
    ],
  });
}

class ProtocolMockWorker implements WorkerEndpoint {
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null = null;
  onerror: ((event: ErrorEvent) => unknown) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null = null;
  readonly requests: WorkerRequest[] = [];
  readonly transfers: Transferable[][] = [];
  terminated = false;
  holdTypes = new Set<WorkerRequestType>();
  throwOnDispose = false;
  sweepStart: WorkerRequest | null = null;
  episodeStart: WorkerRequest | null = null;
  private eventSeq = 0;

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    const request = message as WorkerRequest;
    this.requests.push(request);
    this.transfers.push(transfer);
    if (request.type === 'dispose' && this.throwOnDispose) {
      throw new Error('Worker transport closed');
    }
    if (this.holdTypes.has(request.type)) return;
    switch (request.type) {
      case 'init':
        this.emit('ready', request.requestId, makeReady());
        break;
      case 'evaluateFeasibility':
        this.emit('feasibilityResult', request.requestId, makeFeasibilityReport(true));
        break;
      case 'episodeSolve': {
        this.episodeStart = request;
        const req = request.payload as { episodeEpoch: number };
        this.emit('episodeProgress', null, {
          episodeEpoch: req.episodeEpoch,
          trackIndex: 0,
          trackId: 'live',
          startSampleIndex: 0,
          chunkSampleCount: 1,
          solvedSampleCount: 1,
          totalSampleCount: 1,
          progress: 1,
        });
        this.emit('episodeComplete', request.requestId, {
          episodeEpoch: req.episodeEpoch,
          status: 'ready',
          bundleBuffer: makeDummyBundleBuffer(req.episodeEpoch),
          solveDurationMs: 2.4,
        });
        break;
      }
      case 'episodeCancel': {
        const req = request.payload as { episodeEpoch: number };
        this.emit('episodeCancelled', request.requestId, {
          episodeEpoch: req.episodeEpoch,
          cancelled: true,
        });
        break;
      }
      case 'episodeDecodeReplay': {
        const req = request.payload as { episodeEpoch: number };
        this.emit('episodeComplete', request.requestId, {
          episodeEpoch: req.episodeEpoch,
          status: 'ready',
          bundleBuffer: makeDummyBundleBuffer(req.episodeEpoch),
        });
        break;
      }
      case 'episodeExportReplay': {
        const opts = request.payload as { format: 'fs01replay' | 'csv'; compression: 'none' | 'gzip' };
        this.emit('replayExported', request.requestId, makeReplayExportResult(opts.format, opts.compression));
        break;
      }
      case 'selfTests':
        this.emit('selfTestReport', request.requestId, makeSelfTestReport(30));
        break;
      case 'sweepStart':
        this.sweepStart = request;
        break;
      case 'sweepCancel': {
        const req = request.payload as { runId: string };
        this.emit('sweepCancelled', request.requestId, { runId: req.runId, cancelled: true });
        break;
      }
      case 'sweepGridPrepare':
        this.emit('sweepGridPrepared', request.requestId, { gridId: 'grid-1' });
        break;
      case 'sweepCellFast': {
        const cellIndex = (request.payload as { cellIndex: number }).cellIndex;
        this.emit('sweepCellFastResult', request.requestId, {
          cellIndex,
          words: new Float64Array([0, 0.5, 1.2, 1, 0.01]).buffer,
        });
        break;
      }
      case 'sweepGridDispose':
        this.emit('sweepGridDisposed', request.requestId, null);
        break;
      case 'dispose':
        this.emit('disposed', request.requestId, null);
        break;
      default:
        throw new Error(`Unexpected mock request: ${request.type}`);
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(type: WorkerResponseType, requestId: string | null, payload: unknown): void {
    this.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL,
        sessionId: 'session-1',
        epoch: 1,
        seq: ++this.eventSeq,
        requestId,
        type,
        payload,
      },
    } as MessageEvent<unknown>);
  }

  emitOldSession(requestId: string): void {
    this.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL,
        sessionId: 'old-session',
        epoch: 1,
        seq: this.eventSeq + 1,
        requestId,
        type: 'disposed',
        payload: null,
      },
    } as MessageEvent<unknown>);
  }

  emitError(
    requestId: string | null,
    code: ProtocolErrorCode,
    fatal: boolean,
    details: Record<string, unknown> | null = null,
  ): void {
    this.emit('error', requestId, {
      code,
      sessionId: 'session-1',
      requestId,
      fatal,
      message: code,
      details,
    });
  }
}

async function initialized(
  options: PhysicsWorkerClientOptions = {},
): Promise<{ worker: ProtocolMockWorker; client: PhysicsWorkerClient }> {
  const worker = new ProtocolMockWorker();
  const client = new PhysicsWorkerClient(worker, options);
  const ready = await client.init(makeInit());
  expect(ready.protocolVersion).toBe(6);
  return { worker, client };
}

describe('PhysicsWorkerClient v6 RPC protocol', () => {
  it('handles feasibility evaluation, chunked episode solving, replay decode/export, and self-tests', async () => {
    const { worker, client } = await initialized();
    const input = makePhysicsInput();

    const baselineCached = client.cachedResponseCount;
    expect(baselineCached).toBe(1);

    const report = await client.evaluateFeasibility({
      input,
      parameterRanges: [{ path: 'setup.torsionRateF', min: 600, max: 3200 }],
    });
    expect(report.feasible).toBe(true);
    expect(client.cachedResponseCount).toBe(baselineCached);

    const progressChunks: number[] = [];
    const episodeRes = await client.solveEpisode(
      {
        episodeEpoch: 9,
        tracks: [{ id: 'live', label: 'Live', vehicle: input.vehicle, setup: input.setup }],
        boundary: input.boundary,
        excitation: null,
        stepHz: 500,
        seed: 0,
      },
      {
        onProgress: (chunk) => progressChunks.push(chunk.progress),
      },
    );
    expect(progressChunks).toEqual([1]);
    expect('bundleBuffer' in episodeRes).toBe(true);
    expect(client.cachedResponseCount).toBe(baselineCached);

    const cancelAck = await client.cancelEpisode(9);
    expect(cancelAck).toEqual({ episodeEpoch: 9, cancelled: true });

    const replayBuf = new ArrayBuffer(32);
    const decodedRes = await client.decodeReplay({ episodeEpoch: 10, data: replayBuf, fileName: 'a.fs01replay' });
    expect(decodedRes.status).toBe('ready');
    const decodeReqIdx = worker.requests.findIndex((r) => r.type === 'episodeDecodeReplay');
    expect(worker.transfers[decodeReqIdx]).toEqual([replayBuf]);

    const exported = await client.exportReplay({
      input,
      stepHz: 500,
      seed: 0,
      format: 'fs01replay',
      compression: 'gzip',
    });
    expect(exported.format).toBe('fs01replay');

    const selfTest = await client.runSelfTests(input);
    expect(selfTest.allPass).toBe(true);

    worker.emitOldSession('stale');
    expect(client.isReady).toBe(true);

    await client.dispose();
    expect(worker.terminated).toBe(true);
  });

  it('caches non-bypass requestIds and isolates sweep streaming, cancellation, and fast grid RPCs', async () => {
    const { worker, client } = await initialized();
    const input = makePhysicsInput();

    const first = client.request('selfTests', { input }, { requestId: 'st-1' });
    const dup = client.request('selfTests', { input }, { requestId: 'st-1' });
    expect(await first).toEqual(await dup);
    expect(worker.requests.filter((r) => r.requestId === 'st-1')).toHaveLength(1);
    expect(client.cachedResponseCount).toBe(2);

    const gridId = await client.prepareSweepGrid(makeSweepRequest(), HASH_A);
    expect(gridId).toBe('grid-1');
    const fastWords = await client.runSweepCellFast(gridId, 0, 1);
    expect(fastWords).toHaveLength(5);
    await client.disposeSweepGrid(gridId);

    const sink = { onProgress: vi.fn(), onCell: vi.fn() };
    const sweepPromise = client.startSweep(makeSweepRequest(), sink);
    const cancelAck = await client.cancelSweep('sweep-1');
    expect(cancelAck).toEqual({ runId: 'sweep-1', cancelled: true });

    worker.emit('sweepProgress', worker.sweepStart!.requestId, {
      runId: 'sweep-1',
      completedCount: 0,
      total: 256,
      lastCellIndex: null,
    });
    worker.emit('sweepCell', worker.sweepStart!.requestId, {
      runId: 'sweep-1',
      cellIndex: 0,
      metrics: [Number.NaN, Number.NaN],
      status: 3,
    });
    const cancelled = makeSweepResult('cancelled');
    cancelled.cellStatus.fill(3);
    for (const m of cancelled.metrics) m.values.fill(Number.NaN);
    for (const t of cancelled.cellTrim) {
      t.achievedLatG = Number.NaN;
      t.maxLatG = Number.NaN;
    }
    worker.emit('sweepResult', worker.sweepStart!.requestId, cancelled);
    expect((await sweepPromise).status).toBe('cancelled');
    expect(sink.onProgress).toHaveBeenCalledTimes(1);
    expect(sink.onCell).toHaveBeenCalledTimes(1);

    await client.dispose();
  });

  it('enforces strictly increasing worker sequences and handles request timeouts cleanly', async () => {
    const { worker, client } = await initialized({ requestTimeoutMs: 10 });
    worker.holdTypes.add('selfTests');

    await expect(client.runSelfTests(makePhysicsInput())).rejects.toMatchObject({
      code: 'E_IO',
      fatal: false,
    });
    expect(client.timedOutRequestCount).toBe(1);
    expect(client.timedOutRequestCount).toBeLessThanOrEqual(MAX_TIMED_OUT_REQUEST_IDS);
    expect(client.isReady).toBe(true);

    worker.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL,
        sessionId: 'session-1',
        epoch: 1,
        seq: 99,
        requestId: null,
        type: 'disposed',
        payload: null,
      },
    } as MessageEvent<unknown>);
    expect(client.isReady).toBe(false);
    expect(worker.terminated).toBe(true);

    const err = new ProtocolException('E_INFEASIBLE', 'Constraint violated');
    expect(err.fatal).toBe(false);
  });

  it('backfills null sessionId and requestId in asProtocolException without overriding existing ids', () => {
    const bare = new ProtocolException('E_BAD_CONFIG', 'bad config');
    const backfilled = asProtocolException(bare, 'E_INTERNAL', {
      sessionId: 'sess-a',
      requestId: 'req-a',
    });
    expect(backfilled).toBeInstanceOf(ProtocolException);
    expect(backfilled).not.toBe(bare);
    expect(backfilled.code).toBe('E_BAD_CONFIG');
    expect(backfilled.fatal).toBe(false);
    expect(backfilled.sessionId).toBe('sess-a');
    expect(backfilled.requestId).toBe('req-a');

    const alreadyPopulated = new ProtocolException('E_BAD_CONFIG', 'populated', {
      sessionId: 'orig-sess',
      requestId: 'orig-req',
    });
    const unchanged = asProtocolException(alreadyPopulated, 'E_INTERNAL', {
      sessionId: 'other-sess',
      requestId: 'other-req',
    });
    expect(unchanged).toBe(alreadyPopulated);
    expect(unchanged.sessionId).toBe('orig-sess');
    expect(unchanged.requestId).toBe('orig-req');

    const plainBackfilled = asProtocolException(
      {
        code: 'E_INFEASIBLE',
        sessionId: null,
        requestId: null,
        fatal: false,
        message: 'infeasible',
        details: null,
      },
      'E_INTERNAL',
      { sessionId: 'sess-b', requestId: 'req-b' },
    );
    expect(plainBackfilled.code).toBe('E_INFEASIBLE');
    expect(plainBackfilled.fatal).toBe(false);
    expect(plainBackfilled.sessionId).toBe('sess-b');
    expect(plainBackfilled.requestId).toBe('req-b');
  });

  it('routes non-fatal worker errors via envelope requestId fallback without killing the worker', async () => {
    const { worker, client } = await initialized();
    worker.holdTypes.add('selfTests');

    const p1 = client.runSelfTests(makePhysicsInput());
    const req1 = worker.requests.at(-1)!;
    worker.emit('error', req1.requestId, {
      code: 'E_BAD_CONFIG',
      sessionId: null,
      requestId: null,
      fatal: false,
      message: 'non-fatal config error',
      details: null,
    });

    await expect(p1).rejects.toMatchObject({
      code: 'E_BAD_CONFIG',
      fatal: false,
      sessionId: 'session-1',
      requestId: req1.requestId,
    });
    expect(client.isReady).toBe(true);
    expect(worker.terminated).toBe(false);

    const p2 = client.runSelfTests(makePhysicsInput());
    const req2 = worker.requests.at(-1)!;
    worker.emit('error', req2.requestId, { malformed: true });
    await expect(p2).rejects.toMatchObject({
      code: 'E_BAD_MESSAGE',
      fatal: false,
      requestId: req2.requestId,
    });
    expect(client.isReady).toBe(true);
    expect(worker.terminated).toBe(false);

    worker.emit('error', 'unknown-req-id', {
      code: 'E_CANCELLED',
      sessionId: 'session-1',
      requestId: 'unknown-req-id',
      fatal: false,
      message: 'late cancellation',
      details: null,
    });
    expect(client.isReady).toBe(true);
    expect(worker.terminated).toBe(false);

    worker.holdTypes.delete('selfTests');
    const report = await client.runSelfTests(makePhysicsInput());
    expect(report.allPass).toBe(true);

    worker.holdTypes.add('selfTests');
    const p3 = client.runSelfTests(makePhysicsInput());
    const req3 = worker.requests.at(-1)!;
    worker.emit('error', req3.requestId, {
      code: 'E_NUMERICS',
      sessionId: null,
      requestId: null,
      fatal: true,
      message: 'fatal numerics failure',
      details: null,
    });
    await expect(p3).rejects.toMatchObject({
      code: 'E_NUMERICS',
      fatal: true,
      requestId: req3.requestId,
    });
    expect(client.isReady).toBe(false);
    expect(client.lifecycleState).toBe('disposed');
    expect(worker.terminated).toBe(true);
  });

  it('WorkerSessionLifecycle enforces 5-state transitions, dispose dedup, and disposing ACK filtering', async () => {
    const lifecycle = new WorkerSessionLifecycle('Test worker');
    expect(lifecycle.state).toBe('idle');
    expect(() => lifecycle.assertCanSend()).toThrowError(ProtocolException);

    lifecycle.beginInit();
    expect(lifecycle.state).toBe('initializing');
    expect(() => lifecycle.beginInit()).toThrowError(/already initialized/);
    expect(lifecycle.markReady()).toBe(true);
    expect(lifecycle.state).toBe('ready');
    expect(lifecycle.allowsIncomingMessage('episodeComplete')).toBe(true);

    let releaseDispose!: () => void;
    let disposeRuns = 0;
    let finalizeRuns = 0;
    const d1 = lifecycle.beginDispose(
      () => {
        disposeRuns += 1;
        return new Promise<void>((resolve) => {
          releaseDispose = resolve;
        });
      },
      () => {
        finalizeRuns += 1;
      },
    );
    const d2 = lifecycle.beginDispose();
    expect(d1).toBe(d2);
    expect(lifecycle.state).toBe('disposing');
    expect(lifecycle.allowsIncomingMessage('disposed')).toBe(true);
    expect(lifecycle.allowsIncomingMessage('error')).toBe(true);
    expect(lifecycle.allowsIncomingMessage('episodeProgress')).toBe(false);
    expect(() => lifecycle.assertCanSend()).toThrowError(/disposing/);
    expect(() => lifecycle.assertCanSend({ allowDisposing: true })).not.toThrow();

    expect(lifecycle.markDisposed(() => {
      finalizeRuns += 1;
    })).toBe(true);
    expect(finalizeRuns).toBe(1);
    releaseDispose();
    await d1;
    expect(lifecycle.state).toBe('disposed');
    expect(disposeRuns).toBe(1);
    expect(finalizeRuns).toBe(1);
    expect(lifecycle.allowsIncomingMessage('disposed')).toBe(false);
    expect(lifecycle.resetToIdle()).toBe(false);
  });
});
