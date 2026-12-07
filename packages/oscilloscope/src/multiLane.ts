import {
  DEFAULT_WORKSTATION_LANE_GROUPS,
  OSCILLOSCOPE_CAPACITY,
  type ChannelCursorReadout,
  type ForceUnit,
  type OscilloscopeChannelGroupId,
  type OscilloscopeSeries,
} from './series';
import {
  type CaliperIntervalStats,
} from './summary';
import {
  detectKeypointsAndBands,
  type KeypointAnchor,
  type KeypointAnnotationResult,
} from './keypoints';
import {
  WAVEFORM_MAX_WINDOW_SEC,
  WAVEFORM_MIN_WINDOW_SEC,
  WaveformRenderer,
  panTimeWindow,
  zoomTimeWindow,
  type CaliperRange,
  type CursorChangeSource,
  type DeltaModeConfig,
  type PresetSeriesEntry,
  type TimeViewportState,
  type WaveformPlotPadding,
  type WaveformViewportSnapshot,
} from './waveform';
import type { OscilloscopePerfStats } from './perf';

export const MULTI_LANE_MIN_LANES = 1 as const;
export const MULTI_LANE_MAX_LANES = 6 as const;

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
  readonly heightWeight: number;
  readonly viewport: WaveformViewportSnapshot | null;
  readonly cursorReadout: ChannelCursorReadout | null;
  readonly annotations: KeypointAnnotationResult;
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
  readonly onViewportChange?: (viewport: TimeViewportState) => void;
  readonly onCursorChange?: (sampleIndex: number | null, timeSec: number | null, source: CursorChangeSource) => void;
  readonly onHoverChange?: (sampleIndex: number | null, timeSec: number | null, normX: number | null) => void;
  readonly onJumpToFrame?: (sampleIndex: number, simTimeSec: number, anchor: KeypointAnchor) => void;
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

/**
 * Full-height synchronized multi-lane oscilloscope stack managing `1..6` vertically
 * stacked lanes sharing the exact same synchronized time window `[tStart, tEnd]`,
 * single continuous vertical cursor, dual-cursor caliper `[t1, t2]`, multi-preset
 * overlays, `Delta y(t)` difference mode, and keypoint/departure auto-annotations.
 */
export class MultiLaneOscilloscope {
  private readonly capacity: number;
  private readonly padding: Partial<WaveformPlotPadding> | undefined;
  private readonly backgroundColor: readonly [number, number, number, number] | undefined;

  private readonly lanes: InternalLane[] = [];
  private nextLaneSeq = 1;
  private _disposed = false;

  private seriesB: OscilloscopeSeries | null = null;
  private seriesA: OscilloscopeSeries | null = null;
  private presetEntries: readonly PresetSeriesEntry[] = [];
  private presetMode = false;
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
  private hoverNormX: number | null = null;
  private syncingViewport = false;
  private renderingAll = false;

  private onViewportChangeCb?: MultiLaneOscilloscopeOptions['onViewportChange'];
  private onCursorChangeCb?: MultiLaneOscilloscopeOptions['onCursorChange'];
  private onHoverChangeCb?: MultiLaneOscilloscopeOptions['onHoverChange'];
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
    this.onViewportChangeCb = options.onViewportChange;
    this.onCursorChangeCb = options.onCursorChange;
    this.onHoverChangeCb = options.onHoverChange;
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

  /** Dynamically adds a lane (up to `MULTI_LANE_MAX_LANES = 6`). Returns the new lane id or null if full. */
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

  /** Dynamically removes a lane (maintains at least `MULTI_LANE_MIN_LANES = 1`). */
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
    lane.channelGroup = groupId;
    lane.renderer?.setChannelGroup(groupId);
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
    if (this.presetMode) {
      renderer.setPresetSeries(this.presetEntries);
    } else {
      renderer.setSeries(this.seriesB, this.seriesA);
    }
    this.syncLaneAlignment(renderer);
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
  }

  /**
   * Mounts a `WaveformRenderer` onto `canvas` for `laneId`, wiring shared time-window
   * and continuous vertical cursor synchronization across all mounted lanes.
   */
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
        this.cursorIndex = sampleIndex;
        this.cursorPinned = sampleIndex !== null;
        for (const other of this.lanes) {
          if (other.id !== lane.id && other.renderer) {
            other.renderer.setCursorIndex(sampleIndex, this.cursorPinned);
            if (!this.renderingAll) {
              other.renderer.render();
            }
          }
        }
        this.onCursorChangeCb?.(sampleIndex, timeSec, source);
      },
      onHoverChange: (sampleIndex, timeSec) => {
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

  private getTimeDomain(): { minTimeSec: number; maxTimeSec: number; totalDurationSec: number } {
    const active: OscilloscopeSeries[] = [];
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
        if (s.durationSec > maxDur) maxDur = s.durationSec;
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
    if (this.sharedViewport.autoFollow) {
      this.sharedViewport.viewStartSec = domain.minTimeSec;
      this.sharedViewport.viewWindowSec = clamp(domain.totalDurationSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
    } else {
      const win = clamp(this.sharedViewport.viewWindowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
      const maxStart = domain.minTimeSec + Math.max(0, Math.max(domain.totalDurationSec, win) - win);
      this.sharedViewport.viewWindowSec = win;
      this.sharedViewport.viewStartSec = clamp(this.sharedViewport.viewStartSec, domain.minTimeSec, maxStart);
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

  setSeries(seriesB: OscilloscopeSeries | null, seriesA?: OscilloscopeSeries | null): void {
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
    this.syncSharedAutoFollow();
    this.broadcastViewportToAllLanes();
  }

  setPresetSeries(entries: readonly PresetSeriesEntry[]): void {
    const visible = entries.filter((e) => e.visible !== false).slice(0, 4);
    this.presetEntries = visible;
    this.presetMode = visible.length > 0;
    if (this.presetMode) {
      this.seriesB = visible[0]?.series ?? null;
      this.seriesA = visible[1]?.series ?? null;
      if (this.explicitAlignPreference === null) {
        this.alignToExcitationTrigger = true;
      }
    } else {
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
    this.syncSharedAutoFollow();
    this.broadcastViewportToAllLanes();
  }

  setAlignToExcitationTrigger(enabled: boolean): void {
    this.explicitAlignPreference = enabled;
    this.alignToExcitationTrigger = enabled;
    for (const lane of this.lanes) {
      lane.renderer?.setAlignToExcitationTrigger(enabled);
    }
    this.syncSharedAutoFollow();
    this.broadcastViewportToAllLanes();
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
    } else {
      this.caliperRange = { t1: Math.min(t1, t2), t2: Math.max(t1, t2) };
    }
    for (const lane of this.lanes) {
      lane.renderer?.setCaliperRange(t1, t2);
    }
  }

  getCaliperRange(): CaliperRange | null {
    return this.caliperRange;
  }

  getLaneCaliperStats(laneId: string): CaliperIntervalStats | null {
    const lane = this.lanes.find((l) => l.id === laneId);
    if (!lane || !lane.renderer) return null;
    return lane.renderer.getCaliperStats();
  }

  getSharedViewport(): TimeViewportState {
    this.syncSharedAutoFollow();
    return { ...this.sharedViewport };
  }

  zoomBy(factor: number, anchorNormX = 0.5): TimeViewportState {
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
    this.syncSharedAutoFollow();
    const domain = this.getTimeDomain();
    this.sharedViewport = panTimeWindow(this.sharedViewport, deltaNormX, domain.totalDurationSec, domain.minTimeSec);
    this.broadcastViewportToAllLanes();
    this.onViewportChangeCb?.({ ...this.sharedViewport });
    return { ...this.sharedViewport };
  }

  setTimeWindow(startSec: number, windowSec: number, autoFollow = false): TimeViewportState {
    const domain = this.getTimeDomain();
    const win = clamp(windowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
    const maxStart = domain.minTimeSec + Math.max(0, Math.max(domain.totalDurationSec, win) - win);
    this.sharedViewport = {
      viewStartSec: clamp(startSec, domain.minTimeSec, maxStart),
      viewWindowSec: win,
      autoFollow,
    };
    this.broadcastViewportToAllLanes();
    this.onViewportChangeCb?.({ ...this.sharedViewport });
    return { ...this.sharedViewport };
  }

  resetView(): TimeViewportState {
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

  setCursorIndex(sampleIndex: number | null, pinned = true, source: CursorChangeSource = 'programmatic'): void {
    if (sampleIndex === null || !this.seriesB || this.seriesB.count === 0) {
      this.cursorIndex = null;
      this.cursorPinned = false;
      for (const lane of this.lanes) {
        lane.renderer?.setCursorIndex(null, false);
      }
      this.onCursorChangeCb?.(null, null, source);
      return;
    }
    const clamped = clamp(Math.round(sampleIndex), 0, this.seriesB.count - 1);
    this.cursorIndex = clamped;
    this.cursorPinned = pinned;
    for (const lane of this.lanes) {
      lane.renderer?.setCursorIndex(clamped, pinned);
    }
    this.onCursorChangeCb?.(clamped, this.seriesB.getTimeAt(clamped), source);
  }

  setCursorViewTime(tView: number | null, pinned = true, source: CursorChangeSource = 'programmatic'): void {
    if (tView === null || !this.seriesB || this.seriesB.count === 0) {
      this.setCursorIndex(null, false, source);
      return;
    }
    const idx = this.alignToExcitationTrigger
      ? this.seriesB.findNearestIndexByAlignedTime(tView)
      : this.seriesB.findNearestIndexByRelTime(tView);
    if (idx >= 0) {
      this.setCursorIndex(idx, pinned, source);
    }
  }

  setHoverNormX(normX: number | null): void {
    this.hoverNormX = normX === null ? null : clamp(normX, 0, 1);
    for (const lane of this.lanes) {
      lane.renderer?.setHoverNormX(this.hoverNormX);
    }
  }

  /**
   * Click-to-jump-frame freeze: snaps the shared vertical cursor across all lanes
   * to `anchor.sampleIndex`, pans the synchronized time window if the anchor is
   * outside view, re-renders all lanes, and notifies `onJumpToFrame` for the 3D rig.
   */
  jumpToAnchor(anchor: KeypointAnchor): void {
    this.syncSharedAutoFollow();
    const viewEnd = this.sharedViewport.viewStartSec + this.sharedViewport.viewWindowSec;
    if (anchor.timeSec < this.sharedViewport.viewStartSec || anchor.timeSec > viewEnd) {
      const targetStart = anchor.timeSec - this.sharedViewport.viewWindowSec * 0.5;
      this.setTimeWindow(targetStart, this.sharedViewport.viewWindowSec, false);
    }
    this.setCursorIndex(anchor.sampleIndex, true, 'programmatic');
    this.renderAll();
    this.onJumpToFrameCb?.(anchor.sampleIndex, anchor.simTimeSec, anchor);
  }

  resizeLane(laneId: string, width: number, height: number, dpr = 1): void {
    const lane = this.lanes.find((l) => l.id === laneId);
    lane?.renderer?.resize(width, height, dpr);
  }

  /** Distributes total vertical height across all lanes proportionally to `heightWeight`. */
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
    });
  }

  getLaneSnapshots(): readonly OscilloscopeLaneSnapshot[] {
    return this.lanes.map((lane, index) => {
      const vp = lane.renderer ? lane.renderer.getViewportSnapshot() : null;
      const readout = this.seriesB && this.cursorIndex !== null
        ? this.seriesB.getChannelReadoutAt(lane.channelGroup, this.cursorIndex, this.units, this.seriesA, {
            aligned: this.alignToExcitationTrigger,
          })
        : null;
      const annotations = detectKeypointsAndBands(this.seriesB, {
        channelGroupId: lane.channelGroup,
        viewport: vp ?? undefined,
        units: this.units,
        aligned: this.alignToExcitationTrigger,
      });
      return {
        id: lane.id,
        index,
        channelGroup: lane.channelGroup,
        mounted: lane.renderer !== null,
        heightWeight: lane.heightWeight,
        viewport: vp,
        cursorReadout: readout,
        annotations,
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
  }
}
