import { describe, expect, it } from 'vitest';
import {
  F1_2026_DEFAULT_MECHANISM,
  FS01_APP_VERSION,
  createDefaultDisplayPreferences,
  createDefaultPhysicsInputV1,
  createDefaultSceneOverlays,
} from '@fs01/protocol';
import {
  APP_VERSION,
  PRODUCT_ENVELOPE_B,
  STORAGE_KEYS,
  STORAGE_SCHEMA_VERSION,
  createDefaultUiLayoutPreferences,
} from '../src/domain/persistence/defaults';
import {
  exportSetupSheetJson,
  importSetupSheetJson,
  loadPersistedWorkstationState,
  persistWorkstationState,
  type StorageLike,
} from '../src/domain/persistence/storage';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  failWriteKeys = new Set<string>();

  getItem(key: string): string | null {
    return this.data.has(key) ? this.data.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    if (this.failWriteKeys.has(key)) throw new Error(`Simulated write failure on ${key}`);
    this.data.set(key, value);
  }

  removeItem(key: string): void {
    this.data.delete(key);
  }
}

describe('v0.11.0 Clean-Cut persistence storage & JSON setup sheets', () => {
  it('persists and restores PhysicsInputV1, SceneOverlaysV1, DisplayPreferencesV1, and UiLayout with zero legacy keys', () => {
    expect(APP_VERSION).toBe(FS01_APP_VERSION);
    expect(STORAGE_SCHEMA_VERSION).toBe(4);
    expect(Object.values(STORAGE_KEYS).every((k) => k.startsWith('fs01.v011.'))).toBe(true);

    const store = new MemoryStorage();
    const input = createDefaultPhysicsInputV1();
    input.setup.fuelMass = 35;
    input.setup.torsionRateF = 1850;
    input.setup.tireCompound = 'C5';
    input.boundary.speedKph = 210;
    input.boundary.surfaceGrip = 1.2;

    const overlays = createDefaultSceneOverlays();
    overlays.opaqueBody = false;
    overlays.opaqueWheels = false;
    overlays.elasticLayer = true;
    overlays.showLabels = true;

    const displayPreferences = createDefaultDisplayPreferences();
    displayPreferences.units = 'kg';
    displayPreferences.showSparks = false;

    const uiLayout = {
      ...createDefaultUiLayoutPreferences(),
      workspaceMode: 'sweep' as const,
      leftBenchMode: 'excitation' as const,
      activeSetupTab: 'frontTorsion' as const,
    };

    expect(
      persistWorkstationState(
        {
          physicsInput: input,
          sceneOverlays: overlays,
          displayPreferences,
          uiLayout,
        },
        store,
      ),
    ).toBe(true);

    const loaded = loadPersistedWorkstationState(store);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.memoryOnly).toBe(false);
    expect(loaded.sources).toEqual({
      physicsInput: 'storage',
      sceneOverlays: 'storage',
      displayPreferences: 'storage',
      uiLayout: 'storage',
    });
    expect(loaded.state.physicsInput.setup.fuelMass).toBe(35);
    expect(loaded.state.physicsInput.setup.torsionRateF).toBe(1850);
    expect(loaded.state.physicsInput.setup.tireCompound).toBe('C5');
    expect(loaded.state.physicsInput.boundary.speedKph).toBe(210);
    expect(loaded.state.sceneOverlays).toEqual(overlays);
    expect(loaded.state.displayPreferences.units).toBe('kg');
    expect(loaded.state.displayPreferences.showSparks).toBe(false);
    expect(loaded.state.uiLayout).toEqual(uiLayout);
  });

  it('ignores legacy v1/v2/v3 keys and falls back cleanly on corrupt or mismatched schemaVersion payloads', () => {
    const store = new MemoryStorage();
    store.setItem('fs01.rig.setup.v3', JSON.stringify({ schemaVersion: 3, setup: { fuelMass: 99 } }));
    store.setItem('fs01.rig.view.v2', JSON.stringify({ units: 'kg' }));
    store.setItem('fs01.dynamic.setup.v1', JSON.stringify({ mass: 900 }));

    const cleanBoot = loadPersistedWorkstationState(store);
    expect(cleanBoot.sources).toEqual({
      physicsInput: 'default',
      sceneOverlays: 'default',
      displayPreferences: 'default',
      uiLayout: 'default',
    });
    expect(cleanBoot.state.physicsInput).toEqual(createDefaultPhysicsInputV1());

    store.setItem(STORAGE_KEYS.physicsInput, '{bad json');
    store.setItem(STORAGE_KEYS.sceneOverlays, JSON.stringify({ schemaVersion: 3, overlays: {} }));
    store.setItem(
      STORAGE_KEYS.displayPreferences,
      '{"schemaVersion":4,"__proto__":{"polluted":true},"preferences":{}}',
    );

    const corrupt = loadPersistedWorkstationState(store);
    expect(corrupt.warnings.length).toBe(3);
    expect(corrupt.state.physicsInput).toEqual(createDefaultPhysicsInputV1());
    expect(corrupt.state.sceneOverlays).toEqual(createDefaultSceneOverlays());
    expect(corrupt.state.displayPreferences).toEqual(createDefaultDisplayPreferences());

    const legacyV4Overlays: Record<string, unknown> = { ...createDefaultSceneOverlays(), opaqueBody: false };
    delete legacyV4Overlays.opaqueWheels;
    store.setItem(
      STORAGE_KEYS.sceneOverlays,
      JSON.stringify({ schemaVersion: STORAGE_SCHEMA_VERSION, overlays: legacyV4Overlays }),
    );
    const upgraded = loadPersistedWorkstationState(store);
    expect(upgraded.sources.sceneOverlays).toBe('storage');
    expect(upgraded.state.sceneOverlays.opaqueBody).toBe(false);
    expect(upgraded.state.sceneOverlays.opaqueWheels).toBe(true);
  });

  it('round-trips v4 JSON setup sheets, locks suspension geometry, clamps L2 envelope, and rejects prototype pollution', () => {
    const input = createDefaultPhysicsInputV1();
    input.setup.fuelMass = 48;
    input.setup.aeroLevel = 82;
    input.boundary.speedKph = 260;

    const raw = exportSetupSheetJson(input, '2026-12-09T00:00:00.000Z');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(parsed.schemaVersion).toBe(4);
    expect(parsed.appVersion).toBe(APP_VERSION);
    expect('view' in parsed).toBe(false);

    const imported = importSetupSheetJson(raw);
    expect(imported.exportedAt).toBe('2026-12-09T00:00:00.000Z');
    expect(imported.input.setup.fuelMass).toBe(48);
    expect(imported.input.setup.aeroLevel).toBe(82);
    expect(imported.input.boundary.speedKph).toBe(260);
    expect(imported.input.vehicle.frontSuspension).toEqual(F1_2026_DEFAULT_MECHANISM.front);

    const outOfBox = JSON.parse(raw) as Record<string, any>;
    outOfBox.boundary.speedKph = 550;
    outOfBox.vehicle.frontSuspension.rodLength = 0.2;
    const clampedImport = importSetupSheetJson(JSON.stringify(outOfBox));
    expect(clampedImport.input.boundary.speedKph).toBe(PRODUCT_ENVELOPE_B.boundary.speedKph[1]);
    expect(clampedImport.input.vehicle.frontSuspension.rodLength).toBe(
      F1_2026_DEFAULT_MECHANISM.front.rodLength,
    );

    expect(() =>
      importSetupSheetJson('{"schemaVersion":3,"setup":{}}'),
    ).toThrow(/schemaVersion/i);
    expect(() =>
      importSetupSheetJson('{"schemaVersion":4,"__proto__":{"polluted":true}}'),
    ).toThrow(/prototype/i);
  });
});
