import {
  TELEMETRY_SAMPLE_FLAGS,
  TELEMETRY_SAMPLE_V6_OFFSETS,
  decodeTelemetrySampleDepartureKind,
  decodeTelemetrySampleLockWheel,
  type EpisodeTerminationKind,
} from '@fs01/protocol';
import {
  GRAVITY_MPS2,
  OSCILLOSCOPE_CAPACITY,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_SAMPLE_DT,
  computeDeltaTraceSamples,
  parseHexColor,
  type ChannelGroupDef,
  type ChannelTraceDef,
  type ForceUnit,
  type OscilloscopeChannelGroupId,
  type OscilloscopeSeries,
} from './series';
import {
  computeCaliperIntervalStats,
  formatTerminationStatusBadge,
  getTerminationStatusDisplay,
  type CaliperIntervalStats,
  type TerminationStatusDisplay,
} from './summary';
import {
  PRESET_OVERLAY_PALETTE,
  SUSPENDED_OVERLAY_STYLE,
  TIMELINE_RULER_PALETTE,
  type PresetLineStyle,
} from './palette';
import {
  GpuTimerTracker,
  TimingWindow,
  compileWebGL2Program,
  nowMs,
  type OscilloscopePerfStats,
  type RendererBackend,
} from './perf';
import {
  computeWebGLScissorRect,
  resolveCanvasPhysicalViewport,
  resolveCanvasResizeMetrics,
} from './canvasViewport';
import { WebGL2ContextFallbackController } from './webglContextFallback';

export const WAVEFORM_MIN_WINDOW_SEC = 0.5;
export const WAVEFORM_MAX_WINDOW_SEC = 60.0;
export const WAVEFORM_MAX_TRACES = 16 as const;
export const WAVEFORM_MAX_PRESETS = 4 as const;

export const OSCILLOSCOPE_2D_FALLBACK_ATTR = 'data-fs01-osc-2d-fallback' as const;
export const OSCILLOSCOPE_2D_FALLBACK_SYMBOL = Symbol.for('fs01.oscilloscope.canvas2dFallback');

function markOscilloscope2DFallbackCanvas(canvas: HTMLCanvasElement): void {
  try {
    if (typeof canvas.setAttribute === 'function') {
      canvas.setAttribute(OSCILLOSCOPE_2D_FALLBACK_ATTR, 'true');
      canvas.setAttribute('data-fallback-2d', 'true');
    }
  } catch {
  }
  try {
    if (!(OSCILLOSCOPE_2D_FALLBACK_SYMBOL in canvas)) {
      Object.defineProperty(canvas, OSCILLOSCOPE_2D_FALLBACK_SYMBOL, {
        value: true,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
  } catch {
  }
}

const MAX_TRACES = WAVEFORM_MAX_TRACES;
const MAX_EVENT_BANDS = 512;
const MAX_OVERLAY_VERTS = 512;
const MAX_DOT_VERTS = 64;
const FLOAT32_MAX_SAFE = 1e30;

function sanitizeGpuFloat32(value: number): number {
  if (!Number.isFinite(value)) return Number.NaN;
  if (value > FLOAT32_MAX_SAFE) return FLOAT32_MAX_SAFE;
  if (value < -FLOAT32_MAX_SAFE) return -FLOAT32_MAX_SAFE;
  return value;
}

const O = TELEMETRY_SAMPLE_V6_OFFSETS;

export type TraceLineStyle = PresetLineStyle;

export interface PresetSeriesEntry {
  readonly id: string;
  readonly label: string;
  readonly series: OscilloscopeSeries;
  readonly color?: string;
  readonly lineStyle?: TraceLineStyle;
  readonly alpha?: number;
  readonly widthPx?: number;
  readonly visible?: boolean;
  readonly isFocused?: boolean;
}

export type TimelineRulerSegmentKind = 'active_excitation' | 'decay_tail' | 'pending_solve';

export interface TimelineRulerSegment {
  readonly kind: TimelineRulerSegmentKind;
  readonly startTimeSec: number;
  readonly endTimeSec: number;
  readonly normX0: number;
  readonly normX1: number;
  readonly screenX0: number;
  readonly screenX1: number;
  readonly labelZh: string;
  readonly labelEn: string;
}

export interface EpisodeTimelineMarkers {
  readonly activeExcitationDurationS: number | null;
  readonly totalDurationS: number | null;
  readonly terminationKind: EpisodeTerminationKind | null;
  readonly settlingTimeS: number | null;
  readonly solvedSampleCount: number;
  readonly totalSampleCount: number;
  readonly solvedEndTimeSec: number | null;
  readonly truncatedDistanceM: number | null;
  readonly divergedAtSample: number | null;
  readonly divergedTimeSec: number | null;
  readonly failureReason: string | null;
}

export interface EpisodeMarkerSnapshot {
  readonly activeExcitationDurationS: number | null;
  readonly totalDurationS: number | null;
  readonly activeSpanStartX: number | null;
  readonly activeSpanEndX: number | null;
  readonly activeDividerNormX: number | null;
  readonly activeDividerScreenX: number | null;
  readonly hasDecayTail: boolean;
  readonly decayTailDurationS: number;
  readonly decayTailStartX: number | null;
  readonly decayTailEndX: number | null;
  readonly terminationKind: EpisodeTerminationKind | null;
  readonly terminationStatus: TerminationStatusDisplay | null;
  readonly terminationBadge: string | null;
  readonly settlingTimeS: number | null;
  readonly settlingMarkerTimeS: number | null;
  readonly settlingNormX: number | null;
  readonly settlingScreenX: number | null;
  readonly rulerSegments: readonly TimelineRulerSegment[];
  readonly solvedSampleCount: number;
  readonly totalSampleCount: number;
  readonly isProgressive: boolean;
  readonly solvedEndTimeSec: number | null;
  readonly solvedEndNormX: number | null;
  readonly solvedEndScreenX: number | null;
  readonly pendingTailStartX: number | null;
  readonly pendingTailEndX: number | null;
  readonly stoppedEarly: boolean;
  readonly truncatedDistanceM: number | null;
  readonly divergedAtSample: number | null;
  readonly divergedTimeSec: number | null;
  readonly divergedNormX: number | null;
  readonly divergedScreenX: number | null;
  readonly failureReason: string | null;
}

export interface CaliperRange {
  readonly t1: number;
  readonly t2: number;
}

export interface DeltaModeConfig {
  readonly enabled: boolean;
  readonly presetAIndex: number;
  readonly presetBIndex: number;
}

export interface WaveformPlotPadding {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface WaveformPlotRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AxisTick {
  readonly value: number;
  readonly normPos: number;
}

export interface TimeViewportState {
  viewStartSec: number;
  viewWindowSec: number;
  autoFollow: boolean;
}

export interface WaveformViewportSnapshot {
  readonly viewStartSec: number;
  readonly viewWindowSec: number;
  readonly viewEndSec: number;
  readonly totalDurationSec: number;
  readonly minTimeSec?: number;
  readonly maxTimeSec?: number;
  readonly autoFollow: boolean;
  readonly alignToExcitationTrigger?: boolean;
  readonly deltaMode?: boolean;
  readonly focusTrackId?: string | null;
  readonly episodeMarkers?: EpisodeMarkerSnapshot | null;
  readonly yMin: number;
  readonly yMax: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly dpr: number;
  readonly plotRect: WaveformPlotRect;
  readonly xTicks: readonly AxisTick[];
  readonly yTicks: readonly AxisTick[];
  readonly suspended: boolean;
}

export type CursorChangeSource = 'pointer' | 'drag' | 'keyboard' | 'programmatic' | 'clear';

export interface WaveformRendererOptions {
  readonly capacity?: number;
  readonly padding?: Partial<WaveformPlotPadding>;
  readonly channelGroup?: OscilloscopeChannelGroupId;
  readonly units?: ForceUnit;
  readonly alignToExcitationTrigger?: boolean;
  readonly backgroundColor?: readonly [number, number, number, number];
  readonly onCursorChange?: (sampleIndex: number | null, timeSec: number | null, source: CursorChangeSource) => void;
  readonly onHoverChange?: (sampleIndex: number | null, timeSec: number | null) => void;
  readonly onViewportChange?: (viewport: WaveformViewportSnapshot) => void;
}

const DEFAULT_PADDING: WaveformPlotPadding = Object.freeze({
  left: 44,
  right: 10,
  top: 10,
  bottom: 22,
});

const DEFAULT_BG: readonly [number, number, number, number] = Object.freeze([
  7 / 255,
  12 / 255,
  18 / 255,
  1,
]);

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lineStyleToDashUniform(style: TraceLineStyle): readonly [number, number, number] {
  switch (style) {
    case 'solid':
      return [0, 0, 0];
    case 'long-dash':
      return [10.0, 5.0, 1.0];
    case 'dash-dot':
      return [10.0, 4.0, 2.0];
    case 'short-dash':
      return [5.0, 3.5, 1.0];
  }
}

function lineStyleToCanvas2D(style: TraceLineStyle): number[] {
  switch (style) {
    case 'solid':
      return [];
    case 'long-dash':
      return [10, 5];
    case 'dash-dot':
      return [10, 4, 2.5, 4];
    case 'short-dash':
      return [5, 3.5];
  }
}

export function timeToNormX(tRel: number, viewStartSec: number, viewWindowSec: number): number {
  const span = Math.max(1e-6, viewWindowSec);
  return (tRel - viewStartSec) / span;
}

export function normXToTime(normX: number, viewStartSec: number, viewWindowSec: number): number {
  return viewStartSec + normX * Math.max(1e-6, viewWindowSec);
}

export function valueToNormY(value: number, yMin: number, yMax: number): number {
  const span = Math.max(1e-9, yMax - yMin);
  return (value - yMin) / span;
}

export function normYToValue(normY: number, yMin: number, yMax: number): number {
  return yMin + normY * (yMax - yMin);
}

export function zoomTimeWindow(
  state: Readonly<TimeViewportState>,
  factor: number,
  anchorNormX: number,
  totalDurationSec: number,
  minStartSec = 0,
): TimeViewportState {
  const safeFactor = Number.isFinite(factor) && factor > 0 ? factor : 1;
  const maxSpan = Math.max(
    WAVEFORM_MIN_WINDOW_SEC,
    Math.min(WAVEFORM_MAX_WINDOW_SEC, Math.max(totalDurationSec, WAVEFORM_MIN_WINDOW_SEC)),
  );
  const currentWindow = clamp(state.viewWindowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
  const nextWindow = clamp(currentWindow * safeFactor, WAVEFORM_MIN_WINDOW_SEC, Math.max(maxSpan, WAVEFORM_MIN_WINDOW_SEC));
  const anchor = clamp(anchorNormX, 0, 1);
  const anchorT = state.viewStartSec + anchor * currentWindow;
  const maxStart = minStartSec + Math.max(0, Math.max(totalDurationSec, nextWindow) - nextWindow);
  const nextStart = clamp(anchorT - anchor * nextWindow, minStartSec, maxStart);
  const fullCover = nextWindow >= totalDurationSec - 1e-4 && nextStart <= minStartSec + 1e-4;
  return {
    viewStartSec: nextStart,
    viewWindowSec: nextWindow,
    autoFollow: fullCover && safeFactor >= 1 ? true : false,
  };
}

export function panTimeWindow(
  state: Readonly<TimeViewportState>,
  deltaNormX: number,
  totalDurationSec: number,
  minStartSec = 0,
): TimeViewportState {
  if (!Number.isFinite(deltaNormX) || deltaNormX === 0) {
    return { ...state };
  }
  const win = clamp(state.viewWindowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC);
  const maxStart = minStartSec + Math.max(0, Math.max(totalDurationSec, win) - win);
  const nextStart = clamp(state.viewStartSec + deltaNormX * win, minStartSec, maxStart);
  return {
    viewStartSec: nextStart,
    viewWindowSec: win,
    autoFollow: false,
  };
}

export function computeAxisTicks(min: number, max: number, divisions = 4): AxisTick[] {
  const divs = Math.max(1, Math.trunc(divisions));
  const ticks: AxisTick[] = [];
  const span = max - min;
  for (let i = 0; i <= divs; i += 1) {
    const normPos = i / divs;
    ticks.push({ value: min + span * normPos, normPos });
  }
  return ticks;
}

const TRACE_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aP0;
layout(location = 1) in vec2 aP1;

uniform vec4 uPlotRect;
uniform vec2 uCanvasSize;
uniform float uTimeOrigin;
uniform vec2 uTimeRange;
uniform vec2 uValueRange;
uniform vec2 uValueTransform;
uniform float uLineWidthPx;

out float vSidePx;
out float vHalfWidthPx;
out float vDashPos;
out float vValid;

vec2 toScreenPx(vec2 p) {
  float tRel = p.x - uTimeOrigin;
  float val = (p.y - uValueTransform.x) * uValueTransform.y;
  float nx = (tRel - uTimeRange.x) / max(1e-6, uTimeRange.y - uTimeRange.x);
  float ny = (val - uValueRange.x) / max(1e-9, uValueRange.y - uValueRange.x);
  float sx = uPlotRect.x + nx * uPlotRect.z;
  float sy = uPlotRect.y + (1.0 - ny) * uPlotRect.w;
  return vec2(sx, sy);
}

void main() {
  if (
    isnan(aP0.x) || isnan(aP0.y) || isnan(aP1.x) || isnan(aP1.y)
    || isinf(aP0.x) || isinf(aP0.y) || isinf(aP1.x) || isinf(aP1.y)
  ) {
    vValid = 0.0;
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }
  vec2 s0 = toScreenPx(aP0);
  vec2 s1 = toScreenPx(aP1);
  if (
    isnan(s0.x) || isnan(s0.y) || isnan(s1.x) || isnan(s1.y)
    || isinf(s0.x) || isinf(s0.y) || isinf(s1.x) || isinf(s1.y)
  ) {
    vValid = 0.0;
    gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
    return;
  }
  vValid = 1.0;
  vec2 d = s1 - s0;
  float len = length(d);
  vec2 dir = len > 1e-4 ? d / len : vec2(1.0, 0.0);
  vec2 nrm = vec2(-dir.y, dir.x);

  float halfCore = max(0.5, uLineWidthPx * 0.5);
  float aaPad = 0.85;
  float extent = halfCore + aaPad;

  float endT = (gl_VertexID == 2 || gl_VertexID == 3) ? 1.0 : 0.0;
  float side = (gl_VertexID == 1 || gl_VertexID == 3) ? 1.0 : -1.0;

  vec2 base = mix(s0, s1, endT);
  float capExtend = (endT * 2.0 - 1.0) * 0.45;
  vec2 posPx = base + dir * capExtend + nrm * (side * extent);

  vec2 ndc = vec2(
    (posPx.x / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (posPx.y / max(1.0, uCanvasSize.y)) * 2.0
  );

  vSidePx = side * extent;
  vHalfWidthPx = halfCore;
  vDashPos = posPx.x + abs(posPx.y) * 0.45;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const TRACE_FRAG_SRC = `#version 300 es
precision highp float;

uniform vec4 uColor;
uniform vec3 uDashParams;

in float vSidePx;
in float vHalfWidthPx;
in float vDashPos;
in float vValid;

out vec4 fragColor;

void main() {
  if (vValid < 0.5) discard;
  if (uDashParams.z > 1.5) {
    float dash = max(2.0, uDashParams.x);
    float gap = max(1.5, uDashParams.y);
    float dotLen = max(2.0, dash * 0.25);
    float period = dash + gap + dotLen + gap;
    float phase = mod(vDashPos, period);
    bool inDash = phase <= dash;
    bool inDot = phase >= (dash + gap) && phase <= (dash + gap + dotLen);
    if (!inDash && !inDot) discard;
  } else if (uDashParams.z > 0.5) {
    float period = max(1.0, uDashParams.x + uDashParams.y);
    float phase = mod(vDashPos, period);
    if (phase > uDashParams.x) discard;
  }
  float dist = abs(vSidePx);
  float aa = 1.0 - smoothstep(vHalfWidthPx - 0.35, vHalfWidthPx + 0.75, dist);
  if (aa <= 0.005) discard;
  fragColor = vec4(uColor.rgb, uColor.a * aa);
}
`;

const FLAT_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPosPx;
layout(location = 1) in vec4 aColor;

uniform vec2 uCanvasSize;

out vec4 vColor;
out vec2 vPosPx;

void main() {
  vec2 ndc = vec2(
    (aPosPx.x / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (aPosPx.y / max(1.0, uCanvasSize.y)) * 2.0
  );
  vColor = aColor;
  vPosPx = aPosPx;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const FLAT_FRAG_SRC = `#version 300 es
precision highp float;

uniform vec3 uDashParams;

in vec4 vColor;
in vec2 vPosPx;

out vec4 fragColor;

void main() {
  if (uDashParams.z > 0.5) {
    float period = max(1.0, uDashParams.x + uDashParams.y);
    float phase = mod(vPosPx.x + vPosPx.y, period);
    if (phase > uDashParams.x) discard;
  }
  fragColor = vColor;
}
`;

const DOT_VERT_SRC = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPosPx;
layout(location = 1) in vec4 aColor;

uniform vec2 uCanvasSize;
uniform float uPointSizePx;

out vec4 vColor;

void main() {
  vec2 ndc = vec2(
    (aPosPx.x / max(1.0, uCanvasSize.x)) * 2.0 - 1.0,
    1.0 - (aPosPx.y / max(1.0, uCanvasSize.y)) * 2.0
  );
  vColor = aColor;
  gl_PointSize = uPointSizePx;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const DOT_FRAG_SRC = `#version 300 es
precision highp float;

in vec4 vColor;
out vec4 fragColor;

void main() {
  vec2 d = gl_PointCoord - vec2(0.5);
  float r = length(d);
  float aa = 1.0 - smoothstep(0.36, 0.5, r);
  if (aa <= 0.01) discard;
  fragColor = vec4(vColor.rgb, vColor.a * aa);
}
`;

interface SeriesGpuCache {
  series: OscilloscopeSeries | null;
  groupId: OscilloscopeChannelGroupId | null;
  epochGeneration: number;
  version: number;
  totalAppended: number;
  droppedCount: number;
  evictedSinceBoundsScan: number;
  vboEpochTime: number;
  rawMin: Float64Array;
  rawMax: Float64Array;
  boundsValid: boolean;
  vbos: WebGLBuffer[];
}

interface DeltaGpuCache {
  seriesA: OscilloscopeSeries | null;
  seriesB: OscilloscopeSeries | null;
  versionA: number;
  versionB: number;
  groupId: OscilloscopeChannelGroupId | null;
  units: ForceUnit;
  aligned: boolean;
  sampleCount: number;
  times: Float64Array;
  values: Float64Array[];
  minVal: number;
  maxVal: number;
  traceMin: Float64Array;
  traceMax: Float64Array;
  valid: boolean;
  vbos: WebGLBuffer[];
}

interface ViewportNotifySignature {
  viewStartSec: number;
  viewWindowSec: number;
  totalDurationSec: number;
  autoFollow: boolean;
  yMin: number;
  yMax: number;
  cssWidth: number;
  cssHeight: number;
}

interface TraceProgramLocations {
  readonly uPlotRect: WebGLUniformLocation | null;
  readonly uCanvasSize: WebGLUniformLocation | null;
  readonly uTimeOrigin: WebGLUniformLocation | null;
  readonly uTimeRange: WebGLUniformLocation | null;
  readonly uValueRange: WebGLUniformLocation | null;
  readonly uValueTransform: WebGLUniformLocation | null;
  readonly uLineWidthPx: WebGLUniformLocation | null;
  readonly uColor: WebGLUniformLocation | null;
  readonly uDashParams: WebGLUniformLocation | null;
}

interface FlatProgramLocations {
  readonly uCanvasSize: WebGLUniformLocation | null;
  readonly uDashParams: WebGLUniformLocation | null;
}

interface DotProgramLocations {
  readonly uCanvasSize: WebGLUniformLocation | null;
  readonly uPointSizePx: WebGLUniformLocation | null;
}

export class WaveformRenderer {
  private readonly canvas: HTMLCanvasElement;
  private capacity: number;
  private readonly padding: WaveformPlotPadding;
  private readonly bgColor: readonly [number, number, number, number];

  private readonly contextCtrl: WebGL2ContextFallbackController;
  private _disposed = false;
  private _suspended = false;

  private traceProgram: WebGLProgram | null = null;
  private flatProgram: WebGLProgram | null = null;
  private dotProgram: WebGLProgram | null = null;
  private traceLocs: TraceProgramLocations | null = null;
  private flatLocs: FlatProgramLocations | null = null;
  private dotLocs: DotProgramLocations | null = null;

  private traceVao: WebGLVertexArrayObject | null = null;
  private overlayVao: WebGLVertexArrayObject | null = null;
  private bandVao: WebGLVertexArrayObject | null = null;
  private dotVao: WebGLVertexArrayObject | null = null;

  private overlayVbo: WebGLBuffer | null = null;
  private bandVbo: WebGLBuffer | null = null;
  private dotVbo: WebGLBuffer | null = null;

  private readonly cacheB: SeriesGpuCache;
  private readonly cacheA: SeriesGpuCache;
  private readonly extraPresetCaches: SeriesGpuCache[] = [];
  private readonly deltaCache: DeltaGpuCache;

  private uploadScratch: Float32Array;
  private readonly overlayScratch: Float32Array;
  private readonly bandScratch: Float32Array;
  private readonly dotScratch: Float32Array;
  private readonly cachedEventRuns = new Float32Array(MAX_EVENT_BANDS * 3);
  private cachedEventRunCount = 0;
  private cachedEventSeries: OscilloscopeSeries | null = null;
  private cachedEventVersion = -1;
  private cachedEventAligned = false;

  private seriesB: OscilloscopeSeries | null = null;
  private seriesA: OscilloscopeSeries | null = null;
  private presetEntries: readonly PresetSeriesEntry[] = [];
  private presetMode = false;
  private episodeMode = false;
  private focusPresetIndex = 0;
  private episodeFocusTrackId: string | null = null;
  private episodeMarkers: EpisodeTimelineMarkers | null = null;
  private alignToExcitationTrigger: boolean;
  private explicitAlignPreference: boolean | null = null;
  private deltaConfig: DeltaModeConfig = { enabled: false, presetAIndex: 0, presetBIndex: 1 };
  private caliperRange: CaliperRange | null = null;
  private visibleTraceKeys: ReadonlySet<string> | null = null;

  private channelGroupId: OscilloscopeChannelGroupId;
  private units: ForceUnit;

  private viewport: TimeViewportState = {
    viewStartSec: 0,
    viewWindowSec: WAVEFORM_MAX_WINDOW_SEC,
    autoFollow: true,
  };
  private yMin = -10;
  private yMax = 50;
  private lastNotifiedVp: ViewportNotifySignature | null = null;

  private cssWidth = 640;
  private cssHeight = 200;
  private dpr = 1;

  private cursorIndex: number | null = null;
  private cursorPinned = false;
  private cursorSeries: OscilloscopeSeries | null = null;
  private cursorEpochGeneration = -1;
  private cursorDroppedCount = 0;
  private hoverNormX: number | null = null;

  private readonly cpuTiming = new TimingWindow();
  private gpuTimer: GpuTimerTracker | null = null;
  private renderCount = 0;
  private uploadCount = 0;

  private onCursorChangeCb: WaveformRendererOptions['onCursorChange'];
  private onHoverChangeCb: WaveformRendererOptions['onHoverChange'];
  private onViewportChangeCb: WaveformRendererOptions['onViewportChange'];

  private interactionDetach: (() => void) | null = null;
  private cancelActiveInteraction: (() => void) | null = null;

  constructor(canvas: HTMLCanvasElement, options: WaveformRendererOptions = {}) {
    this.canvas = canvas;
    this.capacity = options.capacity ?? OSCILLOSCOPE_CAPACITY;
    this.padding = Object.freeze({
      left: options.padding?.left ?? DEFAULT_PADDING.left,
      right: options.padding?.right ?? DEFAULT_PADDING.right,
      top: options.padding?.top ?? DEFAULT_PADDING.top,
      bottom: options.padding?.bottom ?? DEFAULT_PADDING.bottom,
    });
    this.bgColor = options.backgroundColor ?? DEFAULT_BG;
    this.channelGroupId = options.channelGroup ?? 'loads';
    this.units = options.units ?? 'N';
    this.alignToExcitationTrigger = options.alignToExcitationTrigger ?? false;
    if (options.alignToExcitationTrigger !== undefined) {
      this.explicitAlignPreference = options.alignToExcitationTrigger;
    }
    this.onCursorChangeCb = options.onCursorChange;
    this.onHoverChangeCb = options.onHoverChange;
    this.onViewportChangeCb = options.onViewportChange;

    this.uploadScratch = new Float32Array((this.capacity + 2) * 2);
    this.overlayScratch = new Float32Array(MAX_OVERLAY_VERTS * 6);
    this.bandScratch = new Float32Array(MAX_EVENT_BANDS * 6 * 6);
    this.dotScratch = new Float32Array(MAX_DOT_VERTS * 6);

    this.cacheB = this.createEmptySeriesCache();
    this.cacheA = this.createEmptySeriesCache();
    this.deltaCache = this.createEmptyDeltaCache();

    this.contextCtrl = new WebGL2ContextFallbackController({
      canvas: this.canvas,
      getPixelSize: () => ({
        width: Math.max(1, Math.round(this.cssWidth * this.dpr)),
        height: Math.max(1, Math.round(this.cssHeight * this.dpr)),
      }),
      initWebGL2: (gl) => this.initWebGL2Resources(gl),
      cleanupWebGL2: (gl) => this.cleanupWebGL2(gl),
      resetWebGL2Refs: () => this.resetWebGL2RefsAfterLoss(),
      onRestored: () => {
        this.invalidateAllCaches();
      },
      onFallbackCanvas: (fb) => {
        markOscilloscope2DFallbackCanvas(fb);
      },
      onRenderRequest: () => {
        if (!this._disposed) this.render();
      },
    });
    this.contextCtrl.init();
  }

  private createEmptySeriesCache(): SeriesGpuCache {
    return {
      series: null,
      groupId: null,
      epochGeneration: -1,
      version: -1,
      totalAppended: -1,
      droppedCount: 0,
      evictedSinceBoundsScan: 0,
      vboEpochTime: 0,
      rawMin: new Float64Array(MAX_TRACES),
      rawMax: new Float64Array(MAX_TRACES),
      boundsValid: false,
      vbos: [],
    };
  }

  private createEmptyDeltaCache(): DeltaGpuCache {
    return {
      seriesA: null,
      seriesB: null,
      versionA: -1,
      versionB: -1,
      groupId: null,
      units: 'N',
      aligned: false,
      sampleCount: 0,
      times: new Float64Array(0),
      values: [],
      minVal: 0,
      maxVal: 0,
      traceMin: new Float64Array(MAX_TRACES),
      traceMax: new Float64Array(MAX_TRACES),
      valid: false,
      vbos: [],
    };
  }

  private ensureCacheVbos(gl: WebGL2RenderingContext, cache: SeriesGpuCache): void {
    if (cache.vbos.length >= MAX_TRACES) return;
    const traceBufferBytes = (this.capacity + 2) * 2 * 4;
    while (cache.vbos.length < MAX_TRACES) {
      const vb = gl.createBuffer();
      if (!vb) throw new Error('Failed to allocate trace VBO');
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      cache.vbos.push(vb);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  private ensureDeltaVbos(gl: WebGL2RenderingContext, traceCount: number): void {
    const needed = Math.min(traceCount, MAX_TRACES);
    if (this.deltaCache.vbos.length >= needed) return;
    const traceBufferBytes = (this.capacity + 2) * 2 * 4;
    while (this.deltaCache.vbos.length < needed) {
      const vb = gl.createBuffer();
      if (!vb) throw new Error('Failed to allocate delta trace VBO');
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      this.deltaCache.vbos.push(vb);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }

  private getPresetCache(slotIndex: number): SeriesGpuCache {
    if (slotIndex === 0) return this.cacheB;
    if (slotIndex === 1) return this.cacheA;
    const extraIdx = slotIndex - 2;
    while (this.extraPresetCaches.length <= extraIdx) {
      this.extraPresetCaches.push(this.createEmptySeriesCache());
    }
    const cache = this.extraPresetCaches[extraIdx]!;
    const gl = this.contextCtrl.gl;
    if (gl) {
      this.ensureCacheVbos(gl, cache);
    }
    return cache;
  }

  private invalidateAllCaches(): void {
    this.cacheB.boundsValid = false;
    this.cacheA.boundsValid = false;
    for (const c of this.extraPresetCaches) c.boundsValid = false;
    this.deltaCache.valid = false;
  }

  private resetWebGL2RefsAfterLoss(): void {
    if (this.gpuTimer) {
      try {
        this.gpuTimer.dispose();
      } catch {
      }
      this.gpuTimer = null;
    }
    this.cacheB.vbos.length = 0;
    this.cacheA.vbos.length = 0;
    for (const c of this.extraPresetCaches) c.vbos.length = 0;
    this.deltaCache.vbos.length = 0;
    this.invalidateAllCaches();
    this.overlayVbo = null;
    this.bandVbo = null;
    this.dotVbo = null;
    this.traceVao = null;
    this.overlayVao = null;
    this.bandVao = null;
    this.dotVao = null;
    this.traceProgram = null;
    this.flatProgram = null;
    this.dotProgram = null;
    this.traceLocs = null;
    this.flatLocs = null;
    this.dotLocs = null;
  }

  private initWebGL2Resources(gl: WebGL2RenderingContext): void {
    this.traceProgram = compileWebGL2Program(gl, TRACE_VERT_SRC, TRACE_FRAG_SRC);
    this.flatProgram = compileWebGL2Program(gl, FLAT_VERT_SRC, FLAT_FRAG_SRC);
    this.dotProgram = compileWebGL2Program(gl, DOT_VERT_SRC, DOT_FRAG_SRC);

    this.traceLocs = {
      uPlotRect: gl.getUniformLocation(this.traceProgram, 'uPlotRect'),
      uCanvasSize: gl.getUniformLocation(this.traceProgram, 'uCanvasSize'),
      uTimeOrigin: gl.getUniformLocation(this.traceProgram, 'uTimeOrigin'),
      uTimeRange: gl.getUniformLocation(this.traceProgram, 'uTimeRange'),
      uValueRange: gl.getUniformLocation(this.traceProgram, 'uValueRange'),
      uValueTransform: gl.getUniformLocation(this.traceProgram, 'uValueTransform'),
      uLineWidthPx: gl.getUniformLocation(this.traceProgram, 'uLineWidthPx'),
      uColor: gl.getUniformLocation(this.traceProgram, 'uColor'),
      uDashParams: gl.getUniformLocation(this.traceProgram, 'uDashParams'),
    };
    this.flatLocs = {
      uCanvasSize: gl.getUniformLocation(this.flatProgram, 'uCanvasSize'),
      uDashParams: gl.getUniformLocation(this.flatProgram, 'uDashParams'),
    };
    this.dotLocs = {
      uCanvasSize: gl.getUniformLocation(this.dotProgram, 'uCanvasSize'),
      uPointSizePx: gl.getUniformLocation(this.dotProgram, 'uPointSizePx'),
    };

    const traceBufferBytes = (this.capacity + 2) * 2 * 4;
    for (let i = 0; i < MAX_TRACES; i += 1) {
      const vbB = gl.createBuffer();
      const vbA = gl.createBuffer();
      if (!vbB || !vbA) throw new Error('Failed to allocate trace VBOs');
      gl.bindBuffer(gl.ARRAY_BUFFER, vbB);
      gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbA);
      gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
      this.cacheB.vbos.push(vbB);
      this.cacheA.vbos.push(vbA);
    }

    this.traceVao = gl.createVertexArray();
    gl.bindVertexArray(this.traceVao);
    gl.enableVertexAttribArray(0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribDivisor(0, 1);
    gl.vertexAttribDivisor(1, 1);

    this.overlayVbo = gl.createBuffer();
    if (!this.overlayVbo) throw new Error('Failed to allocate overlay VBO');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.overlayScratch.byteLength, gl.DYNAMIC_DRAW);
    this.overlayVao = gl.createVertexArray();
    gl.bindVertexArray(this.overlayVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    this.bandVbo = gl.createBuffer();
    if (!this.bandVbo) throw new Error('Failed to allocate event band VBO');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bandVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.bandScratch.byteLength, gl.DYNAMIC_DRAW);
    this.bandVao = gl.createVertexArray();
    gl.bindVertexArray(this.bandVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    this.dotVbo = gl.createBuffer();
    if (!this.dotVbo) throw new Error('Failed to allocate dot VBO');
    gl.bindBuffer(gl.ARRAY_BUFFER, this.dotVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.dotScratch.byteLength, gl.DYNAMIC_DRAW);
    this.dotVao = gl.createVertexArray();
    gl.bindVertexArray(this.dotVao);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);

    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.gpuTimer = new GpuTimerTracker(gl);
  }

  private cleanupWebGL2(gl: WebGL2RenderingContext): void {
    if (this.gpuTimer) {
      this.gpuTimer.dispose();
      this.gpuTimer = null;
    }
    for (const buf of this.cacheB.vbos) gl.deleteBuffer(buf);
    this.cacheB.vbos.length = 0;
    for (const buf of this.cacheA.vbos) gl.deleteBuffer(buf);
    this.cacheA.vbos.length = 0;
    for (const extra of this.extraPresetCaches) {
      for (const buf of extra.vbos) gl.deleteBuffer(buf);
      extra.vbos.length = 0;
    }
    for (const buf of this.deltaCache.vbos) gl.deleteBuffer(buf);
    this.deltaCache.vbos.length = 0;
    if (this.overlayVbo) { gl.deleteBuffer(this.overlayVbo); this.overlayVbo = null; }
    if (this.bandVbo) { gl.deleteBuffer(this.bandVbo); this.bandVbo = null; }
    if (this.dotVbo) { gl.deleteBuffer(this.dotVbo); this.dotVbo = null; }
    if (this.traceVao) { gl.deleteVertexArray(this.traceVao); this.traceVao = null; }
    if (this.overlayVao) { gl.deleteVertexArray(this.overlayVao); this.overlayVao = null; }
    if (this.bandVao) { gl.deleteVertexArray(this.bandVao); this.bandVao = null; }
    if (this.dotVao) { gl.deleteVertexArray(this.dotVao); this.dotVao = null; }
    if (this.traceProgram) { gl.deleteProgram(this.traceProgram); this.traceProgram = null; }
    if (this.flatProgram) { gl.deleteProgram(this.flatProgram); this.flatProgram = null; }
    if (this.dotProgram) { gl.deleteProgram(this.dotProgram); this.dotProgram = null; }
    this.traceLocs = null;
    this.flatLocs = null;
    this.dotLocs = null;
  }

  get backend(): RendererBackend {
    return this.contextCtrl.backend;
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
      this.cancelActiveInteraction?.();
      this.hoverNormX = null;
    }
    try {
      if (typeof this.canvas.setAttribute === 'function') {
        if (next) {
          this.canvas.setAttribute('data-osc-suspended', 'true');
        } else if (typeof this.canvas.removeAttribute === 'function') {
          this.canvas.removeAttribute('data-osc-suspended');
        } else {
          this.canvas.setAttribute('data-osc-suspended', 'false');
        }
      }
    } catch {
    }
    if (!this._disposed) {
      this.render();
    }
  }

  get channelGroup(): OscilloscopeChannelGroupId {
    return this.channelGroupId;
  }

  get maxTraces(): number {
    return MAX_TRACES;
  }

  get isDeltaMode(): boolean {
    return this.deltaConfig.enabled;
  }

  get isAlignedToExcitation(): boolean {
    return this.alignToExcitationTrigger;
  }

  setSeries(seriesB: OscilloscopeSeries | null, seriesA?: OscilloscopeSeries | null): void {
    this.episodeMode = false;
    this.episodeMarkers = null;
    this.episodeFocusTrackId = null;
    this.focusPresetIndex = 0;
    this.presetMode = false;
    this.presetEntries = [];
    this.seriesB = seriesB;
    if (seriesA !== undefined) {
      this.seriesA = seriesA;
    }
    if (this.explicitAlignPreference === null) {
      this.applyAlignToExcitationTrigger(false);
    }
    this.deltaCache.valid = false;
  }

  setBaselineSeries(seriesA: OscilloscopeSeries | null): void {
    this.seriesA = seriesA;
    this.deltaCache.valid = false;
  }

  setPresetSeries(entries: readonly PresetSeriesEntry[]): void {
    const visibleEntries = entries
      .filter((e) => e.visible !== false)
      .slice(0, WAVEFORM_MAX_PRESETS);
    this.episodeMode = false;
    this.episodeMarkers = null;
    this.presetEntries = visibleEntries;
    this.presetMode = visibleEntries.length > 0;
    if (this.presetMode) {
      const explicitFocusIdx = visibleEntries.findIndex((e) => e.isFocused);
      this.focusPresetIndex = explicitFocusIdx >= 0 ? explicitFocusIdx : 0;
      this.episodeFocusTrackId = visibleEntries[this.focusPresetIndex]?.id ?? null;
      this.seriesB = visibleEntries[this.focusPresetIndex]?.series ?? null;
      this.seriesA = visibleEntries.find((_, idx) => idx !== this.focusPresetIndex)?.series ?? null;
      if (this.explicitAlignPreference === null) {
        this.applyAlignToExcitationTrigger(true);
      }
    } else {
      this.focusPresetIndex = 0;
      this.episodeFocusTrackId = null;
      this.seriesB = null;
      this.seriesA = null;
      if (this.explicitAlignPreference === null) {
        this.applyAlignToExcitationTrigger(false);
      }
    }
    this.deltaCache.valid = false;
  }

  setEpisodeTrackDisplay(config: {
    readonly mode: 'single' | 'multi';
    readonly primarySeries: OscilloscopeSeries | null;
    readonly baselineSeries?: OscilloscopeSeries | null;
    readonly presetEntries?: readonly PresetSeriesEntry[];
    readonly focusPresetIndex?: number;
    readonly focusTrackId?: string | null;
    readonly markers: EpisodeTimelineMarkers | null;
    readonly alignToExcitationTrigger?: boolean;
  }): void {
    this.episodeMode = true;
    this.episodeMarkers = config.markers;
    if (config.mode === 'multi') {
      const visible = (config.presetEntries ?? [])
        .filter((e) => e.visible !== false)
        .slice(0, WAVEFORM_MAX_PRESETS);
      this.presetEntries = visible;
      this.presetMode = visible.length > 0;
      const defaultFocus = visible.findIndex((e) => e.isFocused);
      const rawFocus = config.focusPresetIndex ?? (defaultFocus >= 0 ? defaultFocus : 0);
      this.focusPresetIndex = visible.length > 0 ? clamp(Math.trunc(rawFocus), 0, visible.length - 1) : 0;
      this.episodeFocusTrackId = config.focusTrackId ?? visible[this.focusPresetIndex]?.id ?? null;
      this.seriesB = visible[this.focusPresetIndex]?.series ?? config.primarySeries ?? null;
      this.seriesA = visible.find((_, idx) => idx !== this.focusPresetIndex)?.series ?? null;
    } else {
      this.presetMode = false;
      this.presetEntries = [];
      this.focusPresetIndex = 0;
      this.episodeFocusTrackId = config.focusTrackId ?? null;
      this.seriesB = config.primarySeries;
      this.seriesA = config.baselineSeries ?? null;
    }
    if (config.alignToExcitationTrigger !== undefined) {
      this.applyAlignToExcitationTrigger(config.alignToExcitationTrigger);
    }
    this.deltaCache.valid = false;
    this.cachedEventVersion = -1;

    if (this.cursorIndex !== null) {
      if (!this.seriesB || this.seriesB.count === 0) {
        this.clearCursorInternal(false);
      } else {
        this.assignCursor(
          clamp(this.cursorIndex, 0, this.seriesB.count - 1),
          this.cursorPinned,
          this.seriesB,
        );
      }
    }
  }

  setEpisodeMarkers(markers: EpisodeTimelineMarkers | null): void {
    this.episodeMarkers = markers;
    if (markers !== null) {
      this.episodeMode = true;
    }
  }

  getEpisodeMarkers(): EpisodeTimelineMarkers | null {
    return this.episodeMarkers;
  }

  getPresetSeries(): readonly PresetSeriesEntry[] {
    return this.presetEntries;
  }

  private applyAlignToExcitationTrigger(enabled: boolean): void {
    if (this.alignToExcitationTrigger === enabled) return;
    this.alignToExcitationTrigger = enabled;
    this.deltaCache.valid = false;
    this.cachedEventVersion = -1;
  }

  setAlignToExcitationTrigger(enabled: boolean): void {
    this.explicitAlignPreference = enabled;
    this.applyAlignToExcitationTrigger(enabled);
  }

  syncAlignToExcitationTrigger(enabled: boolean): void {
    this.applyAlignToExcitationTrigger(enabled);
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
    this.deltaCache.valid = false;
  }

  getDeltaModeConfig(): Readonly<DeltaModeConfig> {
    return this.deltaConfig;
  }

  setVisibleTraceKeys(keys: readonly string[] | null): void {
    this.visibleTraceKeys = keys && keys.length > 0 ? new Set(keys) : null;
  }

  setCaliperRange(t1: number | null, t2: number | null): void {
    if (t1 === null || t2 === null || !Number.isFinite(t1) || !Number.isFinite(t2)) {
      this.caliperRange = null;
      return;
    }
    this.caliperRange = {
      t1: Math.min(t1, t2),
      t2: Math.max(t1, t2),
    };
  }

  getCaliperRange(): CaliperRange | null {
    return this.caliperRange;
  }

  getCaliperStats(): CaliperIntervalStats | null {
    if (!this.caliperRange || !this.seriesB || this.seriesB.count === 0) return null;
    return computeCaliperIntervalStats(
      this.seriesB,
      this.channelGroupId,
      this.caliperRange.t1,
      this.caliperRange.t2,
      {
        units: this.units,
        aligned: this.alignToExcitationTrigger,
      },
    );
  }

  setChannelGroup(groupId: OscilloscopeChannelGroupId): void {
    if (this.channelGroupId === groupId) return;
    this.channelGroupId = groupId;
    this.visibleTraceKeys = null;
    this.invalidateAllCaches();
  }

  setUnits(units: ForceUnit): void {
    if (this.units === units) return;
    this.units = units;
    this.deltaCache.valid = false;
  }

  setCallbacks(callbacks: {
    onCursorChange?: WaveformRendererOptions['onCursorChange'];
    onHoverChange?: WaveformRendererOptions['onHoverChange'];
    onViewportChange?: WaveformRendererOptions['onViewportChange'];
  }): void {
    if ('onCursorChange' in callbacks) this.onCursorChangeCb = callbacks.onCursorChange;
    if ('onHoverChange' in callbacks) this.onHoverChangeCb = callbacks.onHoverChange;
    if ('onViewportChange' in callbacks) this.onViewportChangeCb = callbacks.onViewportChange;
  }

  private getSeriesTimeOrigin(series: OscilloscopeSeries): number {
    return this.alignToExcitationTrigger ? series.getExcitationStartTime() : series.firstTime;
  }

  private getSeriesSampleTime(series: OscilloscopeSeries, index: number): number {
    return this.alignToExcitationTrigger ? series.getAlignedTimeAt(index) : series.getRelativeTimeAt(index);
  }

  private findSeriesNearestIndex(series: OscilloscopeSeries, tView: number): number {
    return this.alignToExcitationTrigger
      ? series.findNearestIndexByAlignedTime(tView)
      : series.findNearestIndexByRelTime(tView);
  }

  private findSeriesIndexRange(series: OscilloscopeSeries, minT: number, maxT: number): [number, number] {
    return this.alignToExcitationTrigger
      ? series.findIndexRangeByAlignedTime(minT, maxT)
      : series.findIndexRangeByRelTime(minT, maxT);
  }

  private getActiveSeriesList(): OscilloscopeSeries[] {
    if (this.presetMode) {
      return this.presetEntries.map((e) => e.series).filter((s) => s.count > 0);
    }
    const list: OscilloscopeSeries[] = [];
    if (this.seriesB && this.seriesB.count > 0) list.push(this.seriesB);
    if (this.seriesA && this.seriesA.count > 0) list.push(this.seriesA);
    return list;
  }

  private resolveDeltaPair(): { seriesA: OscilloscopeSeries; seriesB: OscilloscopeSeries } | null {
    if (this.presetMode) {
      const a = this.presetEntries[this.deltaConfig.presetAIndex]?.series;
      const b = this.presetEntries[this.deltaConfig.presetBIndex]?.series;
      if (a && b && a.count > 0 && b.count > 0) {
        return { seriesA: a, seriesB: b };
      }
      return null;
    }
    if (this.seriesA && this.seriesB && this.seriesA.count > 0 && this.seriesB.count > 0) {
      return { seriesA: this.seriesA, seriesB: this.seriesB };
    }
    return null;
  }

  private resolveEffectiveVisibleTraceKeys(group: ChannelGroupDef): ReadonlySet<string> | null {
    if (!this.visibleTraceKeys || this.visibleTraceKeys.size === 0) return null;
    const traceLimit = Math.min(group.traces.length, MAX_TRACES);
    for (let i = 0; i < traceLimit; i += 1) {
      if (this.visibleTraceKeys.has(group.traces[i]!.key)) {
        return this.visibleTraceKeys;
      }
    }
    return null;
  }

  private assignCursor(idx: number, pinned: boolean, series: OscilloscopeSeries): void {
    this.cursorIndex = idx;
    this.cursorPinned = pinned;
    this.cursorSeries = series;
    this.cursorEpochGeneration = series.epochGeneration;
    this.cursorDroppedCount = series.droppedCount;
  }

  private clearCursorInternal(
    notify: boolean,
    source: CursorChangeSource = 'programmatic',
  ): void {
    const hadCursor = this.cursorIndex !== null || this.cursorPinned;
    this.cursorIndex = null;
    this.cursorPinned = false;
    this.cursorSeries = null;
    this.cursorEpochGeneration = -1;
    this.cursorDroppedCount = 0;
    if (notify && hadCursor) {
      this.onCursorChangeCb?.(null, null, source);
    }
  }

  private reconcileCursorWithSeriesB(series: OscilloscopeSeries | null): void {
    if (this.cursorIndex === null && !this.cursorPinned) return;
    if (!series || series.count === 0) {
      this.clearCursorInternal(true, 'programmatic');
      return;
    }
    if (this.episodeMode) {
      if (this.cursorIndex !== null) {
        const clamped = clamp(this.cursorIndex, 0, series.count - 1);
        const changed = clamped !== this.cursorIndex;
        this.assignCursor(clamped, this.cursorPinned, series);
        if (changed) {
          this.onCursorChangeCb?.(clamped, series.getTimeAt(clamped), 'programmatic');
        }
      }
      return;
    }
    if (
      series !== this.cursorSeries
      || series.epochGeneration !== this.cursorEpochGeneration
    ) {
      this.clearCursorInternal(true, 'programmatic');
      return;
    }
    if (this.cursorIndex !== null) {
      const newlyDropped = Math.max(0, series.droppedCount - this.cursorDroppedCount);
      if (newlyDropped > 0) {
        this.cursorDroppedCount = series.droppedCount;
        const shifted = this.cursorIndex - newlyDropped;
        if (shifted < 0) {
          this.clearCursorInternal(true, 'programmatic');
        } else {
          this.cursorIndex = shifted;
          this.onCursorChangeCb?.(shifted, series.getTimeAt(shifted), 'programmatic');
        }
      } else if (this.cursorIndex >= series.count) {
        this.clearCursorInternal(true, 'programmatic');
      }
    }
  }

  getCursorIndex(): number | null {
    return this.cursorIndex;
  }

  getCursorViewTime(): number | null {
    if (this.cursorIndex === null || !this.seriesB || this.cursorIndex >= this.seriesB.count) {
      return null;
    }
    return this.getSeriesSampleTime(this.seriesB, this.cursorIndex);
  }

  setCursorIndex(sampleIndex: number | null, pinned = true): void {
    if (sampleIndex === null || !this.seriesB || this.seriesB.count === 0) {
      this.clearCursorInternal(false);
      return;
    }
    this.assignCursor(
      clamp(Math.round(sampleIndex), 0, this.seriesB.count - 1),
      pinned,
      this.seriesB,
    );
  }

  setCursorViewTime(tView: number | null, pinned = true): void {
    if (tView === null || !Number.isFinite(tView) || !this.seriesB || this.seriesB.count === 0) {
      this.clearCursorInternal(false);
      return;
    }
    const idx = this.findSeriesNearestIndex(this.seriesB, tView);
    if (idx >= 0) {
      this.assignCursor(idx, pinned, this.seriesB);
    }
  }

  setHoverNormX(normX: number | null): void {
    this.hoverNormX = normX === null ? null : clamp(normX, 0, 1);
  }

  resize(width: number, height: number, dpr = 1): void {
    if (this._disposed) return;
    const metrics = resolveCanvasResizeMetrics(width, height, dpr, 120, 64);
    if (!metrics) return;
    this.cssWidth = metrics.cssWidth;
    this.cssHeight = metrics.cssHeight;
    this.dpr = metrics.dpr;
    this.contextCtrl.syncBufferSize(metrics.pixelWidth, metrics.pixelHeight);
  }

  getTimeDomain(): { minTimeSec: number; maxTimeSec: number; totalDurationSec: number } {
    const active = this.getActiveSeriesList();
    if (this.episodeMode) {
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
        const a0 = s.alignedFirstTime;
        const a1 = Math.max(s.alignedLastTime, a0 + s.expectedDurationSec);
        if (a0 < minT) minT = a0;
        if (a1 > maxT) maxT = a1;
      }
      if (!Number.isFinite(minT) || !Number.isFinite(maxT)) {
        const span = Math.max(WAVEFORM_MIN_WINDOW_SEC, plannedDur);
        return { minTimeSec: 0, maxTimeSec: span, totalDurationSec: span };
      }
      if (minT + plannedDur > maxT) {
        maxT = minT + plannedDur;
      }
      const span = Math.max(WAVEFORM_MIN_WINDOW_SEC, maxT - minT);
      return {
        minTimeSec: minT,
        maxTimeSec: minT + span,
        totalDurationSec: span,
      };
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
      const a0 = s.alignedFirstTime;
      const a1 = Math.max(s.alignedLastTime, a0 + s.expectedDurationSec);
      if (a0 < minT) minT = a0;
      if (a1 > maxT) maxT = a1;
    }
    if (!Number.isFinite(minT) || !Number.isFinite(maxT)) {
      return { minTimeSec: 0, maxTimeSec: 1.0, totalDurationSec: 1.0 };
    }
    const span = Math.max(1.0, maxT - minT);
    return {
      minTimeSec: minT,
      maxTimeSec: minT + span,
      totalDurationSec: span,
    };
  }

  getTotalDurationSec(): number {
    return this.getTimeDomain().totalDurationSec;
  }

  private getPlotRect(): WaveformPlotRect {
    const x = this.padding.left;
    const y = this.padding.top;
    const width = Math.max(24, this.cssWidth - this.padding.left - this.padding.right);
    const height = Math.max(24, this.cssHeight - this.padding.top - this.padding.bottom);
    return { x, y, width, height };
  }

  private syncAutoFollowWindow(): void {
    const domain = this.getTimeDomain();
    const maxWin = Math.max(
      WAVEFORM_MIN_WINDOW_SEC,
      Math.min(WAVEFORM_MAX_WINDOW_SEC, domain.totalDurationSec),
    );
    if (this.viewport.autoFollow) {
      this.viewport.viewStartSec = domain.minTimeSec;
      this.viewport.viewWindowSec = maxWin;
    } else {
      const safeWin = Number.isFinite(this.viewport.viewWindowSec) ? this.viewport.viewWindowSec : maxWin;
      const win = clamp(safeWin, WAVEFORM_MIN_WINDOW_SEC, maxWin);
      const maxStart = domain.minTimeSec + Math.max(0, domain.totalDurationSec - win);
      const safeStart = Number.isFinite(this.viewport.viewStartSec) ? this.viewport.viewStartSec : domain.minTimeSec;
      this.viewport.viewWindowSec = win;
      this.viewport.viewStartSec = clamp(safeStart, domain.minTimeSec, maxStart);
    }
  }

  private recordViewportSignature(snap: WaveformViewportSnapshot): void {
    if (!this.lastNotifiedVp) {
      this.lastNotifiedVp = {
        viewStartSec: snap.viewStartSec,
        viewWindowSec: snap.viewWindowSec,
        totalDurationSec: snap.totalDurationSec,
        autoFollow: snap.autoFollow,
        yMin: snap.yMin,
        yMax: snap.yMax,
        cssWidth: snap.cssWidth,
        cssHeight: snap.cssHeight,
      };
      return;
    }
    this.lastNotifiedVp.viewStartSec = snap.viewStartSec;
    this.lastNotifiedVp.viewWindowSec = snap.viewWindowSec;
    this.lastNotifiedVp.totalDurationSec = snap.totalDurationSec;
    this.lastNotifiedVp.autoFollow = snap.autoFollow;
    this.lastNotifiedVp.yMin = snap.yMin;
    this.lastNotifiedVp.yMax = snap.yMax;
    this.lastNotifiedVp.cssWidth = snap.cssWidth;
    this.lastNotifiedVp.cssHeight = snap.cssHeight;
  }

  private notifyViewportIfChanged(force = false): void {
    if (!this.onViewportChangeCb) return;
    const totalDur = this.getTotalDurationSec();
    const prev = this.lastNotifiedVp;
    const changed = force
      || !prev
      || Math.abs(this.viewport.viewStartSec - prev.viewStartSec) > 1e-6
      || Math.abs(this.viewport.viewWindowSec - prev.viewWindowSec) > 1e-6
      || Math.abs(totalDur - prev.totalDurationSec) > 1e-6
      || this.viewport.autoFollow !== prev.autoFollow
      || Math.abs(this.yMin - prev.yMin) > 1e-6
      || Math.abs(this.yMax - prev.yMax) > 1e-6
      || this.cssWidth !== prev.cssWidth
      || this.cssHeight !== prev.cssHeight;
    if (!changed) return;
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb(snap);
  }

  zoomBy(factor: number, anchorNormX = 0.5): WaveformViewportSnapshot {
    if (this._suspended) return this.getViewportSnapshot();
    this.syncAutoFollowWindow();
    const domain = this.getTimeDomain();
    this.viewport = zoomTimeWindow(this.viewport, factor, anchorNormX, domain.totalDurationSec, domain.minTimeSec);
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  zoomIn(anchorNormX = 0.5): WaveformViewportSnapshot {
    return this.zoomBy(0.65, anchorNormX);
  }

  zoomOut(anchorNormX = 0.5): WaveformViewportSnapshot {
    return this.zoomBy(1 / 0.65, anchorNormX);
  }

  panByFraction(deltaNormX: number): WaveformViewportSnapshot {
    if (this._suspended) return this.getViewportSnapshot();
    this.syncAutoFollowWindow();
    const domain = this.getTimeDomain();
    this.viewport = panTimeWindow(this.viewport, deltaNormX, domain.totalDurationSec, domain.minTimeSec);
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  panByPixels(deltaCssPx: number): WaveformViewportSnapshot {
    if (this._suspended) return this.getViewportSnapshot();
    const plotW = this.getPlotRect().width;
    return this.panByFraction(-deltaCssPx / Math.max(1, plotW));
  }

  setTimeWindow(startSec: number, windowSec: number, autoFollow = false): WaveformViewportSnapshot {
    if (this._suspended) return this.getViewportSnapshot();
    const domain = this.getTimeDomain();
    const maxWin = Math.max(
      WAVEFORM_MIN_WINDOW_SEC,
      Math.min(WAVEFORM_MAX_WINDOW_SEC, domain.totalDurationSec),
    );
    const safeWin = Number.isFinite(windowSec) ? windowSec : maxWin;
    const win = clamp(safeWin, WAVEFORM_MIN_WINDOW_SEC, maxWin);
    const maxStart = domain.minTimeSec + Math.max(0, domain.totalDurationSec - win);
    const safeStart = Number.isFinite(startSec) ? startSec : domain.minTimeSec;
    this.viewport = {
      viewStartSec: clamp(safeStart, domain.minTimeSec, maxStart),
      viewWindowSec: win,
      autoFollow,
    };
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  applySynchronizedViewport(state: Readonly<TimeViewportState>, notify = false): void {
    this.viewport = {
      viewStartSec: state.viewStartSec,
      viewWindowSec: clamp(state.viewWindowSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC),
      autoFollow: state.autoFollow,
    };
    if (notify) {
      this.notifyViewportIfChanged(true);
    } else {
      const snap = this.getViewportSnapshot();
      this.recordViewportSignature(snap);
    }
  }

  resetView(): WaveformViewportSnapshot {
    if (this._suspended) return this.getViewportSnapshot();
    const domain = this.getTimeDomain();
    this.viewport = {
      viewStartSec: domain.minTimeSec,
      viewWindowSec: clamp(domain.totalDurationSec, WAVEFORM_MIN_WINDOW_SEC, WAVEFORM_MAX_WINDOW_SEC),
      autoFollow: true,
    };
    const snap = this.getViewportSnapshot();
    this.recordViewportSignature(snap);
    this.onViewportChangeCb?.(snap);
    return snap;
  }

  private getEpisodeMarkerAlignShift(): number {
    if (!this.alignToExcitationTrigger || !this.seriesB || this.seriesB.count === 0) {
      return 0;
    }
    const shift = this.seriesB.getExcitationStartTime() - this.seriesB.firstTime;
    return Number.isFinite(shift) ? shift : 0;
  }

  private computeEpisodeMarkerSnapshot(plot: WaveformPlotRect): EpisodeMarkerSnapshot | null {
    const m = this.episodeMarkers;
    if (!m) return null;

    const viewStart = this.viewport.viewStartSec;
    const viewWindow = Math.max(1e-6, this.viewport.viewWindowSec);
    const viewEnd = viewStart + viewWindow;
    const alignShift = this.getEpisodeMarkerAlignShift();
    const projectTime = (tRel: number): number => tRel - alignShift;

    const rawTotalDur = m.totalDurationS !== null && Number.isFinite(m.totalDurationS) && m.totalDurationS >= 0
      ? m.totalDurationS
      : null;
    const rawActiveDur = m.activeExcitationDurationS !== null
      && Number.isFinite(m.activeExcitationDurationS)
      && m.activeExcitationDurationS > 0
      ? m.activeExcitationDurationS
      : null;
    const effectiveActiveDur = rawActiveDur !== null && rawTotalDur !== null && rawTotalDur > 0
      ? Math.min(rawActiveDur, rawTotalDur)
      : rawActiveDur;
    const hasDecayTail = effectiveActiveDur !== null
      && rawTotalDur !== null
      && rawTotalDur > effectiveActiveDur + 1e-6;
    const decayTailDurationS = hasDecayTail && rawTotalDur !== null && effectiveActiveDur !== null
      ? Math.max(0, rawTotalDur - effectiveActiveDur)
      : 0;

    let activeSpanStartX: number | null = null;
    let activeSpanEndX: number | null = null;
    let activeDividerNormX: number | null = null;
    let activeDividerScreenX: number | null = null;
    if (effectiveActiveDur !== null) {
      const activeStartV = projectTime(0);
      const activeEndV = projectTime(effectiveActiveDur);
      if (activeEndV >= viewStart && activeStartV <= viewEnd) {
        activeSpanStartX = clamp(plot.x + timeToNormX(activeStartV, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
        activeSpanEndX = clamp(plot.x + timeToNormX(activeEndV, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
      }
      const nx = timeToNormX(activeEndV, viewStart, viewWindow);
      if (nx >= 0 && nx <= 1) {
        activeDividerNormX = nx;
        activeDividerScreenX = plot.x + nx * plot.width;
      }
    }

    let decayTailStartX: number | null = null;
    let decayTailEndX: number | null = null;
    if (hasDecayTail && effectiveActiveDur !== null && rawTotalDur !== null) {
      const decayStartV = projectTime(effectiveActiveDur);
      const decayEndV = projectTime(rawTotalDur);
      if (decayEndV >= viewStart && decayStartV <= viewEnd) {
        decayTailStartX = clamp(plot.x + timeToNormX(decayStartV, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
        decayTailEndX = clamp(plot.x + timeToNormX(decayEndV, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
      }
    }

    const settlingTimeS = m.settlingTimeS !== null && Number.isFinite(m.settlingTimeS) && m.settlingTimeS >= 0
      ? m.settlingTimeS
      : null;
    const rawSettlingMarkerTimeS = settlingTimeS !== null
      ? (effectiveActiveDur ?? 0) + settlingTimeS
      : null;
    const settlingMarkerTimeS = rawSettlingMarkerTimeS !== null
      ? (rawTotalDur !== null && rawTotalDur > 0 ? Math.min(rawSettlingMarkerTimeS, rawTotalDur) : rawSettlingMarkerTimeS)
      : null;
    let settlingNormX: number | null = null;
    let settlingScreenX: number | null = null;
    if (settlingMarkerTimeS !== null) {
      const nx = timeToNormX(projectTime(settlingMarkerTimeS), viewStart, viewWindow);
      if (nx >= 0 && nx <= 1) {
        settlingNormX = nx;
        settlingScreenX = plot.x + nx * plot.width;
      }
    }

    const solvedSampleCount = Math.max(0, Math.trunc(m.solvedSampleCount));
    const totalSampleCount = Math.max(solvedSampleCount, Math.trunc(m.totalSampleCount));
    const isProgressive = totalSampleCount > solvedSampleCount;
    const solvedEndTimeSec = m.solvedEndTimeSec !== null && Number.isFinite(m.solvedEndTimeSec)
      ? m.solvedEndTimeSec
      : null;

    let solvedEndNormX: number | null = null;
    let solvedEndScreenX: number | null = null;
    let pendingTailStartX: number | null = null;
    let pendingTailEndX: number | null = null;
    let pendingTailStartT: number | null = null;
    let pendingTailEndT: number | null = null;
    if (isProgressive) {
      const tailStartT = solvedEndTimeSec ?? 0;
      const sampleDt = this.seriesB ? this.seriesB.sampleDtSec : OSCILLOSCOPE_SAMPLE_DT;
      const tailEndT = rawTotalDur ?? Math.max(tailStartT, (totalSampleCount - 1) * sampleDt);
      const tailStartV = projectTime(tailStartT);
      const tailEndV = projectTime(tailEndT);
      pendingTailStartT = tailStartT;
      pendingTailEndT = tailEndT;
      if (solvedEndTimeSec !== null) {
        const nx = timeToNormX(projectTime(solvedEndTimeSec), viewStart, viewWindow);
        if (nx >= 0 && nx <= 1) {
          solvedEndNormX = nx;
          solvedEndScreenX = plot.x + nx * plot.width;
        }
      }
      if (tailEndT > tailStartT + 1e-6 && tailEndV >= viewStart && tailStartV <= viewEnd) {
        pendingTailStartX = clamp(plot.x + timeToNormX(tailStartV, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
        pendingTailEndX = clamp(plot.x + timeToNormX(tailEndV, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
      }
    }

    const divergedTimeSec = m.divergedTimeSec !== null && Number.isFinite(m.divergedTimeSec)
      ? m.divergedTimeSec
      : null;
    let divergedNormX: number | null = null;
    let divergedScreenX: number | null = null;
    if (divergedTimeSec !== null) {
      const nx = timeToNormX(projectTime(divergedTimeSec), viewStart, viewWindow);
      if (nx >= 0 && nx <= 1) {
        divergedNormX = nx;
        divergedScreenX = plot.x + nx * plot.width;
      }
    }

    const rulerSegments: TimelineRulerSegment[] = [];
    if (effectiveActiveDur !== null && activeSpanStartX !== null && activeSpanEndX !== null && activeSpanEndX > activeSpanStartX) {
      const nx0 = clamp(timeToNormX(projectTime(0), viewStart, viewWindow), 0, 1);
      const nx1 = clamp(timeToNormX(projectTime(effectiveActiveDur), viewStart, viewWindow), 0, 1);
      rulerSegments.push({
        kind: 'active_excitation',
        startTimeSec: 0,
        endTimeSec: effectiveActiveDur,
        normX0: nx0,
        normX1: nx1,
        screenX0: activeSpanStartX,
        screenX1: activeSpanEndX,
        labelZh: '激励有效段',
        labelEn: 'Active Excitation',
      });
    }
    if (hasDecayTail && effectiveActiveDur !== null && rawTotalDur !== null && decayTailStartX !== null && decayTailEndX !== null && decayTailEndX > decayTailStartX) {
      const nx0 = clamp(timeToNormX(projectTime(effectiveActiveDur), viewStart, viewWindow), 0, 1);
      const nx1 = clamp(timeToNormX(projectTime(rawTotalDur), viewStart, viewWindow), 0, 1);
      rulerSegments.push({
        kind: 'decay_tail',
        startTimeSec: effectiveActiveDur,
        endTimeSec: rawTotalDur,
        normX0: nx0,
        normX1: nx1,
        screenX0: decayTailStartX,
        screenX1: decayTailEndX,
        labelZh: '自动平息衰减尾段',
        labelEn: 'Decay Tail',
      });
    }
    if (isProgressive && pendingTailStartT !== null && pendingTailEndT !== null && pendingTailStartX !== null && pendingTailEndX !== null && pendingTailEndX > pendingTailStartX) {
      const nx0 = clamp(timeToNormX(projectTime(pendingTailStartT), viewStart, viewWindow), 0, 1);
      const nx1 = clamp(timeToNormX(projectTime(pendingTailEndT), viewStart, viewWindow), 0, 1);
      rulerSegments.push({
        kind: 'pending_solve',
        startTimeSec: pendingTailStartT,
        endTimeSec: pendingTailEndT,
        normX0: nx0,
        normX1: nx1,
        screenX0: pendingTailStartX,
        screenX1: pendingTailEndX,
        labelZh: '求解中',
        labelEn: 'Solving',
      });
    }

    const terminationKind = m.terminationKind ?? null;
    const terminationStatus = getTerminationStatusDisplay(terminationKind);
    const terminationBadge = formatTerminationStatusBadge(terminationKind, settlingTimeS);

    return {
      activeExcitationDurationS: effectiveActiveDur,
      totalDurationS: rawTotalDur,
      activeSpanStartX,
      activeSpanEndX,
      activeDividerNormX,
      activeDividerScreenX,
      hasDecayTail,
      decayTailDurationS,
      decayTailStartX,
      decayTailEndX,
      terminationKind,
      terminationStatus,
      terminationBadge,
      settlingTimeS,
      settlingMarkerTimeS,
      settlingNormX,
      settlingScreenX,
      rulerSegments,
      solvedSampleCount,
      totalSampleCount,
      isProgressive,
      solvedEndTimeSec,
      solvedEndNormX,
      solvedEndScreenX,
      pendingTailStartX,
      pendingTailEndX,
      stoppedEarly: terminationKind === 'stopped_and_settled',
      truncatedDistanceM: m.truncatedDistanceM,
      divergedAtSample: m.divergedAtSample,
      divergedTimeSec,
      divergedNormX,
      divergedScreenX,
      failureReason: m.failureReason,
    };
  }

  getViewportSnapshot(): WaveformViewportSnapshot {
    this.syncAutoFollowWindow();
    const domain = this.getTimeDomain();
    const viewStartSec = this.viewport.viewStartSec;
    const viewWindowSec = this.viewport.viewWindowSec;
    const viewEndSec = viewStartSec + viewWindowSec;
    const plotRect = this.getPlotRect();
    const episodeMarkers = this.computeEpisodeMarkerSnapshot(plotRect);
    return {
      viewStartSec,
      viewWindowSec,
      viewEndSec,
      totalDurationSec: domain.totalDurationSec,
      minTimeSec: domain.minTimeSec,
      maxTimeSec: domain.maxTimeSec,
      autoFollow: this.viewport.autoFollow,
      alignToExcitationTrigger: this.alignToExcitationTrigger,
      deltaMode: this.deltaConfig.enabled,
      ...(this.episodeFocusTrackId !== null ? { focusTrackId: this.episodeFocusTrackId } : {}),
      ...(episodeMarkers !== null ? { episodeMarkers } : {}),
      yMin: this.yMin,
      yMax: this.yMax,
      cssWidth: this.cssWidth,
      cssHeight: this.cssHeight,
      dpr: this.dpr,
      plotRect,
      xTicks: computeAxisTicks(viewStartSec, viewEndSec, 4),
      yTicks: computeAxisTicks(this.yMin, this.yMax, 4),
      suspended: this._suspended,
    };
  }

  attachInteraction(element: HTMLElement = this.canvas): () => void {
    this.detachInteraction();
    let mode: 'none' | 'scrub' | 'pan' = 'none';
    let lastPanX = 0;
    let activePointerId: number | null = null;

    const releaseCapture = (): void => {
      if (activePointerId === null) return;
      const pointerId = activePointerId;
      activePointerId = null;
      if (typeof element.releasePointerCapture === 'function') {
        try {
          if (typeof element.hasPointerCapture !== 'function' || element.hasPointerCapture(pointerId)) {
            element.releasePointerCapture(pointerId);
          }
        } catch {
        }
      }
    };

    const getNormXFromClientX = (clientX: number): number => {
      const rect = element.getBoundingClientRect();
      const plot = this.getPlotRect();
      const localX = rect.width > 0 ? (clientX - rect.left) * (this.cssWidth / rect.width) : 0;
      return clamp((localX - plot.x) / Math.max(1, plot.width), 0, 1);
    };

    const scrubAtClientX = (clientX: number, source: CursorChangeSource): void => {
      const normX = getNormXFromClientX(clientX);
      this.hoverNormX = normX;
      const series = this.seriesB;
      if (!series || series.count === 0) return;
      this.syncAutoFollowWindow();
      const tView = normXToTime(normX, this.viewport.viewStartSec, this.viewport.viewWindowSec);
      const idx = this.findSeriesNearestIndex(series, tView);
      if (idx >= 0) {
        this.assignCursor(idx, true, series);
        this.onCursorChangeCb?.(idx, series.getTimeAt(idx), source);
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (this._suspended) return;
      e.preventDefault();
      const anchor = getNormXFromClientX(e.clientX);
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        this.panByFraction((delta / 400) * 0.5);
      } else {
        const factor = Math.exp(clamp(e.deltaY, -240, 240) * 0.0022);
        this.zoomBy(factor, anchor);
      }
      this.render();
    };

    const onPointerDown = (e: PointerEvent) => {
      if (this._suspended) {
        mode = 'none';
        return;
      }
      if (e.button === 1 || (e.button === 0 && (e.shiftKey || e.altKey))) {
        e.preventDefault();
        mode = 'pan';
        lastPanX = e.clientX;
      } else if (e.button === 0) {
        e.preventDefault();
        mode = 'scrub';
        scrubAtClientX(e.clientX, 'pointer');
        this.render();
      } else {
        return;
      }
      if (typeof element.setPointerCapture === 'function') {
        try {
          element.setPointerCapture(e.pointerId);
          activePointerId = e.pointerId;
        } catch {
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (this._suspended) {
        mode = 'none';
        releaseCapture();
        return;
      }
      if (mode === 'pan') {
        const rect = element.getBoundingClientRect();
        const scaleX = rect.width > 0 ? this.cssWidth / rect.width : 1;
        const dx = (e.clientX - lastPanX) * scaleX;
        lastPanX = e.clientX;
        this.panByPixels(dx);
        this.render();
        return;
      }
      if (mode === 'scrub') {
        scrubAtClientX(e.clientX, 'drag');
        this.render();
        return;
      }
      const normX = getNormXFromClientX(e.clientX);
      this.hoverNormX = normX;
      const series = this.seriesB;
      if (series && series.count > 0 && !this.cursorPinned) {
        this.syncAutoFollowWindow();
        const tView = normXToTime(normX, this.viewport.viewStartSec, this.viewport.viewWindowSec);
        const idx = this.findSeriesNearestIndex(series, tView);
        if (idx >= 0) {
          this.onHoverChangeCb?.(idx, series.getTimeAt(idx));
        }
      }
      this.render();
    };

    const onPointerUp = () => {
      mode = 'none';
      releaseCapture();
    };

    const onPointerLeave = () => {
      if (this._suspended) {
        mode = 'none';
        return;
      }
      if (mode === 'none') {
        this.hoverNormX = null;
        if (!this.cursorPinned) {
          this.onHoverChangeCb?.(null, null);
        }
        this.render();
      }
    };

    const onDoubleClick = () => {
      if (this._suspended) return;
      if (this.cursorIndex !== null || this.cursorPinned) {
        this.clearCursorInternal(true, 'clear');
      } else {
        this.resetView();
      }
      this.render();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (this._suspended) return;
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        e.stopPropagation();
        this.zoomIn();
        this.render();
        return;
      }
      if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        e.stopPropagation();
        this.zoomOut();
        this.render();
        return;
      }
      if (e.key === '0') {
        e.preventDefault();
        e.stopPropagation();
        this.resetView();
        this.render();
        return;
      }
      const series = this.seriesB;
      if (!series || series.count === 0) return;
      if (e.key === 'Escape') {
        if (this.cursorIndex !== null || this.cursorPinned) {
          e.preventDefault();
          e.stopPropagation();
          this.clearCursorInternal(true, 'clear');
          this.render();
        }
        return;
      }
      const step = e.shiftKey ? 10 : 1;
      const cur = this.cursorIndex ?? series.count - 1;
      let next: number;
      if (e.key === 'ArrowRight') next = cur + step;
      else if (e.key === 'ArrowLeft') next = cur - step;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = series.count - 1;
      else return;
      e.preventDefault();
      e.stopPropagation();
      const clamped = clamp(next, 0, series.count - 1);
      this.assignCursor(clamped, true, series);
      this.onCursorChangeCb?.(clamped, series.getTimeAt(clamped), 'keyboard');
      this.render();
    };

    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('pointerdown', onPointerDown);
    element.addEventListener('pointermove', onPointerMove);
    element.addEventListener('pointerleave', onPointerLeave);
    element.addEventListener('dblclick', onDoubleClick);
    element.addEventListener('keydown', onKeyDown);
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerUp);
    }

    this.cancelActiveInteraction = () => {
      mode = 'none';
      releaseCapture();
    };

    const detach = () => {
      mode = 'none';
      releaseCapture();
      this.cancelActiveInteraction = null;
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('pointerdown', onPointerDown);
      element.removeEventListener('pointermove', onPointerMove);
      element.removeEventListener('pointerleave', onPointerLeave);
      element.removeEventListener('dblclick', onDoubleClick);
      element.removeEventListener('keydown', onKeyDown);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerUp);
      }
    };
    this.interactionDetach = detach;
    return detach;
  }

  detachInteraction(): void {
    this.cancelActiveInteraction = null;
    if (this.interactionDetach) {
      this.interactionDetach();
      this.interactionDetach = null;
    }
  }

  private ensureCapacity(requiredCapacity: number): void {
    if (requiredCapacity <= this.capacity) return;
    this.capacity = requiredCapacity;
    this.uploadScratch = new Float32Array((this.capacity + 2) * 2);
    const gl = this.contextCtrl.gl;
    if (gl) {
      const traceBufferBytes = (this.capacity + 2) * 2 * 4;
      const resizeList = (vbos: WebGLBuffer[]) => {
        for (let i = 0; i < vbos.length; i += 1) {
          gl.bindBuffer(gl.ARRAY_BUFFER, vbos[i]!);
          gl.bufferData(gl.ARRAY_BUFFER, traceBufferBytes, gl.DYNAMIC_DRAW);
        }
      };
      resizeList(this.cacheB.vbos);
      resizeList(this.cacheA.vbos);
      for (const extra of this.extraPresetCaches) resizeList(extra.vbos);
      resizeList(this.deltaCache.vbos);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
    }
    this.invalidateAllCaches();
  }

  private recomputeRawBoundsCpu(
    cache: SeriesGpuCache,
    series: OscilloscopeSeries,
    traces: readonly ChannelTraceDef[],
  ): void {
    const storage = series.words;
    const cap = series.capacity;
    const head = series.head;
    const count = series.count;
    const stride = series.sampleStride;
    const firstChunk = Math.min(count, cap - head);
    const secondChunk = count - firstChunk;

    for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
      const wOff = traces[tIdx]!.wordOffset;
      if (wOff >= stride) {
        cache.rawMin[tIdx] = Number.POSITIVE_INFINITY;
        cache.rawMax[tIdx] = Number.NEGATIVE_INFINITY;
        continue;
      }
      let rMin = Number.POSITIVE_INFINITY;
      let rMax = Number.NEGATIVE_INFINITY;
      for (let i = 0; i < firstChunk; i += 1) {
        const yVal = sanitizeGpuFloat32(storage[(head + i) * stride + wOff]!);
        if (Number.isFinite(yVal)) {
          if (yVal < rMin) rMin = yVal;
          if (yVal > rMax) rMax = yVal;
        }
      }
      for (let i = 0; i < secondChunk; i += 1) {
        const yVal = sanitizeGpuFloat32(storage[i * stride + wOff]!);
        if (Number.isFinite(yVal)) {
          if (yVal < rMin) rMin = yVal;
          if (yVal > rMax) rMax = yVal;
        }
      }
      cache.rawMin[tIdx] = rMin;
      cache.rawMax[tIdx] = rMax;
    }
  }

  private syncSeriesCache(
    gl: WebGL2RenderingContext | null,
    cache: SeriesGpuCache,
    series: OscilloscopeSeries | null,
    group: ChannelGroupDef,
  ): boolean {
    if (!this.presetMode && cache === this.cacheB) {
      this.reconcileCursorWithSeriesB(series);
    }

    if (!series || series.count === 0) {
      cache.series = series;
      cache.groupId = group.id;
      cache.version = series ? series.version : -1;
      cache.epochGeneration = series ? series.epochGeneration : -1;
      cache.totalAppended = 0;
      cache.droppedCount = 0;
      cache.evictedSinceBoundsScan = 0;
      cache.boundsValid = false;
      return false;
    }

    if (series.capacity > this.capacity) {
      this.ensureCapacity(series.capacity);
    }
    if (gl && cache.vbos.length < MAX_TRACES) {
      this.ensureCacheVbos(gl, cache);
    }

    const sameSeries = cache.series === series
      && cache.groupId === group.id
      && cache.epochGeneration === series.epochGeneration;

    if (sameSeries && cache.version === series.version && cache.boundsValid) {
      return false;
    }

    const delta = sameSeries ? series.totalAppended - cache.totalAppended : series.count;
    const needReEpoch = sameSeries && (series.lastTime - cache.vboEpochTime >= 128.0);
    const canIncremental = sameSeries
      && cache.boundsValid
      && !needReEpoch
      && delta > 0
      && delta < series.capacity;

    const traces = group.traces.length <= MAX_TRACES ? group.traces : group.traces.slice(0, MAX_TRACES);
    const storage = series.words;
    const cap = series.capacity;
    const head = series.head;
    const count = series.count;
    const stride = series.sampleStride;

    if (canIncremental) {
      const startLogical = count - delta;
      const startSlot = (head + startLogical) % cap;
      const firstLen = Math.min(delta, cap - startSlot);
      const secondLen = delta - firstLen;
      const epochT = cache.vboEpochTime;

      for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
        const trace = traces[tIdx]!;
        const wOff = trace.wordOffset;
        const missingWord = wOff >= stride;
        let rMin = cache.rawMin[tIdx]!;
        let rMax = cache.rawMax[tIdx]!;

        for (let i = 0; i < firstLen; i += 1) {
          const slot = startSlot + i;
          const base = slot * stride;
          const tVal = storage[base + O.t]!;
          const yVal = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[base + wOff]!);
          this.uploadScratch[i * 2] = sanitizeGpuFloat32(tVal - epochT);
          this.uploadScratch[i * 2 + 1] = yVal;
          if (Number.isFinite(yVal)) {
            if (yVal < rMin) rMin = yVal;
            if (yVal > rMax) rMax = yVal;
          }
        }
        if (gl) {
          gl.bindBuffer(gl.ARRAY_BUFFER, cache.vbos[tIdx]!);
          gl.bufferSubData(gl.ARRAY_BUFFER, startSlot * 8, this.uploadScratch.subarray(0, firstLen * 2));
        }

        if (secondLen > 0) {
          for (let i = 0; i < secondLen; i += 1) {
            const base = i * stride;
            const tVal = storage[base + O.t]!;
            const yVal = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[base + wOff]!);
            this.uploadScratch[i * 2] = sanitizeGpuFloat32(tVal - epochT);
            this.uploadScratch[i * 2 + 1] = yVal;
            if (Number.isFinite(yVal)) {
              if (yVal < rMin) rMin = yVal;
              if (yVal > rMax) rMax = yVal;
            }
          }
          if (gl) {
            gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.uploadScratch.subarray(0, secondLen * 2));
          }
        }

        if (gl && head + count > cap) {
          const lastBase = (cap - 1) * stride;
          this.uploadScratch[0] = sanitizeGpuFloat32(storage[lastBase + O.t]! - epochT);
          this.uploadScratch[1] = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[lastBase + wOff]!);
          this.uploadScratch[2] = sanitizeGpuFloat32(storage[O.t]! - epochT);
          this.uploadScratch[3] = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[wOff]!);
          gl.bufferSubData(gl.ARRAY_BUFFER, this.capacity * 8, this.uploadScratch.subarray(0, 4));
        }

        cache.rawMin[tIdx] = rMin;
        cache.rawMax[tIdx] = rMax;
      }

      const newlyDropped = Math.max(0, series.droppedCount - cache.droppedCount);
      cache.droppedCount = series.droppedCount;
      if (newlyDropped > 0) {
        cache.evictedSinceBoundsScan += newlyDropped;
        if (cache.evictedSinceBoundsScan >= 100) {
          cache.evictedSinceBoundsScan = 0;
          this.recomputeRawBoundsCpu(cache, series, traces);
        }
      }

      cache.version = series.version;
      cache.totalAppended = series.totalAppended;
      return true;
    }

    const epochT = series.firstTime;
    cache.vboEpochTime = epochT;
    const firstChunk = Math.min(count, cap - head);
    const secondChunk = count - firstChunk;

    for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
      const trace = traces[tIdx]!;
      const wOff = trace.wordOffset;
      const missingWord = wOff >= stride;
      let rMin = Number.POSITIVE_INFINITY;
      let rMax = Number.NEGATIVE_INFINITY;

      for (let i = 0; i < firstChunk; i += 1) {
        const slot = head + i;
        const base = slot * stride;
        const yVal = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[base + wOff]!);
        this.uploadScratch[i * 2] = sanitizeGpuFloat32(storage[base + O.t]! - epochT);
        this.uploadScratch[i * 2 + 1] = yVal;
        if (Number.isFinite(yVal)) {
          if (yVal < rMin) rMin = yVal;
          if (yVal > rMax) rMax = yVal;
        }
      }
      if (gl) {
        gl.bindBuffer(gl.ARRAY_BUFFER, cache.vbos[tIdx]!);
        gl.bufferSubData(gl.ARRAY_BUFFER, head * 8, this.uploadScratch.subarray(0, firstChunk * 2));
      }

      if (secondChunk > 0) {
        for (let i = 0; i < secondChunk; i += 1) {
          const base = i * stride;
          const yVal = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[base + wOff]!);
          this.uploadScratch[i * 2] = sanitizeGpuFloat32(storage[base + O.t]! - epochT);
          this.uploadScratch[i * 2 + 1] = yVal;
          if (Number.isFinite(yVal)) {
            if (yVal < rMin) rMin = yVal;
            if (yVal > rMax) rMax = yVal;
          }
        }
        if (gl) {
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.uploadScratch.subarray(0, secondChunk * 2));
          const lastBase = (cap - 1) * stride;
          this.uploadScratch[0] = sanitizeGpuFloat32(storage[lastBase + O.t]! - epochT);
          this.uploadScratch[1] = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[lastBase + wOff]!);
          this.uploadScratch[2] = sanitizeGpuFloat32(storage[O.t]! - epochT);
          this.uploadScratch[3] = missingWord ? Number.NaN : sanitizeGpuFloat32(storage[wOff]!);
          gl.bufferSubData(gl.ARRAY_BUFFER, this.capacity * 8, this.uploadScratch.subarray(0, 4));
        }
      }

      cache.rawMin[tIdx] = rMin;
      cache.rawMax[tIdx] = rMax;
    }

    cache.series = series;
    cache.groupId = group.id;
    cache.epochGeneration = series.epochGeneration;
    cache.version = series.version;
    cache.totalAppended = series.totalAppended;
    cache.droppedCount = series.droppedCount;
    cache.evictedSinceBoundsScan = 0;
    cache.boundsValid = true;
    return true;
  }

  private syncDeltaCache(
    gl: WebGL2RenderingContext | null,
    group: ChannelGroupDef,
  ): boolean {
    const pair = this.resolveDeltaPair();
    if (!pair) {
      this.deltaCache.valid = false;
      this.deltaCache.sampleCount = 0;
      return false;
    }
    const { seriesA, seriesB } = pair;
    const dc = this.deltaCache;
    if (
      dc.valid
      && dc.seriesA === seriesA
      && dc.seriesB === seriesB
      && dc.versionA === seriesA.version
      && dc.versionB === seriesB.version
      && dc.groupId === group.id
      && dc.units === this.units
      && dc.aligned === this.alignToExcitationTrigger
    ) {
      return false;
    }

    if (seriesB.count > this.capacity) {
      this.ensureCapacity(seriesB.count);
    }

    const traces = group.traces.length <= MAX_TRACES ? group.traces : group.traces.slice(0, MAX_TRACES);
    if (gl) {
      this.ensureDeltaVbos(gl, traces.length);
    }

    const n = seriesB.count;
    let dMin = Number.POSITIVE_INFINITY;
    let dMax = Number.NEGATIVE_INFINITY;
    dc.values = new Array(traces.length);
    dc.traceMin.fill(Number.POSITIVE_INFINITY);
    dc.traceMax.fill(Number.NEGATIVE_INFINITY);

    for (let tIdx = 0; tIdx < traces.length; tIdx += 1) {
      const trace = traces[tIdx]!;
      const res = computeDeltaTraceSamples(seriesA, seriesB, trace, {
        units: this.units,
        aligned: this.alignToExcitationTrigger,
        raw: false,
      });
      if (tIdx === 0) {
        dc.times = res.times;
      }
      dc.values[tIdx] = res.values;
      if (res.validCount > 0) {
        dc.traceMin[tIdx] = res.min;
        dc.traceMax[tIdx] = res.max;
        if (res.min < dMin) dMin = res.min;
        if (res.max > dMax) dMax = res.max;
      }
      if (gl && n > 0) {
        for (let i = 0; i < n; i += 1) {
          this.uploadScratch[i * 2] = sanitizeGpuFloat32(res.times[i]!);
          this.uploadScratch[i * 2 + 1] = sanitizeGpuFloat32(res.values[i]!);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, dc.vbos[tIdx]!);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.uploadScratch.subarray(0, n * 2));
      }
    }

    dc.seriesA = seriesA;
    dc.seriesB = seriesB;
    dc.versionA = seriesA.version;
    dc.versionB = seriesB.version;
    dc.groupId = group.id;
    dc.units = this.units;
    dc.aligned = this.alignToExcitationTrigger;
    dc.sampleCount = n;
    dc.minVal = Number.isFinite(dMin) ? dMin : -10;
    dc.maxVal = Number.isFinite(dMax) ? dMax : 10;
    dc.valid = true;
    return true;
  }

  private computeYRange(group: ChannelGroupDef): void {
    const activeKeys = this.resolveEffectiveVisibleTraceKeys(group);

    if (this.deltaConfig.enabled && this.deltaCache.valid && this.deltaCache.sampleCount > 0) {
      let vMin = Number.POSITIVE_INFINITY;
      let vMax = Number.NEGATIVE_INFINITY;
      const traceLimit = Math.min(group.traces.length, MAX_TRACES);
      for (let i = 0; i < traceLimit; i += 1) {
        const trace = group.traces[i]!;
        if (activeKeys && !activeKeys.has(trace.key)) continue;
        const lo = sanitizeGpuFloat32(this.deltaCache.traceMin[i]!);
        const hi = sanitizeGpuFloat32(this.deltaCache.traceMax[i]!);
        if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
        if (lo < vMin) vMin = lo;
        if (hi > vMax) vMax = hi;
      }
      if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
        vMin = -10;
        vMax = 10;
      }
      if (0 < vMin) vMin = 0;
      if (0 > vMax) vMax = 0;
      const minSpan = (group.forceUnits && this.units === 'kg' ? group.minSpanKg : group.minSpan) * 0.25;
      const span = Math.max(vMax - vMin, minSpan, 1e-3);
      this.yMin = clamp(vMin - span * 0.12, -FLOAT32_MAX_SAFE, FLOAT32_MAX_SAFE);
      this.yMax = clamp(vMax + span * 0.12, -FLOAT32_MAX_SAFE, FLOAT32_MAX_SAFE);
      if (this.yMax <= this.yMin) {
        this.yMin = -10;
        this.yMax = 10;
      }
      return;
    }

    let vMin = Number.POSITIVE_INFINITY;
    let vMax = Number.NEGATIVE_INFINITY;

    const foldCache = (cache: SeriesGpuCache, series: OscilloscopeSeries | null) => {
      if (!series || series.count === 0 || !cache.boundsValid) return;
      for (let i = 0; i < group.traces.length && i < MAX_TRACES; i += 1) {
        const trace = group.traces[i]!;
        if (activeKeys && !activeKeys.has(trace.key)) continue;
        const rMin = cache.rawMin[i]!;
        const rMax = cache.rawMax[i]!;
        if (!Number.isFinite(rMin) || !Number.isFinite(rMax)) continue;
        const offset = series.getTraceBaseOffset(trace);
        const scale = trace.scale * (trace.isForce && this.units === 'kg' ? 1 / GRAVITY_MPS2 : 1);
        const a = sanitizeGpuFloat32((rMin - offset) * scale);
        const b = sanitizeGpuFloat32((rMax - offset) * scale);
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        const lo = a < b ? a : b;
        const hi = a < b ? b : a;
        if (lo < vMin) vMin = lo;
        if (hi > vMax) vMax = hi;
      }
    };

    if (this.presetMode) {
      for (let p = 0; p < this.presetEntries.length; p += 1) {
        foldCache(this.getPresetCache(p), this.presetEntries[p]!.series);
      }
    } else {
      foldCache(this.cacheB, this.seriesB);
      foldCache(this.cacheA, this.seriesA);
    }

    if (!Number.isFinite(vMin) || !Number.isFinite(vMax)) {
      vMin = -10;
      vMax = 50;
    }
    if (group.zeroLine !== null) {
      if (group.zeroLine < vMin) vMin = group.zeroLine;
      if (group.zeroLine > vMax) vMax = group.zeroLine;
    }
    const minSpan = group.forceUnits && this.units === 'kg' ? group.minSpanKg : group.minSpan;
    const span = Math.max(vMax - vMin, minSpan);
    this.yMin = clamp(vMin - span * 0.1, -FLOAT32_MAX_SAFE, FLOAT32_MAX_SAFE);
    this.yMax = clamp(vMax + span * 0.12, -FLOAT32_MAX_SAFE, FLOAT32_MAX_SAFE);
    if (this.yMax <= this.yMin) {
      this.yMin = -10;
      this.yMax = 50;
    }
  }

  private drawSeriesTracesWebGL2(
    gl: WebGL2RenderingContext,
    cache: SeriesGpuCache,
    series: OscilloscopeSeries,
    group: ChannelGroupDef,
    plot: WaveformPlotRect,
    style: {
      lineStyle: TraceLineStyle;
      alpha: number;
      widthPx: number;
      colorOverrideRgba?: readonly [number, number, number, number] | null;
    },
  ): void {
    const locs = this.traceLocs;
    if (!locs || series.count < 2) return;

    const viewStart = this.viewport.viewStartSec;
    const viewEnd = viewStart + this.viewport.viewWindowSec;
    const [visStart, visEnd] = this.findSeriesIndexRange(series, viewStart, viewEnd);
    if (visEnd <= visStart) return;

    const cap = series.capacity;
    const head = series.head;
    const startSlot = (head + visStart) % cap;
    const visCount = visEnd - visStart + 1;
    const slice1Count = Math.min(visCount, cap - startSlot);
    const slice2Count = visCount - slice1Count;
    const hasBridge = slice2Count > 0 && slice1Count >= 1;
    const dashUniform = lineStyleToDashUniform(style.lineStyle);

    gl.useProgram(this.traceProgram);
    gl.bindVertexArray(this.traceVao);
    gl.uniform4f(locs.uPlotRect, plot.x, plot.y, plot.width, plot.height);
    gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
    gl.uniform1f(locs.uTimeOrigin, this.getSeriesTimeOrigin(series) - cache.vboEpochTime);
    gl.uniform2f(locs.uTimeRange, viewStart, viewEnd);
    gl.uniform2f(locs.uValueRange, this.yMin, this.yMax);

    const traces = group.traces;
    const activeKeys = this.resolveEffectiveVisibleTraceKeys(group);
    const traceLimit = Math.min(traces.length, MAX_TRACES);
    for (let tIdx = 0; tIdx < traceLimit; tIdx += 1) {
      const trace = traces[tIdx]!;
      if (activeKeys && !activeKeys.has(trace.key)) continue;
      const offset = series.getTraceBaseOffset(trace);
      const scale = trace.scale * (trace.isForce && this.units === 'kg' ? 1 / GRAVITY_MPS2 : 1);
      gl.uniform2f(locs.uValueTransform, offset, scale);
      gl.uniform1f(locs.uLineWidthPx, style.widthPx);
      const col = style.colorOverrideRgba ?? trace.rgba;
      gl.uniform4f(locs.uColor, col[0], col[1], col[2], style.alpha);
      gl.uniform3f(locs.uDashParams, dashUniform[0], dashUniform[1], dashUniform[2]);

      gl.bindBuffer(gl.ARRAY_BUFFER, cache.vbos[tIdx]!);

      if (slice1Count >= 2) {
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, startSlot * 8);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, (startSlot + 1) * 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, slice1Count - 1);
      }
      if (hasBridge) {
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, this.capacity * 8);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, (this.capacity + 1) * 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
      }
      if (slice2Count >= 2) {
        gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
        gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, 8);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, slice2Count - 1);
      }
    }
  }

  private drawDeltaTracesWebGL2(
    gl: WebGL2RenderingContext,
    group: ChannelGroupDef,
    plot: WaveformPlotRect,
  ): void {
    const locs = this.traceLocs;
    const dc = this.deltaCache;
    if (!locs || !dc.valid || dc.sampleCount < 2) return;

    const viewStart = this.viewport.viewStartSec;
    const viewEnd = viewStart + this.viewport.viewWindowSec;

    gl.useProgram(this.traceProgram);
    gl.bindVertexArray(this.traceVao);
    gl.uniform4f(locs.uPlotRect, plot.x, plot.y, plot.width, plot.height);
    gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
    gl.uniform1f(locs.uTimeOrigin, 0.0);
    gl.uniform2f(locs.uTimeRange, viewStart, viewEnd);
    gl.uniform2f(locs.uValueRange, this.yMin, this.yMax);
    gl.uniform2f(locs.uValueTransform, 0.0, 1.0);
    gl.uniform1f(locs.uLineWidthPx, 1.8);
    gl.uniform3f(locs.uDashParams, 0, 0, 0);

    const activeKeys = this.resolveEffectiveVisibleTraceKeys(group);
    const traceLimit = Math.min(group.traces.length, MAX_TRACES);
    for (let tIdx = 0; tIdx < traceLimit; tIdx += 1) {
      const trace = group.traces[tIdx]!;
      if (activeKeys && !activeKeys.has(trace.key)) continue;
      gl.uniform4f(locs.uColor, trace.rgba[0], trace.rgba[1], trace.rgba[2], 1.0);
      gl.bindBuffer(gl.ARRAY_BUFFER, dc.vbos[tIdx]!);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 8, 8);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, dc.sampleCount - 1);
    }
  }

  private syncEventBandCache(series: OscilloscopeSeries): void {
    if (
      this.cachedEventSeries === series
      && this.cachedEventVersion === series.version
      && this.cachedEventAligned === this.alignToExcitationTrigger
    ) {
      return;
    }
    this.cachedEventSeries = series;
    this.cachedEventVersion = series.version;
    this.cachedEventAligned = this.alignToExcitationTrigger;
    let count = 0;
    const runs = this.cachedEventRuns;
    const n = series.count;
    let bottomStart = -1;
    let lockStart = -1;
    let liftStart = -1;
    let departStart = -1;

    const sampleDt = series.sampleDtSec;
    const pushRun = (startIdx: number, endIdx: number, kind: number) => {
      if (count >= MAX_EVENT_BANDS) return;
      const o = count * 3;
      runs[o] = this.getSeriesSampleTime(series, startIdx);
      runs[o + 1] = this.getSeriesSampleTime(series, endIdx) + sampleDt;
      runs[o + 2] = kind;
      count += 1;
    };

    for (let i = 0; i < n; i += 1) {
      const f = series.getFlagsAt(i);
      const isBottom = (f & TELEMETRY_SAMPLE_FLAGS.BOTTOMED) !== 0;
      const isLift = (f & TELEMETRY_SAMPLE_FLAGS.LIFTED) !== 0;
      const isLock = decodeTelemetrySampleLockWheel(f) !== null;
      const isDepart = decodeTelemetrySampleDepartureKind(f) !== 'none';

      if (isBottom && bottomStart < 0) bottomStart = i;
      else if (!isBottom && bottomStart >= 0) {
        pushRun(bottomStart, i - 1, 0);
        bottomStart = -1;
      }

      if (isLock && lockStart < 0) lockStart = i;
      else if (!isLock && lockStart >= 0) {
        pushRun(lockStart, i - 1, 1);
        lockStart = -1;
      }

      if (isLift && liftStart < 0) liftStart = i;
      else if (!isLift && liftStart >= 0) {
        pushRun(liftStart, i - 1, 2);
        liftStart = -1;
      }

      if (isDepart && departStart < 0) departStart = i;
      else if (!isDepart && departStart >= 0) {
        pushRun(departStart, i - 1, 3);
        departStart = -1;
      }
    }
    if (bottomStart >= 0) pushRun(bottomStart, n - 1, 0);
    if (lockStart >= 0) pushRun(lockStart, n - 1, 1);
    if (liftStart >= 0) pushRun(liftStart, n - 1, 2);
    if (departStart >= 0) pushRun(departStart, n - 1, 3);
    this.cachedEventRunCount = count;
  }

  private getPresetDrawOrder(): number[] {
    const n = this.presetEntries.length;
    if (n === 0) return [];
    const focusedIdx = clamp(this.focusPresetIndex, 0, n - 1);
    const order: number[] = [];
    for (let p = n - 1; p >= 0; p -= 1) {
      if (p !== focusedIdx) order.push(p);
    }
    order.push(focusedIdx);
    return order;
  }

  private resolvePresetDrawStyle(
    p: number,
    group: ChannelGroupDef,
  ): {
    lineStyle: TraceLineStyle;
    alpha: number;
    widthPx: number;
    colorHex: string | null;
    colorRgba: readonly [number, number, number, number] | null;
  } {
    const entry = this.presetEntries[p]!;
    const spec = PRESET_OVERLAY_PALETTE[p % PRESET_OVERLAY_PALETTE.length]!;
    const isFocused = p === this.focusPresetIndex || entry.isFocused === true;
    const singleTraceOverride = group.traces.length === 1 || Boolean(entry.color);
    const colorHex = singleTraceOverride ? (entry.color ?? spec.color) : null;
    const colorRgba = colorHex !== null ? parseHexColor(colorHex, 1) : null;

    if (this.episodeMode && this.presetEntries.length > 1) {
      const peerStyles: readonly TraceLineStyle[] = ['long-dash', 'dash-dot', 'short-dash'];
      const peerStyle = peerStyles[p % peerStyles.length]!;
      return {
        lineStyle: entry.lineStyle ?? (isFocused ? 'solid' : peerStyle),
        alpha: entry.alpha ?? (isFocused ? 1.0 : 0.58),
        widthPx: entry.widthPx ?? (isFocused ? 2.2 : 1.3),
        colorHex,
        colorRgba,
      };
    }

    return {
      lineStyle: entry.lineStyle ?? spec.lineStyle,
      alpha: entry.alpha ?? spec.alpha,
      widthPx: entry.widthPx ?? spec.widthPx,
      colorHex,
      colorRgba,
    };
  }

  private buildAndDrawEventBandsWebGL2(
    gl: WebGL2RenderingContext,
    series: OscilloscopeSeries | null,
    plot: WaveformPlotRect,
  ): void {
    const locs = this.flatLocs;
    if (!locs) return;

    let runCount = 0;
    if (series && series.count >= 2) {
      this.syncEventBandCache(series);
      runCount = this.cachedEventRunCount;
    }
    const markerSnap = this.computeEpisodeMarkerSnapshot(plot);
    const hasCaliper = this.caliperRange !== null;
    const hasEpisodeShade = markerSnap !== null
      && (markerSnap.activeExcitationDurationS !== null || markerSnap.hasDecayTail || markerSnap.isProgressive);
    if (runCount === 0 && !hasCaliper && !hasEpisodeShade) return;

    const viewStart = this.viewport.viewStartSec;
    const viewWindow = Math.max(1e-6, this.viewport.viewWindowSec);
    const viewEnd = viewStart + viewWindow;
    const runs = this.cachedEventRuns;
    const buf = this.bandScratch;
    let bandVertCount = 0;

    const pushBandQuad = (t0: number, t1: number, r: number, g: number, b: number, a: number) => {
      if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 <= t0) return;
      if (t1 < viewStart || t0 > viewEnd) return;
      if (bandVertCount + 6 > MAX_EVENT_BANDS * 6) return;
      const x0 = plot.x + ((t0 - viewStart) / viewWindow) * plot.width;
      const x1 = plot.x + ((t1 - viewStart) / viewWindow) * plot.width;
      const y0 = plot.y;
      const y1 = plot.y + plot.height;
      const cx0 = clamp(x0, plot.x, plot.x + plot.width);
      const cx1 = clamp(Math.max(x1, cx0 + 1.5), plot.x, plot.x + plot.width);

      let o = bandVertCount * 6;
      buf[o++] = cx0; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx1; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx0; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx1; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx1; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = cx0; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      bandVertCount += 6;
    };

    const alignShift = this.getEpisodeMarkerAlignShift();

    if (markerSnap && markerSnap.activeExcitationDurationS !== null) {
      const ac = TIMELINE_RULER_PALETTE.activeSpanBgRgba;
      pushBandQuad(0 - alignShift, markerSnap.activeExcitationDurationS - alignShift, ac[0], ac[1], ac[2], ac[3]);
    }

    if (markerSnap && markerSnap.hasDecayTail && markerSnap.activeExcitationDurationS !== null) {
      const totalDur = this.episodeMarkers?.totalDurationS ?? (viewEnd + alignShift);
      const dc = TIMELINE_RULER_PALETTE.decayTailBgRgba;
      pushBandQuad(markerSnap.activeExcitationDurationS - alignShift, totalDur - alignShift, dc[0], dc[1], dc[2], dc[3]);
    }

    if (markerSnap && markerSnap.isProgressive) {
      const tailStart = markerSnap.solvedEndTimeSec ?? 0;
      const sampleDt = series ? series.sampleDtSec : (this.seriesB ? this.seriesB.sampleDtSec : OSCILLOSCOPE_SAMPLE_DT);
      const tailEnd = this.episodeMarkers?.totalDurationS
        ?? Math.max(tailStart, (markerSnap.totalSampleCount - 1) * sampleDt);
      pushBandQuad(tailStart - alignShift, tailEnd - alignShift, 0.39, 0.45, 0.55, 0.14);
    }

    for (let i = 0; i < runCount; i += 1) {
      const ro = i * 3;
      const t0 = runs[ro]!;
      const t1 = runs[ro + 1]!;
      const kind = runs[ro + 2]!;
      if (kind < 0.5) {
        pushBandQuad(t0, t1, 1.0, 0.35, 0.32, 0.14);
      } else if (kind < 1.5) {
        pushBandQuad(t0, t1, 1.0, 0.75, 0.36, 0.16);
      } else if (kind < 2.5) {
        pushBandQuad(t0, t1, 0.62, 0.68, 0.76, 0.15);
      } else {
        pushBandQuad(t0, t1, 1.0, 0.23, 0.19, 0.22);
      }
    }

    if (this.caliperRange) {
      pushBandQuad(this.caliperRange.t1, this.caliperRange.t2, 0.43, 0.70, 1.0, 0.12);
    }

    if (bandVertCount === 0) return;
    gl.useProgram(this.flatProgram);
    gl.bindVertexArray(this.bandVao);
    gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
    gl.uniform3f(locs.uDashParams, 0, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bandVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, bandVertCount * 6));
    gl.drawArrays(gl.TRIANGLES, 0, bandVertCount);
  }

  private resolveDeltaCursorLookup(tCur: number): { lo: number; hi: number; alpha: number } | null {
    const dc = this.deltaCache;
    if (!dc.valid || !dc.seriesB || dc.sampleCount === 0 || !Number.isFinite(tCur)) {
      return null;
    }
    const n = dc.sampleCount;
    const tFirst = dc.times[0]!;
    const tLast = dc.times[n - 1]!;
    if (!Number.isFinite(tFirst) || !Number.isFinite(tLast)) return null;
    if (tCur < tFirst - 1e-9 || tCur > tLast + 1e-9) return null;

    const rawIdx = this.findSeriesNearestIndex(dc.seriesB, tCur);
    if (rawIdx < 0) return null;
    const idx = clamp(rawIdx, 0, n - 1);
    const tIdx = dc.times[idx]!;
    if (!Number.isFinite(tIdx)) return null;

    if (Math.abs(tCur - tIdx) <= 1e-9 || n === 1) {
      return { lo: idx, hi: idx, alpha: 0 };
    }
    if (tCur > tIdx && idx + 1 < n) {
      const tNext = dc.times[idx + 1]!;
      const span = tNext - tIdx;
      return { lo: idx, hi: idx + 1, alpha: span > 1e-12 ? clamp((tCur - tIdx) / span, 0, 1) : 0 };
    }
    if (tCur < tIdx && idx > 0) {
      const tPrev = dc.times[idx - 1]!;
      const span = tIdx - tPrev;
      return { lo: idx - 1, hi: idx, alpha: span > 1e-12 ? clamp((tCur - tPrev) / span, 0, 1) : 1 };
    }
    return { lo: idx, hi: idx, alpha: 0 };
  }

  private sampleDeltaValueAt(traceIdx: number, lookup: { lo: number; hi: number; alpha: number } | null): number {
    if (!lookup) return Number.NaN;
    const vals = this.deltaCache.values[traceIdx];
    if (!vals) return Number.NaN;
    const v0 = vals[lookup.lo]!;
    if (lookup.lo === lookup.hi) return v0;
    const v1 = vals[lookup.hi]!;
    if (Number.isFinite(v0) && Number.isFinite(v1)) {
      return v0 + (v1 - v0) * lookup.alpha;
    }
    if (lookup.alpha <= 1e-6 && Number.isFinite(v0)) return v0;
    if (lookup.alpha >= 1 - 1e-6 && Number.isFinite(v1)) return v1;
    return Number.NaN;
  }

  private formatBgColorCss(): string {
    const [r, g, b, a] = this.bgColor;
    return `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
  }

  private drawGridAndCursorsWebGL2(
    gl: WebGL2RenderingContext,
    group: ChannelGroupDef,
    plot: WaveformPlotRect,
  ): void {
    const locs = this.flatLocs;
    if (!locs) return;

    const buf = this.overlayScratch;
    let vCount = 0;
    const pushLine = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number, a: number) => {
      if (vCount + 2 > MAX_OVERLAY_VERTS) return;
      let o = vCount * 6;
      buf[o++] = x0; buf[o++] = y0; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      buf[o++] = x1; buf[o++] = y1; buf[o++] = r; buf[o++] = g; buf[o++] = b; buf[o++] = a;
      vCount += 2;
    };

    const gr = 130 / 255;
    const gg = 144 / 255;
    const gb = 163 / 255;
    const ga = 0.15;
    for (let i = 0; i <= 4; i += 1) {
      const gy = plot.y + (plot.height * i) / 4;
      pushLine(plot.x, gy, plot.x + plot.width, gy, gr, gg, gb, ga);
      const gx = plot.x + (plot.width * i) / 4;
      pushLine(gx, plot.y, gx, plot.y + plot.height, gr, gg, gb, ga);
    }

    if (this.alignToExcitationTrigger) {
      const nx0 = timeToNormX(0, this.viewport.viewStartSec, this.viewport.viewWindowSec);
      if (nx0 >= 0 && nx0 <= 1) {
        const tx0 = plot.x + nx0 * plot.width;
        pushLine(tx0, plot.y, tx0, plot.y + plot.height, 0.27, 0.85, 0.78, 0.55);
      }
    }

    if (this.caliperRange) {
      for (const ct of [this.caliperRange.t1, this.caliperRange.t2]) {
        const nx = timeToNormX(ct, this.viewport.viewStartSec, this.viewport.viewWindowSec);
        if (nx >= 0 && nx <= 1) {
          const cx = plot.x + nx * plot.width;
          pushLine(cx, plot.y, cx, plot.y + plot.height, 0.43, 0.70, 1.0, 0.85);
        }
      }
    }

    if (this.hoverNormX !== null) {
      const hx = plot.x + this.hoverNormX * plot.width;
      pushLine(hx, plot.y, hx, plot.y + plot.height, 0.91, 0.93, 0.95, 0.42);
    }

    let cursorScreenX: number | null = null;
    let cursorTimeSec: number | null = null;
    if (this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count) {
      const tCur = this.getSeriesSampleTime(this.seriesB, this.cursorIndex);
      cursorTimeSec = tCur;
      const nx = timeToNormX(tCur, this.viewport.viewStartSec, this.viewport.viewWindowSec);
      if (nx >= 0 && nx <= 1) {
        cursorScreenX = plot.x + nx * plot.width;
        pushLine(cursorScreenX, plot.y, cursorScreenX, plot.y + plot.height, 1.0, 0.69, 0.26, 0.92);
      }
    }

    gl.useProgram(this.flatProgram);
    gl.bindVertexArray(this.overlayVao);
    gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
    gl.uniform3f(locs.uDashParams, 0, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, vCount * 6));
    gl.drawArrays(gl.LINES, 0, vCount);

    const drawDashedOverlayLine = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      r: number,
      g: number,
      b: number,
      a: number,
      dashLen: number,
      gapLen: number,
    ) => {
      buf[0] = x0; buf[1] = y0; buf[2] = r; buf[3] = g; buf[4] = b; buf[5] = a;
      buf[6] = x1; buf[7] = y1; buf[8] = r; buf[9] = g; buf[10] = b; buf[11] = a;
      gl.uniform3f(locs.uDashParams, dashLen, gapLen, 1.0);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, 12));
      gl.drawArrays(gl.LINES, 0, 2);
    };

    const deltaActive = this.deltaConfig.enabled && this.deltaCache.valid;
    const zeroRef = deltaActive ? 0 : group.zeroLine;
    if (zeroRef !== null && zeroRef >= this.yMin && zeroRef <= this.yMax) {
      const ny = valueToNormY(zeroRef, this.yMin, this.yMax);
      const zy = plot.y + (1 - ny) * plot.height;
      drawDashedOverlayLine(plot.x, zy, plot.x + plot.width, zy, 1.0, 0.45, 0.45, 0.45, 4.0, 3.0);
    }

    const markerSnap = this.computeEpisodeMarkerSnapshot(plot);
    if (markerSnap) {
      if (markerSnap.rulerSegments.length > 0) {
        const rBuf = this.bandScratch;
        let rVerts = 0;
        const barY0 = plot.y + plot.height;
        const barY1 = Math.min(this.cssHeight, barY0 + 3);
        const pushRulerRect = (x0: number, x1: number, rgba: readonly [number, number, number, number]) => {
          if (x1 <= x0 || rVerts + 6 > MAX_EVENT_BANDS * 6) return;
          let o = rVerts * 6;
          rBuf[o++] = x0; rBuf[o++] = barY0; rBuf[o++] = rgba[0]; rBuf[o++] = rgba[1]; rBuf[o++] = rgba[2]; rBuf[o++] = rgba[3];
          rBuf[o++] = x1; rBuf[o++] = barY0; rBuf[o++] = rgba[0]; rBuf[o++] = rgba[1]; rBuf[o++] = rgba[2]; rBuf[o++] = rgba[3];
          rBuf[o++] = x0; rBuf[o++] = barY1; rBuf[o++] = rgba[0]; rBuf[o++] = rgba[1]; rBuf[o++] = rgba[2]; rBuf[o++] = rgba[3];
          rBuf[o++] = x1; rBuf[o++] = barY0; rBuf[o++] = rgba[0]; rBuf[o++] = rgba[1]; rBuf[o++] = rgba[2]; rBuf[o++] = rgba[3];
          rBuf[o++] = x1; rBuf[o++] = barY1; rBuf[o++] = rgba[0]; rBuf[o++] = rgba[1]; rBuf[o++] = rgba[2]; rBuf[o++] = rgba[3];
          rBuf[o++] = x0; rBuf[o++] = barY1; rBuf[o++] = rgba[0]; rBuf[o++] = rgba[1]; rBuf[o++] = rgba[2]; rBuf[o++] = rgba[3];
          rVerts += 6;
        };
        for (const seg of markerSnap.rulerSegments) {
          if (seg.kind === 'active_excitation') {
            pushRulerRect(seg.screenX0, seg.screenX1, TIMELINE_RULER_PALETTE.activeRulerRgba);
          } else if (seg.kind === 'decay_tail') {
            const tailRgba = markerSnap.terminationKind === 'departed_cutoff'
              ? TIMELINE_RULER_PALETTE.departedCapRgba
              : (markerSnap.terminationKind === 'unsettled_tail_cap' || markerSnap.terminationKind === 'global_time_cap')
                ? TIMELINE_RULER_PALETTE.unsettledCapRgba
                : TIMELINE_RULER_PALETTE.decayRulerRgba;
            pushRulerRect(seg.screenX0, seg.screenX1, tailRgba);
          }
        }
        if (rVerts > 0) {
          gl.useProgram(this.flatProgram);
          gl.bindVertexArray(this.bandVao);
          gl.uniform2f(locs.uCanvasSize, this.cssWidth, this.cssHeight);
          gl.uniform3f(locs.uDashParams, 0, 0, 0);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.bandVbo);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, rBuf.subarray(0, rVerts * 6));
          gl.drawArrays(gl.TRIANGLES, 0, rVerts);
          gl.bindVertexArray(this.overlayVao);
          gl.bindBuffer(gl.ARRAY_BUFFER, this.overlayVbo);
        }
      }

      if (markerSnap.activeDividerScreenX !== null) {
        const dc = TIMELINE_RULER_PALETTE.activeDividerRgba;
        drawDashedOverlayLine(
          markerSnap.activeDividerScreenX, plot.y,
          markerSnap.activeDividerScreenX, plot.y + plot.height,
          dc[0], dc[1], dc[2], dc[3], 5.0, 3.0,
        );
      }
      if (markerSnap.settlingScreenX !== null) {
        const sc = TIMELINE_RULER_PALETTE.settlingLineRgba;
        drawDashedOverlayLine(
          markerSnap.settlingScreenX, plot.y,
          markerSnap.settlingScreenX, plot.y + plot.height,
          sc[0], sc[1], sc[2], sc[3], 3.0, 2.0,
        );
      }
      if (markerSnap.isProgressive && markerSnap.solvedEndScreenX !== null) {
        drawDashedOverlayLine(
          markerSnap.solvedEndScreenX, plot.y,
          markerSnap.solvedEndScreenX, plot.y + plot.height,
          0.27, 0.85, 0.78, 0.65, 4.0, 3.0,
        );
      }
      if (markerSnap.divergedScreenX !== null) {
        drawDashedOverlayLine(
          markerSnap.divergedScreenX, plot.y,
          markerSnap.divergedScreenX, plot.y + plot.height,
          1.0, 0.23, 0.19, 0.9, 3.0, 2.0,
        );
      }
      if (
        markerSnap.totalDurationS !== null
        && (
          markerSnap.terminationKind === 'unsettled_tail_cap'
          || markerSnap.terminationKind === 'global_time_cap'
          || markerSnap.terminationKind === 'departed_cutoff'
          || markerSnap.terminationKind === 'stopped_and_settled'
        )
      ) {
        const nxEnd = timeToNormX(markerSnap.totalDurationS - this.getEpisodeMarkerAlignShift(), this.viewport.viewStartSec, this.viewport.viewWindowSec);
        if (nxEnd >= 0 && nxEnd <= 1) {
          const sxEnd = plot.x + nxEnd * plot.width;
          const capRgba = markerSnap.terminationKind === 'departed_cutoff'
            ? TIMELINE_RULER_PALETTE.departedCapRgba
            : markerSnap.terminationKind === 'stopped_and_settled'
              ? TIMELINE_RULER_PALETTE.stoppedCapRgba
              : TIMELINE_RULER_PALETTE.unsettledCapRgba;
          drawDashedOverlayLine(sxEnd, plot.y, sxEnd, plot.y + plot.height, capRgba[0], capRgba[1], capRgba[2], capRgba[3], 2.5, 2.5);
        }
      }
    }

    if (this.dotLocs) {
      let dotCount = 0;
      const dBuf = this.dotScratch;
      const traceLimit = Math.min(group.traces.length, MAX_TRACES);
      const activeKeys = this.resolveEffectiveVisibleTraceKeys(group);
      const pushSingleFrameSeriesDots = (
        series: OscilloscopeSeries,
        alpha: number,
        colorOverrideRgba?: readonly [number, number, number, number] | null,
      ) => {
        if (series.count !== 1) return;
        const t0 = this.getSeriesSampleTime(series, 0);
        const nx0 = timeToNormX(t0, this.viewport.viewStartSec, this.viewport.viewWindowSec);
        if (nx0 < 0 || nx0 > 1) return;
        const sx = plot.x + nx0 * plot.width;
        for (let i = 0; i < traceLimit && dotCount < MAX_DOT_VERTS; i += 1) {
          const trace = group.traces[i]!;
          if (activeKeys && !activeKeys.has(trace.key)) continue;
          const val = series.getTracePlotValueAt(trace, 0, this.units);
          if (!Number.isFinite(val)) continue;
          const ny = valueToNormY(val, this.yMin, this.yMax);
          const sy = plot.y + (1 - ny) * plot.height;
          if (sy < plot.y - 2 || sy > plot.y + plot.height + 2) continue;
          const col = colorOverrideRgba ?? trace.rgba;
          let o = dotCount * 6;
          dBuf[o++] = sx;
          dBuf[o++] = sy;
          dBuf[o++] = col[0];
          dBuf[o++] = col[1];
          dBuf[o++] = col[2];
          dBuf[o++] = alpha;
          dotCount += 1;
        }
      };

      if (!deltaActive) {
        if (this.presetMode) {
          for (const p of this.getPresetDrawOrder()) {
            if (p === this.focusPresetIndex) continue;
            const entry = this.presetEntries[p]!;
            if (entry.series.count !== 1) continue;
            const style = this.resolvePresetDrawStyle(p, group);
            pushSingleFrameSeriesDots(entry.series, style.alpha, style.colorRgba);
          }
        } else if (this.seriesA && this.seriesA.count === 1) {
          pushSingleFrameSeriesDots(this.seriesA, 0.48, null);
        }
      }

      const dotSampleIndex = this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count
        ? this.cursorIndex
        : (this.seriesB && this.seriesB.count === 1 ? 0 : null);
      let dotScreenX = cursorScreenX;
      let dotTimeSec = cursorTimeSec;
      if (dotScreenX === null && dotSampleIndex !== null && this.seriesB) {
        const t0 = this.getSeriesSampleTime(this.seriesB, dotSampleIndex);
        const nx0 = timeToNormX(t0, this.viewport.viewStartSec, this.viewport.viewWindowSec);
        if (nx0 >= 0 && nx0 <= 1) {
          dotScreenX = plot.x + nx0 * plot.width;
          dotTimeSec = t0;
        }
      }
      if (dotScreenX !== null && dotTimeSec !== null && dotSampleIndex !== null && this.seriesB) {
        const deltaLookup = deltaActive
          ? this.resolveDeltaCursorLookup(dotTimeSec)
          : null;
        for (let i = 0; i < traceLimit && dotCount < MAX_DOT_VERTS; i += 1) {
          const trace = group.traces[i]!;
          if (activeKeys && !activeKeys.has(trace.key)) continue;
          const val = deltaActive
            ? this.sampleDeltaValueAt(i, deltaLookup)
            : this.seriesB.getTracePlotValueAt(trace, dotSampleIndex, this.units);
          if (!Number.isFinite(val)) continue;
          const ny = valueToNormY(val, this.yMin, this.yMax);
          const sy = plot.y + (1 - ny) * plot.height;
          if (sy < plot.y - 2 || sy > plot.y + plot.height + 2) continue;
          let o = dotCount * 6;
          dBuf[o++] = dotScreenX;
          dBuf[o++] = sy;
          dBuf[o++] = trace.rgba[0];
          dBuf[o++] = trace.rgba[1];
          dBuf[o++] = trace.rgba[2];
          dBuf[o++] = 1.0;
          dotCount += 1;
        }
      }
      if (dotCount > 0) {
        gl.useProgram(this.dotProgram);
        gl.bindVertexArray(this.dotVao);
        gl.uniform2f(this.dotLocs.uCanvasSize, this.cssWidth, this.cssHeight);
        gl.uniform1f(this.dotLocs.uPointSizePx, 7.0 * this.dpr);
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dotVbo);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, dBuf.subarray(0, dotCount * 6));
        gl.drawArrays(gl.POINTS, 0, dotCount);
      }
    }
  }

  private renderCanvas2DFallback(group: ChannelGroupDef, plot: WaveformPlotRect): void {
    const ctx = this.contextCtrl.ctx2d;
    if (!ctx) return;
    const physical = resolveCanvasPhysicalViewport(
      this.contextCtrl.activeCanvas,
      this.cssWidth,
      this.cssHeight,
    );
    ctx.save();
    ctx.setTransform(physical.scaleX, 0, 0, physical.scaleY, 0, 0);
    ctx.fillStyle = this.formatBgColorCss();
    ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);

    const viewStart = this.viewport.viewStartSec;
    const viewWindow = Math.max(1e-6, this.viewport.viewWindowSec);
    const viewEnd = viewStart + viewWindow;
    const markerSnap = this.computeEpisodeMarkerSnapshot(plot);

    if (markerSnap && markerSnap.activeSpanStartX !== null && markerSnap.activeSpanEndX !== null) {
      if (markerSnap.activeSpanEndX > markerSnap.activeSpanStartX) {
        ctx.fillStyle = TIMELINE_RULER_PALETTE.activeSpanBgCss;
        ctx.fillRect(
          markerSnap.activeSpanStartX,
          plot.y,
          markerSnap.activeSpanEndX - markerSnap.activeSpanStartX,
          plot.height,
        );
      }
    }
    if (markerSnap && markerSnap.hasDecayTail && markerSnap.decayTailStartX !== null && markerSnap.decayTailEndX !== null) {
      if (markerSnap.decayTailEndX > markerSnap.decayTailStartX) {
        ctx.fillStyle = TIMELINE_RULER_PALETTE.decayTailBgCss;
        ctx.fillRect(
          markerSnap.decayTailStartX,
          plot.y,
          markerSnap.decayTailEndX - markerSnap.decayTailStartX,
          plot.height,
        );
      }
    }
    if (markerSnap && markerSnap.isProgressive && markerSnap.pendingTailStartX !== null && markerSnap.pendingTailEndX !== null) {
      if (markerSnap.pendingTailEndX > markerSnap.pendingTailStartX) {
        ctx.fillStyle = 'rgba(100, 116, 139, 0.14)';
        ctx.fillRect(markerSnap.pendingTailStartX, plot.y, markerSnap.pendingTailEndX - markerSnap.pendingTailStartX, plot.height);
      }
    }

    if (this.seriesB && this.seriesB.count >= 2) {
      this.syncEventBandCache(this.seriesB);
      const runs = this.cachedEventRuns;
      for (let i = 0; i < this.cachedEventRunCount; i += 1) {
        const ro = i * 3;
        const t0 = runs[ro]!;
        const t1 = runs[ro + 1]!;
        const kind = runs[ro + 2]!;
        if (t1 < viewStart || t0 > viewEnd) continue;
        const rawX0 = plot.x + ((t0 - viewStart) / viewWindow) * plot.width;
        const rawX1 = plot.x + ((t1 - viewStart) / viewWindow) * plot.width;
        const x0 = clamp(rawX0, plot.x, plot.x + plot.width);
        const x1 = clamp(Math.max(rawX1, x0 + 1.5), plot.x, plot.x + plot.width);
        if (x1 <= x0) continue;
        if (kind < 0.5) {
          ctx.fillStyle = 'rgba(255, 89, 82, 0.14)';
        } else if (kind < 1.5) {
          ctx.fillStyle = 'rgba(255, 191, 92, 0.16)';
        } else if (kind < 2.5) {
          ctx.fillStyle = 'rgba(158, 173, 194, 0.15)';
        } else {
          ctx.fillStyle = 'rgba(255, 59, 48, 0.22)';
        }
        ctx.fillRect(x0, plot.y, x1 - x0, plot.height);
      }
    }

    if (this.caliperRange) {
      const x0 = clamp(plot.x + timeToNormX(this.caliperRange.t1, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
      const x1 = clamp(plot.x + timeToNormX(this.caliperRange.t2, viewStart, viewWindow) * plot.width, plot.x, plot.x + plot.width);
      if (x1 > x0) {
        ctx.fillStyle = 'rgba(110,178,255,0.12)';
        ctx.fillRect(x0, plot.y, x1 - x0, plot.height);
      }
    }

    const activeKeys = this.resolveEffectiveVisibleTraceKeys(group);
    const deltaActive = this.deltaConfig.enabled && this.deltaCache.valid;
    const drawSeries2D = (
      series: OscilloscopeSeries | null,
      style: { lineStyle: TraceLineStyle; alpha: number; widthPx: number; colorOverride?: string | null },
    ) => {
      if (!series || series.count < 2) return;
      const [visStart, visEnd] = this.findSeriesIndexRange(series, viewStart, viewEnd);
      if (visEnd <= visStart) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(plot.x, plot.y, plot.width, plot.height);
      ctx.clip();
      ctx.setLineDash(lineStyleToCanvas2D(style.lineStyle));
      ctx.globalAlpha = style.alpha;
      ctx.lineWidth = style.widthPx;
      const traceLimit = Math.min(group.traces.length, MAX_TRACES);
      for (let tIdx = 0; tIdx < traceLimit; tIdx += 1) {
        const trace = group.traces[tIdx]!;
        if (activeKeys && !activeKeys.has(trace.key)) continue;
        ctx.strokeStyle = style.colorOverride ?? trace.color;
        ctx.beginPath();
        let penDown = false;
        for (let i = visStart; i <= visEnd; i += 1) {
          const v = series.getTracePlotValueAt(trace, i, this.units);
          if (!Number.isFinite(v)) {
            penDown = false;
            continue;
          }
          const nx = timeToNormX(this.getSeriesSampleTime(series, i), viewStart, viewWindow);
          const ny = valueToNormY(v, this.yMin, this.yMax);
          const x = plot.x + nx * plot.width;
          const y = plot.y + (1 - ny) * plot.height;
          if (!penDown) {
            ctx.moveTo(x, y);
            penDown = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }
      ctx.restore();
    };

    if (deltaActive && this.deltaCache.sampleCount >= 2) {
      const dc = this.deltaCache;
      ctx.save();
      ctx.beginPath();
      ctx.rect(plot.x, plot.y, plot.width, plot.height);
      ctx.clip();
      ctx.lineWidth = 1.7;
      const traceLimit = Math.min(group.traces.length, MAX_TRACES);
      for (let tIdx = 0; tIdx < traceLimit; tIdx += 1) {
        const trace = group.traces[tIdx]!;
        if (activeKeys && !activeKeys.has(trace.key)) continue;
        const vals = dc.values[tIdx]!;
        ctx.strokeStyle = trace.color;
        ctx.beginPath();
        let penDown = false;
        for (let i = 0; i < dc.sampleCount; i += 1) {
          const v = vals[i]!;
          if (!Number.isFinite(v)) {
            penDown = false;
            continue;
          }
          const nx = timeToNormX(dc.times[i]!, viewStart, viewWindow);
          const ny = valueToNormY(v, this.yMin, this.yMax);
          const x = plot.x + nx * plot.width;
          const y = plot.y + (1 - ny) * plot.height;
          if (!penDown) {
            ctx.moveTo(x, y);
            penDown = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }
      ctx.restore();
    } else if (this.presetMode) {
      for (const p of this.getPresetDrawOrder()) {
        const entry = this.presetEntries[p]!;
        const style = this.resolvePresetDrawStyle(p, group);
        drawSeries2D(entry.series, {
          lineStyle: style.lineStyle,
          alpha: style.alpha,
          widthPx: style.widthPx,
          colorOverride: style.colorHex,
        });
      }
    } else {
      drawSeries2D(this.seriesA, { lineStyle: 'short-dash', alpha: 0.48, widthPx: 1.25 });
      drawSeries2D(this.seriesB, { lineStyle: 'solid', alpha: 1.0, widthPx: 1.6 });
    }

    ctx.strokeStyle = 'rgba(130,144,163,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let i = 0; i <= 4; i += 1) {
      const gy = plot.y + (plot.height * i) / 4;
      ctx.moveTo(plot.x, gy);
      ctx.lineTo(plot.x + plot.width, gy);
      const gx = plot.x + (plot.width * i) / 4;
      ctx.moveTo(gx, plot.y);
      ctx.lineTo(gx, plot.y + plot.height);
    }
    ctx.stroke();

    if (this.alignToExcitationTrigger) {
      const nx0 = timeToNormX(0, viewStart, viewWindow);
      if (nx0 >= 0 && nx0 <= 1) {
        const tx0 = plot.x + nx0 * plot.width;
        ctx.strokeStyle = 'rgba(69, 217, 199, 0.55)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(tx0, plot.y);
        ctx.lineTo(tx0, plot.y + plot.height);
        ctx.stroke();
      }
    }

    if (this.caliperRange) {
      ctx.strokeStyle = 'rgba(110, 178, 255, 0.85)';
      ctx.lineWidth = 1;
      for (const ct of [this.caliperRange.t1, this.caliperRange.t2]) {
        const nx = timeToNormX(ct, viewStart, viewWindow);
        if (nx >= 0 && nx <= 1) {
          const cx = plot.x + nx * plot.width;
          ctx.beginPath();
          ctx.moveTo(cx, plot.y);
          ctx.lineTo(cx, plot.y + plot.height);
          ctx.stroke();
        }
      }
    }

    const zeroRef = deltaActive ? 0 : group.zeroLine;
    if (zeroRef !== null && zeroRef >= this.yMin && zeroRef <= this.yMax) {
      const ny = valueToNormY(zeroRef, this.yMin, this.yMax);
      const zy = plot.y + (1 - ny) * plot.height;
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 115, 115, 0.45)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(plot.x, zy);
      ctx.lineTo(plot.x + plot.width, zy);
      ctx.stroke();
      ctx.restore();
    }

    if (markerSnap) {
      const drawDashedVLine2D = (sx: number, strokeStyle: string, dash: number[]) => {
        ctx.save();
        ctx.strokeStyle = strokeStyle;
        ctx.lineWidth = 1.2;
        ctx.setLineDash(dash);
        ctx.beginPath();
        ctx.moveTo(sx, plot.y);
        ctx.lineTo(sx, plot.y + plot.height);
        ctx.stroke();
        ctx.restore();
      };
      const barY = plot.y + plot.height;
      for (const seg of markerSnap.rulerSegments) {
        if (seg.screenX1 <= seg.screenX0) continue;
        if (seg.kind === 'active_excitation') {
          ctx.fillStyle = TIMELINE_RULER_PALETTE.activeRulerCss;
          ctx.fillRect(seg.screenX0, barY, seg.screenX1 - seg.screenX0, 3);
        } else if (seg.kind === 'decay_tail') {
          ctx.fillStyle = markerSnap.terminationKind === 'departed_cutoff'
            ? TIMELINE_RULER_PALETTE.departedCapCss
            : (markerSnap.terminationKind === 'unsettled_tail_cap' || markerSnap.terminationKind === 'global_time_cap')
              ? TIMELINE_RULER_PALETTE.unsettledCapCss
              : TIMELINE_RULER_PALETTE.decayRulerCss;
          ctx.fillRect(seg.screenX0, barY, seg.screenX1 - seg.screenX0, 3);
        }
      }
      if (markerSnap.activeDividerScreenX !== null) {
        drawDashedVLine2D(markerSnap.activeDividerScreenX, TIMELINE_RULER_PALETTE.activeDividerCss, [5, 3]);
      }
      if (markerSnap.settlingScreenX !== null) {
        drawDashedVLine2D(markerSnap.settlingScreenX, TIMELINE_RULER_PALETTE.settlingLineCss, [3, 2]);
      }
      if (markerSnap.isProgressive && markerSnap.solvedEndScreenX !== null) {
        drawDashedVLine2D(markerSnap.solvedEndScreenX, 'rgba(69, 217, 199, 0.65)', [4, 3]);
      }
      if (markerSnap.divergedScreenX !== null) {
        drawDashedVLine2D(markerSnap.divergedScreenX, 'rgba(255, 59, 48, 0.9)', [3, 2]);
      }
      if (
        markerSnap.totalDurationS !== null
        && (
          markerSnap.terminationKind === 'unsettled_tail_cap'
          || markerSnap.terminationKind === 'global_time_cap'
          || markerSnap.terminationKind === 'departed_cutoff'
          || markerSnap.terminationKind === 'stopped_and_settled'
        )
      ) {
        const nxEnd = timeToNormX(markerSnap.totalDurationS - this.getEpisodeMarkerAlignShift(), viewStart, viewWindow);
        if (nxEnd >= 0 && nxEnd <= 1) {
          const capCss = markerSnap.terminationKind === 'departed_cutoff'
            ? TIMELINE_RULER_PALETTE.departedCapCss
            : markerSnap.terminationKind === 'stopped_and_settled'
              ? TIMELINE_RULER_PALETTE.stoppedCapCss
              : TIMELINE_RULER_PALETTE.unsettledCapCss;
          drawDashedVLine2D(plot.x + nxEnd * plot.width, capCss, [2.5, 2.5]);
        }
      }
      if (markerSnap.terminationBadge && typeof ctx.fillText === 'function') {
        ctx.save();
        ctx.font = '10px JetBrains Mono, Consolas, monospace';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'top';
        ctx.fillStyle = markerSnap.terminationStatus?.tone === 'danger'
          ? TIMELINE_RULER_PALETTE.departedCapCss
          : markerSnap.terminationStatus?.tone === 'warn'
            ? TIMELINE_RULER_PALETTE.unsettledCapCss
            : markerSnap.terminationStatus?.tone === 'ok'
              ? TIMELINE_RULER_PALETTE.settlingLineCss
              : 'rgba(156, 184, 214, 0.88)';
        ctx.fillText(markerSnap.terminationBadge, plot.x + plot.width - 4, plot.y + 4);
        ctx.restore();
      }
    }

    if (this.hoverNormX !== null) {
      const hx = plot.x + this.hoverNormX * plot.width;
      ctx.strokeStyle = 'rgba(232, 237, 242, 0.42)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, plot.y);
      ctx.lineTo(hx, plot.y + plot.height);
      ctx.stroke();
    }

    const traceLimit2d = Math.min(group.traces.length, MAX_TRACES);
    const drawSingleFrameSeriesDots2D = (
      series: OscilloscopeSeries,
      alpha: number,
      colorOverride?: string | null,
    ) => {
      if (series.count !== 1) return;
      const t0 = this.getSeriesSampleTime(series, 0);
      const nx0 = timeToNormX(t0, viewStart, viewWindow);
      if (nx0 < 0 || nx0 > 1) return;
      const cx = plot.x + nx0 * plot.width;
      ctx.save();
      ctx.globalAlpha = alpha;
      for (let i = 0; i < traceLimit2d; i += 1) {
        const trace = group.traces[i]!;
        if (activeKeys && !activeKeys.has(trace.key)) continue;
        const val = series.getTracePlotValueAt(trace, 0, this.units);
        if (!Number.isFinite(val)) continue;
        const ny = valueToNormY(val, this.yMin, this.yMax);
        const sy = plot.y + (1 - ny) * plot.height;
        if (sy < plot.y - 2 || sy > plot.y + plot.height + 2) continue;
        ctx.fillStyle = colorOverride ?? trace.color;
        ctx.beginPath();
        ctx.arc(cx, sy, 3.0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    };

    if (!deltaActive) {
      if (this.presetMode) {
        for (const p of this.getPresetDrawOrder()) {
          if (p === this.focusPresetIndex) continue;
          const entry = this.presetEntries[p]!;
          if (entry.series.count !== 1) continue;
          const style = this.resolvePresetDrawStyle(p, group);
          drawSingleFrameSeriesDots2D(entry.series, style.alpha, style.colorHex);
        }
      } else if (this.seriesA && this.seriesA.count === 1) {
        drawSingleFrameSeriesDots2D(this.seriesA, 0.48, null);
      }
    }

    const hasCursor = this.cursorIndex !== null && this.seriesB && this.cursorIndex < this.seriesB.count;
    const dotSampleIndex = hasCursor
      ? this.cursorIndex!
      : (this.seriesB && this.seriesB.count === 1 ? 0 : null);
    if (dotSampleIndex !== null && this.seriesB) {
      const tCur = this.getSeriesSampleTime(this.seriesB, dotSampleIndex);
      const nx = timeToNormX(tCur, viewStart, viewWindow);
      if (nx >= 0 && nx <= 1) {
        const cx = plot.x + nx * plot.width;
        if (hasCursor) {
          ctx.strokeStyle = 'rgba(255,176,66,0.92)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(cx, plot.y);
          ctx.lineTo(cx, plot.y + plot.height);
          ctx.stroke();
        }

        const deltaLookup = deltaActive
          ? this.resolveDeltaCursorLookup(tCur)
          : null;
        for (let i = 0; i < traceLimit2d; i += 1) {
          const trace = group.traces[i]!;
          if (activeKeys && !activeKeys.has(trace.key)) continue;
          const val = deltaActive
            ? this.sampleDeltaValueAt(i, deltaLookup)
            : this.seriesB.getTracePlotValueAt(trace, dotSampleIndex, this.units);
          if (!Number.isFinite(val)) continue;
          const ny = valueToNormY(val, this.yMin, this.yMax);
          const sy = plot.y + (1 - ny) * plot.height;
          if (sy < plot.y - 2 || sy > plot.y + plot.height + 2) continue;
          ctx.fillStyle = trace.color;
          ctx.beginPath();
          ctx.arc(cx, sy, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    if (this._suspended) {
      ctx.fillStyle = SUSPENDED_OVERLAY_STYLE.scrimCss;
      ctx.fillRect(0, 0, this.cssWidth, this.cssHeight);
      ctx.strokeStyle = SUSPENDED_OVERLAY_STYLE.borderCss;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.rect(0.5, 0.5, Math.max(0, this.cssWidth - 1), Math.max(0, this.cssHeight - 1));
      ctx.stroke();
    }
    ctx.restore();
  }

  private drawSuspendedOverlayWebGL2(gl: WebGL2RenderingContext): void {
    const locs = this.flatLocs;
    if (!locs) return;
    const sc = SUSPENDED_OVERLAY_STYLE.scrimRgba;
    const w = this.cssWidth;
    const h = this.cssHeight;
    const buf = this.bandScratch;
    let o = 0;
    buf[o++] = 0; buf[o++] = 0; buf[o++] = sc[0]; buf[o++] = sc[1]; buf[o++] = sc[2]; buf[o++] = sc[3];
    buf[o++] = w; buf[o++] = 0; buf[o++] = sc[0]; buf[o++] = sc[1]; buf[o++] = sc[2]; buf[o++] = sc[3];
    buf[o++] = 0; buf[o++] = h; buf[o++] = sc[0]; buf[o++] = sc[1]; buf[o++] = sc[2]; buf[o++] = sc[3];
    buf[o++] = w; buf[o++] = 0; buf[o++] = sc[0]; buf[o++] = sc[1]; buf[o++] = sc[2]; buf[o++] = sc[3];
    buf[o++] = w; buf[o++] = h; buf[o++] = sc[0]; buf[o++] = sc[1]; buf[o++] = sc[2]; buf[o++] = sc[3];
    buf[o++] = 0; buf[o++] = h; buf[o++] = sc[0]; buf[o++] = sc[1]; buf[o++] = sc[2]; buf[o++] = sc[3];

    gl.useProgram(this.flatProgram);
    gl.bindVertexArray(this.bandVao);
    gl.uniform2f(locs.uCanvasSize, w, h);
    gl.uniform3f(locs.uDashParams, 0, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.bandVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, buf.subarray(0, 36));
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }

  render(): void {
    if (this._disposed) return;
    const gl = this.contextCtrl.checkContextBeforeRender();
    const t0 = nowMs();

    const group = OSCILLOSCOPE_CHANNEL_GROUPS[this.channelGroupId];
    this.syncAutoFollowWindow();
    const plot = this.getPlotRect();

    let maxCap = this.capacity;
    if (this.deltaConfig.enabled) {
      const pair = this.resolveDeltaPair();
      if (pair && pair.seriesB.count > maxCap) maxCap = pair.seriesB.count;
    }
    if (this.presetMode) {
      for (let p = 0; p < this.presetEntries.length; p += 1) {
        const cap = this.presetEntries[p]!.series.capacity;
        if (cap > maxCap) maxCap = cap;
      }
    } else {
      if (this.seriesB && this.seriesB.capacity > maxCap) maxCap = this.seriesB.capacity;
      if (this.seriesA && this.seriesA.capacity > maxCap) maxCap = this.seriesA.capacity;
    }
    if (maxCap > this.capacity) {
      this.ensureCapacity(maxCap);
    }

    let anyUploaded = false;
    if (this.deltaConfig.enabled) {
      this.reconcileCursorWithSeriesB(this.seriesB);
      anyUploaded = this.syncDeltaCache(gl, group);
    }
    const deltaActive = this.deltaConfig.enabled && this.deltaCache.valid;
    if (!deltaActive) {
      if (this.presetMode) {
        this.reconcileCursorWithSeriesB(this.seriesB);
        for (let p = 0; p < this.presetEntries.length; p += 1) {
          const uploaded = this.syncSeriesCache(gl, this.getPresetCache(p), this.presetEntries[p]!.series, group);
          if (uploaded) anyUploaded = true;
        }
      } else {
        const uploadedB = this.syncSeriesCache(gl, this.cacheB, this.seriesB, group);
        const uploadedA = this.syncSeriesCache(gl, this.cacheA, this.seriesA, group);
        anyUploaded = anyUploaded || uploadedB || uploadedA;
      }
    }
    if (anyUploaded) {
      this.uploadCount += 1;
    }

    this.computeYRange(group);
    this.notifyViewportIfChanged(false);

    if (gl) {
      this.gpuTimer?.beginFrame();
      try {
        const physical = resolveCanvasPhysicalViewport(this.canvas, this.cssWidth, this.cssHeight, gl);
        gl.viewport(0, 0, physical.bufferWidth, physical.bufferHeight);
        gl.disable(gl.SCISSOR_TEST);
        gl.clearColor(this.bgColor[0], this.bgColor[1], this.bgColor[2], this.bgColor[3]);
        gl.clear(gl.COLOR_BUFFER_BIT);

        const scissor = computeWebGLScissorRect(physical, plot);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(scissor.x, scissor.y, scissor.width, scissor.height);

        if ((this.seriesB && this.seriesB.count >= 2) || this.caliperRange !== null || this.episodeMarkers !== null) {
          this.buildAndDrawEventBandsWebGL2(gl, this.seriesB, plot);
        }

        if (deltaActive) {
          this.drawDeltaTracesWebGL2(gl, group, plot);
        } else if (this.presetMode) {
          for (const p of this.getPresetDrawOrder()) {
            const entry = this.presetEntries[p]!;
            if (entry.series.count < 2) continue;
            const style = this.resolvePresetDrawStyle(p, group);
            this.drawSeriesTracesWebGL2(gl, this.getPresetCache(p), entry.series, group, plot, {
              lineStyle: style.lineStyle,
              alpha: style.alpha,
              widthPx: style.widthPx,
              colorOverrideRgba: style.colorRgba,
            });
          }
        } else {
          if (this.seriesA && this.seriesA.count >= 2) {
            this.drawSeriesTracesWebGL2(gl, this.cacheA, this.seriesA, group, plot, {
              lineStyle: 'short-dash',
              alpha: 0.48,
              widthPx: 1.25,
            });
          }
          if (this.seriesB && this.seriesB.count >= 2) {
            this.drawSeriesTracesWebGL2(gl, this.cacheB, this.seriesB, group, plot, {
              lineStyle: 'solid',
              alpha: 1.0,
              widthPx: 1.7,
            });
          }
        }

        gl.disable(gl.SCISSOR_TEST);
        this.drawGridAndCursorsWebGL2(gl, group, plot);
        if (this._suspended) {
          this.drawSuspendedOverlayWebGL2(gl);
        }
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
      } finally {
        this.gpuTimer?.endFrame();
      }
    } else {
      this.renderCanvas2DFallback(group, plot);
    }

    const elapsed = nowMs() - t0;
    this.cpuTiming.record(elapsed);
    this.renderCount += 1;
  }

  getPerfStats(): OscilloscopePerfStats {
    return {
      backend: this.contextCtrl.backend,
      renderCount: this.renderCount,
      uploadCount: this.uploadCount,
      cpuMs: this.cpuTiming.snapshot(),
      gpuMs: this.gpuTimer ? this.gpuTimer.snapshot() : null,
    };
  }

  resetPerfStats(): void {
    this.cpuTiming.reset();
    this.gpuTimer?.reset();
    this.renderCount = 0;
    this.uploadCount = 0;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.detachInteraction();
    this.contextCtrl.dispose();
    this.seriesB = null;
    this.seriesA = null;
    this.presetEntries = [];
    this.episodeMode = false;
    this.episodeMarkers = null;
    this.episodeFocusTrackId = null;
    this.deltaCache.seriesA = null;
    this.deltaCache.seriesB = null;
  }
}
