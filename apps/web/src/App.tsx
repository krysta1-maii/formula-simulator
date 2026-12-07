import { Show, onCleanup, onMount } from 'solid-js';
import type { CameraPresetName } from '@fs01/renderer';
import type { OscilloscopePalette } from '@fs01/oscilloscope';
import {
  WorkstationContext,
  type WorkstationStore,
} from './domain/workstation';
import { getWorkstationStore } from './app/composition/workstation';
import {
  PANE_SPLIT_LEFT_COLUMN_DEFAULT,
  PANE_SPLIT_LEFT_COLUMN_RANGE,
  PANE_SPLIT_STAGE_ROW_DEFAULT,
  PANE_SPLIT_STAGE_ROW_RANGE,
} from './domain/persistence/storage';
import { TopInstrumentBar } from './ui/components/TopInstrumentBar';
import { RigStagePane } from './ui/components/RigStagePane';
import { BottomLeftBench } from './ui/components/BottomLeftBench';
import { RightOscilloscopeColumn } from './ui/components/RightOscilloscopeColumn';
import { PaneSplitter } from './ui/components/PaneSplitter';
import { CarpetSweepWorkspace } from './ui/components/CarpetSweepWorkspace';
import { GraphicsSettingsModal } from './ui/components/GraphicsSettingsModal';
import { SelfTestModal } from './ui/components/SelfTestModal';
import { createPaneSplitController } from './ui/hooks/pane-split';

const NUMBER_CAMERA_PRESETS: readonly CameraPresetName[] = [
  'threeQuarter',
  'front',
  'side',
  'top',
  'inspectSteering',
  'inspectArbRear',
];

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]'));
}

export interface AppProps {
  store?: WorkstationStore;
  palette?: OscilloscopePalette;
}

export default function App(props: AppProps = {}) {
  const store = props.store ?? getWorkstationStore();
  const split = createPaneSplitController();

  let mainWorkspaceEl: HTMLElement | undefined;
  let leftColumnEl: HTMLElement | undefined;

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      if (event.key === 'Escape') {
        if (store.graphicsSettings.panelOpen()) {
          store.graphicsSettings.setPanelOpen(false);
          event.preventDefault();
          return;
        }
        if (store.selfTestOpen()) {
          store.setSelfTestOpen(false);
          event.preventDefault();
          return;
        }
        if (store.rigViewport.vehicleSummaryOpen()) {
          store.rigViewport.setVehicleSummaryOpen(false);
          event.preventDefault();
          return;
        }
        if (store.rigViewport.layersPopoverOpen()) {
          store.rigViewport.setLayersPopoverOpen(false);
          event.preventDefault();
          return;
        }
        if (store.workspaceMode() === 'sweep') {
          store.setWorkspaceMode('rig');
          event.preventDefault();
          return;
        }
        return;
      }

      if (store.selfTestOpen() || store.graphicsSettings.panelOpen()) return;
      if (isEditableTarget(event.target)) return;
      if (event.ctrlKey || event.metaKey) return;

      // Alt+ArrowLeft / Alt+ArrowRight -> ±10ms step (handle before ignoring altKey).
      if (event.altKey) {
        if (store.workspaceMode() === 'rig' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          if (event.target instanceof HTMLElement && event.target.closest('[role="separator"], [role="slider"]')) {
            return;
          }
          store.transport.step(event.key === 'ArrowLeft' ? -1 : 1);
          event.preventDefault();
        }
        return;
      }

      const lower = event.key.toLowerCase();
      if (lower === 'c') {
        store.setWorkspaceMode(store.workspaceMode() === 'sweep' ? 'rig' : 'sweep');
        event.preventDefault();
        return;
      }
      if (lower === 'g') {
        store.graphicsSettings.togglePanel();
        event.preventDefault();
        return;
      }
      if (store.workspaceMode() !== 'rig') return;

      if (event.key === ' ' || event.code === 'Space') {
        if (
          event.target instanceof HTMLElement
          && event.target.closest('button, summary, a[href], [role="button"], [role="tab"]')
        ) {
          return;
        }
        store.transport.togglePlay();
        event.preventDefault();
      } else if (
        event.key === '['
        || event.key === ','
        || (event.key === 'ArrowLeft' && (event.shiftKey || store.transport.playState() === 'paused'))
      ) {
        if (
          event.key === 'ArrowLeft'
          && event.target instanceof HTMLElement
          && event.target.closest('[role="separator"], [role="slider"]')
        ) {
          return;
        }
        store.transport.step(-1);
        event.preventDefault();
      } else if (
        event.key === ']'
        || event.key === '.'
        || (event.key === 'ArrowRight' && (event.shiftKey || store.transport.playState() === 'paused'))
      ) {
        if (
          event.key === 'ArrowRight'
          && event.target instanceof HTMLElement
          && event.target.closest('[role="separator"], [role="slider"]')
        ) {
          return;
        }
        store.transport.step(1);
        event.preventDefault();
      } else if (lower === 'l') {
        const nextLoop = !store.transport.loop();
        store.transport.setLoop(nextLoop);
        store.showToast(nextLoop ? '已开启循环播放' : '已切换为单次播放');
        event.preventDefault();
      } else if (lower === 'x') {
        const nextOpaque = !store.viewportObserver.opaqueBody();
        store.viewportObserver.setOpaqueBody(nextOpaque);
        store.showToast(nextOpaque ? '已恢复不透明车身轮廓' : '已开启 X 光车身透视');
        event.preventDefault();
      } else if (lower === 'r') {
        if (event.shiftKey) {
          store.transport.resetToStart();
        } else {
          store.viewportObserver.setCameraPreset('threeQuarter');
          store.showToast('相机视角已重置');
        }
        event.preventDefault();
      } else if (event.key >= '1' && event.key <= '6') {
        const preset = NUMBER_CAMERA_PRESETS[Number(event.key) - 1];
        if (preset) {
          store.viewportObserver.setCameraPreset(preset);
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

        <Show
          when={store.workspaceMode() === 'rig'}
          fallback={<CarpetSweepWorkspace />}
        >
          <main id="mainWorkspace" class="main-workspace" ref={mainWorkspaceEl}>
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
          </main>
        </Show>

        <GraphicsSettingsModal />
        <SelfTestModal />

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
