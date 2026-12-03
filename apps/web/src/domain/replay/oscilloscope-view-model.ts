import type { LoadUnit } from '@fs01/protocol';
import type {
  ChannelCursorReadout,
  FrictionCirclesStateSnapshot,
  OscilloscopeChannelGroupId,
  SeriesSummary,
  SeriesSummaryDelta,
  WaveformViewportSnapshot,
} from '@fs01/oscilloscope';

export interface OscilloscopeBaselineInfo {
  readonly label: string;
  readonly sampleCount: number;
}

/**
 * Optional host reactive accessors passed when adapting the main workbench
 * `ReplayOscilloscopeController` into an `OscilloscopeViewModel`.
 */
export interface DockOscilloscopeViewModelAccessors {
  readonly units?: () => LoadUnit;
  readonly running?: () => boolean;
  readonly isReplaySession?: () => boolean;
}

/**
 * Unified read-only view protocol shared by `OscilloscopeView` across:
 * - Main workbench dock (`createDockOscilloscopeViewModel` in `replay/controller.ts`)
 * - Independent Tauri detached window (`createDetachedOscilloscopeController` in `desktop/detached-osc-controller.ts`)
 */
export interface OscilloscopeViewModel {
  // Reactive read-only state accessors
  readonly channelGroup: () => OscilloscopeChannelGroupId;
  readonly units: () => LoadUnit;
  readonly sourceMode: () => 'live' | 'file';
  readonly running: () => boolean;
  readonly isReplay: () => boolean;
  readonly sampleCount: () => number;
  readonly durationSec: () => number;
  readonly cursorIndex: () => number | null;
  readonly hoverIndex: () => number | null;
  readonly cursorReadout: () => ChannelCursorReadout | null;
  readonly viewport: () => WaveformViewportSnapshot | null;
  readonly activeSummary: () => SeriesSummary | null;
  readonly summaryDelta: () => SeriesSummaryDelta | null;
  readonly baseline: () => OscilloscopeBaselineInfo | null;
  readonly compareEnabled: () => boolean;
  readonly frictionState: () => FrictionCirclesStateSnapshot | null;
  readonly busyIo: () => boolean;
  readonly framesReceived: () => number | null;
  readonly bridgeError: () => string | null;

  // Canvas lifecycle & shared user controls
  readonly mountWaveformCanvas: (canvas: HTMLCanvasElement) => () => void;
  readonly mountFrictionCanvas: (canvas: HTMLCanvasElement) => () => void;
  readonly setChannelGroup: (group: OscilloscopeChannelGroupId) => void;
  readonly zoomIn: () => void;
  readonly zoomOut: () => void;
  readonly resetView: () => void;
  readonly returnToLive: () => void | Promise<void>;
  readonly pinBaselineA: () => void;
  readonly clearBaselineA: () => void;
  readonly setCompareEnabled: (enabled: boolean) => void;
}
