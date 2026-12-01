import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  PhysicsWorkerClient, TELEMETRY_SAMPLE_OFFSETS, detectReplayContainerFormat,
  type WorkerEndpoint,
} from '@fs01/protocol';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/wasm/adapter';
import { createWorkbenchStore } from '../src/stores/workbench';
import type { StorageLike } from '../src/persistence/storage';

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
        const off = i * 72;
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
});
