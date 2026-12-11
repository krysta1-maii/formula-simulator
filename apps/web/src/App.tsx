import { Show, Suspense, createEffect, lazy, onCleanup, onMount } from 'solid-js';
import { STANDARD_CAMERA_ANCHOR_IDS } from '@fs01/protocol';
import {
  WorkstationContext,
  resolveStorePermissions,
  type WorkstationStore,
} from './domain/workstation';
import { createWorkstationStore } from './app/composition/workstation';
import { TopInstrumentBar } from './ui/components/TopInstrumentBar';
import { RigStagePane } from './ui/components/RigStagePane';
import { BottomLeftBench } from './ui/components/BottomLeftBench';
import { RightOscilloscopeColumn } from './ui/components/RightOscilloscopeColumn';
import { PaneSplitter } from './ui/components/PaneSplitter';
import { LoadingSpinner } from './ui/components/LoadingSpinner';
import {
  PANE_SPLIT_LEFT_COLUMN_DEFAULT,
  PANE_SPLIT_LEFT_COLUMN_RANGE,
  PANE_SPLIT_STAGE_ROW_DEFAULT,
  PANE_SPLIT_STAGE_ROW_RANGE,
  createPaneSplitController,
} from './ui/hooks/pane-split';

const CarpetSweepWorkspace = lazy(() =>
  import('./ui/components/CarpetSweepWorkspace').then((mod) => ({
    default: mod.CarpetSweepWorkspace,
  })),
);
const GraphicsSettingsModal = lazy(() =>
  import('./ui/components/GraphicsSettingsModal').then((mod) => ({
    default: mod.GraphicsSettingsModal,
  })),
);
const SelfTestModal = lazy(() =>
  import('./ui/components/SelfTestModal').then((mod) => ({
    default: mod.SelfTestModal,
  })),
);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));
}

export interface AppProps {
  store?: WorkstationStore;
}

let defaultAppStore: WorkstationStore | null = null;

function resolveDefaultStore(): WorkstationStore {
  if (!defaultAppStore) {
    defaultAppStore = createWorkstationStore({
      storage: typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null,
    });
  }
  return defaultAppStore;
}

export default function App(props: AppProps = {}) {
  const store = props.store ?? resolveDefaultStore();
  const split = createPaneSplitController();

  let mainWorkspaceEl: HTMLElement | undefined;
  let leftColumnEl: HTMLElement | undefined;

  const switchWorkspaceMode = (mode: 'rig' | 'sweep') => {
    if (store.transitionWorkspaceMode) {
      store.transitionWorkspaceMode(mode);
    } else {
      store.setWorkspaceMode(mode);
    }
  };

  createEffect(() => {
    if (store.workspaceMode() !== 'rig') {
      if (store.viewport.vehicleSummaryOpen()) {
        store.viewport.setVehicleSummaryOpen(false);
      }
      if (store.viewport.layersPopoverOpen()) {
        store.viewport.setLayersPopoverOpen(false);
      }
    }
  });

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      if (event.key === 'Escape') {
        if (event.repeat) return;
        if (store.viewport.graphicsPanelOpen()) {
          store.viewport.setGraphicsPanelOpen(false);
          event.preventDefault();
          return;
        }
        if (store.selfTestOpen()) {
          store.setSelfTestOpen(false);
          event.preventDefault();
          return;
        }
        if (store.workspaceMode() === 'rig' && store.viewport.vehicleSummaryOpen()) {
          store.viewport.setVehicleSummaryOpen(false);
          event.preventDefault();
          return;
        }
        if (store.workspaceMode() === 'rig' && store.viewport.layersPopoverOpen()) {
          store.viewport.setLayersPopoverOpen(false);
          event.preventDefault();
          return;
        }
        if (store.workspaceMode() === 'sweep') {
          switchWorkspaceMode('rig');
          event.preventDefault();
          return;
        }
        return;
      }

      if (store.selfTestOpen() || store.viewport.graphicsPanelOpen()) return;
      if (isEditableTarget(event.target)) return;
      if (event.ctrlKey || event.metaKey) return;

      const permissions = resolveStorePermissions(store);

      if (event.altKey) {
        if (permissions.canUseRigShortcuts && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          if (event.target instanceof HTMLElement && event.target.closest('[role="separator"], [role="slider"]')) {
            return;
          }
          store.playback.step(event.key === 'ArrowLeft' ? -1 : 1);
          event.preventDefault();
        }
        return;
      }

      const lower = event.key.toLowerCase();
      if (lower === 'c') {
        if (event.repeat) return;
        switchWorkspaceMode(store.workspaceMode() === 'sweep' ? 'rig' : 'sweep');
        event.preventDefault();
        return;
      }
      if (lower === 'g') {
        if (event.repeat) return;
        store.viewport.toggleGraphicsPanel();
        event.preventDefault();
        return;
      }
      if (!permissions.canUseRigShortcuts) return;

      if (event.key === ' ' || event.code === 'Space') {
        if (
          event.target instanceof HTMLElement
          && event.target.closest('button, summary, a[href], [role="button"], [role="tab"]')
        ) {
          return;
        }
        event.preventDefault();
        if (event.repeat) return;
        store.playback.togglePlay();
      } else if (
        event.key === '['
        || event.key === ','
        || (event.key === 'ArrowLeft' && (event.shiftKey || store.playback.mode() === 'paused'))
      ) {
        if (
          event.key === 'ArrowLeft'
          && event.target instanceof HTMLElement
          && event.target.closest('[role="separator"], [role="slider"]')
        ) {
          return;
        }
        store.playback.step(-1);
        event.preventDefault();
      } else if (
        event.key === ']'
        || event.key === '.'
        || (event.key === 'ArrowRight' && (event.shiftKey || store.playback.mode() === 'paused'))
      ) {
        if (
          event.key === 'ArrowRight'
          && event.target instanceof HTMLElement
          && event.target.closest('[role="separator"], [role="slider"]')
        ) {
          return;
        }
        store.playback.step(1);
        event.preventDefault();
      } else if (lower === 'l') {
        if (event.repeat) return;
        const nextLoop = !store.playback.loop();
        store.playback.setLoop(nextLoop);
        store.showToast(nextLoop ? '已开启循环播放' : '已切换为单次播放');
        event.preventDefault();
      } else if (lower === 'x') {
        if (event.repeat) return;
        const next = store.overlays.toggleOverlay('opaqueBody');
        store.showToast(next.opaqueBody ? '已恢复不透明车身轮廓' : '已开启 X 光车身透视');
        event.preventDefault();
      } else if (lower === 'w') {
        if (event.repeat) return;
        const next = store.overlays.toggleOverlay('opaqueWheels');
        store.showToast(next.opaqueWheels ? '已恢复不透明车轮与刹车' : '已开启 X 光车轮与刹车透视');
        event.preventDefault();
      } else if (lower === 'r') {
        if (event.repeat) return;
        if (event.shiftKey) {
          store.playback.resetToStart();
        } else {
          store.camera.driveToAnchor('threeQuarter');
          store.showToast('相机视角已重置');
        }
        event.preventDefault();
      } else if (event.key >= '1' && event.key <= '6') {
        if (event.repeat) return;
        const anchorId = STANDARD_CAMERA_ANCHOR_IDS[Number(event.key) - 1];
        if (anchorId) {
          store.camera.driveToAnchor(anchorId);
          event.preventDefault();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  return (
    <WorkstationContext.Provider value={store}>
      <div
        id="workstationShell"
        class="app-shell"
        data-workspace={store.workspaceMode()}
        data-bench-mode={store.leftBenchMode()}
        style={{
          '--pane-left-col': `${split.leftColumnPct().toFixed(1)}fr`,
          '--pane-osc-col': `${(100 - split.leftColumnPct()).toFixed(1)}fr`,
          '--pane-stage-row': `${split.stageRowPct().toFixed(1)}fr`,
          '--pane-bench-row': `${(100 - split.stageRowPct()).toFixed(1)}fr`,
        }}
      >
        <TopInstrumentBar />

        <main
          id="mainWorkspace"
          class="main-workspace"
          ref={mainWorkspaceEl}
          hidden={store.workspaceMode() !== 'rig'}
          inert={store.workspaceMode() !== 'rig'}
          aria-hidden={store.workspaceMode() !== 'rig' ? 'true' : undefined}
          style={store.workspaceMode() === 'rig' ? undefined : { display: 'none' }}
        >
          <section class="left-column" ref={leftColumnEl}>
            <RigStagePane />
            <PaneSplitter
              id="splitterStageBench"
              direction="row"
              label="3D 台架与调校工作台高度分割线"
              hint="拖动调整 3D 台架 / 调校与激励工作台 的高度比例 · 方向键微调 · 双击恢复默认"
              value={split.stageRowPct()}
              min={PANE_SPLIT_STAGE_ROW_RANGE[0]}
              max={PANE_SPLIT_STAGE_ROW_RANGE[1]}
              defaultValue={PANE_SPLIT_STAGE_ROW_DEFAULT}
              controls="rigStagePane bottomLeftBench"
              containerRef={() => leftColumnEl}
              onChange={split.setStageRowPct}
            />
            <BottomLeftBench />
          </section>
          <PaneSplitter
            id="splitterLeftOsc"
            direction="column"
            label="3D 与调校工作台列、示波器列宽度分割线"
            hint="拖动调整 3D + 调校工作台 / 示波器 的宽度比例 · 方向键微调 · 双击恢复默认"
            value={split.leftColumnPct()}
            min={PANE_SPLIT_LEFT_COLUMN_RANGE[0]}
            max={PANE_SPLIT_LEFT_COLUMN_RANGE[1]}
            defaultValue={PANE_SPLIT_LEFT_COLUMN_DEFAULT}
            controls="rigStagePane bottomLeftBench rightOscilloscopeColumn"
            containerRef={() => mainWorkspaceEl}
            onChange={split.setLeftColumnPct}
          />
          <RightOscilloscopeColumn
            stateSpaceCollapsed={split.stateSpaceCollapsed()}
            onStateSpaceCollapsedChange={split.setStateSpaceCollapsed}
          />
          <Show when={store.workspaceMode() === 'rig' && Boolean(store.workspaceTransitioning?.())}>
            <div
              class="fs01-busy-pill fs01-workspace-transition-pill"
              data-workspace-transition-pill="true"
              role="status"
            >
              <LoadingSpinner size="xs" tone="amber" />
              <span>正在同步台架视口…</span>
            </div>
          </Show>
        </main>

        <Show when={store.workspaceMode() === 'sweep'}>
          <Suspense
            fallback={
              <div
                class="heatmap-workspace fs01-suspense-workspace"
                data-suspense-fallback="heatmap"
                role="status"
              >
                <LoadingSpinner size="md" tone="amber" />
                <span>正在装载双参热力图室…</span>
              </div>
            }
          >
            <CarpetSweepWorkspace />
          </Suspense>
        </Show>

        <Show when={store.viewport.graphicsPanelOpen()}>
          <Suspense
            fallback={
              <div class="modal-backdrop" data-suspense-fallback="graphics-modal">
                <div class="fs01-suspense-modal" role="status">
                  <LoadingSpinner size="sm" tone="amber" />
                  <span>正在装载画质设置…</span>
                </div>
              </div>
            }
          >
            <GraphicsSettingsModal />
          </Suspense>
        </Show>

        <Show when={store.selfTestOpen()}>
          <Suspense
            fallback={
              <div class="modal-backdrop" data-suspense-fallback="selftest-modal">
                <div class="fs01-suspense-modal" role="status">
                  <LoadingSpinner size="sm" tone="amber" />
                  <span>正在装载物理自检…</span>
                </div>
              </div>
            }
          >
            <SelfTestModal />
          </Suspense>
        </Show>

        <div
          id="toast"
          class={store.toastMessage() ? 'toast is-visible' : 'toast'}
          role="status"
          aria-live="polite"
        >
          {store.toastMessage() ?? ''}
        </div>
      </div>
    </WorkstationContext.Provider>
  );
}
