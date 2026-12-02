import { describe, expect, it, vi } from 'vitest';
import {
  MAX_TIMED_OUT_REQUEST_IDS, PhysicsWorkerClient, type PhysicsWorkerClientOptions, type WorkerEndpoint,
} from '../src/worker-client';
import { ProtocolException } from '../src/errors';
import { WORKER_PROTOCOL, type WorkerRequest, type WorkerRequestType, type WorkerResponseType } from '../src/messages';
import { SharedFrameProducer, createSharedFrameBuffer } from '../src/shared';
import type { BackendCommand, PhysicsInit, ProtocolErrorCode, RevisionToken } from '../src/backend';
import {
  HASH_A, HASH_B, makeAck, makeInit, makeReady, makeReplayExportResult, makeReplayInfo,
  makeReplaySeriesData, makeSelfTestReport, makeStaticFeatures, makeSweepRequest,
  makeSweepResult, makeTelemetrySampleWords,
} from './fixtures';
import { TELEMETRY_SAMPLE_WORD_COUNT } from '../src/frame-layout';

class ProtocolMockWorker implements WorkerEndpoint {
  onmessage: ((event: MessageEvent<unknown>) => unknown) | null = null;
  onerror: ((event: ErrorEvent) => unknown) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => unknown) | null = null;
  readonly requests: WorkerRequest[] = [];
  readonly transfers: Transferable[][] = [];
  terminated = false;
  holdControl = false;
  holdTypes = new Set<WorkerRequestType>();
  throwOnDispose = false;
  staleConfigure = false;
  replayClosePayload: { revisions: RevisionToken; running: boolean } | null = null;
  revisions: RevisionToken = { geometryRevision: 0, setupRevision: 0 };
  sweepStart: WorkerRequest | null = null;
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
      case 'init': {
        const init = request.payload as PhysicsInit;
        this.emit('event', request.requestId, makeReady(init.transport.mode));
        break;
      }
      case 'configure':
        if (this.staleConfigure) {
          this.staleConfigure = false;
          this.revisions = { geometryRevision: 2, setupRevision: 3 };
          this.emitError(request.requestId!, 'E_STALE_REVISION', false, { revisions: this.revisions });
        } else this.emit('ack', request.requestId, {
          ...makeAck(request.requestId!, 'configure', this.revisions),
          config: makeReady('transferable').config,
          physicsConfigHash: HASH_A, experimentConfigHash: HASH_B,
          staticFeatures: makeStaticFeatures(),
        });
        break;
      case 'control': {
        if (this.holdControl) return;
        const command = (request.payload as { command: BackendCommand }).command;
        this.emit('ack', request.requestId, makeAck(request.requestId!, command, this.revisions));
        break;
      }
      case 'setPlaybackRate': {
        const rate = (request.payload as { rate: number }).rate;
        this.emit('playbackRateSet', request.requestId, { rate });
        break;
      }
      case 'replayOpen': case 'replaySeek':
        this.emit('replayOpened', request.requestId, makeReplayInfo());
        break;
      case 'replayClose':
        this.emit('replayClosed', request.requestId, this.replayClosePayload);
        break;
      case 'sweepRegisterResult':
        this.emit('sweepResultRegistered', request.requestId, null);
        break;
      case 'sweepApply':
        this.emit('ack', request.requestId, {
          ...makeAck(request.requestId!, 'sweepApply', { geometryRevision: 1, setupRevision: 2 }),
          staticFeatures: makeStaticFeatures(),
        });
        break;
      case 'replayExport': {
        const opts = (request.payload as { format?: 'fs01replay' | 'csv'; compression?: 'none' | 'gzip' }) ?? {};
        const format = opts.format ?? 'fs01replay';
        const compression = format === 'csv' ? 'none' : (opts.compression ?? 'gzip');
        this.emit('replayExported', request.requestId, makeReplayExportResult(format, compression));
        break;
      }
      case 'replaySeries':
        this.emit('replaySeriesResult', request.requestId, makeReplaySeriesData(5));
        break;
      case 'selfTests':
        this.emit('selfTestReport', request.requestId, makeSelfTestReport(30));
        break;
      case 'sweepStart': this.sweepStart = request; break;
      case 'sweepCancel': this.emit('event', request.requestId, null); break;
      case 'sweepCellFast': {
        const cellIndex = (request.payload as { cellIndex: number }).cellIndex;
        this.emit('sweepCellFastResult', request.requestId, {
          cellIndex,
          words: new Float64Array([0, 0.5, 1.2, 1, 0.01]).buffer,
        });
        break;
      }
      case 'dispose': this.emit('disposed', request.requestId, null); break;
      default: throw new Error(`Unexpected mock request: ${request.type}`);
    }
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(type: WorkerResponseType, requestId: string | null, payload: unknown): void {
    this.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL, sessionId: 'session-1', epoch: 1,
        seq: ++this.eventSeq, requestId, type, payload,
      },
    } as MessageEvent<unknown>);
  }

  emitOldSession(requestId: string): void {
    this.onmessage?.({
      data: {
        protocol: WORKER_PROTOCOL, sessionId: 'old-session', epoch: 1,
        seq: this.eventSeq + 1, requestId, type: 'ack', payload: null,
      },
    } as MessageEvent<unknown>);
  }

  emitError(
    requestId: string | null, code: ProtocolErrorCode, fatal: boolean,
    details: Record<string, unknown> | null = null,
  ): void {
    this.emit('error', requestId, {
      code, sessionId: 'session-1', requestId, fatal,
      message: code, details,
    });
  }
}

async function initialized(
  options: PhysicsWorkerClientOptions = {},
): Promise<{ worker: ProtocolMockWorker; client: PhysicsWorkerClient }> {
  const worker = new ProtocolMockWorker();
  const client = new PhysicsWorkerClient(worker, { crossOriginIsolated: false, ...options });
  await client.init({ ...makeInit({ mode: 'transferable', ...{
    core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
    extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
  } }), transport: 'auto' });
  return { worker, client };
}

function expectCode(action: () => unknown, code: ProtocolErrorCode): void {
  try {
    action();
    throw new Error('Expected protocol error');
  } catch (error) {
    expect(error).toBeInstanceOf(ProtocolException);
    expect((error as ProtocolException).code).toBe(code);
  }
}

describe('PhysicsWorkerClient protocol mock (not browser/WASM evidence)', () => {
  it('caches in-flight and completed requestIds without repeating side effects', async () => {
    const { worker, client } = await initialized();
    const first = client.request<{ applied: boolean }>('control', { command: 'play' }, { requestId: 'fixed', command: 'play' });
    const duplicate = client.request<{ applied: boolean }>('control', { command: 'play' }, { requestId: 'fixed', command: 'play' });
    expect((await first).applied).toBe(true);
    expect((await duplicate).applied).toBe(false);
    expect((await client.request<{ applied: boolean }>('control', { command: 'play' }, {
      requestId: 'fixed', command: 'play',
    })).applied).toBe(false);
    expect(worker.requests.filter((request) => request.requestId === 'fixed')).toHaveLength(1);
    await client.dispose();
  });

  it('returns stale revision without killing the session and drops old sessions', async () => {
    const { worker, client } = await initialized();
    worker.staleConfigure = true;
    await expect(client.configure({ setup: { wheelRateF: 150 } }, {
      geometryRevision: 0, setupRevision: 0,
    })).rejects.toMatchObject({ code: 'E_STALE_REVISION' });
    expect(client.revisions).toEqual({ geometryRevision: 2, setupRevision: 3 });
    worker.emitOldSession('obsolete');
    await expect(client.control('pause')).resolves.toMatchObject({ applied: true });
    expect(client.isReady).toBe(true);
    await client.dispose();
  });

  it('routes replay open/seek/close responses', async () => {
    const { client } = await initialized();
    const opened = await client.openReplay({ source: 'live-ring', initialSampleIndex: null });
    expect(opened.replaySessionId).toBe('replay-1');
    expect((await client.seekReplay(opened.replaySessionId, 0)).sampleIndex).toBe(0);
    await client.closeReplay(opened.replaySessionId);
    await client.dispose();
  });

  it('isolates sweep events, supports cancellation, and drops late events', async () => {
    const { worker, client } = await initialized();
    const sink = { onProgress: vi.fn(), onCell: vi.fn() };
    const resultPromise = client.startSweep(makeSweepRequest(), sink);
    await client.cancelSweep('sweep-1');
    worker.emit('sweepProgress', worker.sweepStart!.requestId, {
      runId: 'sweep-1', completedCount: 0, total: 256, lastCellIndex: null,
    });
    worker.emit('sweepCell', worker.sweepStart!.requestId, {
      runId: 'sweep-1', cellIndex: 0, metrics: [Number.NaN], status: 3,
    });
    const cancelled = makeSweepResult('cancelled');
    cancelled.cellStatus.fill(3);
    cancelled.metrics[0]!.values.fill(Number.NaN);
    for (const trim of cancelled.cellTrim) {
      trim.achievedLatG = Number.NaN;
      trim.maxLatG = Number.NaN;
    }
    worker.emit('sweepResult', worker.sweepStart!.requestId, cancelled);
    expect((await resultPromise).status).toBe('cancelled');
    worker.emit('sweepProgress', worker.sweepStart!.requestId, {
      runId: 'sweep-1', completedCount: 200, total: 256, lastCellIndex: 100,
    });
    expect(sink.onProgress).toHaveBeenCalledTimes(1);
    expect(sink.onCell).toHaveBeenCalledTimes(1);
    await client.dispose();
  });

  it('accepts failed-cell NaN results from the Worker', async () => {
    const { worker, client } = await initialized();
    const sink = { onProgress: vi.fn(), onCell: vi.fn() };
    const resultPromise = client.startSweep(makeSweepRequest(), sink);
    const failed = makeSweepResult('completed');
    failed.cellStatus[0] = 2;
    failed.metrics[0]!.values[0] = Number.NaN;
    failed.cellTrim[0]!.achievedLatG = Number.NaN;
    failed.cellTrim[0]!.maxLatG = Number.NaN;
    worker.emit('sweepResult', worker.sweepStart!.requestId, failed);
    await expect(resultPromise).resolves.toBe(failed);
    await client.dispose();
  });

  it('faults the session when a successful Worker cell contains NaN', async () => {
    const { worker, client } = await initialized();
    const sink = { onProgress: vi.fn(), onCell: vi.fn() };
    const resultPromise = client.startSweep(makeSweepRequest(), sink);
    const invalid = makeSweepResult('completed');
    invalid.metrics[0]!.values[0] = Number.NaN;
    const rejection = expect(resultPromise).rejects.toMatchObject({ code: 'E_BAD_MESSAGE' });
    worker.emit('sweepResult', worker.sweepStart!.requestId, invalid);
    await rejection;
    expect(client.isReady).toBe(false);
    await client.dispose();
  });

  it('rejects pending requests on fault and all later calls with E_DISPOSED', async () => {
    const { worker, client } = await initialized();
    worker.holdControl = true;
    const pending = client.control('play');
    worker.onerror?.({ message: 'boom', error: new Error('boom') } as ErrorEvent);
    await expect(pending).rejects.toMatchObject({ code: 'E_INTERNAL' });
    expect(worker.terminated).toBe(true);
    expect(client.isReady).toBe(false);
    await expect(client.control('pause')).rejects.toMatchObject({ code: 'E_DISPOSED' });
    expectCode(() => client.readLatestFrame(), 'E_DISPOSED');
    await client.dispose();
  });

  it('treats malformed detached frames as fatal instead of using JSON fallback', async () => {
    const { worker, client } = await initialized();
    const core = new ArrayBuffer(1152);
    const extension = new ArrayBuffer(240);
    worker.emit('frame', null, {
      frameSeq: 1, revisions: { geometryRevision: 0, setupRevision: 0 }, core, extension,
    });
    expect(client.isReady).toBe(false);
    expectCode(() => client.readLatestFrame(), 'E_DISPOSED');
    await client.dispose();
  });

  it('uses a single shared FrameView lease through the backend API', async () => {
    const worker = new ProtocolMockWorker();
    const client = new PhysicsWorkerClient(worker, { crossOriginIsolated: true });
    const buffer = createSharedFrameBuffer(1);
    await client.init(makeInit({ mode: 'shared', buffer }));
    const producer = new SharedFrameProducer(buffer, 1);
    producer.publishFrame((core, extension, frameSeq) => {
      core.fill(frameSeq);
      extension.fill(frameSeq + 1);
      core[0] = frameSeq; core[1] = 0.01; core[2] = 0; core[3] = 0; core[4] = 0;
    });
    const view = client.readLatestFrame();
    expect(view?.frameSeq).toBe(1);
    expectCode(() => client.readLatestFrame(), 'E_BUSY');
    expectCode(() => view!.read((core) => core), 'E_BAD_MESSAGE');
    view?.release();
    await client.dispose();
  });

  it('makes dispose idempotent and rejects later requests', async () => {
    const { worker, client } = await initialized();
    const first = client.dispose();
    const second = client.dispose();
    await Promise.all([first, second]);
    expect(worker.terminated).toBe(true);
    await expect(client.control('play')).rejects.toMatchObject({ code: 'E_DISPOSED' });
    await client.dispose();
  });

  it('bounds cached command responses to the FIFO window and clears on dispose', async () => {
    const { worker, client } = await initialized();
    for (let index = 0; index < 600; index += 1) {
      await client.request('control', { command: 'play' }, { requestId: `cmd-${index}` });
    }
    expect(client.cachedResponseCount).toBe(128);
    const beforeReplay = worker.requests.length;
    await client.request('control', { command: 'play' }, { requestId: 'cmd-599' });
    expect(worker.requests.length).toBe(beforeReplay);
    await client.request('control', { command: 'play' }, { requestId: 'cmd-0' });
    expect(worker.requests.length).toBe(beforeReplay + 1);
    await client.dispose();
    expect(client.cachedResponseCount).toBe(0);
  });

  it('supports v5.3 setPlaybackRate, runSelfTests, exportReplay, readReplaySeries, and Transferable cache bypass', async () => {
    const { worker, client } = await initialized();
    const initialCached = client.cachedResponseCount;

    await client.setPlaybackRate(0.05);
    await client.setPlaybackRate(2.0);
    await expect(client.setPlaybackRate(0.01)).rejects.toMatchObject({ code: 'E_BAD_CONFIG' });
    await expect(client.setPlaybackRate(4.0)).rejects.toMatchObject({ code: 'E_BAD_CONFIG' });

    const report = await client.runSelfTests({ revisions: client.revisions, physicsConfigHash: HASH_A });
    expect(report.total).toBe(30);
    expect(report.allPass).toBe(true);
    expect(report.staticCount).toBe(14);
    expect(report.dynamicCount).toBe(16);

    const beforeBinaryCached = client.cachedResponseCount;
    expect(beforeBinaryCached).toBeGreaterThan(initialCached);

    const exported = await client.exportReplay({ format: 'fs01replay', compression: 'gzip' });
    expect(exported.format).toBe('fs01replay');
    expect(exported.compression).toBe('gzip');
    expect(exported.data.byteLength).toBe(exported.byteLength);

    const csvExport = await client.exportReplay({ format: 'csv' });
    expect(csvExport.format).toBe('csv');
    expect(csvExport.compression).toBe('none');

    const replayBuf = new ArrayBuffer(16);
    const opened = await client.openReplay({
      source: 'fs01replay',
      data: replayBuf,
      expectedPhysicsConfigHash: null,
      expectedExperimentConfigHash: null,
    });
    expect(opened.replaySessionId).toBe('replay-1');
    // Verify openReplay transferred the binary ArrayBuffer via Transferable list
    const openIdx = worker.requests.findIndex((r) => r.type === 'replayOpen');
    expect(worker.transfers[openIdx]).toEqual([replayBuf]);

    const series = await client.readReplaySeries(opened.replaySessionId);
    expect(series.sampleCount).toBe(5);
    expect(series.stride).toBe(TELEMETRY_SAMPLE_WORD_COUNT);
    expect(series.words.byteLength).toBe(5 * TELEMETRY_SAMPLE_WORD_COUNT * 8);

    // replayExport, replayOpen, and replaySeries MUST bypass the 128-entry response cache
    expect(client.cachedResponseCount).toBe(beforeBinaryCached);

    await client.dispose();
  });

  it('delivers lossless 100 Hz telemetry samples across both transferable and shared transports', async () => {
    for (const mode of ['transferable', 'shared'] as const) {
      const worker = new ProtocolMockWorker();
      const client = new PhysicsWorkerClient(worker, { crossOriginIsolated: mode === 'shared' });
      const transport = mode === 'shared'
        ? { mode: 'shared' as const, buffer: createSharedFrameBuffer(1) }
        : {
          mode: 'transferable' as const,
          core: [new ArrayBuffer(1152), new ArrayBuffer(1152)] as [ArrayBuffer, ArrayBuffer],
          extension: [new ArrayBuffer(240), new ArrayBuffer(240)] as [ArrayBuffer, ArrayBuffer],
        };
      const ready = await client.init(makeInit(transport));
      expect(ready.staticFeatures.levelLoads).toHaveLength(4);
      expect(ready.staticFeatures.suspKinematicsSweep.front).toHaveLength(13);
      expect(client.drainTelemetrySamples()).toBeNull();

      worker.emit('telemetrySamples', null, {
        experimentConfigHash: HASH_B,
        segment: 0,
        sampleCount: 3,
        reset: false,
        words: makeTelemetrySampleWords(3, 1),
      });
      worker.emit('telemetrySamples', null, {
        experimentConfigHash: HASH_B,
        segment: 0,
        sampleCount: 4,
        reset: false,
        words: makeTelemetrySampleWords(4, 4),
      });

      const batch = client.drainTelemetrySamples();
      expect(batch).not.toBeNull();
      expect(batch!.sampleCount).toBe(7);
      expect(batch!.droppedCount).toBe(0);
      expect(batch!.reset).toBe(false);
      const seqs = Array.from({ length: 7 }, (_, i) => batch!.words[i * TELEMETRY_SAMPLE_WORD_COUNT]);
      expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect(client.drainTelemetrySamples()).toBeNull();

      await client.dispose();
    }
  });

  it('restores revisions and running state on replayClosed and registers sweeps via protocol (R4-F07/F14/F22/F30)', async () => {
    const worker = new ProtocolMockWorker();
    const client = new PhysicsWorkerClient(worker);
    await client.init(makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    }));
    expect(client.isRunning).toBe(true);

    // Pause -> openReplay -> closeReplay restores paused state and live revisions
    await client.control('pause');
    expect(client.isRunning).toBe(false);
    worker.replayClosePayload = {
      revisions: { geometryRevision: 7, setupRevision: 11 },
      running: false,
    };
    const opened = await client.openReplay({ source: 'live-ring', initialSampleIndex: null });
    expect(client.isRunning).toBe(false);
    await client.closeReplay(opened.replaySessionId);
    expect(client.revisions).toEqual({ geometryRevision: 7, setupRevision: 11 });
    expect(client.isRunning).toBe(false);

    // Play -> openReplay -> closeReplay restores running=true
    await client.control('play');
    expect(client.isRunning).toBe(true);
    worker.replayClosePayload = {
      revisions: { geometryRevision: 7, setupRevision: 12 },
      running: true,
    };
    const opened2 = await client.openReplay({ source: 'live-ring', initialSampleIndex: null });
    expect(client.isRunning).toBe(false);
    await client.closeReplay(opened2.replaySessionId);
    expect(client.revisions).toEqual({ geometryRevision: 7, setupRevision: 12 });
    expect(client.isRunning).toBe(true);

    // Formal sweepRegisterResult bypasses response cache and sweepApply returns staticFeatures
    const cachedBefore = client.cachedResponseCount;
    const sweepReq = makeSweepRequest();
    const sweepRes = makeSweepResult('completed');
    await client.registerSweepResult(sweepReq, sweepRes);
    expect(client.cachedResponseCount).toBe(cachedBefore);
    expect(worker.requests.some((r) => r.type === 'sweepRegisterResult')).toBe(true);

    // v5.4: crossBackend flag forwards cleanly for tauri-hybrid native rayon results
    await client.registerSweepResult(sweepReq, sweepRes, { crossBackend: true });
    expect(client.cachedResponseCount).toBe(cachedBefore);
    const crossRegReq = [...worker.requests].reverse().find((r) => r.type === 'sweepRegisterResult');
    expect((crossRegReq?.payload as { crossBackend?: boolean } | undefined)?.crossBackend).toBe(true);
    await expect(
      client.registerSweepResult(sweepReq, sweepRes, { crossBackend: 'yes' as unknown as boolean }),
    ).rejects.toMatchObject({ code: 'E_BAD_MESSAGE' });

    const applyAck = await client.applySweepCell({
      runId: sweepReq.runId,
      cellIndex: 0,
      expected: { revisions: client.revisions, physicsConfigHash: HASH_A },
    });
    expect(applyAck.staticFeatures).toBeDefined();
    expect(applyAck.staticFeatures!.levelLoads).toHaveLength(4);

    await client.dispose();
  });

  it('silently drops late in-flight responses and non-fatal errors while disposing without E_BAD_SEQUENCE (P-P1-1)', async () => {
    const { worker, client } = await initialized();
    worker.holdTypes.add('configure');
    worker.holdTypes.add('replaySeries');
    worker.holdTypes.add('dispose');

    const inflightConfig = client.configure({ setup: { fuelMass: 25 } }, {
      geometryRevision: 0, setupRevision: 0,
    });
    const inflightSeries = client.readReplaySeries('replay-1');
    const inflightConfig2 = client.configure({ setup: { fuelMass: 30 } }, {
      geometryRevision: 0, setupRevision: 0,
    });

    const configReq = worker.requests.find((r) => r.type === 'configure')!;
    const seriesReq = worker.requests.find((r) => r.type === 'replaySeries')!;
    const configReq2 = worker.requests.filter((r) => r.type === 'configure')[1]!;

    const dispose1 = client.dispose();
    const dispose2 = client.dispose();

    await expect(inflightConfig).rejects.toMatchObject({ code: 'E_DISPOSED' });
    await expect(inflightSeries).rejects.toMatchObject({ code: 'E_DISPOSED' });
    await expect(inflightConfig2).rejects.toMatchObject({ code: 'E_DISPOSED' });

    const disposeReq = worker.requests.find((r) => r.type === 'dispose')!;
    expect(worker.terminated).toBe(false);

    // Worker finishes in-flight configure, replaySeries, and a late non-fatal error before disposed
    worker.emit('ack', configReq.requestId, {
      ...makeAck(configReq.requestId!, 'configure', { geometryRevision: 0, setupRevision: 1 }),
      config: makeReady('transferable').config,
      physicsConfigHash: HASH_A,
      experimentConfigHash: HASH_B,
      staticFeatures: makeStaticFeatures(),
    });
    worker.emit('replaySeriesResult', seriesReq.requestId, makeReplaySeriesData(4));
    worker.emitError(configReq2.requestId!, 'E_STALE_REVISION', false, {
      revisions: { geometryRevision: 0, setupRevision: 1 },
    });

    // Must not have faulted/terminated before the actual disposed message arrives
    expect(worker.terminated).toBe(false);

    worker.emit('disposed', disposeReq.requestId, null);
    await expect(dispose1).resolves.toBeUndefined();
    await expect(dispose2).resolves.toBeUndefined();
    await expect(client.dispose()).resolves.toBeUndefined();
    expect(worker.terminated).toBe(true);
  });

  it('finalizes cleanly and keeps dispose idempotent on timeout or transport throw (P-P1-1)', async () => {
    vi.useFakeTimers();
    try {
      const { worker, client } = await initialized({ disposeTimeoutMs: 50 });
      worker.holdTypes.add('dispose');

      const first = client.dispose();
      const second = client.dispose();
      expect(worker.terminated).toBe(false);

      await vi.advanceTimersByTimeAsync(60);
      await expect(first).resolves.toBeUndefined();
      await expect(second).resolves.toBeUndefined();
      await expect(client.dispose()).resolves.toBeUndefined();
      expect(worker.terminated).toBe(true);
      expect(client.isReady).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    const { worker: brokenWorker, client: brokenClient } = await initialized();
    brokenWorker.throwOnDispose = true;
    await expect(brokenClient.dispose()).resolves.toBeUndefined();
    await expect(brokenClient.dispose()).resolves.toBeUndefined();
    expect(brokenWorker.terminated).toBe(true);
    expect(brokenClient.isReady).toBe(false);
  });

  it('drops late success and non-fatal error responses after request timeout without killing the worker (P-P1-2)', async () => {
    vi.useFakeTimers();
    try {
      const { worker, client } = await initialized({ requestTimeoutMs: 40 });
      worker.holdTypes.add('control');
      worker.holdTypes.add('configure');
      worker.holdTypes.add('replayExport');
      worker.holdTypes.add('sweepCellFast');

      // 1) Normal request timeout -> late success response
      const timedOutControl = client.control('pause');
      const controlReq = worker.requests.find((r) => r.type === 'control')!;
      // 2) Normal request timeout -> late non-fatal E_STALE_REVISION error
      const timedOutConfigure = client.configure({ setup: { fuelMass: 25 } }, {
        geometryRevision: 0, setupRevision: 0,
      });
      const configureReq = worker.requests.find((r) => r.type === 'configure')!;
      // 3) Cache-bypass replayExport timeout -> late success response
      const timedOutExport = client.exportReplay({ format: 'fs01replay', compression: 'gzip' });
      const exportReq = worker.requests.find((r) => r.type === 'replayExport')!;
      // 4) Cache-bypass sweepCellFast timeout -> late success + late non-fatal error
      const timedOutSweepFastOk = client.runSweepCellFast('grid:1', 0);
      const timedOutSweepFastErr = client.runSweepCellFast('grid:1', 1);
      const sweepFastReqs = worker.requests.filter((r) => r.type === 'sweepCellFast');

      const cachedBeforeTimeout = client.cachedResponseCount;

      const settled = Promise.allSettled([
        timedOutControl, timedOutConfigure, timedOutExport, timedOutSweepFastOk, timedOutSweepFastErr,
      ]);
      await vi.advanceTimersByTimeAsync(50);
      const results = await settled;
      for (const item of results) {
        expect(item.status).toBe('rejected');
        if (item.status === 'rejected') {
          expect(item.reason).toMatchObject({ code: 'E_IO', fatal: false });
        }
      }

      // Cache-bypass requests (replayExport, sweepCellFast) MUST NOT enter responseCache
      expect(client.cachedResponseCount).toBe(cachedBeforeTimeout + 2);
      expect(client.timedOutRequestCount).toBe(5);
      expect(client.isReady).toBe(true);
      expect(worker.terminated).toBe(false);

      // Deliver all late responses and late non-fatal errors
      worker.emit('ack', controlReq.requestId, makeAck(controlReq.requestId!, 'pause', worker.revisions));
      worker.emitError(configureReq.requestId!, 'E_STALE_REVISION', false, {
        revisions: { geometryRevision: 3, setupRevision: 4 },
      });
      worker.emit('replayExported', exportReq.requestId, makeReplayExportResult('fs01replay', 'gzip'));
      worker.emit('sweepCellFastResult', sweepFastReqs[0]!.requestId, {
        cellIndex: 0, words: new Float64Array([0, 0.5, 1.0, 1, 0.02]).buffer,
      });
      worker.emitError(sweepFastReqs[1]!.requestId!, 'E_STALE_REVISION', false, {
        revisions: { geometryRevision: 3, setupRevision: 5 },
      });

      expect(client.timedOutRequestCount).toBe(0);
      expect(client.revisions).toEqual({ geometryRevision: 3, setupRevision: 5 });
      expect(client.isReady).toBe(true);
      expect(worker.terminated).toBe(false);

      // Subsequent live requests continue working cleanly
      worker.holdTypes.clear();
      await expect(client.control('play')).resolves.toMatchObject({ applied: true, command: 'play' });
      const fastWords = await client.runSweepCellFast('grid:1', 2);
      expect(fastWords).toBeInstanceOf(Float64Array);
      expect(fastWords.length).toBe(5);

      await client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds timedOutRequestIds to FIFO 256 and still faults on late fatal error (P-P1-2)', async () => {
    vi.useFakeTimers();
    try {
      const { worker, client } = await initialized({ requestTimeoutMs: 10 });
      worker.holdTypes.add('sweepCellFast');

      const pendingPromises: Array<Promise<unknown>> = [];
      for (let i = 0; i < MAX_TIMED_OUT_REQUEST_IDS + 20; i += 1) {
        pendingPromises.push(client.runSweepCellFast('grid:1', i).catch((err: unknown) => err));
      }
      await vi.advanceTimersByTimeAsync(20);
      await Promise.all(pendingPromises);

      expect(client.timedOutRequestCount).toBe(MAX_TIMED_OUT_REQUEST_IDS);
      expect(client.isReady).toBe(true);

      // A late FATAL error for a timed-out request MUST still fault the session
      const lastTimedOut = worker.requests[worker.requests.length - 1]!;
      worker.emitError(lastTimedOut.requestId!, 'E_INTERNAL', true);
      expect(client.isReady).toBe(false);
      expect(worker.terminated).toBe(true);
      expect(client.timedOutRequestCount).toBe(0);

      await client.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not leak initializing state when init fails validation before send (P2-4)', async () => {
    const worker = new ProtocolMockWorker();
    const client = new PhysicsWorkerClient(worker, { crossOriginIsolated: false });
    const baseInit = makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    });

    await expect(client.init({ ...baseInit, sessionId: '', transport: 'auto' }))
      .rejects.toMatchObject({ code: 'E_BAD_MESSAGE' });
    expect(worker.terminated).toBe(false);
    expect(client.isReady).toBe(false);

    // Subsequent valid init MUST NOT fail with E_BUSY
    const ready = await client.init({ ...baseInit, transport: 'auto' });
    expect(ready.sessionId).toBe('session-1');
    expect(client.isReady).toBe(true);
    await client.dispose();
  });

  it('cleans up transferable consumer and faults on fatal error during auto shared->transferable fallback (P2-4)', async () => {
    // 1) Auto fallback succeeds when Worker rejects shared with non-fatal E_SAB_UNAVAILABLE
    const okWorker = new ProtocolMockWorker();
    let okInitCalls = 0;
    const origOkPost = okWorker.postMessage.bind(okWorker);
    okWorker.postMessage = (message: unknown, transfer?: Transferable[]) => {
      const req = message as WorkerRequest;
      if (req.type === 'init' && ++okInitCalls === 1) {
        okWorker.requests.push(req);
        okWorker.transfers.push(transfer ?? []);
        okWorker.emitError(req.requestId!, 'E_SAB_UNAVAILABLE', false);
        return;
      }
      origOkPost(message, transfer);
    };
    const okClient = new PhysicsWorkerClient(okWorker, { crossOriginIsolated: true });
    const okReady = await okClient.init({ ...makeInit({
      mode: 'transferable',
      core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
      extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
    }), transport: 'auto' });
    expect(okReady.transport).toBe('transferable');
    expect(okClient.isReady).toBe(true);
    await okClient.dispose();

    // 2) Auto fallback fails with non-fatal error -> cleans up transferable and resets initializing (retry succeeds)
    const retryWorker = new ProtocolMockWorker();
    let retryInitCalls = 0;
    const origRetryPost = retryWorker.postMessage.bind(retryWorker);
    retryWorker.postMessage = (message: unknown, transfer?: Transferable[]) => {
      const req = message as WorkerRequest;
      if (req.type === 'init') {
        retryInitCalls += 1;
        if (retryInitCalls === 1) {
          retryWorker.requests.push(req);
          retryWorker.transfers.push(transfer ?? []);
          retryWorker.emitError(req.requestId!, 'E_SAB_UNAVAILABLE', false);
          return;
        }
        if (retryInitCalls === 2) {
          retryWorker.requests.push(req);
          retryWorker.transfers.push(transfer ?? []);
          retryWorker.emitError(req.requestId!, 'E_WASM_INIT', false);
          return;
        }
      }
      origRetryPost(message, transfer);
    };
    const retryClient = new PhysicsWorkerClient(retryWorker, { crossOriginIsolated: true });
    const baseOpts = {
      ...makeInit({
        mode: 'transferable',
        core: [new ArrayBuffer(1152), new ArrayBuffer(1152)],
        extension: [new ArrayBuffer(240), new ArrayBuffer(240)],
      }),
      transport: 'auto' as const,
    };
    await expect(retryClient.init(baseOpts)).rejects.toMatchObject({ code: 'E_WASM_INIT', fatal: false });
    expect(retryWorker.terminated).toBe(false);
    expect(retryClient.isReady).toBe(false);
    // Retry works cleanly without E_BUSY or stale transferable consumer
    const retried = await retryClient.init({ ...baseOpts, transport: 'transferable' });
    expect(retried.transport).toBe('transferable');
    await retryClient.dispose();

    // 3) Auto fallback fails with fatal error (e.g. postMessage throws fatal ProtocolException) -> faults & terminates worker
    const fatalWorker = new ProtocolMockWorker();
    let fatalInitCalls = 0;
    fatalWorker.postMessage = (message: unknown, transfer?: Transferable[]) => {
      const req = message as WorkerRequest;
      fatalWorker.requests.push(req);
      fatalWorker.transfers.push(transfer ?? []);
      if (req.type === 'init') {
        fatalInitCalls += 1;
        if (fatalInitCalls === 1) {
          fatalWorker.emitError(req.requestId!, 'E_SAB_UNAVAILABLE', false);
          return;
        }
        throw new ProtocolException('E_WASM_INIT', 'fatal transferable init failure', { fatal: true });
      }
    };
    const fatalClient = new PhysicsWorkerClient(fatalWorker, { crossOriginIsolated: true });
    await expect(fatalClient.init(baseOpts)).rejects.toMatchObject({ code: 'E_WASM_INIT', fatal: true });
    expect(fatalWorker.terminated).toBe(true);
    expect(fatalClient.isReady).toBe(false);
    await expect(fatalClient.init(baseOpts)).rejects.toMatchObject({ code: 'E_DISPOSED' });
  });
});
