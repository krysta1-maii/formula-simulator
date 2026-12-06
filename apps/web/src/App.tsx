import { Show, onCleanup, onMount } from 'solid-js';
import type { CameraPresetName } from '@fs01/renderer';
import { OSCILLOSCOPE_PALETTE, type OscilloscopePalette } from '@fs01/oscilloscope';
import {
  WorkstationContext,
  type WorkstationStore,
} from './domain/workstation';
import { getWorkstationStore } from './app/composition/workstation';
import { TopInstrumentBar } from './ui/components/TopInstrumentBar';
import { RigStagePane } from './ui/components/RigStagePane';
import { BottomLeftBench } from './ui/components/BottomLeftBench';
import { RightOscilloscopeColumn } from './ui/components/RightOscilloscopeColumn';
import { CarpetSweepWorkspace } from './ui/components/CarpetSweepWorkspace';
import { GraphicsSettingsModal } from './ui/components/GraphicsSettingsModal';
import { SelfTestModal } from './ui/components/SelfTestModal';
import {
  DetachedOscilloscopeApp,
  type DetachedOscilloscopeHost,
} from './ui/components/DetachedOscilloscopeApp';
import {
  createDetachedOscilloscopeController,
  isDetachedOscilloscopeWindow,
} from './platform/desktop';

const NUMBER_CAMERA_PRESETS: readonly CameraPresetName[] = [
  'threeQuarter',
  'inspectSteering',
  'inspectArbRear',
  'side',
  'top',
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
  createDetachedController?: () => DetachedOscilloscopeHost;
}

export default function App(props: AppProps = {}) {
  const palette = props.palette ?? OSCILLOSCOPE_PALETTE;
  if (!props.store && isDetachedOscilloscopeWindow()) {
    return (
      <DetachedOscilloscopeApp
        palette={palette}
        createController={props.createDetachedController ?? createDetachedOscilloscopeController}
      />
    );
  }
  const store = props.store ?? getWorkstationStore();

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
      if (event.ctrlKey || event.metaKey || event.altKey) return;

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
        void store.toggleRunning();
        event.preventDefault();
      } else if (event.key === '[' || event.key === ',' || (event.key === 'ArrowLeft' && !store.running())) {
        void store.stepFrame('backward');
        event.preventDefault();
      } else if (event.key === ']' || event.key === '.' || (event.key === 'ArrowRight' && !store.running())) {
        void store.stepFrame('forward');
        event.preventDefault();
      } else if (lower === 'x') {
        const layers = store.rigViewport.forceLayers();
        const next = !(layers.elasticLayer && layers.linkageLayer);
        store.rigViewport.setForceLayers({ elasticLayer: next, linkageLayer: next });
        event.preventDefault();
      } else if (lower === 'r') {
        if (event.shiftKey) {
          void store.resetDynamics();
        } else {
          store.rigViewport.setCameraPreset('threeQuarter');
          store.showToast('相机视角已重置');
        }
        event.preventDefault();
      } else if (event.key >= '1' && event.key <= '5') {
        const preset = NUMBER_CAMERA_PRESETS[Number(event.key) - 1];
        if (preset) {
          store.rigViewport.setCameraPreset(preset);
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
      >
        <TopInstrumentBar />

        <Show
          when={store.workspaceMode() === 'rig'}
          fallback={<CarpetSweepWorkspace />}
        >
          <main id="mainWorkspace" class="main-workspace">
            <section class="left-column">
              <RigStagePane />
              <BottomLeftBench />
            </section>
            <RightOscilloscopeColumn />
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
