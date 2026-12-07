import { For, Show, createMemo, createSignal, onCleanup, onMount } from 'solid-js';
import {
  MULTI_LANE_MAX_LANES,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  PRESET_OVERLAY_PALETTE,
  type KeypointAnchor,
  type OscilloscopeChannelGroupId,
  type OscilloscopeLaneSnapshot,
  type OscilloscopeLaneSpec,
  type PresetLineStyle,
} from '@fs01/oscilloscope';
import {
  useOscilloscopeStack,
  useSetupTabs,
  useTimelineTransport,
} from '../../domain/workstation';

// Matches WaveformRenderer DEFAULT_PADDING in packages/oscilloscope/src/waveform.ts
const LANE_DEFAULT_PAD_LEFT = 44;
const LANE_DEFAULT_PAD_RIGHT = 10;
const LANE_DEFAULT_PAD_BOTTOM = 22;

const FLAG_CHAR_PX = 5.9;
const FLAG_PAD_X = 12;
const FLAG_MIN_W = 64;
const FLAG_MAX_W = 210;
const FLAG_BOX_H = 17;
const FLAG_ROW_STEP = 20;

function dashArrayForStyle(style: PresetLineStyle): string | undefined {
  switch (style) {
    case 'solid':
      return undefined;
    case 'long-dash':
      return '6 3';
    case 'dash-dot':
      return '6 2 1.5 2';
    case 'short-dash':
      return '2.5 2';
  }
}

function formatFlagLabel(flag: KeypointAnchor): string {
  const label = flag.label.trim();
  const sym = flag.symbol.trim();
  if (!sym || label.startsWith(sym)) return label;
  return `${sym} ${label}`;
}

function charVisualUnits(code: number): number {
  // CJK Unified Ideographs, CJK Symbols/Punctuation, Hangul, Fullwidth Forms
  if (
    (code >= 0x2e80 && code <= 0x9fff)
    || (code >= 0xac00 && code <= 0xd7af)
    || (code >= 0xf900 && code <= 0xfaff)
    || (code >= 0xfe30 && code <= 0xfe4f)
    || (code >= 0xff00 && code <= 0xffef)
  ) {
    return 1.85;
  }
  // Wide geometric / warning symbols (⚠ ★ ▼ ▲ ◆ ↦ ◎)
  if (code >= 0x2190 && code <= 0x27bf) {
    return 1.5;
  }
  return 1.0;
}

function estimateFlagTextWidth(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += charVisualUnits(ch.codePointAt(0) ?? 0);
  }
  return units * FLAG_CHAR_PX;
}

function truncateFlagText(text: string, maxTextPx: number): string {
  if (estimateFlagTextWidth(text) <= maxTextPx) return text;
  const ellipsisPx = FLAG_CHAR_PX * 1.25;
  const budget = Math.max(FLAG_CHAR_PX * 3, maxTextPx - ellipsisPx);
  let used = 0;
  let out = '';
  for (const ch of text) {
    const w = charVisualUnits(ch.codePointAt(0) ?? 0) * FLAG_CHAR_PX;
    if (used + w > budget) break;
    out += ch;
    used += w;
  }
  return `${out.trimEnd()}…`;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

interface LanePlotViewProps {
  readonly laneId: string;
  readonly index: () => number;
  readonly laneCount: () => number;
  readonly lane: () => OscilloscopeLaneSpec | undefined;
  readonly snapshot: () => OscilloscopeLaneSnapshot | undefined;
}

function LanePlotView(props: LanePlotViewProps) {
  const osc = useOscilloscopeStack();
  let canvasRef: HTMLCanvasElement | undefined;
  let plotWrapRef: HTMLDivElement | undefined;
  const [plotSize, setPlotSize] = createSignal<{ w: number; h: number }>({ w: 0, h: 0 });

  onMount(() => {
    if (plotWrapRef) {
      const measure = () => {
        if (!plotWrapRef) return;
        const rect = plotWrapRef.getBoundingClientRect();
        const w = Math.round(rect.width);
        const h = Math.round(rect.height);
        if (w > 0 && h > 0) {
          setPlotSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
        }
      };
      measure();
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(measure);
        ro.observe(plotWrapRef);
        onCleanup(() => ro.disconnect());
      }
    }
    if (!canvasRef) return;
    const dispose = osc.mountLaneCanvas(props.laneId, canvasRef, { attachInteraction: true });
    onCleanup(dispose);
  });

  const channelGroup = (): OscilloscopeChannelGroupId => props.lane()?.channelGroup ?? 'loads';
  const groupDef = () => OSCILLOSCOPE_CHANNEL_GROUPS[channelGroup()];
  const annotations = () => props.snapshot()?.annotations;
  const plotRect = () => props.snapshot()?.viewport?.plotRect ?? { x: LANE_DEFAULT_PAD_LEFT, y: 10, width: 520, height: 110 };
  const svgW = () => {
    const measured = plotSize().w;
    if (measured > 0) return measured;
    const r = plotRect();
    return Math.max(200, Math.round(r.x + r.width + LANE_DEFAULT_PAD_RIGHT));
  };
  const svgH = () => {
    const measured = plotSize().h;
    if (measured > 0) return measured;
    const r = plotRect();
    return Math.max(80, Math.round(r.y + r.height + LANE_DEFAULT_PAD_BOTTOM));
  };

  const laidOutFlags = createMemo(() => {
    const ann = annotations();
    if (!ann || ann.anchors.length === 0) return [];
    const w = svgW();
    const h = svgH();
    const rect = plotRect();
    const minX = Math.max(4, Math.min(rect.x + 2, w - FLAG_MIN_W - 4));
    const maxW = Math.min(FLAG_MAX_W, Math.max(116, Math.floor(rect.width * 0.45)));
    const maxRows = h >= 92 ? 3 : 2;
    const rowRightEdges = new Array<number>(maxRows).fill(Number.NEGATIVE_INFINITY);
    const minY = Math.max(4, rect.y + 2);
    const maxY = Math.max(minY, h - FLAG_BOX_H - 4);
    const safeLaneId = props.laneId.replace(/[^a-zA-Z0-9_-]/g, '_');

    return ann.anchors.map((flag, idx) => {
      const fullLabel = formatFlagLabel(flag);
      const textW = estimateFlagTextWidth(fullLabel);
      const boxW = Math.ceil(Math.min(maxW, Math.max(FLAG_MIN_W, textW + FLAG_PAD_X)));
      const displayLabel = truncateFlagText(fullLabel, boxW - FLAG_PAD_X + 2);
      const maxX = Math.max(minX, w - boxW - 4);
      let boxX = clamp(flag.calloutX - boxW * 0.5, minX, maxX);

      // Pick the least-colliding row (preferring flag.calloutRow % maxRows)
      const preferredRow = flag.calloutRow % maxRows;
      let chosenRow = preferredRow;
      let foundClean = false;
      for (let attempt = 0; attempt < maxRows; attempt += 1) {
        const r = (preferredRow + attempt) % maxRows;
        if (boxX >= rowRightEdges[r]! + 4) {
          chosenRow = r;
          foundClean = true;
          break;
        }
      }
      if (!foundClean) {
        // Choose row with smallest right edge and nudge boxX minimally to avoid overlap
        let bestRow = 0;
        for (let r = 1; r < maxRows; r += 1) {
          if (rowRightEdges[r]! < rowRightEdges[bestRow]!) bestRow = r;
        }
        chosenRow = bestRow;
        boxX = clamp(Math.max(boxX, rowRightEdges[chosenRow]! + 4), minX, maxX);
      }
      rowRightEdges[chosenRow] = Math.max(rowRightEdges[chosenRow]!, boxX + boxW);

      const boxY = clamp(minY + chosenRow * FLAG_ROW_STEP, minY, maxY);
      const leaderY = flag.screenY < boxY ? boxY : boxY + FLAG_BOX_H;

      return {
        flag,
        fullLabel,
        displayLabel,
        boxW,
        boxX,
        boxY,
        leaderY,
        clipId: `flag-clip-${safeLaneId}-${idx}`,
      };
    });
  });

  const handleFlagClick = (flag: KeypointAnchor, e: MouseEvent) => {
    e.stopPropagation();
    void osc.jumpToFlag(flag);
  };

  return (
    <div class="osc-lane" data-lane-id={props.laneId} data-lane-index={props.index()}>
      <div class="lane-header">
        <div class="lane-title">
          <span class="lane-idx">L{props.index() + 1}</span>
          <select
            class="lane-group-select"
            aria-label={`栏位 L${props.index() + 1} 通道选择`}
            value={channelGroup()}
            onChange={(e) =>
              osc.setLaneChannelGroup(
                props.laneId,
                e.currentTarget.value as OscilloscopeChannelGroupId,
              )}
          >
            <For each={OSCILLOSCOPE_CHANNEL_GROUP_IDS}>
              {(gid) => (
                <option value={gid}>
                  {OSCILLOSCOPE_CHANNEL_GROUPS[gid].label} ({OSCILLOSCOPE_CHANNEL_GROUPS[gid].unit})
                </option>
              )}
            </For>
          </select>
        </div>

        <div class="lane-readouts">
          <Show
            when={props.snapshot()?.cursorReadout}
            fallback={<span style={{ color: 'var(--text-muted)' }}>{groupDef().unit}</span>}
          >
            {(readout) => (
              <For each={readout().traces.slice(0, 4)}>
                {(tr) => (
                  <span class="ch-val">
                    <span class="ch-dot" style={{ background: tr.color }} />
                    <span>{tr.label}</span>
                    <b style={{ color: 'var(--text-primary)' }}>
                      {Number.isFinite(tr.valueB) ? tr.valueB.toFixed(1) : '—'}
                    </b>
                  </span>
                )}
              </For>
            )}
          </Show>

          <Show when={props.laneCount() > 1}>
            <button
              type="button"
              class="lane-remove-btn"
              title="移除该示波栏位"
              aria-label={`移除栏位 L${props.index() + 1}`}
              onClick={() => osc.removeLane(props.laneId)}
            >
              ×
            </button>
          </Show>
        </div>
      </div>

      <div ref={plotWrapRef} class="lane-plot">
        <canvas ref={canvasRef} data-lane-canvas={props.laneId} />

        {/* State bands & clickable keypoint/departure callout flags overlay */}
        <Show when={annotations()}>
          {(ann) => (
            <svg
              class="lane-overlay-svg"
              viewBox={`0 0 ${svgW()} ${svgH()}`}
            >
              <defs>
                <For each={laidOutFlags()}>
                  {(item) => (
                    <clipPath id={item.clipId}>
                      <rect
                        x={item.boxX + 3}
                        y={item.boxY}
                        width={Math.max(4, item.boxW - 6)}
                        height={FLAG_BOX_H}
                      />
                    </clipPath>
                  )}
                </For>
              </defs>

              {/* Shaded state bands (bottoming, lifted, lockup, departure) */}
              <For each={ann().stateBands}>
                {(band) => (
                  <rect
                    x={band.screenX0}
                    y={plotRect().y}
                    width={Math.max(2, band.screenX1 - band.screenX0)}
                    height={plotRect().height}
                    fill={band.color}
                    fill-opacity="0.14"
                  />
                )}
              </For>

              {/* Clickable callout flags (<= 5 anti-overlap anchors) */}
              <For each={laidOutFlags()}>
                {(item) => (
                  <g
                    class="osc-flag-group"
                    data-flag-kind={item.flag.kind}
                    data-flag-id={item.flag.id}
                    onClick={(e) => handleFlagClick(item.flag, e)}
                  >
                    <title>{`${item.fullLabel} · ${item.flag.detail}（点击定格3D与双层受力透视）`}</title>
                    <line
                      x1={item.flag.screenX}
                      y1={item.flag.screenY}
                      x2={item.boxX + item.boxW * 0.5}
                      y2={item.leaderY}
                      stroke={item.flag.color}
                      stroke-width="1"
                      stroke-dasharray="2 2"
                    />
                    <circle cx={item.flag.screenX} cy={item.flag.screenY} r="3" fill={item.flag.color} />
                    <rect
                      class="flag-box"
                      x={item.boxX}
                      y={item.boxY}
                      width={item.boxW}
                      height={FLAG_BOX_H}
                      rx="2"
                      fill="#111214"
                      fill-opacity="0.92"
                      stroke={item.flag.color}
                      stroke-width="1"
                    />
                    <text
                      x={item.boxX + 6}
                      y={item.boxY + 12}
                      fill={item.flag.color}
                      font-family="JetBrains Mono, Consolas, monospace"
                      font-size="9.5"
                      font-weight="600"
                      clip-path={`url(#${item.clipId})`}
                    >
                      {item.displayLabel}
                    </text>
                  </g>
                )}
              </For>
            </svg>
          )}
        </Show>
      </div>
    </div>
  );
}

function FrictionCanvasHost() {
  const osc = useOscilloscopeStack();
  let canvasRef: HTMLCanvasElement | undefined;

  onMount(() => {
    if (!canvasRef) return;
    const dispose = osc.mountFrictionCanvas(canvasRef);
    onCleanup(dispose);
  });

  return <canvas ref={canvasRef} id="oscFrictionCanvas" class="ss-canvas" />;
}

function GgCanvasHost() {
  const osc = useOscilloscopeStack();
  let canvasRef: HTMLCanvasElement | undefined;

  onMount(() => {
    if (!canvasRef) return;
    const dispose = osc.mountGgCanvas(canvasRef);
    onCleanup(dispose);
  });

  return <canvas ref={canvasRef} id="oscGgCanvas" class="ss-canvas" />;
}

/**
 * Right Full-Height Multi-Lane Oscilloscope Column:
 * - Top Cross-Preset Comparison Bar (2-4 tuning presets, Δ B-A toggle, dual-cursor caliper, +lane)
 * - 1..6 vertically stacked synchronized channel lanes with clickable SVG keypoint/departure flags
 * - Shared time axis bar + compact 2x2 Friction Circles <-> G-G Envelope bottom switcher,
 *   which can be stowed to its header strip so the waveform lanes get the extra height
 */
export interface RightOscilloscopeColumnProps {
  /** 底部状态空间面板是否收纳为标题条（由 App 的布局控制器持久化）。 */
  readonly stateSpaceCollapsed?: boolean;
  readonly onStateSpaceCollapsedChange?: (collapsed: boolean) => void;
}

export function RightOscilloscopeColumn(props: RightOscilloscopeColumnProps = {}) {
  const setupTabs = useSetupTabs();
  const osc = useOscilloscopeStack();
  const transport = useTimelineTransport();

  const stateSpaceCollapsed = () => props.stateSpaceCollapsed === true;
  const toggleStateSpace = () => props.onStateSpaceCollapsedChange?.(!stateSpaceCollapsed());

  const compareChoices = createMemo(() => setupTabs.presets());
  const isCompareActive = () => osc.sourceMode() === 'compare';

  // Stable primitive string array for <For> keys so updating channelGroup or snapshots
  // never unmounts/remounts mounted WebGL2 lane canvases.
  const laneIds = createMemo<readonly string[]>(
    () => osc.lanes().map((l) => l.id),
    [],
    {
      equals: (a, b) => a.length === b.length && a.every((v, i) => v === b[i]),
    },
  );

  const laneById = createMemo(() => {
    const map = new Map<string, OscilloscopeLaneSpec>();
    for (const lane of osc.lanes()) {
      map.set(lane.id, lane);
    }
    return map;
  });

  const snapshotMap = createMemo(() => {
    const map = new Map<string, OscilloscopeLaneSnapshot>();
    for (const snap of osc.laneSnapshots()) {
      map.set(snap.id, snap);
    }
    return map;
  });

  const handleTogglePreset = (presetId: string) => {
    osc.toggleComparePreset(presetId);
    const nextIds = osc.comparePresetIds();
    if (nextIds.length >= 2) {
      void osc.runPresetCompare(nextIds);
    } else if (osc.compareResults().length > 0) {
      osc.clearPresetCompare();
    }
  };

  const handleToggleCaliper = () => {
    if (osc.caliperRange()) {
      osc.clearCaliper();
    } else {
      const vp = osc.sharedViewport();
      const t1 = vp.viewStartSec + vp.viewWindowSec * 0.25;
      const t2 = vp.viewStartSec + vp.viewWindowSec * 0.65;
      osc.setCaliperRange(t1, t2);
    }
  };

  const firstCaliperStats = createMemo(() => {
    const all = osc.caliperStatsByLane();
    for (const lane of osc.lanes()) {
      const st = all[lane.id];
      if (st) return st;
    }
    return null;
  });

  const timeTicks = createMemo(() => {
    const vp = osc.sharedViewport();
    const ticks: number[] = [];
    for (let i = 0; i <= 5; i += 1) {
      ticks.push(vp.viewStartSec + (vp.viewWindowSec * i) / 5);
    }
    return ticks;
  });

  const sharedPlotBounds = createMemo(() => {
    const r = osc.laneSnapshots()[0]?.viewport?.plotRect;
    return {
      leftPx: r ? Math.round(r.x) : LANE_DEFAULT_PAD_LEFT,
      rightPx: LANE_DEFAULT_PAD_RIGHT,
    };
  });

  const isFriction = () => osc.bottomWidgetMode() === 'frictionCircles';

  return (
    <aside id="rightOscilloscopeColumn" class="osc-column" aria-label="右侧全高多通道示波器">
      {/* Top Cross-Preset Comparison Bar */}
      <div id="oscCompBar" class="osc-comp-bar">
        <span class="grp-cap">预设对比</span>
        <div
          id="presetCheckGroup"
          class="preset-checks"
          role="group"
          aria-label="跨调校预设同屏对比"
          data-compare-active={isCompareActive() ? 'true' : 'false'}
        >
          <For each={compareChoices()}>
            {(preset) => {
              const selIdx = () => osc.comparePresetIds().indexOf(preset.id);
              const checked = () => selIdx() >= 0;
              const styleDef = () =>
                selIdx() >= 0
                  ? PRESET_OVERLAY_PALETTE[selIdx() % PRESET_OVERLAY_PALETTE.length]!
                  : null;
              const strokeColor = () => {
                const def = styleDef();
                if (!def) return '#545963';
                return isCompareActive() ? def.color : '#8E949E';
              };
              const strokeDash = () => {
                const def = styleDef();
                return def ? dashArrayForStyle(def.lineStyle) : undefined;
              };
              const isFocused3d = () => isCompareActive() && checked() && transport.focusTrackId() === preset.id;
              const itemClass = () => {
                if (!checked()) return 'p-check-item';
                if (isCompareActive()) {
                  return isFocused3d() ? 'p-check-item checked is-focused' : 'p-check-item checked';
                }
                return 'p-check-item checked standby';
              };
              return (
                <div class="p-check-wrap">
                  <button
                    type="button"
                    data-compare-preset={preset.id}
                    data-focused-3d={isFocused3d() ? 'true' : 'false'}
                    aria-pressed={checked()}
                    class={itemClass()}
                    title={
                      isCompareActive()
                        ? `勾选对比：${preset.name}${isFocused3d() ? '（当前 3D 聚焦方案）' : ''}`
                        : `点击切换同工况预设对比：${preset.name}（当前为单方案模式）`
                    }
                    onClick={() => handleTogglePreset(preset.id)}
                  >
                    <span class="p-check-box">✓</span>
                    <svg width="18" height="6" aria-hidden="true">
                      <line
                        x1="0"
                        y1="3"
                        x2="18"
                        y2="3"
                        stroke={strokeColor()}
                        stroke-opacity={checked() ? (isCompareActive() ? 1 : 0.65) : 0.45}
                        stroke-width="1.8"
                        stroke-dasharray={strokeDash()}
                      />
                    </svg>
                    <span>{preset.name}</span>
                  </button>
                  <Show when={isCompareActive() && checked()}>
                    <button
                      type="button"
                      data-osc-focus-track={preset.id}
                      aria-pressed={isFocused3d()}
                      class={isFocused3d() ? 'p-focus-btn active' : 'p-focus-btn'}
                      title={`将左上 3D 台架聚焦至 ${preset.name}`}
                      onClick={() => transport.setFocusTrack(preset.id)}
                    >
                      3D
                    </button>
                  </Show>
                </div>
              );
            }}
          </For>
        </div>

        <div class="osc-tools">
          <button
            id="btnDeltaMode"
            type="button"
            class={osc.deltaMode().enabled ? 'osc-mini-btn active' : 'osc-mini-btn'}
            title="切换显示 方案B - 方案A 净差值曲线"
            onClick={() => osc.setDeltaMode(!osc.deltaMode().enabled)}
          >
            Δ B-A
          </button>

          <button
            id="btnCaliper"
            type="button"
            class={osc.caliperRange() ? 'osc-mini-btn active' : 'osc-mini-btn'}
            title="开启/关闭双游标区间统计卡尺"
            onClick={handleToggleCaliper}
          >
            卡尺
          </button>

          <Show when={osc.caliperRange()}>
            {(range) => (
              <span id="caliperReadout" class="caliper-readout">
                Δt <b>{(range().t2 - range().t1).toFixed(2)}s</b>
                <Show when={firstCaliperStats()}>
                  {(st) => (
                    <>
                      {' · CPLV '}
                      <b>{st().cplvN.toFixed(0)}N</b>
                    </>
                  )}
                </Show>
              </span>
            )}
          </Show>

          <button
            id="btnAddOscLane"
            type="button"
            class="osc-mini-btn"
            disabled={osc.lanes().length >= MULTI_LANE_MAX_LANES}
            title="添加示波栏位（最多 6 栏）"
            onClick={() => osc.addLane()}
          >
            ＋栏
          </button>
        </div>
      </div>

      {/* Synchronized Multi-Lane Waveform Stack (1..6 lanes) */}
      <div id="oscLanesWrap" class="osc-lanes-wrap">
        <For each={laneIds()}>
          {(laneId, idx) => (
            <LanePlotView
              laneId={laneId}
              index={idx}
              laneCount={() => laneIds().length}
              lane={() => laneById().get(laneId)}
              snapshot={() => snapshotMap().get(laneId)}
            />
          )}
        </For>
      </div>

      {/* Shared Synchronized Time Axis Bar */}
      <div class="osc-time-axis">
        <div
          class="osc-time-ticks"
          style={{
            'padding-left': `${sharedPlotBounds().leftPx}px`,
            'padding-right': `${sharedPlotBounds().rightPx}px`,
          }}
        >
          <div class="osc-time-ticks-track">
            <For each={timeTicks()}>
              {(t, idx) => (
                <span
                  class="osc-time-tick"
                  classList={{
                    first: idx() === 0,
                    last: idx() === timeTicks().length - 1,
                  }}
                  style={{ left: `${(idx() / (timeTicks().length - 1)) * 100}%` }}
                >
                  {t.toFixed(2)} s
                </span>
              )}
            </For>
          </div>
        </div>
        <div
          class="osc-time-controls"
          style={{
            'padding-left': `${sharedPlotBounds().leftPx}px`,
            'padding-right': `${sharedPlotBounds().rightPx}px`,
          }}
        >
          <span class="osc-time-window-label">
            Δt {osc.sharedViewport().viewWindowSec.toFixed(2)} s
          </span>
          <div class="osc-time-btns">
            <button
              type="button"
              class={osc.alignToTrigger() ? 'osc-mini-btn active' : 'osc-mini-btn'}
              style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
              onClick={() => osc.setAlignToTrigger(!osc.alignToTrigger())}
            >
              t=0对齐
            </button>
            <button
              type="button"
              class="osc-mini-btn"
              style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
              title="放大时间轴"
              onClick={() => osc.zoomIn()}
            >
              +
            </button>
            <button
              type="button"
              class="osc-mini-btn"
              style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
              title="缩小时间轴"
              onClick={() => osc.zoomOut()}
            >
              −
            </button>
            <button
              type="button"
              class="osc-mini-btn"
              style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
              title="复位时间窗"
              onClick={() => osc.resetView()}
            >
              复位
            </button>
          </div>
        </div>
      </div>

      {/* Bottom Compact State-Space Panel: 2x2 Friction Circles <-> G-G Envelope */}
      <div
        id="oscStateSpacePanel"
        class={stateSpaceCollapsed() ? 'state-space-panel is-collapsed' : 'state-space-panel'}
      >
        <div class="ss-header">
          <div class="ss-toggle" role="tablist" aria-label="状态空间图切换">
            <button
              id="btnViewFriction"
              type="button"
              role="tab"
              aria-selected={isFriction()}
              class={isFriction() ? 'ss-btn active' : 'ss-btn'}
              onClick={() => osc.setBottomWidgetMode('frictionCircles')}
            >
              2×2 呼吸摩擦圆
            </button>
            <button
              id="btnViewGG"
              type="button"
              role="tab"
              aria-selected={!isFriction()}
              class={!isFriction() ? 'ss-btn active' : 'ss-btn'}
              onClick={() => osc.setBottomWidgetMode('ggDiagram')}
            >
              整车 G-G 包络图
            </button>
          </div>

          <div class="ss-header-right">
            <div id="ssSummary" class="ss-summary">
              <Show
                when={isFriction()}
                fallback={
                  <Show when={osc.ggSnapshot()?.presets[0]} fallback={<span>等待 G-G 采样</span>}>
                    {(primary) => (
                      <>
                        <span>
                          max|ay| <b>{primary().peakLatG.toFixed(2)}g</b>
                        </span>
                        <span>
                          max|ax| <b>{Math.max(primary().peakAccelG, primary().peakDecelG).toFixed(2)}g</b>
                        </span>
                      </>
                    )}
                  </Show>
                }
              >
                <Show when={osc.frictionState()} fallback={<span>四轮抓地监控就绪</span>}>
                  {(fs) => (
                    <For each={fs().corners}>
                      {(c) => (
                        <span>
                          {c.key}{' '}
                          <b
                            style={{
                              color:
                                c.state === 'LOCK' || c.state === 'SLIDE'
                                  ? 'var(--crimson)'
                                  : c.usage >= 0.85
                                    ? 'var(--amber)'
                                    : 'var(--text-primary)',
                            }}
                          >
                            {Math.round(c.usage * 100)}%
                          </b>
                        </span>
                      )}
                    </For>
                  )}
                </Show>
              </Show>
            </div>
            <button
              id="btnToggleStateSpace"
              type="button"
              class="ss-collapse-btn"
              aria-expanded={!stateSpaceCollapsed()}
              aria-controls="oscStateSpaceBody"
              title={stateSpaceCollapsed() ? '展开状态空间图' : '收纳状态空间图（仅保留读数条）'}
              onClick={toggleStateSpace}
            >
              {stateSpaceCollapsed() ? '▴' : '▾'}
            </button>
          </div>
        </div>

        <Show when={!stateSpaceCollapsed()}>
          <div id="oscStateSpaceBody" class="ss-body">
            <Show when={isFriction()} fallback={<GgCanvasHost />}>
              <FrictionCanvasHost />
            </Show>
          </div>
        </Show>
      </div>
    </aside>
  );
}
