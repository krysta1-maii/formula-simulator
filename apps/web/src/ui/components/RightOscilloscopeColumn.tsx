import { For, Show, createMemo, onCleanup, onMount } from 'solid-js';
import {
  MULTI_LANE_MAX_LANES,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  PRESET_OVERLAY_PALETTE,
  type KeypointAnchor,
  type OscilloscopeChannelGroupId,
  type OscilloscopeLaneSnapshot,
  type OscilloscopeLaneSpec,
} from '@fs01/oscilloscope';
import {
  useOscilloscopeStack,
  useSetupTabs,
  useWorkstation,
} from '../../domain/workstation';

function dashArrayForStyle(style: string): string | undefined {
  switch (style) {
    case 'dashed':
      return '5 3';
    case 'dashdot':
      return '6 2 1.5 2';
    case 'dotted':
      return '2 2.5';
    default:
      return undefined;
  }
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

  onMount(() => {
    if (!canvasRef) return;
    const dispose = osc.mountLaneCanvas(props.laneId, canvasRef, { attachInteraction: true });
    onCleanup(dispose);
  });

  const channelGroup = (): OscilloscopeChannelGroupId => props.lane()?.channelGroup ?? 'loads';
  const groupDef = () => OSCILLOSCOPE_CHANNEL_GROUPS[channelGroup()];
  const annotations = () => props.snapshot()?.annotations;
  const plotRect = () => props.snapshot()?.viewport?.plotRect ?? { x: 44, y: 8, width: 520, height: 110 };
  const svgW = () => {
    const r = plotRect();
    return Math.max(200, r.x + r.width + 12);
  };
  const svgH = () => {
    const r = plotRect();
    return Math.max(80, r.y + r.height + 16);
  };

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

      <div class="lane-plot">
        <canvas ref={canvasRef} data-lane-canvas={props.laneId} />

        {/* State bands & clickable keypoint/departure callout flags overlay */}
        <Show when={annotations()}>
          {(ann) => (
            <svg
              class="lane-overlay-svg"
              viewBox={`0 0 ${svgW()} ${svgH()}`}
              preserveAspectRatio="none"
            >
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
              <For each={ann().anchors}>
                {(flag) => {
                  const boxW = () => Math.min(144, Math.max(66, flag.label.length * 6.5 + 24));
                  const boxX = () => Math.max(4, Math.min(svgW() - boxW() - 4, flag.calloutX - boxW() * 0.5));
                  const boxY = () => Math.max(4, Math.min(svgH() - 22, flag.calloutY - 9));
                  return (
                    <g
                      class="osc-flag-group"
                      data-flag-kind={flag.kind}
                      data-flag-id={flag.id}
                      onClick={(e) => handleFlagClick(flag, e)}
                    >
                      <title>{`${flag.symbol} ${flag.label} · ${flag.detail}（点击定格3D与双层受力透视）`}</title>
                      <line
                        x1={flag.screenX}
                        y1={flag.screenY}
                        x2={boxX() + boxW() * 0.5}
                        y2={boxY() + 17}
                        stroke={flag.color}
                        stroke-width="1"
                        stroke-dasharray="2 2"
                      />
                      <circle cx={flag.screenX} cy={flag.screenY} r="3" fill={flag.color} />
                      <rect
                        class="flag-box"
                        x={boxX()}
                        y={boxY()}
                        width={boxW()}
                        height="17"
                        rx="2"
                        fill="#111214"
                        fill-opacity="0.92"
                        stroke={flag.color}
                        stroke-width="1"
                      />
                      <text
                        x={boxX() + 6}
                        y={boxY() + 12}
                        fill={flag.color}
                        font-family="JetBrains Mono, Consolas, monospace"
                        font-size="9.5"
                        font-weight="600"
                      >
                        {flag.symbol} {flag.label}
                      </text>
                    </g>
                  );
                }}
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
 * - Top Cross-Preset Comparison Bar (2-4 tuning presets, Δ B-A toggle, dual-cursor caliper, +lane, detach)
 * - 1..6 vertically stacked synchronized channel lanes with clickable SVG keypoint/departure flags
 * - Shared time axis bar + compact 2x2 Friction Circles <-> G-G Envelope bottom switcher
 */
export function RightOscilloscopeColumn() {
  const store = useWorkstation();
  const setupTabs = useSetupTabs();
  const osc = useOscilloscopeStack();

  const compareChoices = createMemo(() => setupTabs.presets().slice(0, 4));
  const selectedIds = createMemo(() => new Set(osc.comparePresetIds()));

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

  const isFriction = () => osc.bottomWidgetMode() === 'frictionCircles';

  return (
    <aside id="rightOscilloscopeColumn" class="osc-column" aria-label="右侧全高多通道示波器">
      {/* Top Cross-Preset Comparison Bar */}
      <div id="oscCompBar" class="osc-comp-bar">
        <div id="presetCheckGroup" class="preset-checks" role="group" aria-label="跨调校预设同屏对比">
          <For each={compareChoices()}>
            {(preset, idx) => {
              const checked = () => selectedIds().has(preset.id);
              const styleDef = () => PRESET_OVERLAY_PALETTE[idx() % PRESET_OVERLAY_PALETTE.length]!;
              return (
                <button
                  type="button"
                  data-compare-preset={preset.id}
                  aria-pressed={checked()}
                  class={checked() ? 'p-check-item checked' : 'p-check-item'}
                  title={`勾选对比：${preset.name}`}
                  onClick={() => handleTogglePreset(preset.id)}
                >
                  <span class="p-check-box">✓</span>
                  <svg width="16" height="6" aria-hidden="true">
                    <line
                      x1="0"
                      y1="3"
                      x2="16"
                      y2="3"
                      stroke={styleDef().color}
                      stroke-width="1.8"
                      stroke-dasharray={dashArrayForStyle(styleDef().lineStyle)}
                    />
                  </svg>
                  <span>{preset.name}</span>
                </button>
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

          <Show when={store.capabilities().oscPopout}>
            <button
              id="btnDetachOsc"
              type="button"
              class={osc.detached() ? 'osc-mini-btn active' : 'osc-mini-btn'}
              title="Tauri 桌面端弹出独立副屏示波器窗口"
              onClick={() => void osc.toggleDetachedWindow()}
            >
              {osc.detached() ? '收回副屏' : '弹出副屏'}
            </button>
          </Show>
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
        <For each={timeTicks()}>
          {(t) => <span>{t.toFixed(2)} s</span>}
        </For>
        <div style={{ display: 'flex', 'align-items': 'center', gap: '4px' }}>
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

      {/* Bottom Compact State-Space Panel: 2x2 Friction Circles <-> G-G Envelope */}
      <div id="oscStateSpacePanel" class="state-space-panel">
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
        </div>

        <div class="ss-body">
          <Show when={isFriction()} fallback={<GgCanvasHost />}>
            <FrictionCanvasHost />
          </Show>
        </div>
      </div>
    </aside>
  );
}
