import { readFileSync } from 'node:fs';
import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PhysicsWorkerClient, type WorkerEndpoint } from '@fs01/protocol';
import { PhysicsWorkerRuntime, type WorkerHost } from '../src/runtime/worker-runtime';
import { createWasmPhysicsAdapter, instantiateWasmBindings } from '../src/runtime/wasm/adapter';
import { createWorkstationStore } from '../src/app/composition/workstation';
import { PLAYBACK_RATES } from '../src/domain/persistence/defaults';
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

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
    onmessage: null,
    onerror: null,
    onmessageerror: null,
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

describe('v0.9.0 WorkstationStore integration with real fs01-wasm Worker', () => {
  it('boots worker, runs 30-item self-test, cycles all 6 playback rates, and switches tuning/excitation presets', async () => {
    const storage = new MemoryStorage();
    const conn = createConnectedClient();
    const store = createWorkstationStore({
      storage,
      clientFactory: () => conn.client,
      autoStart: false,
    });

    try {
      store.markShellMounted();
      const ready = await store.bootWorker();
      expect(store.shellReady()).toBe(true);
      expect(store.staticFeatures()?.levelLoads).toHaveLength(4);
      expect(store.transportMode()).toBe(ready.transport);

      // 30-item self-test via Worker
      const report = await store.runSelfTests();
      expect(report).not.toBeNull();
      expect(report?.passed).toBe(30);
      expect(report?.allPass).toBe(true);
      expect(store.selfTestOpen()).toBe(true);
      store.setSelfTestOpen(false);
      expect(store.selfTestOpen()).toBe(false);

      // All 6 playback rates
      for (const rate of PLAYBACK_RATES) {
        await store.setPlaybackRate(rate);
        expect(store.playbackRate()).toBe(rate);
        expect(conn.adapter.getPlaybackRate()).toBe(rate);
      }

      // Setup tab open, edit, close -> resets to baseline
      store.setupTabs.openTab('frontTorsion');
      expect(store.setupTabs.openTabs()).toContain('frontTorsion');
      const baselineKf = store.setupTabs.baselineSetup().wheelRateF;
      await store.setupTabs.updateSetupField('wheelRateF', baselineKf + 30);
      expect(store.setupTabs.setup().wheelRateF).toBe(baselineKf + 30);
      expect(store.setupTabs.modifiedSubsystems()).toContain('frontTorsion');

      await store.setupTabs.closeTab('frontTorsion');
      expect(store.setupTabs.setup().wheelRateF).toBe(baselineKf);

      // Excitation preset & program injection
      const excPresets = store.excitationTabs.presets();
      expect(excPresets.length).toBeGreaterThanOrEqual(5);
      await store.excitationTabs.applyPreset(excPresets[0]!.id, { autoInject: true });
      expect(store.excitationTabs.activePresetId()).toBe(excPresets[0]!.id);
      expect(store.excitationTabs.preview().totalDurationS).toBeGreaterThan(0);

      // Workspace & Graphics Settings controls
      store.setWorkspaceMode('sweep');
      expect(store.workspaceMode()).toBe('sweep');
      store.setWorkspaceMode('rig');
      store.graphicsSettings.setPreset('high');
      expect(store.graphicsSettings.settings().geometryTier).toBe('highPoly');
      expect(store.graphicsSettings.settings().shadowResolution).toBe(4096);
    } finally {
      await store.dispose();
      await conn.close();
    }
  }, 30_000);
});
