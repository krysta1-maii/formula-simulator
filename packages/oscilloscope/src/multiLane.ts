import {
  TELEMETRY_SAMPLE_V6_WORD_COUNT,
  asAlignedViewTimeSec,
  toSimTimeSec,
  type AlignedViewTimeSec,
  type EpisodeBundleV2,
  type EpisodeTerminationKind,
  type PlaybackStateV1,
  type SimTimeSec,
} from '@fs01/protocol';
import {
  DEFAULT_WORKSTATION_LANE_GROUPS,
  OSCILLOSCOPE_CAPACITY,
  OscilloscopeSeries,
  type ChannelCursorReadout,
  type ForceUnit,
  type OscilloscopeChannelGroupId,
} from './series';
import {
  computeCaliperIntervalStats,
  computeSeriesSummary,
  type CaliperIntervalStats,
  type SeriesSummary,
} from './summary';
import {
  detectKeypointsAndBands,
  isKeypointFlagAligned,
  normalizeKeypointAnchor,
  type KeypointAnchor,
  type KeypointAnnotationResult,
} from './keypoints';
import {
  PRESET_OVERLAY_PALETTE,
} from './palette';
import {
  extractFrictionCornersAtIndex,
  type CornerFrictionSnapshot,
  type FrictionCirclesRenderer,
} from './frictionCircles';
import {
  extractGgPointAtIndex,
  type GgDiagramRenderer,
  type GgPoint,
  type GgPresetOverlay,
} from './ggDiagram';
import {
  WAVEFORM_MAX_PRESETS,
  WAVEFORM_MAX_WINDOW_SEC,
  WAVEFORM_MIN_WINDOW_SEC,
  WaveformRenderer,
  panTimeWindow,
  zoomTimeWindow,
  type CaliperRange,
  type CursorChangeSource,
  type DeltaModeConfig,
  type EpisodeTimelineMarkers,
  type PresetSeriesEntry,
  type TimeViewportState,
  type TraceLineStyle,
  type WaveformPlotPadding,
  type WaveformViewportSnapshot,
} from './waveform';
import type { OscilloscopePerfStats } from './perf';

export const MULTI_LANE_MIN_LANES = 1 as const;
export const MULTI_LANE_MAX_LANES = 6 as const;

export interface EpisodeOscilloscopeTrackInput {
  readonly id: string;
  readonly label: string;
  readonly series?: OscilloscopeSeries | null;
  readonly telemetryF64?: Float64Array | null;
  readonly solvedSampleCount?: number;
  readonly totalSampleCount?: number;
  readonly sampleCount?: number;
  readonly sampleHz?: number;
  readonly activeExcitationDurationS?: number | null;
  readonly totalDurationS?: number | null;
  readonly terminationKind?: EpisodeTerminationKind | null;
  readonly settlingTimeS?: number | null;
  readonly truncatedDistanceM?: number | null;
  readonly divergedAtSample?: number | null;
  readonly failureReason?: string | null;
  readonly summary?: { readonly brakeDistM?: number | null } | null;
  readonly brakeDistM?: number | null;
  readonly color?: string;
  readonly lineStyle?: TraceLineStyle;
  readonly visible?: boolean;
}

export interface EpisodeTrackState {
  readonly id: string;
  readonly label: string;
  readonly color: string;
  readonly lineStyle: TraceLineStyle;
  readonly isFocused: boolean;
  readonly series: OscilloscopeSeries;
  readonly solvedSampleCount: number;
  readonly totalSampleCount: number;
  readonly sampleHz: number;
  readonly activeExcitationDurationS: number | null;
  readonly totalDurationS: number | null;
  readonly terminationKind: EpisodeTerminationKind | null;
  readonly settlingTimeS: number | null;
  readonly truncatedDistanceM: number | null;
  readonly divergedAtSample: number | null;
  readonly failureReason: string | null;
  readonly brakeDistM: number | null;
}

export interface SetEpisodeTracksOptions {
  readonly episodeEpoch?: number;
  readonly focusTrackId?: string | null;
  readonly baselineA?: OscilloscopeSeries | null;
  readonly sampleHz?: number;
  readonly preserveCursor?: boolean;
  readonly resetViewport?: boolean;
  readonly alignToExcitationTrigger?: boolean;
}

export interface EpisodeTrackProgressUpdate {
  readonly episodeEpoch?: number;
  readonly trackIndex?: number;
  readonly label?: string;
  readonly color?: string;
  readonly lineStyle?: TraceLineStyle;
  readonly sampleHz?: number;
  readonly telemetryF64?: Float64Array;
  readonly startSampleIndex?: number;
  readonly chunkSampleCount?: number;
  readonly solvedSampleCount: number;
  readonly totalSampleCount?: number;
  readonly activeExcitationDurationS?: number | null;
  readonly totalDurationS?: number | null;
  readonly terminationKind?: EpisodeTerminationKind | null;
  readonly settlingTimeS?: number | null;
  readonly truncatedDistanceM?: number | null;
  readonly divergedAtSample?: number | null;
  readonly failureReason?: string | null;
  readonly summary?: { readonly brakeDistM?: number | null } | null;
  readonly brakeDistM?: number | null;
}

export interface EpisodeTrackCursorReadout {
  readonly trackId: string;
  readonly label: string;
  readonly color: string;
  readonly isFocused: boolean;
  readonly outOfRange: boolean;
  readonly sampleIndex: number;
  readonly t: number;
  readonly tRel: number;
  readonly tAligned: number;
  readonly endViewTimeSec?: number;
  readonly solvedSampleCount: number;
  readonly totalSampleCount: number;
  readonly laneReadouts: Readonly<Record<string, ChannelCursorReadout | null>>;
  readonly ggPoint: GgPoint | null;
  readonly frictionCorners: readonly [
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
  ] | null;
}

export interface MultiTrackCursorReadout {
  readonly timeSec: number;
  readonly simTimeSec: number;
  readonly sampleIndex: number;
  readonly focusTrackId: string | null;
  readonly primary: EpisodeTrackCursorReadout | null;
  readonly tracks: readonly EpisodeTrackCursorReadout[];
  readonly frictionCorners: readonly [
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
    CornerFrictionSnapshot,
  ] | null;
  readonly ggPoint: GgPoint | null;
}

export interface OscilloscopeLaneSpec {
  readonly id: string;
  readonly channelGroup: OscilloscopeChannelGroupId;
  readonly visibleTraceKeys?: readonly string[] | null;
  readonly heightWeight?: number;
}

export interface OscilloscopeLaneSnapshot {
  readonly id: string;
  readonly index: number;
  readonly channelGroup: OscilloscopeChannelGroupId;
  readonly mounted: boolean;
  readonly suspended: boolean;
  readonly heightWeight: number;
  readonly viewport: WaveformViewportSnapshot | null;
  readonly cursorReadout: ChannelCursorReadout | null;
  readonly annotations: KeypointAnnotationResult;
  readonly focusTrackId?: string | null;
  readonly trackReadouts?: Readonly<Record<string, ChannelCursorReadout | null>>;
}

export interface GetLaneSnapshotsOptions {
  readonly includeAnnotations?: boolean;
  readonly includeTrackReadouts?: boolean;
}

const EMPTY_STATE_BANDS: KeypointAnnotationResult['stateBands'] = Object.freeze([]);
const EMPTY_KEYPOINT_ANCHORS: KeypointAnnotationResult['anchors'] = Object.freeze([]);

function emptyLaneAnnotations(channelGroupId: OscilloscopeChannelGroupId): KeypointAnnotationResult {
  return {
    channelGroupId,
    stateBands: EMPTY_STATE_BANDS,
    anchors: EMPTY_KEYPOINT_ANCHORS,
    stepResponse: null,
    departureDetected: false,
    primaryDepartureKind: 'none',
  };
}

export interface MultiLanePerfSummary {
  readonly laneCount: number;
  readonly mountedCount: number;
  readonly totalRenderCount: number;
  readonly maxLaneCpuP95Ms: number;
  readonly sumLaneCpuLastMs: number;
  readonly perLane: Readonly<Record<string, OscilloscopePerfStats>>;
}

export interface MultiLaneOscilloscopeOptions {
  readonly capacity?: number;
  readonly initialLanes?: readonly OscilloscopeLaneSpec[];
  readonly units?: ForceUnit;
  readonly padding?: Partial<WaveformPlotPadding>;
  readonly backgroundColor?: readonly [number, number, number, number];
  readonly alignToExcitationTrigger?: boolean;
  readonly frictionCirclesRenderer?: FrictionCirclesRenderer | null;
  readonly ggDiagramRenderer?: GgDiagramRenderer | null;
  readonly onViewportChange?: (viewport: TimeViewportState) => void;
  readonly onCursorChange?: (sampleIndex: number | null, timeSec: number | null, source: CursorChangeSource) => void;
  readonly onMultiTrackCursorReadout?: (readout: MultiTrackCursorReadout | null, source: CursorChangeSource) => void;
  readonly onFocusTrackChange?: (focusTrackId: string | null) => void;
  readonly onHoverChange?: (sampleIndex: number | null, timeSec: number | null, normX: number | null) => void;
  readonly onSeekFlag?: (timeSec: SimTimeSec, anchor: KeypointAnchor) => void;
  readonly onSelectKeypoint?: (anchor: KeypointAnchor, timeSec: SimTimeSec) => void;
  readonly onJumpToFrame?: (sampleIndex: number, simTimeSec: SimTimeSec, anchor: KeypointAnchor) => void;
}

interface InternalEpisodeTrack {
  id: string;
  label: string;
  color: string;
  lineStyle: TraceLineStyle;
  series: OscilloscopeSeries;
  ownsSeries: boolean;
  trackIndex: number;
  solvedSampleCount: number;
  totalSampleCount: number;
  sampleHz: number;
  activeExcitationDurationS: number | null;
  totalDurationS: number | null;
  terminationKind: EpisodeTerminationKind | null;
  settlingTimeS: number | null;
  truncatedDistanceM: number | null;
  divergedAtSample: number | null;
  failureReason: string | null;
  brakeDistM: number | null;
}

interface EpisodePreviewState {
  readonly episodeEpoch: number;
  readonly synthetic: boolean;
  tracks: InternalEpisodeTrack[];
  focusTrackId: string | null;
}

interface InternalLane {
  id: string;
  channelGroup: OscilloscopeChannelGroupId;
  visibleTraceKeys: readonly string[] | null;
  heightWeight: number;
  renderer: WaveformRenderer | null;
  canvas: HTMLCanvasElement | null;
  detachInteraction: (() => void) | null;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function normalizeAuthoritativeBrakingDistM(
  brakeDistM: number | null | undefined,
  summaryBrakeDistM: number | null | undefined,
): number | null {
  const raw = brakeDistM !== undefined ? brakeDistM : summaryBrakeDistM;
  if (raw !== undefined && raw !== null && Number.isFinite(raw) && raw > 0) {
    return raw;
  }
  return null;
}

export class MultiLaneOscilloscope {
  private readonly capacity: number;
  private readonly padding: Partial<WaveformPlotPadding> | undefined;
  private readonly backgroundColor: readonly [number, number, number, number] | undefined;

  private readonly lanes: InternalLane[] = [];
  private nextLaneSeq = 1;
  private _disposed = false;
  private _suspended = false;
  private playbackPaused = true;

  private seriesB: OscilloscopeSeries | null = null;
  private seriesA: OscilloscopeSeries | null = null;
  private presetEntries: readonly PresetSeriesEntry[] = [];
  private presetMode = false;
  private episodeMode = false;
  private episodeTracks: InternalEpisodeTrack[] = [];
  private episodePreview: EpisodePreviewState | null = null;
  private committedEpisodeEpoch: number | null = null;
  private discardedPreviewEpoch: number | null = null;
  private committedFocusTrackId: string | null = null;
  private episodeBaselineA: OscilloscopeSeries | null = null;
  private focusTrackId: string | null = null;
  private episodeMarkers: EpisodeTimelineMarkers | null = null;
  private units: ForceUnit;
  private alignToExcitationTrigger: boolean;
  private explicitAlignPreference: boolean | null = null;
  private deltaConfig: DeltaModeConfig = { enabled: false, presetAIndex: 0, presetBIndex: 1 };
  private caliperRange: CaliperRange | null = null;

  private sharedViewport: TimeViewportState = {
    viewStartSec: 0,
    viewWindowSec: WAVEFORM_MAX_WINDOW_SEC,
    autoFollow: true,
  };
  private cursorIndex: number | null = null;
  private cursorPinned = false;
  private exactCursorTimeSec: number | null = null;
  private lastCursorSimTimeSec: number | null = null;
  private hoverNormX: number | null = null;
  private syncingViewport = false;
  private renderingAll = false;

  private frictionCirclesRenderer: FrictionCirclesRenderer | null = null;
  private ggDiagramRenderer: GgDiagramRenderer | null = null;

  private onViewportChangeCb?: MultiLaneOscilloscopeOptions['onViewportChange'];
  private onCursorChangeCb?: MultiLaneOscilloscopeOptions['onCursorChange'];
  private onMultiTrackCursorReadoutCb?: MultiLaneOscilloscopeOptions['onMultiTrackCursorReadout'];
  private onFocusTrackChangeCb?: MultiLaneOscilloscopeOptions['onFocusTrackChange'];
  private onHoverChangeCb?: MultiLaneOscilloscopeOptions['onHoverChange'];
  private onSeekFlagCb?: MultiLaneOscilloscopeOptions['onSeekFlag'];
  private onSelectKeypointCb?: MultiLaneOscilloscopeOptions['onSelectKeypoint'];
  private onJumpToFrameCb?: MultiLaneOscilloscopeOptions['onJumpToFrame'];

  constructor(options: MultiLaneOscilloscopeOptions = {}) {
    this.capacity = options.capacity ?? OSCILLOSCOPE_CAPACITY;
    this.padding = options.padding;
    this.backgroundColor = options.backgroundColor;
    this.units = options.units ?? 'N';
    this.alignToExcitationTrigger = options.alignToExcitationTrigger ?? false;
    if (options.alignToExcitationTrigger !== undefined) {
      this.explicitAlignPreference = options.alignToExcitationTrigger;
    }
    this.frictionCirclesRenderer = options.frictionCirclesRenderer ?? null;
    this.ggDiagramRenderer = options.ggDiagramRenderer ?? null;
    this.onViewportChangeCb = options.onViewportChange;
    this.onCursorChangeCb = options.onCursorChange;
    this.onMultiTrackCursorReadoutCb = options.onMultiTrackCursorReadout;
    this.onFocusTrackChangeCb = options.onFocusTrackChange;
    this.onHoverChangeCb = options.onHoverChange;
    this.onSeekFlagCb = options.onSeekFlag;
    this.onSelectKeypointCb = options.onSelectKeypoint;
    this.onJumpToFrameCb = options.onJumpToFrame;

    const specs: readonly OscilloscopeLaneSpec[] = options.initialLanes && options.initialLanes.length > 0
      ? options.initialLanes.slice(0, MULTI_LANE_MAX_LANES)
      : DEFAULT_WORKSTATION_LANE_GROUPS.map((groupId, idx): OscilloscopeLaneSpec => ({
          id: `lane-${idx + 1}`,
          channelGroup: groupId,
        }));

    for (const spec of specs) {
      this.lanes.push({
        id: spec.id,
        channelGroup: spec.channelGroup,
        visibleTraceKeys: spec.visibleTraceKeys ?? null,
        heightWeight: Math.max(0.25, spec.heightWeight ?? 1),
        renderer: null,
        canvas: null,
        detachInteraction: null,
      });
    }
    this.nextLaneSeq = this.lanes.length + 1;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  get suspended(): boolean {
    return this._suspended;
  }

  isSuspended(): boolean {
    return this._suspended;
  }

  setSuspended(suspended: boolean): void {
    const next = Boolean(suspended);
    if (this._suspended === next) return;
    this._suspended = next;
    if (next) {
      this.hoverNormX = null;
      if (this.episodePreview !== null) {
        this.discardEpisodePreview();
      }
    }
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      if (next) {
        lane.renderer.setHoverNormX(null);
      }
      lane.renderer.setSuspended(next);
    }
    this.frictionCirclesRenderer?.setSuspended(next);
    this.ggDiagramRenderer?.setSuspended(next);
  }

  setPlaybackPaused(paused: boolean): void {
    this.playbackPaused = Boolean(paused);
  }

  isPlaybackPaused(): boolean {
    return this.playbackPaused;
  }

  syncPlaybackState(
    state: Pick<PlaybackStateV1, 'mode' | 'cursorTimeS' | 'suspended'>,
  ): void {
    this.playbackPaused = state.mode === 'paused';
    this.setSuspended(state.suspended);
    if (Number.isFinite(state.cursorTimeS)) {
      if (this.seriesB && this.seriesB.count > 0) {
        this.setCursorTime(state.cursorTimeS, { pinned: true, source: 'programmatic' });
      } else {
        this.exactCursorTimeSec = state.cursorTimeS;
        this.lastCursorSimTimeSec = state.cursorTimeS;
      }
    }
  }

  isAnchorAligned(anchorOrTimeSec: KeypointAnchor | SimTimeSec, toleranceSec?: number): boolean {
    const flagTimeSec = typeof anchorOrTimeSec === 'number' ? anchorOrTimeSec : anchorOrTimeSec.simTimeSec;
    return isKeypointFlagAligned(
      flagTimeSec,
      {
        paused: this.playbackPaused,
        cursorTimeSec: this.getCursorTimeSec(),
        suspended: this._suspended,
      },
      toleranceSec,
    );
  }

  get laneCount(): number {
    return this.lanes.length;
  }

  getLaneIds(): readonly string[] {
    return this.lanes.map((l) => l.id);
  }

  getLaneConfigs(): readonly OscilloscopeLaneSpec[] {
    return this.lanes.map((l) => ({
      id: l.id,
      channelGroup: l.channelGroup,
      visibleTraceKeys: l.visibleTraceKeys,
      heightWeight: l.heightWeight,
    }));
  }

  getLaneRenderer(laneId: string): WaveformRenderer | null {
    return this.lanes.find((l) => l.id === laneId)?.renderer ?? null;
  }

  addLane(
    channelGroup: OscilloscopeChannelGroupId,
    options?: { id?: string; visibleTraceKeys?: readonly string[] | null; heightWeight?: number },
  ): string | null {
    if (this._disposed || this.lanes.length >= MULTI_LANE_MAX_LANES) return null;
    const id = options?.id ?? `lane-${this.nextLaneSeq++}`;
    if (this.lanes.some((l) => l.id === id)) {
      throw new Error(`Duplicate oscilloscope lane id: ${id}`);
    }
    this.lanes.push({
      id,
      channelGroup,
      visibleTraceKeys: options?.visibleTraceKeys ?? null,
      heightWeight: Math.max(0.25, options?.heightWeight ?? 1),
      renderer: null,
      canvas: null,
      detachInteraction: null,
    });
    return id;
  }

  removeLane(laneId: string): boolean {
    if (this.lanes.length <= MULTI_LANE_MIN_LANES) return false;
    const idx = this.lanes.findIndex((l) => l.id === laneId);
    if (idx < 0) return false;
    const [removed] = this.lanes.splice(idx, 1);
    if (removed) {
      this.teardownLaneRenderer(removed);
    }
    return true;
  }

  reorderLanes(orderedIds: readonly string[]): void {
    const byId = new Map(this.lanes.map((l) => [l.id, l]));
    const next: InternalLane[] = [];
    for (const id of orderedIds) {
      const lane = byId.get(id);
      if (lane) {
        next.push(lane);
        byId.delete(id);
      }
    }
    for (const leftover of byId.values()) {
      next.push(leftover);
    }
    this.lanes.length = 0;
    this.lanes.push(...next);
  }

  setLaneChannelGroup(laneId: string, groupId: OscilloscopeChannelGroupId): boolean {
    const lane = this.lanes.find((l) => l.id === laneId);
    if (!lane) return false;
    if (lane.channelGroup !== groupId) {
      lane.channelGroup = groupId;
      lane.visibleTraceKeys = null;
      lane.renderer?.setChannelGroup(groupId);
    }
    return true;
  }

  setLaneVisibleTraceKeys(laneId: string, keys: readonly string[] | null): boolean {
    const lane = this.lanes.find((l) => l.id === laneId);
    if (!lane) return false;
    lane.visibleTraceKeys = keys;
    lane.renderer?.setVisibleTraceKeys(keys);
    return true;
  }

  private teardownLaneRenderer(lane: InternalLane): void {
    if (lane.detachInteraction) {
      lane.detachInteraction();
      lane.detachInteraction = null;
    }
    if (lane.renderer) {
      lane.renderer.dispose();
      lane.renderer = null;
    }
    lane.canvas = null;
  }

  private syncLaneAlignment(renderer: WaveformRenderer): void {
    if (this.explicitAlignPreference !== null) {
      renderer.setAlignToExcitationTrigger(this.explicitAlignPreference);
    } else {
      renderer.syncAlignToExcitationTrigger(this.alignToExcitationTrigger);
    }
  }

  private configureLaneRenderer(lane: InternalLane, renderer: WaveformRenderer): void {
    renderer.setUnits(this.units);
    renderer.setChannelGroup(lane.channelGroup);
    renderer.setVisibleTraceKeys(lane.visibleTraceKeys);
    if (this.episodeMode) {
      this.applyEpisodeDisplayToLaneRenderer(renderer);
    } else if (this.presetMode) {
      renderer.setPresetSeries(this.presetEntries);
      this.syncLaneAlignment(renderer);
    } else {
      renderer.setSeries(this.seriesB, this.seriesA);
      this.syncLaneAlignment(renderer);
    }
    renderer.setDeltaMode(this.deltaConfig.enabled, {
      presetAIndex: this.deltaConfig.presetAIndex,
      presetBIndex: this.deltaConfig.presetBIndex,
    });
    if (this.caliperRange) {
      renderer.setCaliperRange(this.caliperRange.t1, this.caliperRange.t2);
    } else {
      renderer.setCaliperRange(null, null);
    }
    renderer.applySynchronizedViewport(this.sharedViewport, false);
    renderer.setCursorIndex(this.cursorIndex, this.cursorPinned);
    renderer.setHoverNormX(this.hoverNormX);
    renderer.setSuspended(this._suspended);
  }

  mountLaneCanvas(
    laneId: string,
    canvas: HTMLCanvasElement,
    options?: { attachInteraction?: boolean; interactionElement?: HTMLElement },
  ): () => void {
    if (this._disposed) return () => {};
    const lane = this.lanes.find((l) => l.id === laneId);
    if (!lane) {
      throw new Error(`Unknown oscilloscope lane id: ${laneId}`);
    }
    this.teardownLaneRenderer(lane);

    const renderer = new WaveformRenderer(canvas, {
      capacity: this.capacity,
      channelGroup: lane.channelGroup,
      units: this.units,
      ...(this.padding ? { padding: this.padding } : {}),
      ...(this.backgroundColor ? { backgroundColor: this.backgroundColor } : {}),
      ...(this.explicitAlignPreference !== null ? { alignToExcitationTrigger: this.explicitAlignPreference } : {}),
      onViewportChange: (vp) => {
        if (this.syncingViewport) return;
        const changed = Math.abs(vp.viewStartSec - this.sharedViewport.viewStartSec) > 1e-6
          || Math.abs(vp.viewWindowSec - this.sharedViewport.viewWindowSec) > 1e-6
          || vp.autoFollow !== this.sharedViewport.autoFollow;
        if (!changed) return;
        this.sharedViewport = {
          viewStartSec: vp.viewStartSec,
          viewWindowSec: vp.viewWindowSec,
          autoFollow: vp.autoFollow,
        };
        this.broadcastViewportToOtherLanes(lane.id);
        this.onViewportChangeCb?.({ ...this.sharedViewport });
      },
      onCursorChange: (sampleIndex, timeSec, source) => {
        if (this._suspended && (source === 'pointer' || source === 'drag' || source === 'keyboard')) {
          return;
        }
        this.cursorIndex = sampleIndex;
        this.cursorPinned = sampleIndex !== null;
        if (sampleIndex !== null && this.seriesB && sampleIndex < this.seriesB.count) {
          const simT = this.seriesB.getTimeAt(sampleIndex);
          this.exactCursorTimeSec = simT;
          this.lastCursorSimTimeSec = simT;
        } else if (sampleIndex === null) {
          this.exactCursorTimeSec = null;
          this.lastCursorSimTimeSec = null;
        }
        for (const other of this.lanes) {
          if (other.id !== lane.id && other.renderer) {
            other.renderer.setCursorIndex(sampleIndex, this.cursorPinned);
            if (!this.renderingAll) {
              other.renderer.render();
            }
          }
        }
        this.syncCompanionRenderersToCursor();
        if (!this.renderingAll) {
          if (this.frictionCirclesRenderer && !this.frictionCirclesRenderer.disposed) {
            this.frictionCirclesRenderer.render();
          }
          if (this.ggDiagramRenderer && !this.ggDiagramRenderer.disposed) {
            this.ggDiagramRenderer.render();
          }
        }
        this.onCursorChangeCb?.(sampleIndex, timeSec, source);
        this.emitMultiTrackCursorReadout(source);
      },
      onHoverChange: (sampleIndex, timeSec) => {
        if (this._suspended) return;
        const normX = this.computeNormXForSample(sampleIndex);
        this.hoverNormX = normX;
        for (const other of this.lanes) {
          if (other.id !== lane.id && other.renderer) {
            other.renderer.setHoverNormX(normX);
            other.renderer.render();
          }
        }
        this.onHoverChangeCb?.(sampleIndex, timeSec, normX);
      },
    });

    lane.renderer = renderer;
    lane.canvas = canvas;
    this.configureLaneRenderer(lane, renderer);

    if (options?.attachInteraction !== false) {
      lane.detachInteraction = renderer.attachInteraction(options?.interactionElement ?? canvas);
    }

    return () => {
      if (lane.renderer === renderer) {
        this.teardownLaneRenderer(lane);
      }
    };
  }

  unmountLaneCanvas(laneId: string): void {
    const lane = this.lanes.find((l) => l.id === laneId);
    if (!lane) return;
    this.teardownLaneRenderer(lane);
  }

  private computeNormXForSample(sampleIndex: number | null): number | null {
    if (sampleIndex === null || !this.seriesB || sampleIndex < 0 || sampleIndex >= this.seriesB.count) {
      return null;
    }
    const t = this.alignToExcitationTrigger
      ? this.seriesB.getAlignedTimeAt(sampleIndex)
      : this.seriesB.getRelativeTimeAt(sampleIndex);
    const span = Math.max(1e-6, this.sharedViewport.viewWindowSec);
    return clamp((t - this.sharedViewport.viewStartSec) / span, 0, 1);
  }

  private getSeriesViewTime(series: OscilloscopeSeries, sampleIndex: number): AlignedViewTimeSec {
    return asAlignedViewTimeSec(
      this.alignToExcitationTrigger
        ? series.getAlignedTimeAt(sampleIndex)
        : series.getRelativeTimeAt(sampleIndex),
    );
  }

  private syncCaliperRangeToAllLanes(): void {
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      if (this.caliperRange) {
        lane.renderer.setCaliperRange(this.caliperRange.t1, this.caliperRange.t2);
      } else {
        lane.renderer.setCaliperRange(null, null);
      }
    }
  }

  private syncDeltaModeAvailability(): void {
    if (!this.deltaConfig.enabled) return;
    let hasPair = false;
    if (this.episodeMode) {
      const tracks = this.getActiveEpisodeTracks();
      hasPair = tracks.length >= 2 || (!this.episodePreview && this.episodeBaselineA !== null);
    } else if (this.presetMode) {
      hasPair = this.presetEntries.length >= 2;
    } else {
      hasPair = this.seriesA !== null && this.seriesB !== null;
    }
    if (!hasPair) {
      this.deltaConfig = {
        ...this.deltaConfig,
        enabled: false,
      };
      for (const lane of this.lanes) {
        lane.renderer?.setDeltaMode(false, {
          presetAIndex: this.deltaConfig.presetAIndex,
          presetBIndex: this.deltaConfig.presetBIndex,
        });
      }
    }
  }

  private getActiveEpisodeTracks(): readonly InternalEpisodeTrack[] {
    return this.episodePreview ? this.episodePreview.tracks : this.episodeTracks;
  }

  private getFocusedEpisodeTrack(): InternalEpisodeTrack | null {
    const tracks = this.getActiveEpisodeTracks();
    if (tracks.length === 0) return null;
    if (this.focusTrackId !== null) {
      const found = tracks.find((t) => t.id === this.focusTrackId);
      if (found) return found;
    }
    return tracks[0] ?? null;
  }

  private getFocusedEpisodeTrackIndex(): number {
    const tracks = this.getActiveEpisodeTracks();
    if (tracks.length === 0) return -1;
    if (this.focusTrackId !== null) {
      const idx = tracks.findIndex((t) => t.id === this.focusTrackId);
      if (idx >= 0) return idx;
    }
    return 0;
  }

  private buildEpisodeMarkersForTrack(track: InternalEpisodeTrack | null): EpisodeTimelineMarkers | null {
    if (!track) return null;
    const s = track.series;
    const solved = s.count;
    const total = Math.max(solved, track.totalSampleCount, s.totalSampleCount);
    const sampleHz = track.sampleHz > 0 ? track.sampleHz : s.sampleHz;

    let totalDur: number | null = track.totalDurationS;
    if (totalDur === null || !Number.isFinite(totalDur)) {
      const byCount = total > 1 ? (total - 1) / sampleHz : 0;
      totalDur = Math.max(s.durationSec, s.expectedDurationSec, byCount);
    } else {
      totalDur = Math.max(0, totalDur, s.durationSec);
    }

    const solvedEndTimeSec = solved > 0
      ? s.getRelativeTimeAt(solved - 1)
      : (total > 0 ? 0 : null);

    let divergedTimeSec: number | null = null;
    if (track.divergedAtSample !== null && Number.isFinite(track.divergedAtSample)) {
      const dIdx = Math.max(0, Math.trunc(track.divergedAtSample));
      if (solved > 0) {
        divergedTimeSec = s.getRelativeTimeAt(Math.min(dIdx, solved - 1));
      } else {
        divergedTimeSec = dIdx / sampleHz;
      }
    }

    return {
      activeExcitationDurationS: track.activeExcitationDurationS !== null
        && Number.isFinite(track.activeExcitationDurationS)
        && track.activeExcitationDurationS >= 0
        ? track.activeExcitationDurationS
        : null,
      totalDurationS: totalDur,
      terminationKind: track.terminationKind,
      settlingTimeS: track.settlingTimeS !== null && Number.isFinite(track.settlingTimeS) && track.settlingTimeS >= 0
        ? track.settlingTimeS
        : null,
      solvedSampleCount: solved,
      totalSampleCount: total,
      solvedEndTimeSec,
      truncatedDistanceM: track.truncatedDistanceM,
      divergedAtSample: track.divergedAtSample,
      divergedTimeSec,
      failureReason: track.failureReason,
    };
  }

  private buildEpisodePresetEntries(): PresetSeriesEntry[] {
    const tracks = this.getActiveEpisodeTracks();
    const focusIdx = this.getFocusedEpisodeTrackIndex();
    const peerStyles: readonly TraceLineStyle[] = ['long-dash', 'dash-dot', 'short-dash'];
    return tracks.map((track, idx) => {
      const isFocused = idx === focusIdx;
      return {
        id: track.id,
        label: track.label,
        series: track.series,
        color: track.color,
        lineStyle: isFocused ? 'solid' : (track.lineStyle === 'solid' ? peerStyles[idx % peerStyles.length]! : track.lineStyle),
        alpha: isFocused ? 1.0 : 0.58,
        widthPx: isFocused ? 2.2 : 1.3,
        visible: true,
        isFocused,
      };
    });
  }

  private applyEpisodeDisplayToLaneRenderer(renderer: WaveformRenderer): void {
    const tracks = this.getActiveEpisodeTracks();
    const focused = this.getFocusedEpisodeTrack();
    const focusIdx = this.getFocusedEpisodeTrackIndex();
    if (tracks.length <= 1) {
      renderer.setEpisodeTrackDisplay({
        mode: 'single',
        primarySeries: focused?.series ?? null,
        baselineSeries: this.episodePreview ? null : this.episodeBaselineA,
        focusTrackId: focused?.id ?? null,
        markers: this.episodeMarkers,
        alignToExcitationTrigger: this.alignToExcitationTrigger,
      });
    } else {
      renderer.setEpisodeTrackDisplay({
        mode: 'multi',
        primarySeries: focused?.series ?? null,
        presetEntries: this.presetEntries,
        focusPresetIndex: Math.max(0, focusIdx),
        focusTrackId: focused?.id ?? null,
        markers: this.episodeMarkers,
        alignToExcitationTrigger: this.alignToExcitationTrigger,
      });
    }
  }

  private syncGgOverlays(): void {
    const gg = this.ggDiagramRenderer;
    if (!gg) return;
    if (this.episodeMode) {
      const tracks = this.getActiveEpisodeTracks();
      const focused = this.getFocusedEpisodeTrack();
      if (tracks.length <= 1) {
        const overlays: GgPresetOverlay[] = [];
        if (focused) {
          overlays.push({
            id: focused.id,
            label: focused.label,
            series: focused.series,
            color: focused.color,
            lineStyle: 'solid',
            isFocused: true,
          });
        }
        if (!this.episodePreview && this.episodeBaselineA) {
          overlays.push({
            id: 'baseline-a',
            label: 'Baseline A',
            series: this.episodeBaselineA,
            color: PRESET_OVERLAY_PALETTE[1].color,
            lineStyle: 'long-dash',
            isFocused: false,
          });
        }
        gg.setPresetOverlays(overlays);
        gg.setFocusTrackId(focused?.id ?? null);
      } else {
        const focusId = focused?.id ?? null;
        gg.setPresetOverlays(
          tracks.map((t) => ({
            id: t.id,
            label: t.label,
            series: t.series,
            color: t.color,
            lineStyle: t.id === focusId ? 'solid' : t.lineStyle,
            isFocused: t.id === focusId,
          })),
        );
        gg.setFocusTrackId(focusId);
      }
      return;
    }
    if (this.presetMode) {
      gg.setPresetOverlays(
        this.presetEntries.map((e, idx) => ({
          id: e.id,
          label: e.label,
          series: e.series,
          ...(e.color !== undefined ? { color: e.color } : {}),
          ...(e.lineStyle !== undefined ? { lineStyle: e.lineStyle } : {}),
          isFocused: e.isFocused ?? idx === 0,
        })),
      );
      return;
    }
    gg.setSeries(this.seriesB, this.seriesA);
  }

  private syncCompanionRenderersToCursor(): void {
    const focusedSeries = this.seriesB;
    const idx = this.cursorIndex;
    if (this.frictionCirclesRenderer) {
      if (focusedSeries && focusedSeries.count > 0 && idx !== null) {
        this.frictionCirclesRenderer.updateFromSeriesIndex(
          focusedSeries,
          clamp(idx, 0, focusedSeries.count - 1),
          { rebuildTrail: true },
        );
      } else if (idx === null) {
        this.frictionCirclesRenderer.clearTrails();
      }
    }
    if (this.ggDiagramRenderer) {
      if (focusedSeries && focusedSeries.count > 0 && idx !== null) {
        this.ggDiagramRenderer.setCursorIndex(clamp(idx, 0, focusedSeries.count - 1));
      } else {
        this.ggDiagramRenderer.setCursorIndex(null);
      }
    }
  }

  private getDataTimeBounds(): { minT: number; maxT: number } | null {
    const active: OscilloscopeSeries[] = [];
    if (this.episodeMode) {
      const tracks = this.getActiveEpisodeTracks();
      for (const t of tracks) {
        if (t.series.count > 0) active.push(t.series);
      }
      if (!this.episodePreview && tracks.length <= 1 && this.episodeBaselineA && this.episodeBaselineA.count > 0) {
        active.push(this.episodeBaselineA);
      }
    } else if (this.presetMode) {
      for (const e of this.presetEntries) {
        if (e.series.count > 0) active.push(e.series);
      }
    } else {
      if (this.seriesB && this.seriesB.count > 0) active.push(this.seriesB);
      if (this.seriesA && this.seriesA.count > 0) active.push(this.seriesA);
    }

    if (active.length === 0) {
      if (this.episodeMode && this.episodeMarkers?.totalDurationS !== null && this.episodeMarkers?.totalDurationS !== undefined) {
        const dur = Math.max(0, this.episodeMarkers.totalDurationS);
        return { minT: 0, maxT: dur };
      }
      return null;
    }

    if (!this.alignToExcitationTrigger) {
      let maxDur = 0;
      for (const s of active) {
        const d = Math.max(s.durationSec, this.episodeMode ? s.expectedDurationSec : 0);
        if (d > maxDur) maxDur = d;
      }
      if (this.episodeMode && this.episodeMarkers?.totalDurationS !== null && this.episodeMarkers?.totalDurationS !== undefined) {
        if (this.episodeMarkers.totalDurationS > maxDur) maxDur = this.episodeMarkers.totalDurationS;
      }
      return { minT: 0, maxT: maxDur };
    }

    let minT = Number.POSITIVE_INFINITY;
    let maxT = Number.NEGATIVE_INFINITY;
    for (const s of active) {
      if (s.alignedFirstTime < minT) minT = s.alignedFirstTime;
      const hi = Math.max(s.alignedLastTime, this.episodeMode ? s.alignedFirstTime + s.expectedDurationSec : s.alignedLastTime);
      if (hi > maxT) maxT = hi;
    }
    if (!Number.isFinite(minT) || !Number.isFinite(maxT)) return null;
    if (this.episodeMode && this.episodeMarkers?.totalDurationS !== null && this.episodeMarkers?.totalDurationS !== undefined) {
      if (minT + this.episodeMarkers.totalDurationS > maxT) {
        maxT = minT + this.episodeMarkers.totalDurationS;
      }
    }
    return { minT, maxT: Math.max(minT, maxT) };
  }

  private clampCaliperRangeToCurrentData(): void {
    if (!this.caliperRange) return;
    const bounds = this.getDataTimeBounds();
    if (!bounds) return;
    const t1 = clamp(this.caliperRange.t1, bounds.minT, bounds.maxT);
    const t2 = clamp(this.caliperRange.t2, bounds.minT, bounds.maxT);
    this.caliperRange = { t1: Math.min(t1, t2), t2: Math.max(t1, t2) };
    for (const lane of this.lanes) {
      lane.renderer?.setCaliperRange(this.caliperRange.t1, this.caliperRange.t2);
    }
  }

  private getTimeDomain(): { minTimeSec: number; maxTimeSec: number; totalDurationSec: number } {
    const active: OscilloscopeSeries[] = [];
    if (this.episodeMode) {
      const tracks = this.getActiveEpisodeTracks();
      for (const t of tracks) {
        if (t.series.count > 0) active.push(t.series);
      }
      if (!this.episodePreview && tracks.length <= 1 && this.episodeBaselineA && this.episodeBaselineA.count > 0) {
        active.push(this.episodeBaselineA);
      }
      let plannedDur = this.episodeMarkers?.totalDurationS !== null && this.episodeMarkers?.totalDurationS !== undefined
        && Number.isFinite(this.episodeMarkers.totalDurationS)
        ? Math.max(0, this.episodeMarkers.totalDurationS)
        : 0;
      if (!this.alignToExcitationTrigger) {
        for (const s of active) {
          const d = Math.max(s.durationSec, s.expectedDurationSec);
          if (d > plannedDur) plannedDur = d;
        }
        const span = Math.max(WAVEFORM_MIN_WINDOW_SEC, plannedDur);
        return { minTimeSec: 0, maxTimeSec: span, totalDurationSec: span };
      }
      let minT = Number.POSITIVE_INFINITY;
      let maxT = Number.NEGATIVE_INFINITY;
      for (const s of active) {
        if (s.alignedFirstTime < minT) minT = s.alignedFirstTime;
        const hi = Math.max(s.alignedLastTime, s.alignedFirstTime + s.expectedDurationSec);
        if (hi > maxT) maxT = hi;
      }
      if (!Number.isFinite(minT) || !Number.isFinite(maxT)) {
        const span = Math.max(WAVEFORM_MIN_WINDOW_SEC, plannedDur);
        return { minTimeSec: 0, maxTimeSec: span, totalDurationSec: span };
      }
      if (minT + plannedDur > maxT) maxT = minT + plannedDur;
      const span = Math.max(WAVEFORM_MIN_WINDOW_SEC, maxT - minT);
      return { minTimeSec: minT, maxTimeSec: minT + span, totalDurationSec: span };
    }
    if (this.presetMode) {
      for (const e of this.presetEntries) {
        if (e.series.count > 0) active.push(e.series);
      }
    } else {
      if (this.seriesB && this.seriesB.count > 0) active.push(this.seriesB);
      if (this.seriesA && this.seriesA.count > 0) active.push(this.seriesA);
    }
    if (active.length === 0) {
      return { minTimeSec: 0, maxTimeSec: 1.0, totalDurationSec: 1.0 };
    }
    if (!this.alignToExcitationTrigger) {
      let maxDur = 1.0;
      for (const s of active) {
        const d = Math.max(s.durationSec, s.expectedDurationSec);
        if (d > maxDur) maxDur = d;
      }
      return { minTimeSec: 0, maxTimeSec: maxDur, totalDurationSec: maxDur };
    }
    let minT = Number.POSITIVE_INFINITY;
    let maxT = Number.NEGATIVE_INFINITY;
    for (const s of active) {
      if (s.alignedFirstTime < minT) minT = s.alignedFirstTime;
      if (s.alignedLastTime > maxT) maxT = s.alignedLastTime;
    }
    const span = Math.max(1.0, maxT - minT);
    return { minTimeSec: minT, maxTimeSec: minT + span, totalDurationSec: span };
  }

  private syncSharedAutoFollow(): void {
    const domain = this.getTimeDomain();
    const maxWin = Math.max(
      WAVEFORM_MIN_WINDOW_SEC,
      Math.min(WAVEFORM_MAX_WINDOW_SEC, domain.totalDurationSec),
    );
    if (this.sharedViewport.autoFollow) {
      this.sharedViewport.viewStartSec = domain.minTimeSec;
      this.sharedViewport.viewWindowSec = maxWin;
    } else {
      const safeWin = Number.isFinite(this.sharedViewport.viewWindowSec) ? this.sharedViewport.viewWindowSec : maxWin;
      const win = clamp(safeWin, WAVEFORM_MIN_WINDOW_SEC, maxWin);
      const maxStart = domain.minTimeSec + Math.max(0, domain.totalDurationSec - win);
      const safeStart = Number.isFinite(this.sharedViewport.viewStartSec) ? this.sharedViewport.viewStartSec : domain.minTimeSec;
      this.sharedViewport.viewWindowSec = win;
      this.sharedViewport.viewStartSec = clamp(safeStart, domain.minTimeSec, maxStart);
    }
  }

  private broadcastViewportToOtherLanes(originLaneId: string | null): void {
    this.syncingViewport = true;
    try {
      for (const lane of this.lanes) {
        if (lane.id === originLaneId || !lane.renderer) continue;
        lane.renderer.applySynchronizedViewport(this.sharedViewport, false);
        lane.renderer.render();
      }
    } finally {
      this.syncingViewport = false;
    }
  }

  private broadcastViewportToAllLanes(): void {
    this.syncingViewport = true;
    try {
      for (const lane of this.lanes) {
        lane.renderer?.applySynchronizedViewport(this.sharedViewport, false);
      }
    } finally {
      this.syncingViewport = false;
    }
  }

  attachFrictionCirclesRenderer(renderer: FrictionCirclesRenderer | null): void {
    this.frictionCirclesRenderer = renderer;
    this.syncCompanionRenderersToCursor();
    renderer?.setSuspended(this._suspended);
  }

  attachGgDiagramRenderer(renderer: GgDiagramRenderer | null): void {
    this.ggDiagramRenderer = renderer;
    this.syncGgOverlays();
    this.syncCompanionRenderersToCursor();
    renderer?.setSuspended(this._suspended);
  }

  setOnMultiTrackCursorReadout(cb: MultiLaneOscilloscopeOptions['onMultiTrackCursorReadout']): void {
    this.onMultiTrackCursorReadoutCb = cb;
  }

  setOnFocusTrackChange(cb: MultiLaneOscilloscopeOptions['onFocusTrackChange']): void {
    this.onFocusTrackChangeCb = cb;
  }

  setOnSeekFlag(cb: MultiLaneOscilloscopeOptions['onSeekFlag']): void {
    this.onSeekFlagCb = cb;
  }

  setOnSelectKeypoint(cb: MultiLaneOscilloscopeOptions['onSelectKeypoint']): void {
    this.onSelectKeypointCb = cb;
  }

  getFocusTrackId(): string | null {
    return this.focusTrackId;
  }

  getEpisodeMarkers(): EpisodeTimelineMarkers | null {
    return this.episodeMarkers;
  }

  getFocusedTrackSummary(): SeriesSummary | null {
    if (!this.seriesB || this.seriesB.count === 0) return null;
    const focused = this.episodeMode ? this.getFocusedEpisodeTrack() : null;
    if (focused) {
      return computeSeriesSummary(focused.series, {
        activeExcitationDurationS: focused.activeExcitationDurationS,
        totalDurationS: focused.totalDurationS,
        terminationKind: focused.terminationKind,
        settlingTimeS: focused.settlingTimeS,
        authoritativeBrakingDistM: focused.brakeDistM,
      });
    }
    return computeSeriesSummary(this.seriesB);
  }

  private mapTrackToState(t: InternalEpisodeTrack, focusedId: string | null): EpisodeTrackState {
    return {
      id: t.id,
      label: t.label,
      color: t.color,
      lineStyle: t.lineStyle,
      isFocused: focusedId !== null && t.id === focusedId,
      series: t.series,
      solvedSampleCount: t.series.count,
      totalSampleCount: Math.max(t.series.count, t.totalSampleCount),
      sampleHz: t.sampleHz,
      activeExcitationDurationS: t.activeExcitationDurationS,
      totalDurationS: t.totalDurationS,
      terminationKind: t.terminationKind,
      settlingTimeS: t.settlingTimeS,
      truncatedDistanceM: t.truncatedDistanceM,
      divergedAtSample: t.divergedAtSample,
      failureReason: t.failureReason,
      brakeDistM: t.brakeDistM,
    };
  }

  getEpisodeTracks(): readonly EpisodeTrackState[] {
    const tracks = this.getActiveEpisodeTracks();
    const focused = this.getFocusedEpisodeTrack();
    const focusedId = focused?.id ?? null;
    return tracks.map((t) => this.mapTrackToState(t, focusedId));
  }

  getCommittedEpisodeTracks(): readonly EpisodeTrackState[] {
    const focusedId = this.committedFocusTrackId ?? this.episodeTracks[0]?.id ?? null;
    return this.episodeTracks.map((t) => this.mapTrackToState(t, focusedId));
  }

  isPreviewActive(): boolean {
    return this.episodePreview !== null;
  }

  getPreviewEpisodeEpoch(): number | null {
    return this.episodePreview && !this.episodePreview.synthetic ? this.episodePreview.episodeEpoch : null;
  }

  private applyActiveEpisodeTracksToDisplay(options: {
    readonly preserveCursor: boolean;
    readonly resetViewport: boolean;
    readonly prevFocusId: string | null;
    readonly prevViewport: TimeViewportState;
    readonly prevCursorSimTime: number | null;
    readonly hadCursor: boolean;
    readonly emitFocusChange: boolean;
  }): void {
    const activeTracks = this.getActiveEpisodeTracks();
    const focused = this.getFocusedEpisodeTrack();
    const resolvedFocusId = focused?.id ?? null;
    this.focusTrackId = resolvedFocusId;
    this.episodeMarkers = this.buildEpisodeMarkersForTrack(focused);
    if (activeTracks.length > 1) {
      this.presetEntries = this.buildEpisodePresetEntries();
      this.presetMode = true;
      this.seriesB = focused?.series ?? null;
      this.seriesA = activeTracks.find((t) => t.id !== resolvedFocusId)?.series ?? null;
    } else {
      this.presetEntries = [];
      this.presetMode = false;
      this.seriesB = focused?.series ?? null;
      this.seriesA = this.episodePreview ? null : this.episodeBaselineA;
    }

    this.syncDeltaModeAvailability();
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      this.applyEpisodeDisplayToLaneRenderer(lane.renderer);
    }

    if (options.resetViewport) {
      const domain = this.getTimeDomain();
      this.sharedViewport = {
        viewStartSec: domain.minTimeSec,
        viewWindowSec: clamp(domain.totalDurationSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC),
        autoFollow: true,
      };
    } else {
      this.syncSharedAutoFollow();
    }
    this.broadcastViewportToAllLanes();
    this.clampCaliperRangeToCurrentData();
    this.syncGgOverlays();

    if (options.preserveCursor && options.hadCursor && options.prevCursorSimTime !== null && Number.isFinite(options.prevCursorSimTime)) {
      if (this.seriesB && this.seriesB.count > 0) {
        const clampedIdx = this.resolveSeriesIndexForSimTime(this.seriesB, options.prevCursorSimTime);
        this.applyCursorInternal(clampedIdx, this.cursorPinned, 'programmatic', true, options.prevCursorSimTime);
      } else {
        this.cursorIndex = null;
        this.exactCursorTimeSec = options.prevCursorSimTime;
        this.lastCursorSimTimeSec = Math.max(0, options.prevCursorSimTime);
        for (const lane of this.lanes) {
          lane.renderer?.setCursorIndex(null, false);
        }
        this.syncCompanionRenderersToCursor();
        this.onCursorChangeCb?.(null, null, 'programmatic');
        this.emitMultiTrackCursorReadout('programmatic');
      }
    } else if (!options.preserveCursor) {
      this.applyCursorInternal(null, false, 'programmatic', true);
    } else {
      this.syncCompanionRenderersToCursor();
    }

    const vpChanged = Math.abs(this.sharedViewport.viewStartSec - options.prevViewport.viewStartSec) > 1e-6
      || Math.abs(this.sharedViewport.viewWindowSec - options.prevViewport.viewWindowSec) > 1e-6
      || this.sharedViewport.autoFollow !== options.prevViewport.autoFollow;
    if (vpChanged) {
      this.onViewportChangeCb?.({ ...this.sharedViewport });
    }
    if (options.emitFocusChange && this.focusTrackId !== options.prevFocusId) {
      this.onFocusTrackChangeCb?.(this.focusTrackId);
    }
  }

  setEpisodeTracks(
    tracks: readonly EpisodeOscilloscopeTrackInput[],
    options: SetEpisodeTracksOptions = {},
  ): void {
    const prevViewport = { ...this.sharedViewport };
    const prevFocusId = this.focusTrackId;
    const prevCursorSimTime = this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count
      ? this.seriesB.getTimeAt(this.cursorIndex)
      : this.lastCursorSimTimeSec;
    const hadCursor = this.cursorIndex !== null || (options.preserveCursor !== false && prevCursorSimTime !== null);
    const prevById = new Map(this.episodeTracks.map((t) => [t.id, t]));

    const visibleInputs = tracks
      .filter((t) => t.visible !== false)
      .slice(0, WAVEFORM_MAX_PRESETS);

    const defaultSampleHz = options.sampleHz !== undefined && Number.isFinite(options.sampleHz) && options.sampleHz > 0
      ? options.sampleHz
      : 100;

    const nextTracks: InternalEpisodeTrack[] = visibleInputs.map((input, idx) => {
      const spec = PRESET_OVERLAY_PALETTE[idx % PRESET_OVERLAY_PALETTE.length]!;
      const sampleHz = input.sampleHz !== undefined && Number.isFinite(input.sampleHz) && input.sampleHz > 0
        ? input.sampleHz
        : defaultSampleHz;
      const activeExcitationDurationS = input.activeExcitationDurationS !== undefined
        && input.activeExcitationDurationS !== null
        && Number.isFinite(input.activeExcitationDurationS)
        && input.activeExcitationDurationS >= 0
        ? input.activeExcitationDurationS
        : null;
      const totalDurationS = input.totalDurationS !== undefined
        && input.totalDurationS !== null
        && Number.isFinite(input.totalDurationS)
        && input.totalDurationS >= 0
        ? input.totalDurationS
        : null;
      const terminationKind = input.terminationKind ?? null;
      const settlingTimeS = input.settlingTimeS !== undefined
        && input.settlingTimeS !== null
        && Number.isFinite(input.settlingTimeS)
        && input.settlingTimeS >= 0
        ? input.settlingTimeS
        : null;

      let series: OscilloscopeSeries;
      let ownsSeries = false;
      if (input.series) {
        series = input.series;
        if (input.solvedSampleCount !== undefined && series.isFlatBacked) {
          series.setSolvedSampleCount(input.solvedSampleCount, input.totalSampleCount, {
            sampleHz,
            totalDurationS,
            activeExcitationDurationS,
            terminationKind,
            settlingTimeS,
          });
        }
      } else {
        const words = input.telemetryF64 ?? new Float64Array(0);
        const rawSolved = input.solvedSampleCount ?? input.sampleCount ?? Math.floor(words.length / TELEMETRY_SAMPLE_V6_WORD_COUNT);
        const rawTotal = input.totalSampleCount ?? input.sampleCount ?? rawSolved;
        const existing = prevById.get(input.id);
        if (existing && existing.ownsSeries && existing.series.isFlatBacked && existing.series.words === words) {
          series = existing.series;
          series.updateFlatWords(words, rawSolved, rawTotal, {
            sampleHz,
            totalDurationS,
            activeExcitationDurationS,
            terminationKind,
            settlingTimeS,
          });
        } else {
          series = OscilloscopeSeries.fromFlatWords(words, rawSolved, {
            totalSampleCount: rawTotal,
            sampleHz,
            totalDurationS,
            activeExcitationDurationS,
            terminationKind,
            settlingTimeS,
          });
        }
        ownsSeries = true;
      }

      const solvedCount = series.count;
      const totalCount = Math.max(
        solvedCount,
        input.totalSampleCount !== undefined && Number.isFinite(input.totalSampleCount)
          ? Math.max(0, Math.trunc(input.totalSampleCount))
          : (input.sampleCount !== undefined && Number.isFinite(input.sampleCount)
            ? Math.max(0, Math.trunc(input.sampleCount))
            : series.totalSampleCount),
      );

      return {
        id: input.id,
        label: input.label,
        color: input.color ?? spec.color,
        lineStyle: input.lineStyle ?? spec.lineStyle,
        series,
        ownsSeries,
        trackIndex: idx,
        solvedSampleCount: solvedCount,
        totalSampleCount: totalCount,
        sampleHz,
        activeExcitationDurationS: activeExcitationDurationS ?? series.activeExcitationDurationSec,
        totalDurationS: totalDurationS ?? (totalCount > 1 ? Math.max(series.durationSec, (totalCount - 1) / sampleHz) : series.durationSec),
        terminationKind: terminationKind ?? series.terminationKind,
        settlingTimeS: settlingTimeS ?? series.settlingTimeSec,
        truncatedDistanceM: input.truncatedDistanceM ?? null,
        divergedAtSample: input.divergedAtSample !== undefined && input.divergedAtSample !== null && Number.isFinite(input.divergedAtSample)
          ? Math.max(0, Math.trunc(input.divergedAtSample))
          : null,
        failureReason: input.failureReason ?? null,
        brakeDistM: normalizeAuthoritativeBrakingDistM(input.brakeDistM, input.summary?.brakeDistM),
      };
    });

    this.episodePreview = null;
    this.committedEpisodeEpoch = options.episodeEpoch !== undefined && Number.isFinite(options.episodeEpoch)
      ? Math.trunc(options.episodeEpoch)
      : null;
    if (
      this.committedEpisodeEpoch === null
      || (this.discardedPreviewEpoch !== null && this.committedEpisodeEpoch >= this.discardedPreviewEpoch)
    ) {
      this.discardedPreviewEpoch = null;
    }
    this.episodeMode = true;
    this.episodeTracks = nextTracks;
    this.episodeBaselineA = nextTracks.length <= 1 ? (options.baselineA ?? null) : null;

    if (options.alignToExcitationTrigger !== undefined) {
      this.explicitAlignPreference = options.alignToExcitationTrigger;
      this.alignToExcitationTrigger = options.alignToExcitationTrigger;
    } else if (this.explicitAlignPreference === null) {
      this.alignToExcitationTrigger = false;
    }

    let resolvedFocusId: string | null = null;
    if (options.focusTrackId && nextTracks.some((t) => t.id === options.focusTrackId)) {
      resolvedFocusId = options.focusTrackId;
    } else if (this.committedFocusTrackId && nextTracks.some((t) => t.id === this.committedFocusTrackId)) {
      resolvedFocusId = this.committedFocusTrackId;
    } else if (this.focusTrackId && nextTracks.some((t) => t.id === this.focusTrackId)) {
      resolvedFocusId = this.focusTrackId;
    } else {
      resolvedFocusId = nextTracks[0]?.id ?? null;
    }
    this.committedFocusTrackId = resolvedFocusId;
    this.focusTrackId = resolvedFocusId;

    this.applyActiveEpisodeTracksToDisplay({
      preserveCursor: options.preserveCursor !== false,
      resetViewport: Boolean(options.resetViewport),
      prevFocusId,
      prevViewport,
      prevCursorSimTime,
      hadCursor,
      emitFocusChange: true,
    });
  }

  commitEpisodeTracks(
    tracks: readonly EpisodeOscilloscopeTrackInput[],
    options: SetEpisodeTracksOptions = {},
  ): void {
    this.setEpisodeTracks(tracks, options);
  }

  setEpisodeBundle(bundle: EpisodeBundleV2, options: SetEpisodeTracksOptions = {}): void {
    this.setEpisodeTracks(bundle.tracks, {
      sampleHz: bundle.sampleHz,
      episodeEpoch: options.episodeEpoch ?? bundle.episodeEpoch,
      ...options,
    });
  }

  discardEpisodePreview(episodeEpoch?: number): boolean {
    const hasTargetEpoch = episodeEpoch !== undefined && Number.isFinite(episodeEpoch);
    const targetEpoch = hasTargetEpoch ? Math.trunc(episodeEpoch) : null;
    if (!this.episodePreview) {
      if (targetEpoch !== null) {
        this.discardedPreviewEpoch = this.discardedPreviewEpoch === null
          ? targetEpoch
          : Math.max(this.discardedPreviewEpoch, targetEpoch);
      }
      return false;
    }
    if (targetEpoch !== null) {
      if (!this.episodePreview.synthetic && this.episodePreview.episodeEpoch !== targetEpoch) {
        if (targetEpoch < this.episodePreview.episodeEpoch) {
          this.discardedPreviewEpoch = this.discardedPreviewEpoch === null
            ? targetEpoch
            : Math.max(this.discardedPreviewEpoch, targetEpoch);
        }
        return false;
      }
    }

    if (!this.episodePreview.synthetic) {
      const discardedEpoch = this.episodePreview.episodeEpoch;
      this.discardedPreviewEpoch = this.discardedPreviewEpoch === null
        ? discardedEpoch
        : Math.max(this.discardedPreviewEpoch, discardedEpoch);
    }

    const prevViewport = { ...this.sharedViewport };
    const prevFocusId = this.focusTrackId;
    const prevCursorSimTime = this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count
      ? this.seriesB.getTimeAt(this.cursorIndex)
      : this.lastCursorSimTimeSec;
    const hadCursor = this.cursorIndex !== null || prevCursorSimTime !== null;

    this.episodePreview = null;
    if (this.committedFocusTrackId && this.episodeTracks.some((t) => t.id === this.committedFocusTrackId)) {
      this.focusTrackId = this.committedFocusTrackId;
    } else {
      this.focusTrackId = this.episodeTracks[0]?.id ?? null;
    }

    this.applyActiveEpisodeTracksToDisplay({
      preserveCursor: true,
      resetViewport: false,
      prevFocusId,
      prevViewport,
      prevCursorSimTime,
      hadCursor,
      emitFocusChange: true,
    });
    return true;
  }

  restoreCommittedEpisode(): boolean {
    if (this.episodePreview) {
      return this.discardEpisodePreview();
    }
    if (!this.episodeMode) return false;
    const prevViewport = { ...this.sharedViewport };
    const prevFocusId = this.focusTrackId;
    const prevCursorSimTime = this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count
      ? this.seriesB.getTimeAt(this.cursorIndex)
      : this.lastCursorSimTimeSec;
    const hadCursor = this.cursorIndex !== null || prevCursorSimTime !== null;
    if (this.committedFocusTrackId && this.episodeTracks.some((t) => t.id === this.committedFocusTrackId)) {
      this.focusTrackId = this.committedFocusTrackId;
    } else {
      this.focusTrackId = this.episodeTracks[0]?.id ?? null;
    }
    this.applyActiveEpisodeTracksToDisplay({
      preserveCursor: true,
      resetViewport: false,
      prevFocusId,
      prevViewport,
      prevCursorSimTime,
      hadCursor,
      emitFocusChange: true,
    });
    return this.episodeTracks.length > 0;
  }

  private createPreviewTrack(
    trackId: string,
    update: EpisodeTrackProgressUpdate,
    existingCount: number,
  ): InternalEpisodeTrack {
    const committedMatch = this.episodeTracks.find((t) => t.id === trackId) ?? null;
    const trackIdx = update.trackIndex !== undefined && Number.isFinite(update.trackIndex)
      ? Math.max(0, Math.trunc(update.trackIndex))
      : existingCount;
    const spec = PRESET_OVERLAY_PALETTE[trackIdx % PRESET_OVERLAY_PALETTE.length]!;
    const sampleHz = update.sampleHz !== undefined && Number.isFinite(update.sampleHz) && update.sampleHz > 0
      ? update.sampleHz
      : (committedMatch?.sampleHz ?? 100);
    const initialTotal = Math.max(
      1,
      update.totalSampleCount !== undefined && Number.isFinite(update.totalSampleCount)
        ? Math.max(0, Math.trunc(update.totalSampleCount))
        : Math.max(0, Math.trunc(update.solvedSampleCount)),
    );
    const stride = committedMatch?.series.sampleStride ?? TELEMETRY_SAMPLE_V6_WORD_COUNT;
    const series = OscilloscopeSeries.fromFlatWords(new Float64Array(initialTotal * stride), 0, {
      totalSampleCount: initialTotal,
      sampleHz,
      stride,
    });
    return {
      id: trackId,
      label: update.label ?? committedMatch?.label ?? trackId,
      color: update.color ?? committedMatch?.color ?? spec.color,
      lineStyle: update.lineStyle ?? committedMatch?.lineStyle ?? spec.lineStyle,
      series,
      ownsSeries: true,
      trackIndex: trackIdx,
      solvedSampleCount: 0,
      totalSampleCount: initialTotal,
      sampleHz,
      activeExcitationDurationS: null,
      totalDurationS: null,
      terminationKind: null,
      settlingTimeS: null,
      truncatedDistanceM: null,
      divergedAtSample: null,
      failureReason: null,
      brakeDistM: null,
    };
  }

  private resolveProgressTrackMetadata(
    track: InternalEpisodeTrack,
    update: EpisodeTrackProgressUpdate,
  ): {
    readonly nextTotal: number;
    readonly activeExcitationDurationS: number | null;
    readonly totalDurationS: number | null;
    readonly terminationKind: EpisodeTerminationKind | null;
    readonly settlingTimeS: number | null;
    readonly truncatedDistanceM: number | null;
    readonly divergedAtSample: number | null;
    readonly failureReason: string | null;
    readonly brakeDistM: number | null;
  } {
    const rawSolved = Number.isFinite(update.solvedSampleCount)
      ? Math.max(0, Math.trunc(update.solvedSampleCount))
      : track.solvedSampleCount;
    const nextTotal = update.totalSampleCount !== undefined && Number.isFinite(update.totalSampleCount)
      ? Math.max(0, Math.trunc(update.totalSampleCount))
      : Math.max(track.totalSampleCount, rawSolved);

    const activeExcitationDurationS = update.activeExcitationDurationS !== undefined
      ? (update.activeExcitationDurationS !== null
        && Number.isFinite(update.activeExcitationDurationS)
        && update.activeExcitationDurationS >= 0
        ? update.activeExcitationDurationS
        : null)
      : track.activeExcitationDurationS;

    const totalDurationS = update.totalDurationS !== undefined
      ? (update.totalDurationS !== null && Number.isFinite(update.totalDurationS) && update.totalDurationS >= 0
        ? update.totalDurationS
        : null)
      : track.totalDurationS;

    const terminationKind = update.terminationKind !== undefined ? update.terminationKind : track.terminationKind;

    const settlingTimeS = update.settlingTimeS !== undefined
      ? (update.settlingTimeS !== null && Number.isFinite(update.settlingTimeS) && update.settlingTimeS >= 0
        ? update.settlingTimeS
        : null)
      : track.settlingTimeS;

    const truncatedDistanceM = update.truncatedDistanceM !== undefined
      ? update.truncatedDistanceM
      : track.truncatedDistanceM;

    const divergedAtSample = update.divergedAtSample !== undefined
      ? (update.divergedAtSample !== null && Number.isFinite(update.divergedAtSample)
        ? Math.max(0, Math.trunc(update.divergedAtSample))
        : null)
      : track.divergedAtSample;

    const failureReason = update.failureReason !== undefined ? update.failureReason : track.failureReason;
    const hasBrakeDistUpdate = update.brakeDistM !== undefined || update.summary !== undefined;
    const brakeDistM = hasBrakeDistUpdate
      ? normalizeAuthoritativeBrakingDistM(update.brakeDistM, update.summary?.brakeDistM)
      : track.brakeDistM;

    return {
      nextTotal,
      activeExcitationDurationS,
      totalDurationS,
      terminationKind,
      settlingTimeS,
      truncatedDistanceM,
      divergedAtSample,
      failureReason,
      brakeDistM,
    };
  }

  private captureTrackMetaSnapshot(track: InternalEpisodeTrack): Omit<InternalEpisodeTrack, 'series'> {
    return {
      id: track.id,
      label: track.label,
      color: track.color,
      lineStyle: track.lineStyle,
      ownsSeries: track.ownsSeries,
      trackIndex: track.trackIndex,
      solvedSampleCount: track.solvedSampleCount,
      totalSampleCount: track.totalSampleCount,
      sampleHz: track.sampleHz,
      activeExcitationDurationS: track.activeExcitationDurationS,
      totalDurationS: track.totalDurationS,
      terminationKind: track.terminationKind,
      settlingTimeS: track.settlingTimeS,
      truncatedDistanceM: track.truncatedDistanceM,
      divergedAtSample: track.divergedAtSample,
      failureReason: track.failureReason,
      brakeDistM: track.brakeDistM,
    };
  }

  private restoreTrackMetaSnapshot(track: InternalEpisodeTrack, snap: Omit<InternalEpisodeTrack, 'series'>): void {
    track.id = snap.id;
    track.label = snap.label;
    track.color = snap.color;
    track.lineStyle = snap.lineStyle;
    track.ownsSeries = snap.ownsSeries;
    track.trackIndex = snap.trackIndex;
    track.solvedSampleCount = snap.solvedSampleCount;
    track.totalSampleCount = snap.totalSampleCount;
    track.sampleHz = snap.sampleHz;
    track.activeExcitationDurationS = snap.activeExcitationDurationS;
    track.totalDurationS = snap.totalDurationS;
    track.terminationKind = snap.terminationKind;
    track.settlingTimeS = snap.settlingTimeS;
    track.truncatedDistanceM = snap.truncatedDistanceM;
    track.divergedAtSample = snap.divergedAtSample;
    track.failureReason = snap.failureReason;
    track.brakeDistM = snap.brakeDistM;
  }

  private restoreCursorStateSilent(
    cursorIndex: number | null,
    cursorPinned: boolean,
    exactCursorTimeSec: number | null,
    lastCursorSimTimeSec: number | null,
  ): void {
    this.cursorIndex = cursorIndex;
    this.cursorPinned = cursorPinned;
    this.exactCursorTimeSec = exactCursorTimeSec;
    this.lastCursorSimTimeSec = lastCursorSimTimeSec;
    for (const lane of this.lanes) {
      lane.renderer?.setCursorIndex(cursorIndex, cursorPinned);
    }
    this.syncCompanionRenderersToCursor();
  }

  updateEpisodeTrackProgress(trackId: string, update: EpisodeTrackProgressUpdate): boolean {
    if (update.telemetryF64 !== undefined && !(update.telemetryF64 instanceof Float64Array)) {
      throw new TypeError('updateEpisodeTrackProgress telemetryF64 must be a Float64Array');
    }

    const hasExplicitEpoch = update.episodeEpoch !== undefined && Number.isFinite(update.episodeEpoch);
    const committedMatch = this.episodeTracks.find((t) => t.id === trackId) ?? null;
    const hasSliceIndexing = update.startSampleIndex !== undefined || update.chunkSampleCount !== undefined;
    const isExternalBuffer = update.telemetryF64 !== undefined
      && (!committedMatch || update.telemetryF64 !== committedMatch.series.words);
    const usePreview = hasExplicitEpoch || hasSliceIndexing || isExternalBuffer || this.episodePreview !== null;

    if (usePreview) {
      if (this._suspended) return false;
      const incomingEpoch = hasExplicitEpoch ? Math.trunc(update.episodeEpoch!) : -1;
      if (hasExplicitEpoch) {
        if (this.committedEpisodeEpoch !== null && incomingEpoch <= this.committedEpisodeEpoch) {
          return false;
        }
        if (this.discardedPreviewEpoch !== null && incomingEpoch <= this.discardedPreviewEpoch) {
          return false;
        }
        if (
          this.episodePreview !== null
          && !this.episodePreview.synthetic
          && incomingEpoch < this.episodePreview.episodeEpoch
        ) {
          return false;
        }
      }

      const prevViewport = { ...this.sharedViewport };
      const prevPreview = this.episodePreview;
      const prevPreviewTracks = prevPreview ? prevPreview.tracks.slice() : null;
      const prevPreviewFocus = prevPreview ? prevPreview.focusTrackId : null;
      const prevEpisodeMode = this.episodeMode;
      const prevSeriesB = this.seriesB;
      const prevSeriesA = this.seriesA;
      const prevPresetMode = this.presetMode;
      const prevPresetEntries = this.presetEntries;
      const prevFocusId = this.focusTrackId;
      const prevMarkers = this.episodeMarkers;
      const prevCaliperRange = this.caliperRange ? { ...this.caliperRange } : null;
      const prevCursorIndex = this.cursorIndex;
      const prevCursorPinned = this.cursorPinned;
      const prevExactCursorTimeSec = this.exactCursorTimeSec;
      const prevLastCursorSimTimeSec = this.lastCursorSimTimeSec;
      const samePreviewEpoch = prevPreview !== null
        && !(hasExplicitEpoch && (prevPreview.synthetic || prevPreview.episodeEpoch !== incomingEpoch));
      const existingPreviewTrack = samePreviewEpoch
        ? (prevPreview.tracks.find((t) => t.id === trackId) ?? null)
        : null;
      const prevTrackMeta = existingPreviewTrack ? this.captureTrackMetaSnapshot(existingPreviewTrack) : null;
      const prevTrackSeriesRef = existingPreviewTrack ? existingPreviewTrack.series : null;
      let prevTrackSeriesCheckpoint = null;
      if (existingPreviewTrack) {
        if (update.telemetryF64) {
          const stride = existingPreviewTrack.series.sampleStride;
          const availableSamples = Math.floor(update.telemetryF64.length / stride);
          const chunkSamples = update.chunkSampleCount !== undefined && Number.isFinite(update.chunkSampleCount)
            ? Math.min(Math.max(0, Math.trunc(update.chunkSampleCount)), availableSamples)
            : availableSamples;
          const rawSolved = Number.isFinite(update.solvedSampleCount)
            ? Math.max(0, Math.trunc(update.solvedSampleCount))
            : chunkSamples;
          const startIdx = update.startSampleIndex !== undefined && Number.isFinite(update.startSampleIndex)
            ? Math.max(0, Math.trunc(update.startSampleIndex))
            : (chunkSamples < rawSolved ? Math.max(0, rawSolved - chunkSamples) : 0);
          prevTrackSeriesCheckpoint = existingPreviewTrack.series.captureCheckpoint(startIdx, chunkSamples);
        } else {
          prevTrackSeriesCheckpoint = existingPreviewTrack.series.captureCheckpoint();
        }
      }

      try {
        let structureChanged = false;
        if (
          this.episodePreview === null
          || (hasExplicitEpoch && (this.episodePreview.synthetic || this.episodePreview.episodeEpoch !== incomingEpoch))
        ) {
          this.episodePreview = {
            episodeEpoch: incomingEpoch,
            synthetic: !hasExplicitEpoch,
            tracks: [],
            focusTrackId: this.committedFocusTrackId ?? this.focusTrackId,
          };
          structureChanged = true;
        }

        const preview = this.episodePreview;
        let track = preview.tracks.find((t) => t.id === trackId) ?? null;
        if (!track) {
          if (preview.tracks.length >= WAVEFORM_MAX_PRESETS) {
            return false;
          }
          track = this.createPreviewTrack(trackId, update, preview.tracks.length);
          preview.tracks.push(track);
          preview.tracks.sort((a, b) => a.trackIndex - b.trackIndex);
          structureChanged = true;
        } else {
          if (update.label !== undefined) track.label = update.label;
          if (update.color !== undefined) track.color = update.color;
          if (update.lineStyle !== undefined) track.lineStyle = update.lineStyle;
          if (update.sampleHz !== undefined && Number.isFinite(update.sampleHz) && update.sampleHz > 0) {
            track.sampleHz = update.sampleHz;
          }
        }

        const meta = this.resolveProgressTrackMetadata(track, update);
        const seriesMetaOptions = {
          sampleHz: track.sampleHz,
          totalDurationS: meta.totalDurationS,
          activeExcitationDurationS: meta.activeExcitationDurationS,
          terminationKind: meta.terminationKind,
          settlingTimeS: meta.settlingTimeS,
        };

        if (update.telemetryF64) {
          const stride = track.series.sampleStride;
          const availableSamples = Math.floor(update.telemetryF64.length / stride);
          const chunkSamples = update.chunkSampleCount !== undefined && Number.isFinite(update.chunkSampleCount)
            ? Math.min(Math.max(0, Math.trunc(update.chunkSampleCount)), availableSamples)
            : availableSamples;
          const rawSolved = Number.isFinite(update.solvedSampleCount)
            ? Math.max(0, Math.trunc(update.solvedSampleCount))
            : chunkSamples;
          const startIdx = update.startSampleIndex !== undefined && Number.isFinite(update.startSampleIndex)
            ? Math.max(0, Math.trunc(update.startSampleIndex))
            : (chunkSamples < rawSolved ? Math.max(0, rawSolved - chunkSamples) : 0);

          if (preview.synthetic && startIdx === 0 && track.series.count > 0 && rawSolved <= track.series.count) {
            const initialCap = Math.max(1, meta.nextTotal, rawSolved, chunkSamples);
            track.series = OscilloscopeSeries.fromFlatWords(new Float64Array(initialCap * stride), 0, {
              totalSampleCount: initialCap,
              sampleHz: track.sampleHz,
              stride,
            });
            structureChanged = true;
          }

          track.series.writeFlatSlice(
            update.telemetryF64,
            startIdx,
            chunkSamples,
            rawSolved,
            meta.nextTotal,
            seriesMetaOptions,
          );
        } else {
          track.series.setSolvedSampleCount(update.solvedSampleCount, meta.nextTotal, seriesMetaOptions);
        }

        track.activeExcitationDurationS = meta.activeExcitationDurationS;
        track.terminationKind = meta.terminationKind;
        track.settlingTimeS = meta.settlingTimeS;
        track.truncatedDistanceM = meta.truncatedDistanceM;
        track.divergedAtSample = meta.divergedAtSample;
        track.failureReason = meta.failureReason;
        track.brakeDistM = meta.brakeDistM;
        track.solvedSampleCount = track.series.count;
        track.totalSampleCount = Math.max(track.solvedSampleCount, meta.nextTotal);
        if (update.totalDurationS !== undefined) {
          track.totalDurationS = meta.totalDurationS;
        } else {
          const byCount = track.totalSampleCount > 1 ? (track.totalSampleCount - 1) / track.sampleHz : 0;
          track.totalDurationS = Math.max(track.series.durationSec, byCount);
        }

        this.episodeMode = true;
        if (!preview.focusTrackId || !preview.tracks.some((t) => t.id === preview.focusTrackId)) {
          preview.focusTrackId = preview.tracks[0]?.id ?? null;
        }
        this.focusTrackId = preview.focusTrackId;

        const focused = this.getFocusedEpisodeTrack();
        this.episodeMarkers = this.buildEpisodeMarkersForTrack(focused);
        if (preview.tracks.length > 1) {
          this.presetEntries = this.buildEpisodePresetEntries();
          this.presetMode = true;
          this.seriesB = focused?.series ?? null;
          this.seriesA = preview.tracks.find((t) => t.id !== this.focusTrackId)?.series ?? null;
        } else {
          this.presetEntries = [];
          this.presetMode = false;
          this.seriesB = focused?.series ?? null;
          this.seriesA = null;
        }

        if (structureChanged) {
          this.syncDeltaModeAvailability();
          for (const lane of this.lanes) {
            if (!lane.renderer) continue;
            this.applyEpisodeDisplayToLaneRenderer(lane.renderer);
          }
          this.syncGgOverlays();
        } else if (focused && focused.id === track.id) {
          for (const lane of this.lanes) {
            lane.renderer?.setEpisodeMarkers(this.episodeMarkers);
          }
        }

        this.syncSharedAutoFollow();
        this.broadcastViewportToAllLanes();
        this.clampCaliperRangeToCurrentData();

        if (focused && focused.id === track.id) {
          if (this.seriesB && this.seriesB.count > 0) {
            if (this.cursorIndex !== null) {
              const clamped = clamp(this.cursorIndex, 0, this.seriesB.count - 1);
              this.applyCursorInternal(clamped, this.cursorPinned, 'programmatic', false);
            } else if (this.lastCursorSimTimeSec !== null) {
              const idx = this.resolveSeriesIndexForSimTime(this.seriesB, this.lastCursorSimTimeSec);
              this.applyCursorInternal(idx, true, 'programmatic', false, this.lastCursorSimTimeSec);
            } else {
              this.syncCompanionRenderersToCursor();
            }
          } else if (this.cursorIndex !== null) {
            this.applyCursorInternal(null, false, 'programmatic', false);
          }
        } else if (this.cursorIndex !== null) {
          this.emitMultiTrackCursorReadout('programmatic');
        }

        const vpChanged = Math.abs(this.sharedViewport.viewStartSec - prevViewport.viewStartSec) > 1e-6
          || Math.abs(this.sharedViewport.viewWindowSec - prevViewport.viewWindowSec) > 1e-6
          || this.sharedViewport.autoFollow !== prevViewport.autoFollow;
        if (vpChanged) {
          this.onViewportChangeCb?.({ ...this.sharedViewport });
        }
        return true;
      } catch (err) {
        if (prevPreview && prevPreviewTracks) {
          prevPreview.tracks = prevPreviewTracks;
          prevPreview.focusTrackId = prevPreviewFocus;
        }
        if (existingPreviewTrack && prevTrackMeta && prevTrackSeriesRef && prevTrackSeriesCheckpoint) {
          this.restoreTrackMetaSnapshot(existingPreviewTrack, prevTrackMeta);
          existingPreviewTrack.series = prevTrackSeriesRef;
          prevTrackSeriesRef.restoreCheckpoint(prevTrackSeriesCheckpoint);
        }
        this.episodePreview = prevPreview;
        this.episodeMode = prevEpisodeMode;
        this.seriesB = prevSeriesB;
        this.seriesA = prevSeriesA;
        this.presetMode = prevPresetMode;
        this.presetEntries = prevPresetEntries;
        this.focusTrackId = prevFocusId;
        this.episodeMarkers = prevMarkers;
        this.sharedViewport = prevViewport;
        this.caliperRange = prevCaliperRange;
        for (const lane of this.lanes) {
          if (!lane.renderer) continue;
          if (this.episodeMode) {
            this.applyEpisodeDisplayToLaneRenderer(lane.renderer);
          } else if (this.presetMode) {
            lane.renderer.setPresetSeries(this.presetEntries);
          } else {
            lane.renderer.setSeries(this.seriesB, this.seriesA);
          }
        }
        this.syncCaliperRangeToAllLanes();
        this.broadcastViewportToAllLanes();
        this.syncGgOverlays();
        this.restoreCursorStateSilent(
          prevCursorIndex,
          prevCursorPinned,
          prevExactCursorTimeSec,
          prevLastCursorSimTimeSec,
        );
        throw err;
      }
    }

    const track = committedMatch;
    if (!track) return false;

    const prevViewport = { ...this.sharedViewport };
    const prevMarkers = this.episodeMarkers;
    const prevCaliperRange = this.caliperRange ? { ...this.caliperRange } : null;
    const prevCursorIndex = this.cursorIndex;
    const prevCursorPinned = this.cursorPinned;
    const prevExactCursorTimeSec = this.exactCursorTimeSec;
    const prevLastCursorSimTimeSec = this.lastCursorSimTimeSec;
    const prevTrackMeta = this.captureTrackMetaSnapshot(track);
    const prevSeriesCheckpoint = track.series.captureCheckpoint();

    try {
      const meta = this.resolveProgressTrackMetadata(track, update);
      const seriesMetaOptions = {
        sampleHz: track.sampleHz,
        totalDurationS: meta.totalDurationS,
        activeExcitationDurationS: meta.activeExcitationDurationS,
        terminationKind: meta.terminationKind,
        settlingTimeS: meta.settlingTimeS,
      };

      if (update.telemetryF64) {
        track.series.updateFlatWords(update.telemetryF64, update.solvedSampleCount, meta.nextTotal, seriesMetaOptions);
      } else {
        track.series.setSolvedSampleCount(update.solvedSampleCount, meta.nextTotal, seriesMetaOptions);
      }

      track.activeExcitationDurationS = meta.activeExcitationDurationS;
      track.terminationKind = meta.terminationKind;
      track.settlingTimeS = meta.settlingTimeS;
      track.truncatedDistanceM = meta.truncatedDistanceM;
      track.divergedAtSample = meta.divergedAtSample;
      track.failureReason = meta.failureReason;
      track.brakeDistM = meta.brakeDistM;
      track.solvedSampleCount = track.series.count;
      track.totalSampleCount = Math.max(track.solvedSampleCount, meta.nextTotal);
      if (update.totalDurationS !== undefined) {
        track.totalDurationS = meta.totalDurationS;
      } else {
        const byCount = track.totalSampleCount > 1 ? (track.totalSampleCount - 1) / track.sampleHz : 0;
        track.totalDurationS = Math.max(track.series.durationSec, byCount);
      }

      const focused = this.getFocusedEpisodeTrack();
      if (focused && focused.id === track.id) {
        this.episodeMarkers = this.buildEpisodeMarkersForTrack(focused);
        for (const lane of this.lanes) {
          lane.renderer?.setEpisodeMarkers(this.episodeMarkers);
        }
      }

      this.syncSharedAutoFollow();
      this.broadcastViewportToAllLanes();
      this.clampCaliperRangeToCurrentData();

      if (focused && focused.id === track.id) {
        if (this.seriesB && this.seriesB.count > 0) {
          if (this.cursorIndex !== null) {
            const clamped = clamp(this.cursorIndex, 0, this.seriesB.count - 1);
            this.applyCursorInternal(clamped, this.cursorPinned, 'programmatic', false);
          } else if (this.lastCursorSimTimeSec !== null) {
            const idx = this.resolveSeriesIndexForSimTime(this.seriesB, this.lastCursorSimTimeSec);
            this.applyCursorInternal(idx, true, 'programmatic', false, this.lastCursorSimTimeSec);
          } else {
            this.syncCompanionRenderersToCursor();
          }
        } else if (this.cursorIndex !== null) {
          this.applyCursorInternal(null, false, 'programmatic', false);
        }
      } else if (this.cursorIndex !== null) {
        this.emitMultiTrackCursorReadout('programmatic');
      }

      const vpChanged = Math.abs(this.sharedViewport.viewStartSec - prevViewport.viewStartSec) > 1e-6
        || Math.abs(this.sharedViewport.viewWindowSec - prevViewport.viewWindowSec) > 1e-6
        || this.sharedViewport.autoFollow !== prevViewport.autoFollow;
      if (vpChanged) {
        this.onViewportChangeCb?.({ ...this.sharedViewport });
      }
      return true;
    } catch (err) {
      this.restoreTrackMetaSnapshot(track, prevTrackMeta);
      track.series.restoreCheckpoint(prevSeriesCheckpoint);
      this.episodeMarkers = prevMarkers;
      this.sharedViewport = prevViewport;
      this.caliperRange = prevCaliperRange;
      for (const lane of this.lanes) {
        lane.renderer?.setEpisodeMarkers(this.episodeMarkers);
      }
      this.syncCaliperRangeToAllLanes();
      this.broadcastViewportToAllLanes();
      this.restoreCursorStateSilent(
        prevCursorIndex,
        prevCursorPinned,
        prevExactCursorTimeSec,
        prevLastCursorSimTimeSec,
      );
      throw err;
    }
  }

  setFocusTrack(trackId: string): MultiTrackCursorReadout | null {
    const activeTracks = this.getActiveEpisodeTracks();
    const target = activeTracks.find((t) => t.id === trackId);
    if (!target) {
      return this.getMultiTrackCursorReadout();
    }
    const prevFocusId = this.focusTrackId;
    const prevCursorViewTime: AlignedViewTimeSec | null =
      this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count
        ? this.getSeriesViewTime(this.seriesB, this.cursorIndex)
        : null;
    const prevCursorSimTime = this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count
      ? this.seriesB.getTimeAt(this.cursorIndex)
      : this.lastCursorSimTimeSec;
    const hadCursor = this.cursorIndex !== null;

    this.focusTrackId = target.id;
    if (this.episodePreview) {
      this.episodePreview.focusTrackId = target.id;
    } else {
      this.committedFocusTrackId = target.id;
    }
    this.seriesB = target.series;
    this.episodeMarkers = this.buildEpisodeMarkersForTrack(target);
    if (activeTracks.length > 1) {
      this.presetEntries = this.buildEpisodePresetEntries();
      this.presetMode = true;
      this.seriesA = activeTracks.find((t) => t.id !== target.id)?.series ?? null;
    } else {
      this.presetEntries = [];
      this.presetMode = false;
      this.seriesA = this.episodePreview ? null : this.episodeBaselineA;
    }

    this.syncDeltaModeAvailability();
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      this.applyEpisodeDisplayToLaneRenderer(lane.renderer);
    }

    this.syncSharedAutoFollow();
    this.broadcastViewportToAllLanes();
    this.clampCaliperRangeToCurrentData();
    this.syncGgOverlays();

    let readout: MultiTrackCursorReadout | null = null;
    if (hadCursor && prevCursorViewTime !== null && this.seriesB.count > 0) {
      const idx = this.resolveSeriesIndexForViewTime(this.seriesB, prevCursorViewTime);
      const origin = this.alignToExcitationTrigger
        ? this.seriesB.getExcitationStartTime()
        : this.seriesB.firstTime;
      const targetSimTime = toSimTimeSec(prevCursorViewTime, origin, true);
      readout = this.applyCursorInternal(idx, this.cursorPinned, 'programmatic', true, targetSimTime);
    } else if (hadCursor && prevCursorSimTime !== null && this.seriesB.count > 0) {
      const idx = this.resolveSeriesIndexForSimTime(this.seriesB, prevCursorSimTime);
      readout = this.applyCursorInternal(idx, this.cursorPinned, 'programmatic', true, prevCursorSimTime);
    } else if (hadCursor && this.seriesB.count === 0) {
      readout = this.applyCursorInternal(null, false, 'programmatic', true);
    } else {
      this.syncCompanionRenderersToCursor();
      readout = this.getMultiTrackCursorReadout();
    }

    if (prevFocusId !== this.focusTrackId) {
      this.onFocusTrackChangeCb?.(this.focusTrackId);
    }
    return readout;
  }

  setSeries(seriesB: OscilloscopeSeries | null, seriesA?: OscilloscopeSeries | null): void {
    this.episodeMode = false;
    this.episodeTracks = [];
    this.episodePreview = null;
    this.committedEpisodeEpoch = null;
    this.discardedPreviewEpoch = null;
    this.committedFocusTrackId = null;
    this.episodeBaselineA = null;
    this.focusTrackId = null;
    this.episodeMarkers = null;
    this.presetMode = false;
    this.presetEntries = [];
    this.seriesB = seriesB;
    if (seriesA !== undefined) this.seriesA = seriesA;
    if (this.explicitAlignPreference === null) {
      this.alignToExcitationTrigger = false;
    }
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      lane.renderer.setSeries(seriesB, seriesA);
      this.syncLaneAlignment(lane.renderer);
    }
    this.syncDeltaModeAvailability();
    this.syncSharedAutoFollow();
    this.broadcastViewportToAllLanes();
    this.clampCaliperRangeToCurrentData();
    this.syncGgOverlays();
    this.syncCompanionRenderersToCursor();
  }

  setPresetSeries(entries: readonly PresetSeriesEntry[]): void {
    this.episodeMode = false;
    this.episodeTracks = [];
    this.episodePreview = null;
    this.committedEpisodeEpoch = null;
    this.discardedPreviewEpoch = null;
    this.committedFocusTrackId = null;
    this.episodeBaselineA = null;
    this.episodeMarkers = null;
    const visible = entries.filter((e) => e.visible !== false).slice(0, WAVEFORM_MAX_PRESETS);
    this.presetEntries = visible;
    this.presetMode = visible.length > 0;
    if (this.presetMode) {
      const focusIdx = Math.max(0, visible.findIndex((e) => e.isFocused));
      this.focusTrackId = visible[focusIdx]?.id ?? null;
      this.seriesB = visible[focusIdx]?.series ?? null;
      this.seriesA = visible.find((_, idx) => idx !== focusIdx)?.series ?? null;
      if (this.explicitAlignPreference === null) {
        this.alignToExcitationTrigger = true;
      }
    } else {
      this.focusTrackId = null;
      this.seriesB = null;
      this.seriesA = null;
      if (this.explicitAlignPreference === null) {
        this.alignToExcitationTrigger = false;
      }
    }
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      lane.renderer.setPresetSeries(visible);
      this.syncLaneAlignment(lane.renderer);
    }
    this.syncDeltaModeAvailability();
    this.syncSharedAutoFollow();
    this.broadcastViewportToAllLanes();
    this.clampCaliperRangeToCurrentData();
    this.syncGgOverlays();
    this.syncCompanionRenderersToCursor();
  }

  setAlignToExcitationTrigger(enabled: boolean): void {
    this.explicitAlignPreference = enabled;
    this.alignToExcitationTrigger = enabled;
    if (this.episodeMode) {
      this.episodeMarkers = this.buildEpisodeMarkersForTrack(this.getFocusedEpisodeTrack());
    }
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      lane.renderer.setAlignToExcitationTrigger(enabled);
      if (this.episodeMode) {
        lane.renderer.setEpisodeMarkers(this.episodeMarkers);
      }
    }
    this.syncSharedAutoFollow();
    this.broadcastViewportToAllLanes();
    this.clampCaliperRangeToCurrentData();
  }

  setDeltaMode(
    enabled: boolean,
    options?: { presetAIndex?: number; presetBIndex?: number },
  ): void {
    this.deltaConfig = {
      enabled,
      presetAIndex: options?.presetAIndex ?? this.deltaConfig.presetAIndex,
      presetBIndex: options?.presetBIndex ?? this.deltaConfig.presetBIndex,
    };
    for (const lane of this.lanes) {
      lane.renderer?.setDeltaMode(enabled, options);
    }
  }

  getDeltaModeConfig(): Readonly<DeltaModeConfig> {
    return this.deltaConfig;
  }

  setUnits(units: ForceUnit): void {
    this.units = units;
    for (const lane of this.lanes) {
      lane.renderer?.setUnits(units);
    }
  }

  setCaliperRange(t1: number | null, t2: number | null): void {
    if (t1 === null || t2 === null || !Number.isFinite(t1) || !Number.isFinite(t2)) {
      this.caliperRange = null;
      for (const lane of this.lanes) {
        lane.renderer?.setCaliperRange(null, null);
      }
      return;
    }
    let lo = Math.min(t1, t2);
    let hi = Math.max(t1, t2);
    const bounds = this.getDataTimeBounds();
    if (bounds) {
      lo = clamp(lo, bounds.minT, bounds.maxT);
      hi = clamp(hi, bounds.minT, bounds.maxT);
    }
    this.caliperRange = { t1: Math.min(lo, hi), t2: Math.max(lo, hi) };
    for (const lane of this.lanes) {
      lane.renderer?.setCaliperRange(this.caliperRange.t1, this.caliperRange.t2);
    }
  }

  getCaliperRange(): CaliperRange | null {
    return this.caliperRange;
  }

  getLaneCaliperStats(laneId: string): CaliperIntervalStats | null {
    const lane = this.lanes.find((l) => l.id === laneId);
    if (!lane) return null;
    if (lane.renderer) return lane.renderer.getCaliperStats();
    if (!this.caliperRange || !this.seriesB || this.seriesB.count === 0) return null;
    return computeCaliperIntervalStats(
      this.seriesB,
      lane.channelGroup,
      this.caliperRange.t1,
      this.caliperRange.t2,
      {
        units: this.units,
        aligned: this.alignToExcitationTrigger,
      },
    );
  }

  getSharedViewport(): TimeViewportState {
    this.syncSharedAutoFollow();
    return { ...this.sharedViewport };
  }

  zoomBy(factor: number, anchorNormX = 0.5): TimeViewportState {
    if (this._suspended) return { ...this.sharedViewport };
    this.syncSharedAutoFollow();
    const domain = this.getTimeDomain();
    this.sharedViewport = zoomTimeWindow(this.sharedViewport, factor, anchorNormX, domain.totalDurationSec, domain.minTimeSec);
    this.broadcastViewportToAllLanes();
    this.onViewportChangeCb?.({ ...this.sharedViewport });
    return { ...this.sharedViewport };
  }

  zoomIn(anchorNormX = 0.5): TimeViewportState {
    return this.zoomBy(0.65, anchorNormX);
  }

  zoomOut(anchorNormX = 0.5): TimeViewportState {
    return this.zoomBy(1 / 0.65, anchorNormX);
  }

  panByFraction(deltaNormX: number): TimeViewportState {
    if (this._suspended) return { ...this.sharedViewport };
    this.syncSharedAutoFollow();
    const domain = this.getTimeDomain();
    this.sharedViewport = panTimeWindow(this.sharedViewport, deltaNormX, domain.totalDurationSec, domain.minTimeSec);
    this.broadcastViewportToAllLanes();
    this.onViewportChangeCb?.({ ...this.sharedViewport });
    return { ...this.sharedViewport };
  }

  setTimeWindow(startSec: number, windowSec: number, autoFollow = false): TimeViewportState {
    if (this._suspended) return { ...this.sharedViewport };
    const domain = this.getTimeDomain();
    const maxWin = Math.max(
      WAVEFORM_MIN_WINDOW_SEC,
      Math.min(WAVEFORM_MAX_WINDOW_SEC, domain.totalDurationSec),
    );
    const safeWin = Number.isFinite(windowSec) ? windowSec : maxWin;
    const win = clamp(safeWin, WAVEFORM_MIN_WINDOW_SEC, maxWin);
    const maxStart = domain.minTimeSec + Math.max(0, domain.totalDurationSec - win);
    const safeStart = Number.isFinite(startSec) ? startSec : domain.minTimeSec;
    this.sharedViewport = {
      viewStartSec: clamp(safeStart, domain.minTimeSec, maxStart),
      viewWindowSec: win,
      autoFollow,
    };
    this.broadcastViewportToAllLanes();
    this.onViewportChangeCb?.({ ...this.sharedViewport });
    return { ...this.sharedViewport };
  }

  resetView(): TimeViewportState {
    if (this._suspended) return { ...this.sharedViewport };
    const domain = this.getTimeDomain();
    this.sharedViewport = {
      viewStartSec: domain.minTimeSec,
      viewWindowSec: clamp(domain.totalDurationSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC),
      autoFollow: true,
    };
    this.broadcastViewportToAllLanes();
    this.onViewportChangeCb?.({ ...this.sharedViewport });
    return { ...this.sharedViewport };
  }

  getCursorIndex(): number | null {
    return this.cursorIndex;
  }

  getCursorTimeSec(): number | null {
    if (this.exactCursorTimeSec !== null && Number.isFinite(this.exactCursorTimeSec)) {
      return this.exactCursorTimeSec;
    }
    if (this.cursorIndex === null || !this.seriesB || this.cursorIndex < 0 || this.cursorIndex >= this.seriesB.count) {
      return null;
    }
    return this.seriesB.getTimeAt(this.cursorIndex);
  }

  private resolveSeriesIndexForSimTime(series: OscilloscopeSeries, tSim: number): number {
    if (series.count === 0) return -1;
    const idx = series.findNearestIndexByTime(tSim);
    return idx >= 0 ? clamp(idx, 0, series.count - 1) : 0;
  }

  private resolveSeriesIndexForViewTime(
    series: OscilloscopeSeries,
    tView: AlignedViewTimeSec,
  ): number {
    if (series.count === 0) return -1;
    const idx = this.alignToExcitationTrigger
      ? series.findNearestIndexByAlignedTime(tView)
      : series.findNearestIndexByRelTime(tView);
    return idx >= 0 ? clamp(idx, 0, series.count - 1) : 0;
  }

  private isSeriesViewTimeInRange(
    series: OscilloscopeSeries,
    tView: number,
    sampleHzOverride?: number,
  ): boolean {
    if (series.count === 0 || !Number.isFinite(tView)) return false;
    const startViewTime = this.getSeriesViewTime(series, 0);
    const endViewTime = this.getSeriesViewTime(series, series.count - 1);
    const hz =
      sampleHzOverride !== undefined && Number.isFinite(sampleHzOverride) && sampleHzOverride > 0
        ? sampleHzOverride
        : series.sampleHz > 0
          ? series.sampleHz
          : 100;
    const halfStep = 0.5 / hz;
    return tView >= startViewTime - halfStep && tView <= endViewTime + halfStep;
  }

  private buildOutOfRangeTrackReadout(meta: {
    id: string;
    label: string;
    color: string;
    series: OscilloscopeSeries;
    solvedSampleCount: number;
    totalSampleCount: number;
  }): EpisodeTrackCursorReadout {
    const laneReadouts: Record<string, ChannelCursorReadout | null> = {};
    for (const lane of this.lanes) {
      laneReadouts[lane.id] = null;
    }
    const endViewTimeSec =
      meta.series.count > 0 ? this.getSeriesViewTime(meta.series, meta.series.count - 1) : Number.NaN;
    return {
      trackId: meta.id,
      label: meta.label,
      color: meta.color,
      isFocused: false,
      outOfRange: true,
      sampleIndex: -1,
      t: Number.NaN,
      tRel: Number.NaN,
      tAligned: Number.NaN,
      ...(Number.isFinite(endViewTimeSec) ? { endViewTimeSec } : {}),
      solvedSampleCount: meta.solvedSampleCount,
      totalSampleCount: meta.totalSampleCount,
      laneReadouts,
      ggPoint: null,
      frictionCorners: null,
    };
  }

  private buildTrackReadoutAt(
    meta: {
      id: string;
      label: string;
      color: string;
      isFocused: boolean;
      series: OscilloscopeSeries;
      solvedSampleCount: number;
      totalSampleCount: number;
      baseline?: OscilloscopeSeries | null;
    },
    sampleIndex: number,
  ): EpisodeTrackCursorReadout {
    const s = meta.series;
    const idx = clamp(sampleIndex, 0, s.count - 1);
    const laneReadouts: Record<string, ChannelCursorReadout | null> = {};
    for (const lane of this.lanes) {
      laneReadouts[lane.id] = s.getChannelReadoutAt(lane.channelGroup, idx, this.units, meta.baseline, {
        aligned: this.alignToExcitationTrigger,
      });
    }
    const endViewTimeSec = this.getSeriesViewTime(s, s.count - 1);
    return {
      trackId: meta.id,
      label: meta.label,
      color: meta.color,
      isFocused: meta.isFocused,
      outOfRange: false,
      sampleIndex: idx,
      t: s.getTimeAt(idx),
      tRel: s.getRelativeTimeAt(idx),
      tAligned: s.getAlignedTimeAt(idx),
      endViewTimeSec,
      solvedSampleCount: meta.solvedSampleCount,
      totalSampleCount: meta.totalSampleCount,
      laneReadouts,
      ggPoint: extractGgPointAtIndex(s, idx),
      frictionCorners: extractFrictionCornersAtIndex(s, idx),
    };
  }

  getMultiTrackCursorReadout(): MultiTrackCursorReadout | null {
    if (this.cursorIndex === null || !this.seriesB || this.seriesB.count === 0) {
      return null;
    }
    const primaryIdx = clamp(this.cursorIndex, 0, this.seriesB.count - 1);
    const timeSec = this.getSeriesViewTime(this.seriesB, primaryIdx);
    const simTimeSec = this.seriesB.getTimeAt(primaryIdx);

    const trackReadouts: EpisodeTrackCursorReadout[] = [];
    let primary: EpisodeTrackCursorReadout | null = null;

    if (this.episodeMode) {
      const activeTracks = this.getActiveEpisodeTracks();
      if (activeTracks.length > 0) {
        const focused = this.getFocusedEpisodeTrack();
        const singleBaselineRaw = !this.episodePreview && activeTracks.length <= 1 ? this.episodeBaselineA : null;
        const singleBaseline =
          singleBaselineRaw && this.isSeriesViewTimeInRange(singleBaselineRaw, timeSec)
            ? singleBaselineRaw
            : null;
        for (const track of activeTracks) {
          if (track.series.count === 0) continue;
          const isFocused = focused !== null && track.id === focused.id;
          if (!isFocused && !this.isSeriesViewTimeInRange(track.series, timeSec, track.sampleHz)) {
            trackReadouts.push(
              this.buildOutOfRangeTrackReadout({
                id: track.id,
                label: track.label,
                color: track.color,
                series: track.series,
                solvedSampleCount: track.series.count,
                totalSampleCount: Math.max(track.series.count, track.totalSampleCount),
              }),
            );
            continue;
          }
          const tIdx = isFocused
            ? primaryIdx
            : this.resolveSeriesIndexForViewTime(track.series, timeSec);
          if (tIdx < 0) continue;
          const peerBaseline = !isFocused && focused && focused.series.count > 0 ? focused.series : null;
          const ro = this.buildTrackReadoutAt(
            {
              id: track.id,
              label: track.label,
              color: track.color,
              isFocused,
              series: track.series,
              solvedSampleCount: track.series.count,
              totalSampleCount: Math.max(track.series.count, track.totalSampleCount),
              baseline: isFocused ? singleBaseline : peerBaseline,
            },
            tIdx,
          );
          trackReadouts.push(ro);
          if (isFocused) primary = ro;
        }
      }
    } else if (this.presetMode && this.presetEntries.length > 0) {
      const focusIdx = Math.max(0, this.presetEntries.findIndex((e) => e.isFocused));
      const focusedEntry = this.presetEntries[focusIdx] ?? null;
      for (let i = 0; i < this.presetEntries.length; i += 1) {
        const entry = this.presetEntries[i]!;
        if (entry.series.count === 0) continue;
        const isFocused = i === focusIdx;
        const spec = PRESET_OVERLAY_PALETTE[i % PRESET_OVERLAY_PALETTE.length]!;
        if (!isFocused && !this.isSeriesViewTimeInRange(entry.series, timeSec)) {
          trackReadouts.push(
            this.buildOutOfRangeTrackReadout({
              id: entry.id,
              label: entry.label,
              color: entry.color ?? spec.color,
              series: entry.series,
              solvedSampleCount: entry.series.count,
              totalSampleCount: entry.series.totalSampleCount,
            }),
          );
          continue;
        }
        const tIdx = isFocused
          ? primaryIdx
          : this.resolveSeriesIndexForViewTime(entry.series, timeSec);
        if (tIdx < 0) continue;
        const peerBaseline = !isFocused && focusedEntry && focusedEntry.series.count > 0 ? focusedEntry.series : null;
        const ro = this.buildTrackReadoutAt(
          {
            id: entry.id,
            label: entry.label,
            color: entry.color ?? spec.color,
            isFocused,
            series: entry.series,
            solvedSampleCount: entry.series.count,
            totalSampleCount: entry.series.totalSampleCount,
            baseline: isFocused ? null : peerBaseline,
          },
          tIdx,
        );
        trackReadouts.push(ro);
        if (isFocused) primary = ro;
      }
    } else {
      const activeBaseline =
        this.seriesA && this.isSeriesViewTimeInRange(this.seriesA, timeSec)
          ? this.seriesA
          : null;
      const ro = this.buildTrackReadoutAt(
        {
          id: 'active',
          label: 'Active',
          color: PRESET_OVERLAY_PALETTE[0].color,
          isFocused: true,
          series: this.seriesB,
          solvedSampleCount: this.seriesB.count,
          totalSampleCount: this.seriesB.totalSampleCount,
          baseline: activeBaseline,
        },
        primaryIdx,
      );
      trackReadouts.push(ro);
      primary = ro;
    }

    return {
      timeSec,
      simTimeSec,
      sampleIndex: primaryIdx,
      focusTrackId: this.focusTrackId ?? primary?.trackId ?? null,
      primary,
      tracks: trackReadouts,
      frictionCorners: primary?.frictionCorners ?? extractFrictionCornersAtIndex(this.seriesB, primaryIdx),
      ggPoint: primary?.ggPoint ?? extractGgPointAtIndex(this.seriesB, primaryIdx),
    };
  }

  private emitMultiTrackCursorReadout(source: CursorChangeSource): MultiTrackCursorReadout | null {
    const readout = this.getMultiTrackCursorReadout();
    this.onMultiTrackCursorReadoutCb?.(readout, source);
    return readout;
  }

  private applyCursorInternal(
    sampleIndex: number | null,
    pinned: boolean,
    source: CursorChangeSource,
    notifyStandardCursorCb: boolean,
    exactSimTimeSec?: number,
  ): MultiTrackCursorReadout | null {
    if (this._suspended && (source === 'pointer' || source === 'drag' || source === 'keyboard')) {
      return this.getMultiTrackCursorReadout();
    }
    if (sampleIndex === null || !Number.isFinite(sampleIndex) || !this.seriesB || this.seriesB.count === 0) {
      this.cursorIndex = null;
      this.cursorPinned = false;
      if (sampleIndex === null) {
        this.exactCursorTimeSec = null;
        this.lastCursorSimTimeSec = null;
      }
      for (const lane of this.lanes) {
        lane.renderer?.setCursorIndex(null, false);
      }
      this.syncCompanionRenderersToCursor();
      if (notifyStandardCursorCb) {
        this.onCursorChangeCb?.(null, null, source);
      }
      return this.emitMultiTrackCursorReadout(source);
    }
    const clamped = clamp(Math.round(sampleIndex), 0, this.seriesB.count - 1);
    this.cursorIndex = clamped;
    this.cursorPinned = pinned;
    const minSimT = this.seriesB.getTimeAt(0);
    const maxSimT = this.seriesB.getTimeAt(this.seriesB.count - 1);
    const sampleSimT = this.seriesB.getTimeAt(clamped);
    const resolvedSimT = exactSimTimeSec !== undefined && Number.isFinite(exactSimTimeSec)
      ? clamp(exactSimTimeSec, minSimT, maxSimT)
      : sampleSimT;
    this.exactCursorTimeSec = resolvedSimT;
    this.lastCursorSimTimeSec = resolvedSimT;
    for (const lane of this.lanes) {
      lane.renderer?.setCursorIndex(clamped, pinned);
    }
    this.syncCompanionRenderersToCursor();
    if (notifyStandardCursorCb) {
      this.onCursorChangeCb?.(clamped, this.seriesB.getTimeAt(clamped), source);
    }
    return this.emitMultiTrackCursorReadout(source);
  }

  setCursorIndex(sampleIndex: number | null, pinned = true, source: CursorChangeSource = 'programmatic'): void {
    this.applyCursorInternal(sampleIndex, pinned, source, true);
  }

  setCursorSample(
    sampleIndex: number | null,
    options?: { pinned?: boolean; source?: CursorChangeSource },
  ): MultiTrackCursorReadout | null {
    return this.applyCursorInternal(
      sampleIndex,
      options?.pinned ?? true,
      options?.source ?? 'programmatic',
      true,
    );
  }

  setCursorViewTime(
    tView: AlignedViewTimeSec | number | null,
    pinned = true,
    source: CursorChangeSource = 'programmatic',
  ): void {
    if (tView === null || Number.isNaN(tView) || !this.seriesB || this.seriesB.count === 0) {
      this.applyCursorInternal(null, false, source, true);
      return;
    }
    const idx = this.resolveSeriesIndexForViewTime(this.seriesB, asAlignedViewTimeSec(tView));
    if (idx >= 0) {
      const origin = this.alignToExcitationTrigger ? this.seriesB.getExcitationStartTime() : this.seriesB.firstTime;
      this.applyCursorInternal(idx, pinned, source, true, origin + tView);
    }
  }

  setCursorTime(
    tSec: number | null,
    options?: { pinned?: boolean; source?: CursorChangeSource },
  ): MultiTrackCursorReadout | null {
    const source = options?.source ?? 'programmatic';
    const pinned = options?.pinned ?? true;
    if (tSec === null || Number.isNaN(tSec) || !this.seriesB || this.seriesB.count === 0) {
      return this.applyCursorInternal(null, false, source, true);
    }
    const idx = this.resolveSeriesIndexForSimTime(this.seriesB, tSec);
    if (idx < 0) {
      return this.applyCursorInternal(null, false, source, true);
    }
    return this.applyCursorInternal(idx, pinned, source, true, tSec);
  }

  normalizeAnchor(
    anchor: KeypointAnchor,
    options?: { dropOutOfBounds?: boolean },
  ): KeypointAnchor | null {
    const firstVp = this.lanes.find((l) => l.renderer)?.renderer?.getViewportSnapshot();
    return normalizeKeypointAnchor(anchor, this.seriesB, {
      viewport: firstVp ?? {
        viewStartSec: this.sharedViewport.viewStartSec,
        viewWindowSec: this.sharedViewport.viewWindowSec,
        yMin: 0,
        yMax: 100,
        plotRect: { x: 44, y: 10, width: 586, height: 168 },
        alignToExcitationTrigger: this.alignToExcitationTrigger,
      },
      aligned: this.alignToExcitationTrigger,
      playbackPaused: this.playbackPaused,
      cursorTimeSec: this.getCursorTimeSec(),
      suspended: this._suspended,
      ...(options?.dropOutOfBounds !== undefined ? { dropOutOfBounds: options.dropOutOfBounds } : {}),
    });
  }

  setHoverNormX(normX: number | null): void {
    if (this._suspended) return;
    this.hoverNormX = normX === null || !Number.isFinite(normX) ? null : clamp(normX, 0, 1);
    for (const lane of this.lanes) {
      lane.renderer?.setHoverNormX(this.hoverNormX);
    }
  }

  selectKeypoint(anchor: KeypointAnchor): boolean {
    if (this._disposed || this._suspended) return false;
    const normalized = this.normalizeAnchor(anchor);
    if (!normalized) return false;
    this.syncSharedAutoFollow();
    const viewEnd = this.sharedViewport.viewStartSec + this.sharedViewport.viewWindowSec;
    if (normalized.timeSec < this.sharedViewport.viewStartSec || normalized.timeSec > viewEnd) {
      const targetStart = normalized.timeSec - this.sharedViewport.viewWindowSec * 0.5;
      this.setTimeWindow(targetStart, this.sharedViewport.viewWindowSec, false);
    }
    this.applyCursorInternal(normalized.sampleIndex, true, 'programmatic', true, normalized.simTimeSec);
    this.renderAll();
    const emitted: KeypointAnchor = {
      ...normalized,
      active: this.isAnchorAligned(normalized),
    };
    this.onSeekFlagCb?.(normalized.simTimeSec, emitted);
    this.onSelectKeypointCb?.(emitted, normalized.simTimeSec);
    this.onJumpToFrameCb?.(normalized.sampleIndex, normalized.simTimeSec, emitted);
    return true;
  }

  seekToFlag(anchor: KeypointAnchor): boolean {
    return this.selectKeypoint(anchor);
  }

  jumpToAnchor(anchor: KeypointAnchor): void {
    this.selectKeypoint(anchor);
  }

  resizeLane(laneId: string, width: number, height: number, dpr = 1): void {
    const lane = this.lanes.find((l) => l.id === laneId);
    lane?.renderer?.resize(width, height, dpr);
  }

  resizeFrictionCircles(width: number, height: number, dpr = 1): void {
    if (this._disposed) return;
    this.frictionCirclesRenderer?.resize(width, height, dpr);
  }

  resizeGgDiagram(width: number, height: number, dpr = 1): void {
    if (this._disposed) return;
    this.ggDiagramRenderer?.resize(width, height, dpr);
  }

  resizeAll(width: number, totalHeight: number, dpr = 1): void {
    if (this.lanes.length === 0) return;
    let totalWeight = 0;
    for (const l of this.lanes) totalWeight += l.heightWeight;
    for (const l of this.lanes) {
      const h = Math.max(64, Math.floor((totalHeight * l.heightWeight) / Math.max(1e-6, totalWeight)));
      l.renderer?.resize(width, h, dpr);
    }
  }

  renderAll(): void {
    if (this._disposed) return;
    this.syncSharedAutoFollow();
    this.renderingAll = true;
    this.syncingViewport = true;
    try {
      for (const lane of this.lanes) {
        if (!lane.renderer) continue;
        lane.renderer.applySynchronizedViewport(this.sharedViewport, false);
        lane.renderer.render();
      }
      if (this.frictionCirclesRenderer && !this.frictionCirclesRenderer.disposed) {
        this.frictionCirclesRenderer.render();
      }
      if (this.ggDiagramRenderer && !this.ggDiagramRenderer.disposed) {
        this.ggDiagramRenderer.render();
      }
    } finally {
      this.syncingViewport = false;
      this.renderingAll = false;
    }
  }

  getLaneAnnotations(laneId: string): KeypointAnnotationResult {
    const lane = this.lanes.find((l) => l.id === laneId);
    if (!lane) {
      return detectKeypointsAndBands(null);
    }
    const vp = lane.renderer?.getViewportSnapshot();
    return detectKeypointsAndBands(this.seriesB, {
      channelGroupId: lane.channelGroup,
      viewport: vp ?? undefined,
      units: this.units,
      aligned: this.alignToExcitationTrigger,
      playbackPaused: this.playbackPaused,
      cursorTimeSec: this.getCursorTimeSec(),
      suspended: this._suspended,
    });
  }

  getLaneSnapshots(options?: GetLaneSnapshotsOptions): readonly OscilloscopeLaneSnapshot[] {
    const includeAnnotations = options?.includeAnnotations !== false;
    const includeTrackReadouts = options?.includeTrackReadouts !== false;
    const multiReadout = includeTrackReadouts && this.episodeMode
      ? this.getMultiTrackCursorReadout()
      : null;
    const cursorViewTime =
      this.seriesB && this.cursorIndex !== null && this.cursorIndex < this.seriesB.count
        ? this.getSeriesViewTime(this.seriesB, this.cursorIndex)
        : null;
    const alignmentTimeSec = includeAnnotations ? this.getCursorTimeSec() : null;
    const seriesATrack = this.episodeMode && this.seriesA
      ? this.getActiveEpisodeTracks().find((t) => t.series === this.seriesA)
      : undefined;
    const activeSeriesA =
      this.seriesA && cursorViewTime !== null && this.isSeriesViewTimeInRange(this.seriesA, cursorViewTime, seriesATrack?.sampleHz)
        ? this.seriesA
        : null;
    return this.lanes.map((lane, index) => {
      const vp = lane.renderer ? lane.renderer.getViewportSnapshot() : null;
      const readout = this.seriesB && this.cursorIndex !== null && this.cursorIndex < this.seriesB.count
        ? this.seriesB.getChannelReadoutAt(lane.channelGroup, this.cursorIndex, this.units, activeSeriesA, {
            aligned: this.alignToExcitationTrigger,
          })
        : null;
      const annotations = includeAnnotations
        ? detectKeypointsAndBands(this.seriesB, {
            channelGroupId: lane.channelGroup,
            viewport: vp ?? undefined,
            units: this.units,
            aligned: this.alignToExcitationTrigger,
            playbackPaused: this.playbackPaused,
            cursorTimeSec: alignmentTimeSec,
            suspended: this._suspended,
          })
        : emptyLaneAnnotations(lane.channelGroup);
      let trackReadouts: Record<string, ChannelCursorReadout | null> | undefined;
      if (multiReadout) {
        trackReadouts = {};
        for (const tr of multiReadout.tracks) {
          trackReadouts[tr.trackId] = tr.laneReadouts[lane.id] ?? null;
        }
      }
      return {
        id: lane.id,
        index,
        channelGroup: lane.channelGroup,
        mounted: lane.renderer !== null,
        suspended: this._suspended,
        heightWeight: lane.heightWeight,
        viewport: vp,
        cursorReadout: readout,
        annotations,
        ...(this.focusTrackId !== null ? { focusTrackId: this.focusTrackId } : {}),
        ...(trackReadouts !== undefined ? { trackReadouts } : {}),
      };
    });
  }

  getPerfStats(): MultiLanePerfSummary {
    const perLane: Record<string, OscilloscopePerfStats> = {};
    let mountedCount = 0;
    let totalRenderCount = 0;
    let maxLaneCpuP95Ms = 0;
    let sumLaneCpuLastMs = 0;
    for (const lane of this.lanes) {
      if (!lane.renderer) continue;
      mountedCount += 1;
      const stats = lane.renderer.getPerfStats();
      perLane[lane.id] = stats;
      totalRenderCount += stats.renderCount;
      if (stats.cpuMs.p95 > maxLaneCpuP95Ms) maxLaneCpuP95Ms = stats.cpuMs.p95;
      sumLaneCpuLastMs += stats.cpuMs.last;
    }
    return {
      laneCount: this.lanes.length,
      mountedCount,
      totalRenderCount,
      maxLaneCpuP95Ms,
      sumLaneCpuLastMs,
      perLane,
    };
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    for (const lane of this.lanes) {
      this.teardownLaneRenderer(lane);
    }
    this.lanes.length = 0;
    this.seriesB = null;
    this.seriesA = null;
    this.presetEntries = [];
    this.episodeTracks = [];
    this.episodePreview = null;
    this.committedEpisodeEpoch = null;
    this.discardedPreviewEpoch = null;
    this.committedFocusTrackId = null;
    this.episodeBaselineA = null;
    this.episodeMarkers = null;
    this.focusTrackId = null;
    this.episodeMode = false;
    this.frictionCirclesRenderer = null;
    this.ggDiagramRenderer = null;
  }
}
