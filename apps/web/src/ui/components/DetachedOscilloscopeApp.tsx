import { onCleanup, onMount } from 'solid-js';
import { OscilloscopeView, type OscilloscopeViewIds } from './OscilloscopeView';
import { createDetachedOscilloscopeController } from '../../platform/desktop/detached-osc-controller';
import type { OscilloscopePalette } from '@fs01/oscilloscope';

export interface DetachedOscilloscopeAppProps {
  readonly palette: OscilloscopePalette;
}

const DETACHED_OSC_IDS: OscilloscopeViewIds = {
  root: 'detachedOscRoot',
  modeBadge: 'detachedOscModeBadge',
  zoomInBtn: 'btnDetachedOscZoomIn',
  zoomOutBtn: 'btnDetachedOscZoomOut',
  resetViewBtn: 'btnDetachedOscResetView',
  stats: 'detachedOscStats',
  returnLiveBtn: 'btnDetachedOscReturnLive',
  redockBtn: 'btnDetachedRedock',
  pinABtn: 'btnDetachedOscPinA',
  clearABtn: 'btnDetachedOscClearA',
  compareToggleBtn: 'btnDetachedOscCompareToggle',
  waveformCanvas: 'detachedOscWaveform',
  cursorReadout: 'detachedOscCursorReadout',
  frictionCanvas: 'detachedOscFriction',
  scorecard: 'detachedOscScorecard',
};

/**
 * Independent secondary Tauri WebviewWindow oscilloscope UI (Contract §8.6.3).
 * Delegates binary `ipc::Channel` transport, throttled KPI summary, and WebGL2
 * renderer lifecycles to `detached-osc-controller.ts`, and shares `OscilloscopeView`
 * for full D-4 Option A feature parity with the main workbench dock.
 */
export function DetachedOscilloscopeApp(props: DetachedOscilloscopeAppProps) {
  const controller = createDetachedOscilloscopeController();

  onMount(() => {
    void controller.connect();
    onCleanup(() => {
      controller.dispose();
    });
  });

  return (
    <OscilloscopeView
      variant="detached"
      model={controller.viewModel}
      ids={DETACHED_OSC_IDS}
      palette={props.palette}
      onRedock={() => void controller.redock()}
    />
  );
}
