import { describe, expect, it, vi } from 'vitest';
import { PhysicsWorkerClient, type WorkerEndpoint } from '../src/worker-client';
import { ProtocolException } from '../src/errors';
import { WORKER_PROTOCOL, type WorkerRequest, type WorkerResponseType } from '../src/messages';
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
  staleConfigure = false;
  replayClosePayload: { revisions: RevisionToken; running: boolean } | null = null;
  revisions: RevisionToken = { geometryRevision: 0, setupRevision: 0 };
  sweepStart: WorkerRequest | null = null;
  private eventSeq = 0;

  postMessage(message: unknown, transfer: Transferable[] = []): void {
    const request = message as WorkerRequest;
    this.requests.push(request);
    this.transfers.push(transfer);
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

async function initialized(): Promise<{ worker: ProtocolMockWorker; client: PhysicsWorkerClient }> {
  const worker = new ProtocolMockWorker();
  const client = new PhysicsWorkerClient(worker, { crossOriginIsolated: false });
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
});
