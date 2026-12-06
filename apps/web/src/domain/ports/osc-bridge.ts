import type { OscilloscopeChannelGroupId, OscilloscopeSeries } from '@fs01/oscilloscope';

export interface OscLaneSyncDescriptor {
  readonly id: string;
  readonly groupId: OscilloscopeChannelGroupId;
}

export interface OscCaliperSyncRange {
  readonly t1: number;
  readonly t2: number;
}

export type OscBottomPanelSyncMode = 'friction' | 'gg';

export interface OscBridgeControlMessage {
  readonly sourceWindow: 'main' | 'oscilloscope';
  readonly action:
    | 'sync-state'
    | 'channel-group'
    | 'cursor'
    | 'clear-cursor'
    | 'return-to-live'
    | 'pin-baseline-a'
    | 'clear-baseline-a'
    | 'compare-enabled'
    | 'units'
    | 'lanes'
    | 'compare-presets'
    | 'delta-mode'
    | 'caliper-range'
    | 'clear-caliper'
    | 'bottom-panel-mode'
    | 'jump-to-flag'
    | 'clear-flag';
  readonly channelGroup?: OscilloscopeChannelGroupId;
  readonly units?: 'N' | 'kg';
  readonly cursorIndex?: number | null;
  readonly compareEnabled?: boolean;
  readonly running?: boolean;
  readonly isReplay?: boolean;
  readonly sourceMode?: 'live' | 'file';
  readonly lanes?: readonly OscLaneSyncDescriptor[];
  readonly comparePresetIds?: readonly string[];
  readonly deltaMode?: boolean;
  readonly caliperRange?: OscCaliperSyncRange | null;
  readonly bottomPanelMode?: OscBottomPanelSyncMode;
  readonly activeFlagTimeSec?: number | null;
}

/**
 * Pure domain port for cross-window binary oscilloscope streaming and control
 * synchronization (implemented by the composition root via platform/desktop).
 */
export interface OscBridgePort {
  isAvailable(): boolean;
  pushLiveBatch(
    words: Float64Array,
    sampleCount: number,
    reset: boolean,
    droppedCount: number,
  ): Promise<number | void>;
  pushFullSnapshot(series: OscilloscopeSeries, sourceMode: 'live' | 'file'): Promise<number | void>;
  pushBaselineA(label: string, series: OscilloscopeSeries | null): Promise<number | void>;
  sendControl(message: OscBridgeControlMessage): Promise<void>;
}
