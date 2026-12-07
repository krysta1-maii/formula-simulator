import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js';
import {
  PANE_SPLIT_LEFT_COLUMN_DEFAULT,
  PANE_SPLIT_LEFT_COLUMN_RANGE,
  PANE_SPLIT_STAGE_ROW_DEFAULT,
  PANE_SPLIT_STAGE_ROW_RANGE,
  clampPaneSplitPct,
  loadPaneSplitPreferences,
  savePaneSplitPreferences,
  type PaneSplitPreferences,
} from '../../domain/persistence/storage';

const PERSIST_DEBOUNCE_MS = 280;

export interface PaneSplitController {
  readonly leftColumnPct: Accessor<number>;
  readonly stageRowPct: Accessor<number>;
  readonly stateSpaceCollapsed: Accessor<boolean>;
  readonly setLeftColumnPct: (value: number) => void;
  readonly setStageRowPct: (value: number) => void;
  readonly setStateSpaceCollapsed: (collapsed: boolean) => void;
  readonly resetSplits: () => void;
}

export function createPaneSplitController(): PaneSplitController {
  const loaded = loadPaneSplitPreferences();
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
    savePaneSplitPreferences(snapshot);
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
