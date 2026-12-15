import type {
  AlignedViewTimeSec,
  AntiAliasingMode,
  DepartureKind,
  FpsCapMode,
  GeometryTier,
  GtaoTier,
  LoadUnit,
  RenderBackend,
  ShadowResolution,
  SimTimeSec,
  SweepCellOutcome,
  SweepMetric,
  SweepMetricValues,
} from '@fs01/protocol';

export interface GraphicsTelemetrySnapshot {
  readonly backend: Exclude<RenderBackend, 'auto'>;
  readonly adapterName: string;
  readonly adapterVendor: string;
  readonly adapterArchitecture: string;
  readonly isFallbackAdapter?: boolean;
  readonly maxTextureDimension2D: number;
  readonly effectiveRenderWidth: number;
  readonly effectiveRenderHeight: number;
  readonly effectiveRenderScalePct: number;
  readonly clampedByHardwareLimit: boolean;
  readonly shadowResolution: ShadowResolution;
  readonly geometryTier: GeometryTier;
  readonly antiAliasing: AntiAliasingMode;
  readonly gtaoTier: GtaoTier;
  readonly bloomIntensity: number;
  readonly fpsCap: FpsCapMode;
  readonly targetFrameIntervalMs: number;
  readonly fps: number;
  readonly cpuFrameMs: number;
  readonly gpuFrameMs: number | null;
}

export interface ViewportPickingStats {
  readonly obbCount: number;
  readonly subsystemCount: number;
  readonly raycasterCalls: number;
}

export type OscilloscopeChannelGroupId =
  | 'loads'
  | 'ride'
  | 'forces'
  | 'speed'
  | 'aero'
  | 'tires'
  | 'forces_fl'
  | 'forces_fr'
  | 'forces_rl'
  | 'forces_rr'
  | 'forces_all'
  | 'gap'
  | 'travel'
  | 'road'
  | 'torsion'
  | 'grip'
  | 'handling'
  | 'aero_balance'
  | 'tire_forces'
  | 'driver';

export type TraceLineStyle = 'solid' | 'dashed' | 'dotted';

export interface OscilloscopeLaneSpec {
  readonly id: string;
  readonly channelGroup: OscilloscopeChannelGroupId;
  readonly visibleTraceKeys?: readonly string[] | null;
  readonly heightWeight?: number;
}

export interface TimeViewportState {
  readonly viewStartSec: number;
  readonly viewWindowSec: number;
  readonly followTail: boolean;
  readonly alignToExcitationTrigger: boolean;
}

export interface CaliperRange {
  readonly t1Sec: number;
  readonly t2Sec: number;
}

export interface DeltaModeConfig {
  readonly enabled: boolean;
  readonly presetAIndex: number;
  readonly presetBIndex: number;
}

export interface ChannelTraceValue {
  readonly key: string;
  readonly label: string;
  readonly color: string;
  readonly value: number;
  readonly baselineValue?: number | null;
  readonly deltaValue?: number | null;
  readonly unit: string;
}

export interface ChannelCursorReadout {
  readonly sampleIndex: number;
  readonly timeSec: number;
  readonly simTimeSec: number;
  readonly channelGroup: OscilloscopeChannelGroupId;
  readonly unit: LoadUnit | string;
  readonly traces: readonly ChannelTraceValue[];
}

export interface KeypointFlagSnapshot {
  readonly id: string;
  readonly kind:
    | 'departure'
    | 'first_lockup'
    | 'min_ride_height'
    | 'peak_load'
    | 'step_delay'
    | 'step_overshoot'
    | 'step_settling'
    | 'channel_peak';
  readonly priority: number;
  readonly sampleIndex: number;
  readonly timeSec: AlignedViewTimeSec;
  readonly simTimeSec: SimTimeSec;
  readonly value: number;
  readonly unit: string;
  readonly symbol: string;
  readonly label: string;
  readonly detail: string;
  readonly color: string;
  readonly departureKind?: DepartureKind | undefined;
  readonly wheel?: 'FL' | 'FR' | 'RL' | 'RR' | null | undefined;
  readonly active?: boolean;
}

export interface OscilloscopeLaneSnapshot {
  readonly id: string;
  readonly index: number;
  readonly channelGroup: OscilloscopeChannelGroupId;
  readonly mounted: boolean;
  readonly suspended: boolean;
  readonly heightWeight: number;
  readonly cursorReadout: ChannelCursorReadout | null;
  readonly focusTrackId?: string | null;
}

export interface CaliperIntervalStatsSnapshot {
  readonly t1Sec: number;
  readonly t2Sec: number;
  readonly dtSec: number;
  readonly sampleCount: number;
  readonly traces: readonly {
    readonly key: string;
    readonly label: string;
    readonly color: string;
    readonly min: number;
    readonly max: number;
    readonly avg: number;
    readonly delta: number;
    readonly unit: string;
  }[];
}

export type FrictionTireState = 'NORMAL' | 'SLIDE' | 'LOCK' | 'SPIN' | 'AIR';
export type FrictionCornerKey = 'FL' | 'FR' | 'RL' | 'RR';

export interface CornerFrictionSnapshot {
  readonly key: FrictionCornerKey;
  readonly fx: number;
  readonly fy: number;
  readonly fMax: number;
  readonly usage: number;
  readonly state: FrictionTireState;
  readonly color: string;
  readonly label: string;
  readonly wheelSpeedKph: number;
}

export interface FrictionCirclesStateSnapshot {
  readonly corners: readonly [
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
  ];
  readonly fRefN: number;
  readonly simTime: number;
  readonly trailCounts: readonly [number, number, number, number];
  readonly suspended: boolean;
}

export interface GgPointSnapshot {
  readonly axG: number;
  readonly ayG: number;
  readonly totalG: number;
  readonly speedKph: number;
  readonly timeSec: number;
}

export interface GgDiagramSnapshot {
  readonly current: GgPointSnapshot | null;
  readonly peakLatG: number;
  readonly peakAccelG: number;
  readonly peakBrakeG: number;
  readonly sampleCount: number;
  readonly suspended: boolean;
}

export interface MultiTrackCursorReadoutSnapshot {
  readonly timeSec: number;
  readonly simTimeSec: number;
  readonly sampleIndex: number;
  readonly focusTrackId: string | null;
  readonly frictionCorners: readonly [
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
  ] | null;
  readonly ggPoint: GgPointSnapshot | null;
}

export type CarpetMetricId = SweepMetric;
export type CarpetColormapId = 'viridis' | 'turbo';
export type CarpetCellStatus =
  | 'pending'
  | 'ok'
  | 'trim'
  | 'numerics'
  | 'cancelled'
  | 'invalid'
  | 'internal';

export type CarpetCellMetrics = SweepMetricValues;

export interface CarpetMetricDef {
  readonly id: CarpetMetricId;
  readonly label: string;
  readonly shortLabel: string;
  readonly unit: string;
  readonly precision: number;
  readonly lowerIsBetter: boolean | null;
  readonly extract: (metrics: CarpetCellMetrics) => number;
}

export interface CarpetBestCellSnapshot {
  readonly ix: number;
  readonly iy: number;
  readonly cellIndex: number;
  readonly xValue: number;
  readonly yValue: number;
  readonly value: number;
  readonly outcome: SweepCellOutcome | null;
}

export interface CarpetCellHover {
  readonly ix: number;
  readonly iy: number;
  readonly cellIndex: number;
  readonly xValue: number;
  readonly yValue: number;
  readonly value: number;
  readonly status: CarpetCellStatus;
  readonly outcome?: SweepCellOutcome | null;
  readonly outcomeCode?: number;
  readonly metrics: CarpetCellMetrics;
}

export interface CarpetViewportSnapshot {
  readonly width: number;
  readonly height: number;
  readonly nx: number;
  readonly ny: number;
  readonly metricId: CarpetMetricId;
  readonly colormap: CarpetColormapId;
  readonly minVal: number;
  readonly maxVal: number;
  readonly validCount: number;
  readonly completedCount?: number;
  readonly failedCount?: number;
  readonly totalCount?: number;
  readonly convergedCount?: number;
  readonly unsettledCount?: number;
  readonly departedCount?: number;
  readonly trimUnreachableCount?: number;
  readonly plantInfeasibleCount?: number;
  readonly numericsDivergedCount?: number;
  readonly departedRate?: number;
  readonly unsettledRate?: number;
  readonly metricMean?: number;
  readonly bestCell?: CarpetBestCellSnapshot | null;
}

export interface CarpetRendererPort {
  setMetric(metricId: CarpetMetricId): void;
  setColormap(colormap: CarpetColormapId): void;
  setShowContours?(show: boolean): void;
  setCallbacks?(callbacks: {
    readonly onHoverChange?: (hover: CarpetCellHover | null) => void;
    readonly onCellClick?: (hover: CarpetCellHover) => void;
  }): void;
  attachInteraction?(canvas: HTMLCanvasElement): () => void;
  setGrid(spec: {
    readonly xPath?: string;
    readonly yPath?: string;
    readonly xValues: readonly number[];
    readonly yValues: readonly number[];
    readonly xLabel: string;
    readonly yLabel: string;
    readonly xUnit: string;
    readonly yUnit: string;
    readonly metricOrder: readonly SweepMetric[];
  }): void;
  setCell(cellIndex: number, metrics: readonly number[], status: number, outcome?: number): void;
  setSelectedCell(ix: number | null, iy: number | null): void;
  setHoveredCell?(ix: number | null, iy: number | null): void;
  resize?(width: number, height: number, dpr?: number): void;
  render(): void;
  getViewportSnapshot(): CarpetViewportSnapshot | null;
  getPerfStats?(): unknown;
  resetPerfStats?(): void;
  dispose(): void;
}
