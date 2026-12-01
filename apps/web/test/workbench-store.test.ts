import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import {
  CORE_FRAME_OFFSETS, PhysicsWorkerClient, type WorkerEndpoint,
} from '@fs01/protocol';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/wasm/adapter';
import { createWorkbenchStore } from '../src/stores/workbench';
import { PLAYBACK_RATES, STORAGE_KEYS } from '../src/persistence/defaults';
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

function createConnectedClient(): {
  client: PhysicsWorkerClient;
  runtime: PhysicsWorkerRuntime;
  adapter: ReturnType<typeof createWasmPhysicsAdapter>;
  close(): Promise<void>;
} {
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
    crossOriginIsolated: false,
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

describe('SolidJS workbench store with real WASM Worker', () => {
  it('boots worker, fires shell-ready, handles presets/restore/self-tests/rates/responsive panels and fast telemetry sync', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();
    const store = createWorkbenchStore({
      storage,
      clientFactory: () => conn.client,
      autoStart: false,
    });

    try {
      store.markShellMounted();
      const ready = await store.bootWorker();
      expect(store.shellReady()).toBe(true);
      expect(store.getBootMilestones().shellReadyMs).not.toBeNull();
      expect(store.staticFeatures()?.levelLoads).toHaveLength(4);
      expect(store.transportMode()).toBe(ready.transport);

      // 30-item self-test modal via Worker on default baseline config.
      const report = await store.runSelfTests();
      expect(report).not.toBeNull();
      expect(report?.passed).toBe(30);
      expect(report?.allPass).toBe(true);
      expect(store.selfTestOpen()).toBe(true);
      store.closeSelfTestModal();
      expect(store.selfTestOpen()).toBe(false);

      // All 6 playback rates.
      for (const rate of PLAYBACK_RATES) {
        await store.setPlaybackRate(rate);
        expect(store.playbackRate()).toBe(rate);
        expect(conn.adapter.getPlaybackRate()).toBe(rate);
      }

      // Persist a custom user setup first.
      await store.updateSetup({ rideHeightF: 33, aeroLevel: 55 });
      expect(store.setup().rideHeightF).toBe(33);
      const savedBeforePreset = JSON.parse(storage.getItem(STORAGE_KEYS.setupV3)!);
      expect(savedBeforePreset.setup.rideHeightF).toBe(33);

      // Trigger aeroHighSpeedKerb -> non-destructive temporary preset override.
      await store.triggerExcitationPreset('aeroHighSpeedKerb');
      expect(store.tempPreset()).not.toBeNull();
      expect(store.setup().rideHeightF).toBe(24);
      expect(store.setup().aeroLevel).toBe(80);
      // Persisted garage setup MUST stay untouched during temporary preset!
      const persistedDuringPreset = JSON.parse(storage.getItem(STORAGE_KEYS.setupV3)!);
      expect(persistedDuringPreset.setup.rideHeightF).toBe(33);
      expect(persistedDuringPreset.setup.aeroLevel).toBe(55);

      // Restore user's original garage setup.
      await store.restoreTempPreset();
      expect(store.tempPreset()).toBeNull();
      expect(store.setup().rideHeightF).toBe(33);
      expect(store.setup().aeroLevel).toBe(55);

      // JSON setup export / import round-trip.
      const exportedJson = store.exportSetupJson(false);
      await store.updateSetup({ wheelRateF: 250 });
      expect(store.setup().wheelRateF).toBe(250);
      await store.importSetupJson(exportedJson);
      expect(store.setup().wheelRateF).toBe(store.defaults.setup.wheelRateF);
      expect(store.setup().rideHeightF).toBe(33);

      // Responsive layout: 1280px mutually exclusive panels & <=980px mobile drawer.
      store.updateViewportWidth(1280);
      expect(store.isExclusivePanelLayout()).toBe(true);
      store.setLeftPanelOpen(true);
      expect(store.leftPanelOpen()).toBe(true);
      expect(store.rightPanelOpen()).toBe(false);
      store.setRightPanelOpen(true);
      expect(store.rightPanelOpen()).toBe(true);
      expect(store.leftPanelOpen()).toBe(false);

      store.updateViewportWidth(800);
      expect(store.isMobileLayout()).toBe(true);
      store.toggleLeftPanel();
      expect(store.mobileDrawerOpen()).toBe(true);
      expect(store.mobileDrawerSide()).toBe('left');
      store.toggleRightPanel();
      expect(store.mobileDrawerOpen()).toBe(true);
      expect(store.mobileDrawerSide()).toBe('right');

      // Zero-alloc telemetry signal sync performance check (30 warmup + 300 frames).
      const core = new Float64Array(144);
      const ext = new Float64Array(30);
      for (let i = 0; i < 330; i += 1) {
        conn.adapter.advance(1 / 60);
        const seq = Number(conn.adapter.exportFrame(core, ext, i + 1) ?? i + 1);
        store.syncTelemetryFromBuffers(core, ext, seq, core[CORE_FRAME_OFFSETS.sim_time]!);
      }
      const timing = store.getTelemetryTimingSummary();
      expect(timing.count).toBeGreaterThanOrEqual(300);
      expect(timing.medianMs).toBeLessThan(2.0); // Node/vitest loose sanity; browser gate verifies <=0.15ms
      expect(store.telemetry.frameSeq()).toBeGreaterThan(0);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);
});
