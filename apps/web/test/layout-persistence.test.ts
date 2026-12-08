import { describe, expect, it } from 'vitest';
import { createDefaultPhysicsInputV1 } from '@fs01/protocol';
import {
  loadPersistedWorkstationState,
  persistPhysicsInput,
  type StorageLike,
} from '../src/domain/persistence/storage';
import { STORAGE_KEYS } from '../src/domain/persistence/defaults';
import {
  FS01_PANE_SPLIT_STORAGE_KEY,
  PANE_SPLIT_LEFT_COLUMN_DEFAULT,
  PANE_SPLIT_LEFT_COLUMN_RANGE,
  PANE_SPLIT_SCHEMA_VERSION,
  PANE_SPLIT_STAGE_ROW_DEFAULT,
  PANE_SPLIT_STAGE_ROW_RANGE,
  clampPaneSplitPct,
  loadPaneSplitPreferences,
  migratePaneSplitPreferences,
  savePaneSplitPreferences,
} from '../src/ui/hooks/pane-split';
import {
  LAYOUT_OSC_DOCK_HEIGHT_DEFAULT,
  LAYOUT_OSC_DOCK_HEIGHT_RANGE,
  LAYOUT_PANEL_WIDTH_DEFAULT,
  LAYOUT_PANEL_WIDTH_RANGE,
  clampOscDockHeight,
  clampPanelWidth,
  computeResizedOscDockHeight,
  computeResizedPanelWidth,
} from '../src/ui/hooks/resize-drag';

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

describe('resize-drag 面板宽度与高度钳制边界', () => {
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

    expect(computeResizedPanelWidth(300, 310, 370, 'left-panel')).toBe(360);
    expect(computeResizedPanelWidth(300, 310, 600, 'left-panel')).toBe(420);
    expect(computeResizedPanelWidth(300, 310, 100, 'left-panel')).toBe(260);

    expect(computeResizedPanelWidth(300, 1130, 1070, 'right-panel')).toBe(360);
    expect(computeResizedPanelWidth(300, 1130, 800, 'right-panel')).toBe(420);
    expect(computeResizedPanelWidth(300, 1130, 1300, 'right-panel')).toBe(260);
  });

  it('clampOscDockHeight 与 computeResizedOscDockHeight 严格守住 [160, 420] 边界与方向', () => {
    expect(LAYOUT_OSC_DOCK_HEIGHT_DEFAULT).toBe(220);
    expect(LAYOUT_OSC_DOCK_HEIGHT_RANGE).toEqual([160, 420]);

    expect(clampOscDockHeight(80)).toBe(160);
    expect(clampOscDockHeight(160)).toBe(160);
    expect(clampOscDockHeight(284.4)).toBe(284);
    expect(clampOscDockHeight(420)).toBe(420);
    expect(clampOscDockHeight(700)).toBe(420);
    expect(clampOscDockHeight(Number.NaN)).toBe(220);
    expect(clampOscDockHeight(Number.NEGATIVE_INFINITY)).toBe(220);

    expect(computeResizedOscDockHeight(220, 650, 570)).toBe(300);
    expect(computeResizedOscDockHeight(220, 650, 200)).toBe(420);
    expect(computeResizedOscDockHeight(220, 650, 820)).toBe(160);
  });
});

describe('三分区（3D 台架 / 调校与激励 / 示波器）拖拽比例与收纳状态持久化', () => {
  it('clampPaneSplitPct 守住范围、保留一位小数并回退非有限值', () => {
    expect(PANE_SPLIT_LEFT_COLUMN_DEFAULT).toBe(54);
    expect(PANE_SPLIT_LEFT_COLUMN_RANGE).toEqual([44, 66]);
    expect(PANE_SPLIT_STAGE_ROW_DEFAULT).toBe(52);
    expect(PANE_SPLIT_STAGE_ROW_RANGE).toEqual([32, 72]);

    const clampCol = (v: number) => clampPaneSplitPct(v, PANE_SPLIT_LEFT_COLUMN_RANGE, 54);
    expect(clampCol(10)).toBe(44);
    expect(clampCol(44)).toBe(44);
    expect(clampCol(47.26)).toBe(47.3);
    expect(clampCol(66)).toBe(66);
    expect(clampCol(96)).toBe(66);
    expect(clampCol(Number.NaN)).toBe(54);
    expect(clampCol(Number.POSITIVE_INFINITY)).toBe(54);

    const clampRow = (v: number) => clampPaneSplitPct(v, PANE_SPLIT_STAGE_ROW_RANGE, 52);
    expect(clampRow(0)).toBe(32);
    expect(clampRow(41.44)).toBe(41.4);
    expect(clampRow(99)).toBe(72);
    expect(clampRow(Number.NEGATIVE_INFINITY)).toBe(52);
  });

  it('save / load 使用独立键位并与 v0.11.0 物理状态存储严格隔离', () => {
    const storage = new MemoryStorage();
    persistPhysicsInput(createDefaultPhysicsInputV1(), storage);

    const empty = loadPaneSplitPreferences(storage);
    expect(empty.source).toBe('default');
    expect(empty.fallbackReason).toBeNull();
    expect(empty.preferences).toEqual({
      leftColumnPct: 54,
      stageRowPct: 52,
      stateSpaceCollapsed: false,
    });

    expect(
      savePaneSplitPreferences({ leftColumnPct: 99, stageRowPct: 5, stateSpaceCollapsed: true }, storage),
    ).toBe(true);
    expect(JSON.parse(storage.getItem(FS01_PANE_SPLIT_STORAGE_KEY)!)).toEqual({
      schemaVersion: PANE_SPLIT_SCHEMA_VERSION,
      leftColumnPct: 66,
      stageRowPct: 32,
      stateSpaceCollapsed: true,
    });
    const loaded = loadPaneSplitPreferences(storage);
    expect(loaded.source).toBe('v1');
    expect(loaded.preferences).toEqual({ leftColumnPct: 66, stageRowPct: 32, stateSpaceCollapsed: true });

    storage.setItem(
      FS01_PANE_SPLIT_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, leftColumnPct: '48', stageRowPct: 61.25, stateSpaceCollapsed: 'yes' }),
    );
    expect(loadPaneSplitPreferences(storage).preferences).toEqual({
      leftColumnPct: 54,
      stageRowPct: 61.3,
      stateSpaceCollapsed: false,
    });

    expect(storage.getItem(STORAGE_KEYS.physicsInput)).not.toBeNull();
    const persistedState = loadPersistedWorkstationState(storage);
    expect(persistedState.warnings).toEqual([]);
    expect(persistedState.sources.physicsInput).toBe('storage');
  });

  it('损坏 JSON、原型污染键、未知版本与存储异常均安全回退默认且不覆盖损坏键', () => {
    const corruptStorage = new MemoryStorage();
    corruptStorage.setItem(FS01_PANE_SPLIT_STORAGE_KEY, '{broken-json');
    const corrupt = loadPaneSplitPreferences(corruptStorage);
    expect(corrupt.source).toBe('default');
    expect(corrupt.fallbackReason).toBeTruthy();
    expect(corruptStorage.getItem(FS01_PANE_SPLIT_STORAGE_KEY)).toBe('{broken-json');

    const pollutedStorage = new MemoryStorage();
    pollutedStorage.setItem(
      FS01_PANE_SPLIT_STORAGE_KEY,
      '{"schemaVersion":1,"leftColumnPct":60,"__proto__":{"polluted":true}}',
    );
    const polluted = loadPaneSplitPreferences(pollutedStorage);
    expect(polluted.source).toBe('default');
    expect(polluted.fallbackReason).toContain('prototype-polluting');

    expect(migratePaneSplitPreferences([48, 60]).valid).toBe(false);
    expect(migratePaneSplitPreferences({ schemaVersion: 99 }).reason).toContain('Unsupported pane split schemaVersion: 99');
    expect(migratePaneSplitPreferences({ schemaVersion: 1, leftColumnPct: 48.04 }).preferences).toEqual({
      leftColumnPct: 48,
      stageRowPct: 52,
      stateSpaceCollapsed: false,
    });

    const nullStorage = loadPaneSplitPreferences(null);
    expect(nullStorage.source).toBe('default');
    expect(nullStorage.fallbackReason).toBe('Storage unavailable');
    expect(savePaneSplitPreferences({ leftColumnPct: 50, stageRowPct: 50, stateSpaceCollapsed: false }, null)).toBe(false);

    const throwing = loadPaneSplitPreferences(new ThrowingStorage());
    expect(throwing.source).toBe('default');
    expect(throwing.fallbackReason).toContain('storage read blocked');
    expect(
      savePaneSplitPreferences(
        { leftColumnPct: 50, stageRowPct: 50, stateSpaceCollapsed: true },
        new ThrowingStorage(),
      ),
    ).toBe(false);
  });
});
