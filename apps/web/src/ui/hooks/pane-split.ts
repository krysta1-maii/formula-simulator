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

/** 拖拽停止后延迟多久写入本地存储（合并连续拖动产生的大量中间值）。 */
const PERSIST_DEBOUNCE_MS = 280;

export interface PaneSplitController {
  /** 左侧列（3D 台架 + 调校/激励工作台）占主工作区宽度的百分比。 */
  readonly leftColumnPct: Accessor<number>;
  /** 3D 台架区占左侧列高度的百分比。 */
  readonly stageRowPct: Accessor<number>;
  /** 示波器底部状态空间面板是否收纳为标题条。 */
  readonly stateSpaceCollapsed: Accessor<boolean>;
  readonly setLeftColumnPct: (value: number) => void;
  readonly setStageRowPct: (value: number) => void;
  readonly setStateSpaceCollapsed: (collapsed: boolean) => void;
  /** 将两条分割线恢复默认比例（不影响状态空间面板的收纳状态）。 */
  readonly resetSplits: () => void;
}

/**
 * 三分区（3D 台架 / 调校与激励工作台 / 示波器）布局控制器：
 * - 启动时从独立的 `fs01.ui.pane-split.v1` 键读取已保存比例；
 * - 任意比例或收纳状态变化后做防抖持久化，存储不可用时静默降级为仅内存。
 */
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
    // 首次执行只订阅依赖，不把默认值写回存储。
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