import { Show, onCleanup, onMount } from 'solid-js';
import type { CameraPresetName } from '@fs01/renderer';
import { OSCILLOSCOPE_PALETTE, type OscilloscopePalette } from '@fs01/oscilloscope';
import { getWorkbenchStore, type WorkbenchStore } from './app/composition/workbench';
import { ViewportOverlay } from './ui/components/ViewportOverlay';
import { TopBar } from './ui/components/TopBar';
import { LeftPanel } from './ui/components/LeftPanel';
import { RightPanel } from './ui/components/RightPanel';
import { HealthBar } from './ui/components/HealthBar';
import { SelfTestModal } from './ui/components/SelfTestModal';
import { OscilloscopeDock } from './ui/components/OscilloscopeDock';
import { SweepModal } from './ui/components/SweepModal';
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
  'side',
  'front',
  'rear',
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
  store?: WorkbenchStore;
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
  const store = props.store ?? getWorkbenchStore();

  onMount(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;

      if (event.key === 'Escape') {
        if (store.selfTestOpen()) {
          store.closeSelfTestModal();
          event.preventDefault();
          return;
        }
        if (store.carpetPlotOpen()) {
          store.setCarpetPlotOpen(false);
          event.preventDefault();
          return;
        }
        if (store.replaySession() !== null) {
          void store.closeReplay();
          event.preventDefault();
          return;
        }
        if (store.isMobileLayout() && store.mobileDrawerOpen()) {
          store.setMobileDrawerOpen(false);
          event.preventDefault();
          return;
        }
        if (store.oscilloscopeOpen()) {
          store.setOscilloscopeOpen(false);
          event.preventDefault();
          return;
        }
        return;
      }

      if (store.selfTestOpen()) return;
      if (isEditableTarget(event.target)) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      const lower = event.key.toLowerCase();
      if (lower === 'c') {
        store.toggleCarpetPlot();
        event.preventDefault();
        return;
      }
      if (store.carpetPlotOpen()) return;
      if (event.key === ' ' || event.code === 'Space') {
        if (
          event.target instanceof HTMLElement
          && event.target.closest('button, summary, a[href], [role="button"], [role="tab"]')
        ) {
          return;
        }
        void store.togglePlayPause();
        event.preventDefault();
      } else if (event.key === '[' || event.key === ',' || (event.key === 'ArrowLeft' && store.isFrozen())) {
        void store.stepFrame('backward');
        event.preventDefault();
      } else if (event.key === ']' || event.key === '.' || (event.key === 'ArrowRight' && store.isFrozen())) {
        void store.stepFrame('forward');
        event.preventDefault();
      } else if (lower === 'x') {
        store.toggleXray();
        event.preventDefault();
      } else if (lower === 'o') {
        store.toggleOscilloscope();
        event.preventDefault();
      } else if (lower === 'r') {
        if (event.shiftKey) {
          void store.resetSimulation();
        } else {
          store.selectCameraPreset('threeQuarter');
          store.showToast('相机视角已重置');
        }
        event.preventDefault();
      } else if (event.key >= '1' && event.key <= '5') {
        const preset = NUMBER_CAMERA_PRESETS[Number(event.key) - 1];
        if (preset) {
          store.selectCameraPreset(preset);
          event.preventDefault();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  return (
    <div
      class={store.oscilloscopeOpen() ? 'workbench-root has-osc-dock' : 'workbench-root'}
      data-layout={store.isMobileLayout() ? 'mobile' : store.isExclusivePanelLayout() ? 'exclusive' : 'desktop'}
      style={{
        '--left-panel-w': `${store.leftPanelWidth()}px`,
        '--right-panel-w': `${store.rightPanelWidth()}px`,
        '--osc-dock-h': `${store.oscDockHeight()}px`,
      }}
    >
      <ViewportOverlay store={store} />
      <TopBar store={store} />
      <LeftPanel store={store} />
      <RightPanel store={store} />
      <OscilloscopeDock store={store} palette={palette} />
      <HealthBar store={store} />
      <SelfTestModal store={store} />
      <SweepModal store={store} />

      <Show when={store.isMobileLayout() && store.mobileDrawerOpen()}>
        <div
          id="mobileScrim"
          class="mobile-scrim"
          aria-hidden="true"
          onClick={() => store.setMobileDrawerOpen(false)}
        />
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
  );
}
