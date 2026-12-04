import { describe, expect, it } from 'vitest';
import {
  FS01_LAYOUT_STORAGE_KEY,
  LAYOUT_PANEL_WIDTH_DEFAULT,
  LAYOUT_PANEL_WIDTH_RANGE,
  LAYOUT_SCHEMA_VERSION,
  clampPanelWidth,
  loadLayoutPreferences,
  loadPersistedRigConfig,
  migrateLayoutPreferences,
  persistRigLayers,
  saveLayoutPreferences,
  type StorageLike,
} from '../src/domain/persistence/storage';
import { createDefaultRigConfig, STORAGE_KEYS } from '../src/domain/persistence/defaults';
import { computeResizedPanelWidth } from '../src/ui/hooks/resize-drag';
import { createLayoutStore } from '../src/ui/stores/layout-store';

class MemoryStorage implements StorageLike {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, value); }
  removeItem(key: string): void { this.data.delete(key); }
}

class ThrowingStorage implements StorageLike {
  getItem(): string | null { throw new Error('storage read blocked'); }
  setItem(): void { throw new Error('storage write blocked'); }
  removeItem(): void { throw new Error('storage remove blocked'); }
}

describe('P3-1 面板拖拽边界与独立布局持久化', () => {
  it('clampPanelWidth 与 computeResizedPanelWidth 严格守住 [260, 420] 边界与方向', () => {
    expect(LAYOUT_PANEL_WIDTH_DEFAULT).toBe(300);
    expect(LAYOUT_PANEL_WIDTH_RANGE).toEqual([260, 420]);

    expect(clampPanelWidth(120)).toBe(260);
    expect(clampPanelWidth(260)).toBe(260);
    expect(clampPanelWidth(332.6)).toBe(333);
    expect(clampPanelWidth(420)).toBe(420);
    expect(clampPanelWidth(640)).toBe(420);
    expect(clampPanelWidth(Number.NaN)).toBe(300);
    expect(clampPanelWidth(Number.POSITIVE_INFINITY)).toBe(300);

    // Left panel: rightward drag (+dx) widens, leftward drag (-dx) narrows.
    expect(computeResizedPanelWidth(300, 310, 370, 'left-panel')).toBe(360);
    expect(computeResizedPanelWidth(300, 310, 600, 'left-panel')).toBe(420);
    expect(computeResizedPanelWidth(300, 310, 100, 'left-panel')).toBe(260);

    // Right panel: leftward drag (-dx) widens, rightward drag (+dx) narrows.
    expect(computeResizedPanelWidth(300, 1130, 1070, 'right-panel')).toBe(360);
    expect(computeResizedPanelWidth(300, 1130, 800, 'right-panel')).toBe(420);
    expect(computeResizedPanelWidth(300, 1130, 1300, 'right-panel')).toBe(260);
  });

  it('saveLayoutPreferences / loadLayoutPreferences 独立读写并钳制越界值', () => {
    const storage = new MemoryStorage();

    // Empty storage -> default 300/300.
    const empty = loadLayoutPreferences(storage);
    expect(empty.source).toBe('default');
    expect(empty.migrated).toBe(false);
    expect(empty.fallbackReason).toBeNull();
    expect(empty.preferences).toEqual({ leftPanelWidth: 300, rightPanelWidth: 300 });

    // Save clamped values under dedicated key with schemaVersion = 1.
    const saved = saveLayoutPreferences({ leftPanelWidth: 500, rightPanelWidth: 180 }, storage);
    expect(saved).toBe(true);
    const raw = storage.getItem(FS01_LAYOUT_STORAGE_KEY);
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!)).toEqual({
      schemaVersion: LAYOUT_SCHEMA_VERSION,
      leftPanelWidth: 420,
      rightPanelWidth: 260,
    });

    const loaded = loadLayoutPreferences(storage);
    expect(loaded.source).toBe('v1');
    expect(loaded.migrated).toBe(false);
    expect(loaded.preferences).toEqual({ leftPanelWidth: 420, rightPanelWidth: 260 });
  });

  it('损坏 JSON、非法类型、原型污染键与存储异常均安全回退默认且不覆盖损坏键', () => {
    const corruptStorage = new MemoryStorage();
    corruptStorage.setItem(FS01_LAYOUT_STORAGE_KEY, '{broken-json');
    const corrupt = loadLayoutPreferences(corruptStorage);
    expect(corrupt.source).toBe('default');
    expect(corrupt.fallbackReason).toBeTruthy();
    expect(corrupt.preferences).toEqual({ leftPanelWidth: 300, rightPanelWidth: 300 });
    expect(corruptStorage.getItem(FS01_LAYOUT_STORAGE_KEY)).toBe('{broken-json');

    const pollutedStorage = new MemoryStorage();
    pollutedStorage.setItem(
      FS01_LAYOUT_STORAGE_KEY,
      '{"schemaVersion":1,"leftPanelWidth":360,"__proto__":{"polluted":true}}',
    );
    const polluted = loadLayoutPreferences(pollutedStorage);
    expect(polluted.source).toBe('default');
    expect(polluted.fallbackReason).toContain('prototype-polluting');
    expect(polluted.preferences).toEqual({ leftPanelWidth: 300, rightPanelWidth: 300 });

    const nonObject = migrateLayoutPreferences([320, 340]);
    expect(nonObject.valid).toBe(false);
    expect(nonObject.preferences).toEqual({ leftPanelWidth: 300, rightPanelWidth: 300 });

    const nullStorage = loadLayoutPreferences(null);
    expect(nullStorage.source).toBe('default');
    expect(nullStorage.fallbackReason).toBe('Storage unavailable');
    expect(saveLayoutPreferences({ leftPanelWidth: 350, rightPanelWidth: 350 }, null)).toBe(false);

    const throwing = loadLayoutPreferences(new ThrowingStorage());
    expect(throwing.source).toBe('default');
    expect(throwing.fallbackReason).toContain('storage read blocked');
    expect(saveLayoutPreferences({ leftPanelWidth: 350, rightPanelWidth: 350 }, new ThrowingStorage())).toBe(false);
  });

  it('schema 版本迁移：支持 v0 / 无版本旧记录迁移到 v1 并拒绝未知未来版本', () => {
    // Legacy v0 with string-coerced widths & alias fields.
    const legacyStorage = new MemoryStorage();
    legacyStorage.setItem(
      FS01_LAYOUT_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 0, leftWidth: '344', rightWidth: 510 }),
    );
    const migrated = loadLayoutPreferences(legacyStorage);
    expect(migrated.source).toBe('migrated');
    expect(migrated.migrated).toBe(true);
    expect(migrated.preferences).toEqual({ leftPanelWidth: 344, rightPanelWidth: 420 });
    expect(JSON.parse(legacyStorage.getItem(FS01_LAYOUT_STORAGE_KEY)!)).toEqual({
      schemaVersion: LAYOUT_SCHEMA_VERSION,
      leftPanelWidth: 344,
      rightPanelWidth: 420,
    });

    // Unversioned flat object with current field names.
    const unversioned = migrateLayoutPreferences({ leftPanelWidth: 280, rightPanelWidth: 390 });
    expect(unversioned.valid).toBe(true);
    expect(unversioned.migrated).toBe(true);
    expect(unversioned.preferences).toEqual({ leftPanelWidth: 280, rightPanelWidth: 390 });

    // Unknown future schema version -> fallback to defaults without overwriting.
    const futureStorage = new MemoryStorage();
    const futureRaw = JSON.stringify({ schemaVersion: 99, leftPanelWidth: 380, rightPanelWidth: 390 });
    futureStorage.setItem(FS01_LAYOUT_STORAGE_KEY, futureRaw);
    const future = loadLayoutPreferences(futureStorage);
    expect(future.source).toBe('default');
    expect(future.fallbackReason).toContain('Unsupported layout schemaVersion: 99');
    expect(future.preferences).toEqual({ leftPanelWidth: 300, rightPanelWidth: 300 });
    expect(futureStorage.getItem(FS01_LAYOUT_STORAGE_KEY)).toBe(futureRaw);
  });

  it('与五层配置持久化严格隔离，且 createLayoutStore 自动读写与钳制', () => {
    const storage = new MemoryStorage();
    const rig = createDefaultRigConfig();
    persistRigLayers(rig, ['setup', 'condition', 'view'], storage);

    const storeA = createLayoutStore(1440, storage);
    expect(storeA.leftPanelWidth()).toBe(300);
    expect(storeA.rightPanelWidth()).toBe(300);

    storeA.setLeftPanelWidth(385);
    storeA.setRightPanelWidth(240); // clamped to 260
    expect(storeA.leftPanelWidth()).toBe(385);
    expect(storeA.rightPanelWidth()).toBe(260);

    // Reloading layout store reads persisted widths.
    const storeB = createLayoutStore(1440, storage);
    expect(storeB.leftPanelWidth()).toBe(385);
    expect(storeB.rightPanelWidth()).toBe(260);

    // Five-layer rig config keys remain completely untouched & warning-free.
    expect(storage.getItem(STORAGE_KEYS.setupV3)).not.toBeNull();
    expect(storage.getItem(STORAGE_KEYS.conditionV3)).not.toBeNull();
    expect(storage.getItem(STORAGE_KEYS.viewV3)).not.toBeNull();
    const loadedRig = loadPersistedRigConfig(storage);
    expect(loadedRig.warnings).toEqual([]);
    expect(loadedRig.issues).toEqual([]);
    expect(loadedRig.sources).toEqual({ setup: 'v3', condition: 'v3', view: 'v3' });
  });
});
