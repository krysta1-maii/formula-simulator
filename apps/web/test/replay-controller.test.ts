import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  FS01_REPLAY_MAX_UNCOMPRESSED_BYTES,
  PhysicsWorkerClient, TELEMETRY_SAMPLE_OFFSETS, TELEMETRY_SAMPLE_WORD_COUNT, detectReplayContainerFormat,
  type PhysicsWorkerClient as PhysicsWorkerClientType,
  type ReplaySeriesData, type ReplaySessionInfo, type WorkerEndpoint,
} from '@fs01/protocol';
import { createReplayOscilloscopeController, type ReplayControllerHost } from '../src/domain/replay/controller';
import type { FileSink } from '../src/domain/ports/file-sink';
import type { OscBridgeControlMessage, OscBridgePort } from '../src/domain/ports/osc-bridge';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { createWorkbenchStore } from '../src/app/composition/workbench';
import type { StorageLike } from '../src/domain/persistence/storage';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm', import.meta.url,
)));
const bindingsPromise = instantiateWasmBindings(wasmBytes);

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
}

function createConnectedWorker() {
  const channel = new MessageChannel();
  const workerHost: WorkerHost = {
    onmessage: null,
    postMessage(message, transfer = []) {
      channel.port2.postMessage(message, transfer as ArrayBuffer[]);
    },
  };
  const clientEndpoint: WorkerEndpoint = {
    onmessage: null, onerror: null, onmessageerror: null,
    postMessage(message, transfer = []) {
      channel.port1.postMessage(message, transfer as ArrayBuffer[]);
    },
    terminate() {},
  };
  channel.port1.on('message', (data) => clientEndpoint.onmessage?.({ data } as MessageEvent<unknown>));
  channel.port2.on('message', (data) => workerHost.onmessage?.({ data } as MessageEvent<unknown>));
  channel.port1.start();
  channel.port2.start();

  const adapter = createWasmPhysicsAdapter({ loadBindings: () => bindingsPromise });
  const runtime = new PhysicsWorkerRuntime(workerHost, adapter);
  const client = new PhysicsWorkerClient(clientEndpoint, {
    crossOriginIsolated: true,
    requestTimeoutMs: 15_000,
  });

  return {
    client,
    runtime,
    adapter,
    async close() {
      await runtime.dispose();
      channel.port1.close();
      channel.port2.close();
    },
  };
}

async function waitUntil(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise<void>((r) => setTimeout(r, 5));
  }
}

describe('Phase R4-2 Replay & Oscilloscope Controller (real fs01-wasm Worker)', () => {
  it('drains lossless 100 Hz samples, pins A/B deltas, scrubs bidirectionally, and round-trips .fs01replay & CSV with zero live pollution', async () => {
    const conn = createConnectedWorker();
    const store = createWorkbenchStore({
      storage: new MemoryStorage(),
      clientFactory: () => conn.client,
      autoStart: false,
    });
    const osc = store.oscilloscope;

    try {
      store.markShellMounted();
      await store.bootWorker();
      await store.pause();

      // Advance live simulation by 15 x 10ms steps (150ms = 16 total samples including t=0).
      await store.updateInput({ throttle: 0.45, steerDeg: 2.0 });
      for (let i = 0; i < 15; i += 1) {
        await store.stepFrame('forward');
      }
      await waitUntil(() => {
        osc.drainFromBackend();
        return osc.sampleCount() >= 16;
      });
      expect(osc.sampleCount()).toBe(16);
      expect(osc.totalDropped()).toBe(0);
      expect(osc.activeSummary()).not.toBeNull();

      // Pin Baseline A & verify A/B summary delta.
      const pinned = osc.pinBaselineA('Run A');
      expect(pinned).not.toBeNull();
      expect(pinned?.sampleCount).toBe(16);
      expect(osc.baselineA()?.label).toBe('Run A');
      expect(osc.summaryDelta()).not.toBeNull();

      // Step 5 more samples so live B diverges from pinned A.
      for (let i = 0; i < 5; i += 1) {
        await store.stepFrame('forward');
      }
      await waitUntil(() => {
        osc.drainFromBackend();
        return osc.sampleCount() >= 21;
      });
      expect(osc.sampleCount()).toBe(21);
      expect(osc.baselineA()?.sampleCount).toBe(16);

      // Capture live snapshot BEFORE scrubbing / export / file replay.
      const beforeLive = await store.captureSnapshot();
      expect(beforeLive).not.toBeNull();

      // Bidirectional cursor scrub -> opens isolated live-ring replay & updates 3D pose/clock.
      osc.scrubToIndex(4, true);
      await waitUntil(() => store.replaySession()?.sampleIndex === 4);
      expect(osc.cursorIndex()).toBe(4);
      expect(store.telemetry.simTime()).toBeCloseTo(0.04, 6);

      // TopBar ±10ms step moves oscilloscope cursor symmetrically!
      await store.stepFrame('forward');
      expect(store.replaySession()?.sampleIndex).toBe(5);
      expect(osc.cursorIndex()).toBe(5);
      expect(store.telemetry.simTime()).toBeCloseTo(0.05, 6);

      await store.stepFrame('backward');
      expect(store.replaySession()?.sampleIndex).toBe(4);
      expect(osc.cursorIndex()).toBe(4);
      expect(store.telemetry.simTime()).toBeCloseTo(0.04, 6);

      // Return to live -> restores live state cleanly.
      await osc.returnToLive();
      expect(store.replaySession()).toBeNull();
      expect(osc.sourceMode()).toBe('live');
      expect(osc.cursorIndex()).toBeNull();

      // Export .fs01replay (gzip), .fs01replay (raw), and .csv inside Worker (Transferable).
      const gzipExp = await osc.exportReplayFile('fs01replay', 'gzip', false);
      expect(gzipExp.compression).toBe('gzip');
      expect(gzipExp.sampleCount).toBe(21);
      expect(detectReplayContainerFormat(new Uint8Array(gzipExp.data))).toBe('gzip');

      const rawExp = await osc.exportReplayFile('fs01replay', 'none', false);
      expect(rawExp.compression).toBe('none');
      expect(rawExp.sampleCount).toBe(21);
      expect(detectReplayContainerFormat(new Uint8Array(rawExp.data))).toBe('raw');
      expect(gzipExp.byteLength).toBeLessThan(rawExp.byteLength);

      const csvExp = await osc.exportReplayFile('csv', 'none', false);
      expect(csvExp.format).toBe('csv');
      expect(csvExp.sampleCount).toBe(21);
      const csvText = new TextDecoder().decode(csvExp.data);
      expect(csvText.trim().split('\n')).toHaveLength(22);

      // Re-import gzip .fs01replay -> switches oscilloscope to file series & allows scrubbing.
      const imported = await osc.importReplayFile(gzipExp.data);
      expect(imported.session.source).toBe('fs01replay');
      expect(imported.series.sampleCount).toBe(21);
      expect(osc.sourceMode()).toBe('file');
      expect(osc.sampleCount()).toBe(21);

      // Verify exact waveform equality between live ring and imported .fs01replay.
      const liveWords = osc.getLiveSeries().toLinearWords();
      const fileWords = osc.getActiveSeries().toLinearWords();
      expect(fileWords.length).toBe(liveWords.length);
      for (let i = 0; i < 21; i += 1) {
        const off = i * TELEMETRY_SAMPLE_WORD_COUNT;
        expect(fileWords[off + TELEMETRY_SAMPLE_OFFSETS.t]).toBeCloseTo(
          liveWords[off + TELEMETRY_SAMPLE_OFFSETS.t]!, 12,
        );
        expect(fileWords[off + TELEMETRY_SAMPLE_OFFSETS.loads]).toBeCloseTo(
          liveWords[off + TELEMETRY_SAMPLE_OFFSETS.loads]!, 9,
        );
      }

      // Scrub inside imported file replay, then return to live.
      osc.scrubToIndex(10, true);
      await waitUntil(() => store.replaySession()?.sampleIndex === 10);
      expect(store.telemetry.simTime()).toBeCloseTo(0.10, 6);

      await osc.returnToLive();
      expect(store.replaySession()).toBeNull();
      expect(osc.sourceMode()).toBe('live');

      // Live state zero-pollution verification!
      const afterLive = await store.captureSnapshot();
      expect(afterLive?.replay).toEqual(beforeLive?.replay);

      // Clear baseline A.
      osc.clearBaselineA();
      expect(osc.baselineA()).toBeNull();
      expect(osc.summaryDelta()).toBeNull();
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);

  it('closes orphaned live-ring openReplay on returnToLive, closes on readReplaySeries error, preserves post-epoch pending seeks, syncs running state, and guards bad imports (R4-F03/F14/F17/F38)', async () => {
    let activeSession: ReplaySessionInfo | null = null;
    let runningState = true;
    let backendRunning = true;
    const closedSessionIds: string[] = [];
    const soughtIndices: number[] = [];
    const toasts: string[] = [];

    let resolveOpenLive!: (info: ReplaySessionInfo) => void;
    let openLiveCallCount = 0;
    let failReadSeries = false;

    const makeSession = (id: string, source: 'live-ring' | 'fs01replay', sampleIndex: number): ReplaySessionInfo => ({
      replaySessionId: id,
      sessionId: 'mock-session',
      source,
      active: true,
      sampleIndex,
      sampleCount: 20,
      segment: 0,
      t: sampleIndex * 0.01,
      liveTime: 0.2,
      stepCount: sampleIndex * 5,
      inputEventSeq: 0,
      revisions: { geometryRevision: 1, setupRevision: 1 },
      physicsConfigHash: 'a'.repeat(64),
      experimentConfigHash: 'b'.repeat(64),
    });

    const sampleWords = new Float64Array(20 * TELEMETRY_SAMPLE_WORD_COUNT);
    for (let i = 0; i < 20; i += 1) {
      sampleWords[i * TELEMETRY_SAMPLE_WORD_COUNT + TELEMETRY_SAMPLE_OFFSETS.sample_seq] = i + 1;
      sampleWords[i * TELEMETRY_SAMPLE_WORD_COUNT + TELEMETRY_SAMPLE_OFFSETS.t] = i * 0.01;
      sampleWords[i * TELEMETRY_SAMPLE_WORD_COUNT + TELEMETRY_SAMPLE_OFFSETS.loads] = 2000 + i * 10;
    }
    let pendingDrain: { words: Float64Array; sampleCount: number; reset: boolean; droppedCount: number } | null = {
      words: sampleWords,
      sampleCount: 20,
      reset: false,
      droppedCount: 0,
    };

    const mockClient = {
      isReady: true,
      get isRunning() { return backendRunning; },
      drainTelemetrySamples() {
        const out = pendingDrain;
        pendingDrain = null;
        return out;
      },
      openReplay(req: { source: 'live-ring' | 'fs01replay'; initialSampleIndex?: number | null }) {
        if (req.source === 'live-ring') {
          openLiveCallCount += 1;
          backendRunning = false;
          if (openLiveCallCount === 1) {
            return new Promise<ReplaySessionInfo>((resolve) => {
              resolveOpenLive = resolve;
            });
          }
          return Promise.resolve(makeSession(`live-${openLiveCallCount}`, 'live-ring', req.initialSampleIndex ?? 0));
        }
        backendRunning = false;
        return Promise.resolve(makeSession('file-1', 'fs01replay', 0));
      },
      async seekReplay(sessionId: string, idx: number) {
        soughtIndices.push(idx);
        return makeSession(sessionId, 'live-ring', idx);
      },
      async closeReplay(sessionId: string) {
        closedSessionIds.push(sessionId);
        backendRunning = true;
      },
      async readReplaySeries(): Promise<ReplaySeriesData> {
        if (failReadSeries) {
          throw new Error('injected readReplaySeries failure');
        }
        return {
          replaySessionId: 'file-1',
          source: 'fs01replay',
          sampleCount: 20,
          stepHz: 500,
          sampleHz: 100,
          stride: TELEMETRY_SAMPLE_WORD_COUNT,
          physicsConfigHash: 'a'.repeat(64),
          experimentConfigHash: 'b'.repeat(64),
          initialInput: { steerDeg: 0, steerHold: false, throttle: 0, brake: 0, excitationLoop: false, excitation: null },
          inputEvents: [],
          words: sampleWords.buffer.slice(0),
          summary: null,
        };
      },
    } as unknown as PhysicsWorkerClientType;

    const host: ReplayControllerHost = {
      getClient: () => mockClient,
      getUnits: () => 'N',
      getSetupLabel: () => 'Test',
      getReplaySession: () => activeSession,
      setReplaySession: (info) => { activeSession = info; },
      getRunning: () => runningState,
      setRunning: (r) => { runningState = r; },
      pullLatestFrame: () => true,
      showToast: (m) => { toasts.push(m); },
    };

    const ctrl = createReplayOscilloscopeController(host);
    ctrl.drainFromBackend();
    expect(ctrl.sampleCount()).toBe(20);

    // 1. [R4-F03 ① + R4-F14] openReplay in-flight when returnToLive() bumps seekEpoch:
    //    openReplay must immediately closeReplay(session.replaySessionId) and restore running=true!
    ctrl.scrubToIndex(5, true);
    expect(runningState).toBe(false);
    const returnPromise = ctrl.returnToLive();
    resolveOpenLive(makeSession('orphan-live-1', 'live-ring', 5));
    await returnPromise;
    expect(closedSessionIds).toContain('orphan-live-1');
    expect(activeSession).toBeNull();
    expect(runningState).toBe(true);

    // 2. [R4-F03 ③] Queueing a new scrub while previous seek loop is tearing down after epoch bump
    //    must NOT silently drop pendingSeekIndex!
    let resolveSlowSeek!: (info: ReplaySessionInfo) => void;
    const origOpen = mockClient.openReplay.bind(mockClient);
    (mockClient as unknown as { openReplay: typeof origOpen }).openReplay = (req) => {
      if (req.source === 'live-ring' && openLiveCallCount === 1) {
        openLiveCallCount += 1;
        return new Promise<ReplaySessionInfo>((r) => { resolveSlowSeek = r; });
      }
      return origOpen(req);
    };
    ctrl.scrubToIndex(3, true);
    const ret2 = ctrl.returnToLive();
    // Queue a fresh scrub AFTER seekEpoch bumped while seekInFlight is still true!
    ctrl.scrubToIndex(11, true);
    resolveSlowSeek(makeSession('orphan-live-2', 'live-ring', 3));
    await ret2;
    const getActiveSession = (): ReplaySessionInfo | null => activeSession;
    await waitUntil(() => getActiveSession()?.sampleIndex === 11);
    expect(closedSessionIds).toContain('orphan-live-2');
    expect(getActiveSession()?.sampleIndex).toBe(11);
    await ctrl.returnToLive();
    expect(runningState).toBe(true);

    // 3. [R4-F03 ②] importReplayFile closes newly opened session if readReplaySeries throws!
    failReadSeries = true;
    const rawHeader = new Uint8Array(16);
    rawHeader.set([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35]); // FS01RPL5
    await expect(ctrl.importReplayFile(rawHeader)).rejects.toThrow('injected readReplaySeries failure');
    expect(closedSessionIds).toContain('file-1');
    expect(activeSession).toBeNull();
    expect(ctrl.sourceMode()).toBe('live');

    // 4. [R4-F38] Oversized (>64 MiB) & unknown-header files are rejected BEFORE closing an active session!
    failReadSeries = false;
    ctrl.scrubToIndex(7, true);
    await waitUntil(() => activeSession !== null);
    const sessionBeforeBadImport = activeSession;
    const closedBeforeBadImport = closedSessionIds.length;
    const fakeHugeFile = { size: FS01_REPLAY_MAX_UNCOMPRESSED_BYTES + 1, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as File;
    await expect(ctrl.importReplayFile(fakeHugeFile)).rejects.toThrow('E_REPLAY_INCOMPATIBLE');
    await expect(ctrl.importReplayFile(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).rejects.toThrow('E_REPLAY_INCOMPATIBLE');
    expect(activeSession).toBe(sessionBeforeBadImport);
    expect(closedSessionIds.length).toBe(closedBeforeBadImport);
    await ctrl.returnToLive();

    // 5. [R4-F17] clearCursor() and drainFromBackend(reset=true) clear pinned cursorIndex!
    ctrl.syncCursorFromWorkbench(null);
    expect(ctrl.cursorIndex()).toBe(19);
    ctrl.clearCursor();
    expect(ctrl.cursorIndex()).toBeNull();

    ctrl.syncCursorFromWorkbench(null);
    expect(ctrl.cursorIndex()).toBe(19);
    pendingDrain = { words: sampleWords.subarray(0, TELEMETRY_SAMPLE_WORD_COUNT), sampleCount: 1, reset: true, droppedCount: 0 };
    ctrl.drainFromBackend();
    expect(ctrl.cursorIndex()).toBeNull();

    ctrl.dispose();
  });

  it('P2-4: delegates binary file I/O and detached oscilloscope sync through injected FileSink & OscBridgePort without Tauri globals', async () => {
    const sampleStride = TELEMETRY_SAMPLE_WORD_COUNT;
    const words = new Float64Array(2 * sampleStride);
    words[TELEMETRY_SAMPLE_OFFSETS.t] = 0.01;
    words[sampleStride + TELEMETRY_SAMPLE_OFFSETS.t] = 0.02;

    const savedCalls: Array<{ format: string; name: string; size: number }> = [];
    const openedPaths: Array<string | undefined> = [];
    let saveShouldSucceed = true;
    let openCancelled = false;

    const rawHeader = new Uint8Array(16);
    rawHeader.set([0x46, 0x53, 0x30, 0x31, 0x52, 0x50, 0x4c, 0x35]); // FS01RPL5

    const mockFileSink: FileSink = {
      hasNativeDialog: true,
      async saveBinary(format, data, suggestedFileName) {
        const size = data instanceof Uint8Array
          ? data.byteLength
          : typeof data === 'string'
            ? data.length
            : data.byteLength;
        savedCalls.push({ format, name: suggestedFileName, size });
        return { saved: saveShouldSucceed, path: saveShouldSucceed ? `/mock/${suggestedFileName}` : null, byteLength: size };
      },
      async openReplayFile(directPath) {
        openedPaths.push(directPath);
        if (openCancelled) return { cancelled: true, fileName: null, data: null };
        return { cancelled: false, fileName: 'demo.fs01replay', data: rawHeader.buffer.slice(0) };
      },
    };

    const livePushes: Array<{ sampleCount: number; reset: boolean; droppedCount: number }> = [];
    const fullSnapshots: Array<{ count: number; mode: 'live' | 'file' }> = [];
    const baselines: Array<{ label: string; count: number }> = [];
    const controls: OscBridgeControlMessage[] = [];

    const mockOscBridge: OscBridgePort = {
      isAvailable: () => true,
      async pushLiveBatch(_words, sampleCount, reset, droppedCount) {
        livePushes.push({ sampleCount, reset, droppedCount });
        return sampleCount;
      },
      async pushFullSnapshot(series, sourceMode) {
        fullSnapshots.push({ count: series.count, mode: sourceMode });
        return series.count;
      },
      async pushBaselineA(label, series) {
        baselines.push({ label, count: series?.count ?? 0 });
        return series?.count ?? 0;
      },
      async sendControl(msg) {
        controls.push(msg);
      },
    };

    let activeSession: ReplaySessionInfo | null = null;
    const toasts: string[] = [];
    let pendingDrain: { words: Float64Array; sampleCount: number; reset: boolean; droppedCount: number } | null = {
      words,
      sampleCount: 2,
      reset: true,
      droppedCount: 0,
    };

    const fakeClient = {
      isReady: true,
      isRunning: true,
      drainTelemetrySamples: () => {
        const out = pendingDrain;
        pendingDrain = null;
        return out;
      },
      async exportReplay() {
        return {
          format: 'fs01replay' as const,
          compression: 'gzip' as const,
          mimeType: 'application/octet-stream',
          suggestedFileName: 'demo.fs01replay',
          byteLength: 16,
          sampleCount: 2,
          data: rawHeader.buffer.slice(0),
        };
      },
      async openReplay() {
        activeSession = {
          replaySessionId: 'file-mock',
          sessionId: 'mock-session',
          source: 'fs01replay',
          active: true,
          sampleIndex: 0,
          sampleCount: 2,
          segment: 0,
          t: 0.01,
          liveTime: 0.02,
          stepCount: 0,
          inputEventSeq: 0,
          revisions: { geometryRevision: 1, setupRevision: 1 },
          physicsConfigHash: 'h'.repeat(64),
          experimentConfigHash: 'e'.repeat(64),
        };
        return activeSession;
      },
      async readReplaySeries(): Promise<ReplaySeriesData> {
        return {
          replaySessionId: 'file-mock',
          source: 'fs01replay',
          sampleCount: 2,
          stepHz: 500,
          sampleHz: 100,
          stride: sampleStride,
          physicsConfigHash: 'h'.repeat(64),
          experimentConfigHash: 'e'.repeat(64),
          initialInput: { steerDeg: 0, steerHold: false, throttle: 0, brake: 0, excitationLoop: false, excitation: null },
          inputEvents: [],
          words: words.buffer.slice(0),
          summary: null,
        };
      },
      async closeReplay() {
        activeSession = null;
      },
    } as unknown as PhysicsWorkerClientType;

    const ctrl = createReplayOscilloscopeController({
      getClient: () => fakeClient,
      getUnits: () => 'N',
      getSetupLabel: () => 'MOCK',
      getReplaySession: () => activeSession,
      setReplaySession: (s) => { activeSession = s; },
      getRunning: () => true,
      setRunning: () => undefined,
      pullLatestFrame: () => false,
      showToast: (m) => { toasts.push(m); },
      isOscDetached: () => true,
      fileSink: mockFileSink,
      oscBridge: mockOscBridge,
    });

    // 1. Live drain pushes through injected OscBridgePort.
    ctrl.drainFromBackend();
    await new Promise<void>((r) => setTimeout(r, 0));
    expect(livePushes).toEqual([{ sampleCount: 2, reset: true, droppedCount: 0 }]);

    // 2. Pin A, channel switch, compare toggle, and full sync route through injected OscBridgePort.
    ctrl.pinBaselineA('Run A');
    ctrl.setChannelGroup('ride');
    ctrl.setCompareEnabled(false);
    await ctrl.syncDetachedWindowBinary();
    expect(baselines.some((b) => b.label === 'Run A' && b.count === 2)).toBe(true);
    expect(fullSnapshots.some((s) => s.mode === 'live' && s.count === 2)).toBe(true);
    expect(controls.some((c) => c.action === 'channel-group' && c.channelGroup === 'ride')).toBe(true);
    expect(controls.some((c) => c.action === 'compare-enabled' && c.compareEnabled === false)).toBe(true);
    expect(controls.some((c) => c.action === 'sync-state')).toBe(true);

    // 3. Export & native open route through injected FileSink (saved + cancelled paths).
    await ctrl.exportReplayFile('fs01replay', 'gzip', true);
    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0]).toEqual({ format: 'fs01replay', name: 'demo.fs01replay', size: 16 });

    saveShouldSucceed = false;
    await ctrl.exportReplayFile('fs01replay', 'gzip', true);
    expect(toasts).toContain('已取消保存');

    openCancelled = true;
    expect(await ctrl.openReplayFromNativeDialog('/mock/in.fs01replay')).toBeNull();
    openCancelled = false;
    const imported = await ctrl.openReplayFromNativeDialog('/mock/in.fs01replay');
    expect(imported?.series.sampleCount).toBe(2);
    expect(openedPaths).toEqual(['/mock/in.fs01replay', '/mock/in.fs01replay']);

    ctrl.dispose();

    // 4. Omitting fileSink causes openReplayFromNativeDialog to throw E_UNSUPPORTED.
    const noSinkCtrl = createReplayOscilloscopeController({
      getClient: () => fakeClient,
      getUnits: () => 'N',
      getSetupLabel: () => 'MOCK',
      getReplaySession: () => null,
      setReplaySession: () => undefined,
      setRunning: () => undefined,
      pullLatestFrame: () => false,
      showToast: () => undefined,
    });
    await expect(noSinkCtrl.openReplayFromNativeDialog()).rejects.toMatchObject({ code: 'E_UNSUPPORTED' });
    noSinkCtrl.dispose();
  });
});
