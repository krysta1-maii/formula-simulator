import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLAYBACK_RATES } from '@fs01/protocol';
import { createWorkstationStore } from '../src/app/composition/workstation';
import type { StorageLike } from '../src/domain/persistence/storage';
import { instantiateWasmBindings } from '../src/runtime/wasm/adapter';

const wasmBytes = Uint8Array.from(readFileSync(new URL(
  '../../../crates/fs01-wasm/pkg/fs01_wasm_bg.wasm',
  import.meta.url,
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

describe('WorkstationStore integration with direct fs01-wasm bindings', () => {
  it('boots direct WASM runtime, runs 30-item self-test, sets all 5 playback rates, switches setup/excitation presets, and round-trips FS01RPL6 replay', async () => {
    const storage = new MemoryStorage();
    const bindings = await bindingsPromise;
    const store = createWorkstationStore({
      storage,
      episodeBindings: bindings,
      autoStart: false,
    });

    try {
      store.markShellMounted();
      const ready = await store.bootWorker();
      expect(ready.protocolVersion).toBe(6);
      expect(ready.backend).toBe('direct-wasm');
      expect(store.transportMode()).toBe('direct-wasm');
      expect(store.shellReady()).toBe(true);
      expect(store.appReady()).toBe(true);
      expect(store.staticFeatures()?.levelLoads).toHaveLength(4);
      expect(store.physics.status()).toBe('ready');

      const report = await store.runSelfTests();
      expect(report).not.toBeNull();
      expect(report?.passed).toBe(30);
      expect(report?.allPass).toBe(true);
      expect(store.selfTestOpen()).toBe(true);
      store.setSelfTestOpen(false);
      expect(store.selfTestOpen()).toBe(false);

      for (const rate of PLAYBACK_RATES) {
        store.playback.setRate(rate);
        expect(store.playback.rate()).toBe(rate);
      }

      store.setupTabs.openTab('frontTorsion');
      expect(store.setupTabs.openTabs()).toContain('frontTorsion');
      const baselineKf = store.setupTabs.baselineSetup().torsionRateF;
      store.setupTabs.updateSetupField('torsionRateF', baselineKf + 120);
      expect(store.setupTabs.setup().torsionRateF).toBe(baselineKf + 120);
      expect(store.setupTabs.modifiedSubsystems()).toContain('frontTorsion');

      store.setupTabs.resetSubsystem('frontTorsion');
      expect(store.setupTabs.setup().torsionRateF).toBe(baselineKf);

      const excPresets = store.excitationTabs.presets();
      expect(excPresets.length).toBeGreaterThanOrEqual(5);
      store.excitationTabs.applyPreset(excPresets[0]!.id);
      expect(store.excitationTabs.alignedPresetId()).toBe(excPresets[0]!.id);
      expect(store.excitationTabs.preview()?.maxEstimatedDurationS ?? 0).toBeGreaterThan(0);

      await vi.waitFor(() => {
        expect(store.physics.status()).toBe('ready');
        expect(store.physics.mode()).toBe('dynamic');
      }, { timeout: 15_000 });
      expect(store.playback.durationS()).toBeGreaterThan(0);

      const exported = await store.oscilloscopeStack.exportReplayFile('fs01replay', 'gzip', false);
      expect(exported.format).toBe('fs01replay');
      expect(exported.data.byteLength).toBeGreaterThan(64);

      const imported = await store.oscilloscopeStack.importReplayFile(exported.data, 'roundtrip.fs01replay');
      expect(imported.bundle.version).toBe(2);
      expect(store.physics.sourceKind()).toBe('imported-file');
      expect(store.physics.importedFileName()).toBe('roundtrip.fs01replay');

      store.physics.cloneImportedToEditable();
      expect(store.physics.sourceKind()).toBe('live-experiment');

      store.setWorkspaceMode('sweep');
      expect(store.workspaceMode()).toBe('sweep');
      store.setWorkspaceMode('rig');
      store.viewport.setGraphicsPreset('high');
      expect(store.viewport.graphics().geometryTier).toBe('highPoly');
      expect(store.viewport.graphics().shadowResolution).toBe(4096);
    } finally {
      await store.dispose();
    }
  }, 30_000);
});
