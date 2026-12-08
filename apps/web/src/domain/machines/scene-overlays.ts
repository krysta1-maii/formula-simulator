import { createSignal, type Accessor } from 'solid-js';
import {
  SCENE_OVERLAY_FIELDS,
  createDefaultSceneOverlays,
  validateSceneOverlays,
  type SceneOverlaysV1,
} from '@fs01/protocol';

export const SCENE_OVERLAYS_STORAGE_KEY = 'fs01.v011.scene-overlays' as const;

export interface OverlayStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type SceneOverlaysListener = (overlays: SceneOverlaysV1) => void;

export interface SceneOverlaysStoreOptions {
  readonly initialOverlays?: Partial<SceneOverlaysV1>;
  readonly storage?: OverlayStorageLike | null;
  readonly storageKey?: string;
}

export interface SceneOverlaysStore {
  readonly overlays: Accessor<SceneOverlaysV1>;
  getSnapshot(): SceneOverlaysV1;
  setOverlay<K extends keyof SceneOverlaysV1>(key: K, value: boolean): SceneOverlaysV1;
  toggleOverlay<K extends keyof SceneOverlaysV1>(key: K): SceneOverlaysV1;
  patchOverlays(patch: Partial<SceneOverlaysV1>): SceneOverlaysV1;
  resetOverlays(): SceneOverlaysV1;
  subscribe(listener: SceneOverlaysListener): () => void;
  dispose(): void;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function resolveDefaultStorage(storage?: OverlayStorageLike | null): OverlayStorageLike | null {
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

function hasForbiddenKeys(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeys(rec[key])) return true;
  }
  return false;
}

function loadInitialOverlays(
  storage: OverlayStorageLike | null,
  storageKey: string,
  initialOverride?: Partial<SceneOverlaysV1>,
): SceneOverlaysV1 {
  let base = createDefaultSceneOverlays();
  if (storage) {
    try {
      const raw = storage.getItem(storageKey);
      if (raw !== null) {
        const parsed: unknown = JSON.parse(raw);
        if (!hasForbiddenKeys(parsed) && typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const envelope = parsed as Record<string, unknown>;
          const candidate = envelope.schemaVersion === 4 && envelope.overlays !== undefined
            ? envelope.overlays
            : parsed;
          const validated = validateSceneOverlays(candidate, 'sceneOverlays');
          base = { ...validated };
        }
      }
    } catch {
      base = createDefaultSceneOverlays();
    }
  }
  if (initialOverride) {
    const merged: SceneOverlaysV1 = { ...base };
    for (const field of SCENE_OVERLAY_FIELDS) {
      const nextVal = initialOverride[field];
      if (typeof nextVal === 'boolean') {
        merged[field] = nextVal;
      }
    }
    return merged;
  }
  return base;
}

function persistOverlaysSafe(
  storage: OverlayStorageLike | null,
  storageKey: string,
  overlays: SceneOverlaysV1,
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(
      storageKey,
      JSON.stringify({
        schemaVersion: 4,
        overlays,
      }),
    );
    return true;
  } catch {
    return false;
  }
}

export function createSceneOverlaysStore(
  options: SceneOverlaysStoreOptions = {},
): SceneOverlaysStore {
  const storage = resolveDefaultStorage(options.storage);
  const storageKey = options.storageKey ?? SCENE_OVERLAYS_STORAGE_KEY;
  const [overlays, setOverlaysSignal] = createSignal<SceneOverlaysV1>(
    loadInitialOverlays(storage, storageKey, options.initialOverlays),
  );
  const listeners = new Set<SceneOverlaysListener>();

  const commit = (next: SceneOverlaysV1): SceneOverlaysV1 => {
    const cur = overlays();
    let changed = false;
    for (const field of SCENE_OVERLAY_FIELDS) {
      if (cur[field] !== next[field]) {
        changed = true;
        break;
      }
    }
    if (!changed) return cur;
    const frozenClone: SceneOverlaysV1 = { ...next };
    setOverlaysSignal(frozenClone);
    persistOverlaysSafe(storage, storageKey, frozenClone);
    for (const listener of listeners) {
      listener(frozenClone);
    }
    return frozenClone;
  };

  return {
    overlays,
    getSnapshot(): SceneOverlaysV1 {
      return { ...overlays() };
    },
    setOverlay<K extends keyof SceneOverlaysV1>(key: K, value: boolean): SceneOverlaysV1 {
      const cur = overlays();
      if (typeof value !== 'boolean') return cur;
      return commit({ ...cur, [key]: value });
    },
    toggleOverlay<K extends keyof SceneOverlaysV1>(key: K): SceneOverlaysV1 {
      const cur = overlays();
      return commit({ ...cur, [key]: !cur[key] });
    },
    patchOverlays(patch: Partial<SceneOverlaysV1>): SceneOverlaysV1 {
      const cur = overlays();
      const next: SceneOverlaysV1 = { ...cur };
      for (const field of SCENE_OVERLAY_FIELDS) {
        const candidate = patch[field];
        if (typeof candidate === 'boolean') {
          next[field] = candidate;
        }
      }
      return commit(next);
    },
    resetOverlays(): SceneOverlaysV1 {
      return commit(createDefaultSceneOverlays());
    },
    subscribe(listener: SceneOverlaysListener): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose(): void {
      listeners.clear();
    },
  };
}
