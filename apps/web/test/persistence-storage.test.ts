import { describe, expect, it } from 'vitest';
import { validateSpec } from '@fs01/protocol';
import {
  CHASSIS_PRESETS, LEGACY_MODERN_V07, RIG_DEFAULTS, SPEC_NUMERIC_RANGES, STORAGE_KEYS, createDefaultRigConfig,
} from '../src/domain/persistence/defaults';
import {
  exportSetupSheetJson, importSetupSheetJson, loadPersistedRigConfig, persistRigLayers,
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

describe('Contract §2.7 localStorage v0.8.0/v1/v2 -> v3 lossless migration & JSON setup sheets', () => {
  it('migrates real v2 wire shapes (enveloped setup, flat condition, flat view) and preserves old keys', () => {
    const store = new MemoryStorage();
    store.setItem(STORAGE_KEYS.setupV2, JSON.stringify({
      schemaVersion: 2,
      appVersion: '0.8.0',
      spec: { chassisPreset: 'lightweight', dryMass: '675' },
      setup: { fuelMass: '22', wheelRateF: 185, tireCompound: 'C5' },
    }));
    // v2 condition & view are flat objects (no schemaVersion envelope)
    store.setItem(STORAGE_KEYS.conditionV2, JSON.stringify({
      venue: 'provingGround',
      regime: 'cruise',
      friction: '1.15',
      speedKph: '210',
      speedHold: true,
      steerDeg: 7.5, // transient input MUST be stripped
    }));
    store.setItem(STORAGE_KEYS.viewV2, JSON.stringify({
      units: 'kg',
      xray: true,
      cameraMode: 'chase',
      playbackRate: '0.5',
    }));

    const res = loadPersistedRigConfig(store);
    expect(res.issues).toEqual([]);
    expect(res.sources).toEqual({ setup: 'v2', condition: 'v2', view: 'v2' });
    expect(res.migratedGroups.sort()).toEqual(['condition', 'setup', 'view']);

    // Verify migrated values + new v5 view defaults + input stripped.
    expect(res.config.spec.wheelbase).toBe(CHASSIS_PRESETS.lightweight.wheelbase);
    expect(res.config.spec.dryMass).toBe(675);
    expect(res.config.spec.chassisPreset).toBe('custom');
    expect(res.config.setup.fuelMass).toBe(22);
    expect(res.config.setup.wheelRateF).toBe(185);
    expect(res.config.setup.tireCompound).toBe('C5');
    expect(res.config.condition.venue).toBe('provingGround');
    expect(res.config.condition.surfaceGrip).toBe(1.15);
    expect(res.config.condition.speedKph).toBe(210);
    expect(res.config.view.units).toBe('kg');
    expect(res.config.view.xray).toBe(true);
    expect(res.config.view.playbackRate).toBe(0.5);
    expect(res.config.view.qualityPreset).toBe('balanced');
    expect(res.config.view.showBrakeGlow).toBe(true);
    expect(res.config.input).toEqual(RIG_DEFAULTS.input);

    // Old v2 keys MUST remain untouched, and new v3 keys MUST exist without transient input.
    expect(store.getItem(STORAGE_KEYS.setupV2)).not.toBeNull();
    expect(store.getItem(STORAGE_KEYS.conditionV2)).not.toBeNull();
    expect(store.getItem(STORAGE_KEYS.viewV2)).not.toBeNull();
    const writtenCondV3 = JSON.parse(store.getItem(STORAGE_KEYS.conditionV3)!);
    expect(writtenCondV3.schemaVersion).toBe(3);
    expect('steerDeg' in writtenCondV3.condition).toBe(false);

    // Idempotence: second load reads directly from v3 without re-migrating.
    const second = loadPersistedRigConfig(store);
    expect(second.sources).toEqual({ setup: 'v3', condition: 'v3', view: 'v3' });
    expect(second.migratedGroups).toEqual([]);
    expect(second.config).toEqual(res.config);
  });

  it('handles 6+ mixed v3/v2/default combinations independently per group', () => {
    const combinations: Array<{
      name: string;
      setup: 'v3' | 'v2' | 'none';
      condition: 'v3' | 'v2' | 'none';
      view: 'v3' | 'v2' | 'none';
    }> = [
      { name: 'v3+v2+v3', setup: 'v3', condition: 'v2', view: 'v3' },
      { name: 'v2+v3+v2', setup: 'v2', condition: 'v3', view: 'v2' },
      { name: 'v3+v2+none', setup: 'v3', condition: 'v2', view: 'none' },
      { name: 'none+v3+v2', setup: 'none', condition: 'v3', view: 'v2' },
      { name: 'v2+none+v3', setup: 'v2', condition: 'none', view: 'v3' },
      { name: 'v3+v3+v2', setup: 'v3', condition: 'v3', view: 'v2' },
    ];

    for (const combo of combinations) {
      const store = new MemoryStorage();
      // Always seed v2 when v3 is also present to prove v3 takes precedence per group.
      if (combo.setup !== 'none') {
        store.setItem(STORAGE_KEYS.setupV2, JSON.stringify({
          schemaVersion: 2, spec: {}, setup: { wheelRateF: 120 },
        }));
      }
      if (combo.setup === 'v3') {
        store.setItem(STORAGE_KEYS.setupV3, JSON.stringify({
          schemaVersion: 3, appVersion: '0.8.0', spec: {}, setup: { wheelRateF: 210 },
        }));
      }
      if (combo.condition !== 'none') {
        store.setItem(STORAGE_KEYS.conditionV2, JSON.stringify({ speedKph: 120 }));
      }
      if (combo.condition === 'v3') {
        store.setItem(STORAGE_KEYS.conditionV3, JSON.stringify({ schemaVersion: 3, condition: { speedKph: 260 } }));
      }
      if (combo.view !== 'none') {
        store.setItem(STORAGE_KEYS.viewV2, JSON.stringify({ playbackRate: 0.25 }));
      }
      if (combo.view === 'v3') {
        store.setItem(STORAGE_KEYS.viewV3, JSON.stringify({ schemaVersion: 3, view: { playbackRate: 2 } }));
      }

      const res = loadPersistedRigConfig(store);
      expect(res.issues, combo.name).toEqual([]);
      expect(res.sources.setup, combo.name).toBe(combo.setup === 'none' ? 'default' : combo.setup);
      expect(res.sources.condition, combo.name).toBe(combo.condition === 'none' ? 'default' : combo.condition);
      expect(res.sources.view, combo.name).toBe(combo.view === 'none' ? 'default' : combo.view);

      expect(res.config.setup.wheelRateF, combo.name).toBe(
        combo.setup === 'v3' ? 210 : combo.setup === 'v2' ? 120 : RIG_DEFAULTS.setup.wheelRateF,
      );
      expect(res.config.condition.speedKph, combo.name).toBe(
        combo.condition === 'v3' ? 260 : combo.condition === 'v2' ? 120 : RIG_DEFAULTS.condition.speedKph,
      );
      expect(res.config.view.playbackRate, combo.name).toBe(
        combo.view === 'v3' ? 2 : combo.view === 'v2' ? 0.25 : RIG_DEFAULTS.view.playbackRate,
      );
    }
  });

  it('reports E_MIGRATION on corrupt v3 setup/condition/view, recovers read-only from v2, and never overwrites corrupt v3', () => {
    const store = new MemoryStorage();
    const corruptSetupV3 = '{not valid json';
    const corruptCondV3 = JSON.stringify({ schemaVersion: 2, condition: { speedKph: 100 } });
    const corruptViewV3 = JSON.stringify({ schemaVersion: 3, wrongField: true });

    store.setItem(STORAGE_KEYS.setupV3, corruptSetupV3);
    store.setItem(STORAGE_KEYS.setupV2, JSON.stringify({
      schemaVersion: 2, spec: {}, setup: { wheelRateR: 195 },
    }));
    store.setItem(STORAGE_KEYS.conditionV3, corruptCondV3);
    store.setItem(STORAGE_KEYS.conditionV2, JSON.stringify({ slope: 3.5 }));
    store.setItem(STORAGE_KEYS.viewV3, corruptViewV3);
    store.setItem(STORAGE_KEYS.viewV2, JSON.stringify({ xray: true }));

    const res = loadPersistedRigConfig(store);
    expect(res.issues).toHaveLength(3);
    expect(res.issues.every((i) => i.code === 'E_MIGRATION' && i.recoveredFromV2)).toBe(true);
    expect(res.config.setup.wheelRateR).toBe(195);
    expect(res.config.condition.slope).toBe(3.5);
    expect(res.config.view.xray).toBe(true);
    // Corrupt v3 keys MUST NOT be silently overwritten.
    expect(store.getItem(STORAGE_KEYS.setupV3)).toBe(corruptSetupV3);
    expect(store.getItem(STORAGE_KEYS.conditionV3)).toBe(corruptCondV3);
    expect(store.getItem(STORAGE_KEYS.viewV3)).toBe(corruptViewV3);
  });

  it('recovers cleanly from partial migration write failure on subsequent boot', () => {
    const store = new MemoryStorage();
    store.setItem(STORAGE_KEYS.setupV2, JSON.stringify({ schemaVersion: 2, spec: {}, setup: { wheelRateF: 177 } }));
    store.setItem(STORAGE_KEYS.conditionV2, JSON.stringify({ speedKph: 188 }));
    store.setItem(STORAGE_KEYS.viewV2, JSON.stringify({ units: 'kg' }));
    store.failWriteKeys.add(STORAGE_KEYS.viewV3);

    const first = loadPersistedRigConfig(store);
    expect(first.migratedGroups.sort()).toEqual(['condition', 'setup']);
    expect(first.issues).toHaveLength(1);
    expect(first.issues[0]?.group).toBe('view');
    expect(store.getItem(STORAGE_KEYS.viewV3)).toBeNull();

    // Next boot with write restored completes only the remaining view group.
    store.failWriteKeys.clear();
    const second = loadPersistedRigConfig(store);
    expect(second.issues).toEqual([]);
    expect(second.sources).toEqual({ setup: 'v3', condition: 'v3', view: 'v2' });
    expect(second.migratedGroups).toEqual(['view']);
    expect(second.config.setup.wheelRateF).toBe(177);
    expect(second.config.condition.speedKph).toBe(188);
    expect(second.config.view.units).toBe('kg');
  });

  it('falls back to legacy v1 ONLY when all 6 layered keys are absent, upgrades v0.7 modern geometry, and splits legacy mass', () => {
    const store = new MemoryStorage();
    store.setItem(STORAGE_KEYS.legacyV1, JSON.stringify({
      ...LEGACY_MODERN_V07,
      mass: 1050, // > 1000 dry cap -> dryMass=1000, fuelMass=50
      friction: 1.25,
      wheelRateF: 165,
      steer: 9,
      throttle: 0.7,
    }));

    const res = loadPersistedRigConfig(store);
    expect(res.issues).toEqual([]);
    expect(res.sources).toEqual({ setup: 'v1', condition: 'v1', view: 'v1' });
    // Upgraded 6-dim modern geometry
    expect(res.config.spec.wheelbase).toBe(CHASSIS_PRESETS.modern.wheelbase);
    expect(res.config.spec.trackFront).toBe(CHASSIS_PRESETS.modern.trackFront);
    expect(res.config.spec.trackRear).toBe(CHASSIS_PRESETS.modern.trackRear);
    expect(res.config.spec.wheelRadius).toBe(CHASSIS_PRESETS.modern.wheelRadius);
    expect(res.config.spec.tireWidthF).toBe(CHASSIS_PRESETS.modern.tireWidthF);
    expect(res.config.spec.tireWidthR).toBe(CHASSIS_PRESETS.modern.tireWidthR);
    // Mass split: target 1050 -> dry clamped to 1000, fuel back-solved to 50
    expect(res.config.spec.dryMass).toBe(1000);
    expect(res.config.setup.fuelMass).toBe(50);
    expect(res.config.condition.surfaceGrip).toBe(1.25);
    expect(res.config.setup.wheelRateF).toBe(165);
    // Transient inputs stripped
    expect(res.config.input).toEqual(RIG_DEFAULTS.input);

    // If any layered key exists, v1 MUST NOT bleed into missing groups.
    const storeMixed = new MemoryStorage();
    storeMixed.setItem(STORAGE_KEYS.legacyV1, JSON.stringify({ wheelRateF: 250, speedKph: 290 }));
    storeMixed.setItem(STORAGE_KEYS.viewV2, JSON.stringify({ xray: true }));
    const mixedRes = loadPersistedRigConfig(storeMixed);
    expect(mixedRes.sources).toEqual({ setup: 'default', condition: 'default', view: 'v2' });
    expect(mixedRes.config.setup.wheelRateF).toBe(RIG_DEFAULTS.setup.wheelRateF);
    expect(mixedRes.config.condition.speedKph).toBe(RIG_DEFAULTS.condition.speedKph);
    expect(mixedRes.config.view.xray).toBe(true);
  });

  it('does not upgrade custom geometry or schemaVersion >= 2 modern geometry', () => {
    const storeCustom = new MemoryStorage();
    storeCustom.setItem(STORAGE_KEYS.legacyV1, JSON.stringify({
      chassisPreset: 'custom',
      ...LEGACY_MODERN_V07,
    }));
    const customRes = loadPersistedRigConfig(storeCustom);
    expect(customRes.config.spec.wheelbase).toBe(LEGACY_MODERN_V07.wheelbase);

    const storeV2 = new MemoryStorage();
    storeV2.setItem(STORAGE_KEYS.setupV2, JSON.stringify({
      schemaVersion: 2,
      spec: { chassisPreset: 'modern', ...LEGACY_MODERN_V07 },
      setup: {},
    }));
    const v2Res = loadPersistedRigConfig(storeV2);
    expect(v2Res.config.spec.wheelbase).toBe(LEGACY_MODERN_V07.wheelbase);
  });

  it('runs in memory-only mode when storage is unavailable and supports JSON setup export/import', () => {
    const memRes = loadPersistedRigConfig(null);
    expect(memRes.memoryOnly).toBe(true);
    expect(memRes.warnings.some((w) => w.path === 'storage')).toBe(true);

    const cfg = createDefaultRigConfig();
    cfg.setup.wheelRateF = 205;
    cfg.setup.aeroLevel = 82;
    cfg.condition.speedKph = 240;
    cfg.view.units = 'kg';

    const store = new MemoryStorage();
    expect(persistRigLayers(cfg, ['setup', 'condition', 'view'], store).ok).toBe(true);

    const json = exportSetupSheetJson(cfg);
    const imported = importSetupSheetJson(json);
    expect(imported.setup.wheelRateF).toBe(205);
    expect(imported.setup.aeroLevel).toBe(82);
    expect(imported.condition?.speedKph).toBe(240);
    expect(imported.view?.units).toBe('kg');

    // Rejects prototype pollution and corrupt JSON.
    expect(() => importSetupSheetJson('{"__proto__":{"polluted":true}}')).toThrow();
    expect(() => importSetupSheetJson('{broken')).toThrow();
  });

  it('aligns tireWidthF/tireWidthR ranges to contract [0.24, 0.50] and passes protocol validateSpec (R4-F29)', () => {
    expect(SPEC_NUMERIC_RANGES.tireWidthF).toEqual([0.24, 0.50]);
    expect(SPEC_NUMERIC_RANGES.tireWidthR).toEqual([0.24, 0.50]);

    const imported = importSetupSheetJson(JSON.stringify({
      schemaVersion: 3,
      spec: { tireWidthF: 0.22, tireWidthR: 0.48 },
      setup: { wheelRateF: 150 },
    }));
    expect(imported.spec.tireWidthF).toBe(0.24);
    expect(imported.spec.tireWidthR).toBe(0.48);
    expect(imported.warnings.some((w) => w.path === 'spec.tireWidthF' && w.code === 'clamped')).toBe(true);
    expect(() => validateSpec(imported.spec)).not.toThrow();
  });

  it('rejects empty, malformed, or unrecognized JSON setup sheets instead of silently resetting as legacy v1 (R4-F36)', () => {
    expect(() => importSetupSheetJson('{}')).toThrow(/empty/i);
    expect(() => importSetupSheetJson('{"hello":"world"}')).toThrow(/unrecognized/i);
    expect(() => importSetupSheetJson('{"schemaVersion":3}')).toThrow(/spec or setup/i);
    expect(() => importSetupSheetJson('{"spec":"bad"}')).toThrow(/spec must be an object/i);
    expect(() => importSetupSheetJson('{"setup":123}')).toThrow(/setup must be an object/i);
    expect(() => importSetupSheetJson('{"spec":{},"setup":{}}')).toThrow(/no recognized/i);
    expect(() => importSetupSheetJson('{"schemaVersion":3,"spec":{"unknownKey":1},"setup":{}}')).toThrow(/no recognized/i);
  });
});
