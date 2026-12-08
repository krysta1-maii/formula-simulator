import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js';
import type { StorageLike } from '../../domain/persistence/storage';

export const FS01_PANE_SPLIT_STORAGE_KEY = 'fs01.v011.pane-split' as const;
export const PANE_SPLIT_SCHEMA_VERSION = 1 as const;
export const PANE_SPLIT_LEFT_COLUMN_DEFAULT = 54 as const;
export const PANE_SPLIT_LEFT_COLUMN_RANGE: readonly [number, number] = Object.freeze([44, 66] as const);
export const PANE_SPLIT_STAGE_ROW_DEFAULT = 52 as const;
export const PANE_SPLIT_STAGE_ROW_RANGE: readonly [number, number] = Object.freeze([32, 72] as const);

const PERSIST_DEBOUNCE_MS = 280;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface PaneSplitPreferences {
  readonly leftColumnPct: number;
  readonly stageRowPct: number;
  readonly stateSpaceCollapsed: boolean;
}

export interface PaneSplitMigrationResult {
  readonly valid: boolean;
  readonly reason: string | null;
  readonly preferences: PaneSplitPreferences;
}

export interface PaneSplitLoadResult {
  readonly source: 'v1' | 'default';
  readonly fallbackReason: string | null;
  readonly preferences: PaneSplitPreferences;
}

export interface PaneSplitController {
  readonly leftColumnPct: Accessor<number>;
  readonly stageRowPct: Accessor<number>;
  readonly stateSpaceCollapsed: Accessor<boolean>;
  readonly setLeftColumnPct: (value: number) => void;
  readonly setStageRowPct: (value: number) => void;
  readonly setStateSpaceCollapsed: (collapsed: boolean) => void;
  readonly resetSplits: () => void;
}

export function createDefaultPaneSplitPreferences(): PaneSplitPreferences {
  return {
    leftColumnPct: PANE_SPLIT_LEFT_COLUMN_DEFAULT,
    stageRowPct: PANE_SPLIT_STAGE_ROW_DEFAULT,
    stateSpaceCollapsed: false,
  };
}

export function clampPaneSplitPct(
  value: number,
  range: readonly [number, number],
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.round(value * 10) / 10;
  if (rounded < range[0]) return range[0];
  if (rounded > range[1]) return range[1];
  return rounded === 0 ? 0 : rounded;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasForbiddenKeys(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasForbiddenKeys);
  if (!isPlainRecord(value)) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys(value[key])) return true;
  }
  return false;
}

function resolveDefaultStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function migratePaneSplitPreferences(raw: unknown): PaneSplitMigrationResult {
  const defaults = createDefaultPaneSplitPreferences();
  if (!isPlainRecord(raw)) {
    return {
      valid: false,
      reason: 'Pane split payload must be an object',
      preferences: defaults,
    };
  }
  if (hasForbiddenKeys(raw)) {
    return {
      valid: false,
      reason: 'Rejected prototype-polluting key in pane split preferences',
      preferences: defaults,
    };
  }
  const version = raw.schemaVersion;
  if (version !== undefined && version !== PANE_SPLIT_SCHEMA_VERSION) {
    return {
      valid: false,
      reason: `Unsupported pane split schemaVersion: ${String(version)}`,
      preferences: defaults,
    };
  }
  const leftColumnPct =
    typeof raw.leftColumnPct === 'number'
      ? clampPaneSplitPct(raw.leftColumnPct, PANE_SPLIT_LEFT_COLUMN_RANGE, PANE_SPLIT_LEFT_COLUMN_DEFAULT)
      : PANE_SPLIT_LEFT_COLUMN_DEFAULT;
  const stageRowPct =
    typeof raw.stageRowPct === 'number'
      ? clampPaneSplitPct(raw.stageRowPct, PANE_SPLIT_STAGE_ROW_RANGE, PANE_SPLIT_STAGE_ROW_DEFAULT)
      : PANE_SPLIT_STAGE_ROW_DEFAULT;
  const stateSpaceCollapsed = typeof raw.stateSpaceCollapsed === 'boolean' ? raw.stateSpaceCollapsed : false;

  return {
    valid: true,
    reason: null,
    preferences: {
      leftColumnPct,
      stageRowPct,
      stateSpaceCollapsed,
    },
  };
}

export function loadPaneSplitPreferences(storage?: StorageLike | null): PaneSplitLoadResult {
  const defaults = createDefaultPaneSplitPreferences();
  const store = resolveDefaultStorage(storage);
  if (!store) {
    return {
      source: 'default',
      fallbackReason: 'Storage unavailable',
      preferences: defaults,
    };
  }
  let raw: string | null = null;
  try {
    raw = store.getItem(FS01_PANE_SPLIT_STORAGE_KEY);
  } catch (error) {
    return {
      source: 'default',
      fallbackReason: error instanceof Error ? error.message : 'Storage read failed',
      preferences: defaults,
    };
  }
  if (raw === null) {
    return {
      source: 'default',
      fallbackReason: null,
      preferences: defaults,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      source: 'default',
      fallbackReason: error instanceof Error ? error.message : 'Invalid JSON',
      preferences: defaults,
    };
  }
  const migrated = migratePaneSplitPreferences(parsed);
  if (!migrated.valid) {
    return {
      source: 'default',
      fallbackReason: migrated.reason,
      preferences: defaults,
    };
  }
  return {
    source: 'v1',
    fallbackReason: null,
    preferences: migrated.preferences,
  };
}

export function savePaneSplitPreferences(
  preferences: Readonly<PaneSplitPreferences>,
  storage?: StorageLike | null,
): boolean {
  const store = resolveDefaultStorage(storage);
  if (!store) return false;
  const normalized: PaneSplitPreferences = {
    leftColumnPct: clampPaneSplitPct(
      preferences.leftColumnPct,
      PANE_SPLIT_LEFT_COLUMN_RANGE,
      PANE_SPLIT_LEFT_COLUMN_DEFAULT,
    ),
    stageRowPct: clampPaneSplitPct(
      preferences.stageRowPct,
      PANE_SPLIT_STAGE_ROW_RANGE,
      PANE_SPLIT_STAGE_ROW_DEFAULT,
    ),
    stateSpaceCollapsed: Boolean(preferences.stateSpaceCollapsed),
  };
  try {
    store.setItem(
      FS01_PANE_SPLIT_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: PANE_SPLIT_SCHEMA_VERSION,
        ...normalized,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function createPaneSplitController(storage?: StorageLike | null): PaneSplitController {
  const loaded = loadPaneSplitPreferences(storage);
  const [leftColumnPct, setLeftColumnPctRaw] = createSignal(loaded.preferences.leftColumnPct);
  const [stageRowPct, setStageRowPctRaw] = createSignal(loaded.preferences.stageRowPct);
  const [stateSpaceCollapsed, setStateSpaceCollapsedRaw] = createSignal(
    loaded.preferences.stateSpaceCollapsed,
  );

  const setLeftColumnPct = (value: number) => {
    setLeftColumnPctRaw(
      clampPaneSplitPct(value, PANE_SPLIT_LEFT_COLUMN_RANGE, PANE_SPLIT_LEFT_COLUMN_DEFAULT),
    );
  };
  const setStageRowPct = (value: number) => {
    setStageRowPctRaw(
      clampPaneSplitPct(value, PANE_SPLIT_STAGE_ROW_RANGE, PANE_SPLIT_STAGE_ROW_DEFAULT),
    );
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  let pending: PaneSplitPreferences | null = null;
  let hydrated = false;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending === null) return;
    const snapshot = pending;
    pending = null;
    savePaneSplitPreferences(snapshot, storage);
  };

  createEffect(() => {
    const snapshot: PaneSplitPreferences = {
      leftColumnPct: leftColumnPct(),
      stageRowPct: stageRowPct(),
      stateSpaceCollapsed: stateSpaceCollapsed(),
    };
    if (!hydrated) {
      hydrated = true;
      return;
    }
    pending = snapshot;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(flush, PERSIST_DEBOUNCE_MS);
  });

  onCleanup(flush);

  return {
    leftColumnPct,
    stageRowPct,
    stateSpaceCollapsed,
    setLeftColumnPct,
    setStageRowPct,
    setStateSpaceCollapsed: setStateSpaceCollapsedRaw,
    resetSplits: () => {
      setLeftColumnPct(PANE_SPLIT_LEFT_COLUMN_DEFAULT);
      setStageRowPct(PANE_SPLIT_STAGE_ROW_DEFAULT);
    },
  };
}
