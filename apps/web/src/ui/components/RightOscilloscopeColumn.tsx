import { For, Index, Show, createMemo, onCleanup, onMount, type JSX } from 'solid-js';
import type {
  KeypointFlagSnapshot,
  OscilloscopeChannelGroupId,
  OscilloscopeLaneSnapshot,
  OscilloscopeLaneSpec,
} from '../../domain/ports/viewport';
import {
  formatTerminationLabel,
  resolveStorePermissions,
  resolveStoreSourceMode,
  useOscilloscopeStack,
  usePhysics,
  usePlayback,
  useSetupTabs,
  useWorkstation,
} from '../../domain/workstation';
import { LoadingSpinner } from './LoadingSpinner';
import { jumpToParameterPath } from './param-metadata';
import { formatViolationUnit, resolveViolationJumpTargets, type ViolationJumpTarget } from './viewport-labels';
import { observeCanvasResize } from '../hooks/canvas-resize';
import { createDelayedBusy } from '../hooks/delayed-busy';

interface ResizableOscilloscopeStackBridge {
  readonly resizeLane?: (laneId: string, width: number, height: number, dpr?: number) => void;
  readonly resizeFrictionCanvas?: (width: number, height: number, dpr?: number) => void;
  readonly resizeGgCanvas?: (width: number, height: number, dpr?: number) => void;
}

const MULTI_LANE_MAX_LANES = 6 as const;
const LANE_DEFAULT_PAD_LEFT = 44;
const LANE_DEFAULT_PAD_RIGHT = 10;

type OverlayDashStyle = 'solid' | 'long-dash' | 'dash-dot' | 'short-dash';

interface TrackOverlaySwatch {
  readonly color: string;
  readonly lineStyle: OverlayDashStyle;
}

const TRACK_OVERLAY_PALETTE: readonly TrackOverlaySwatch[] = Object.freeze([
  { color: '#45d9c8', lineStyle: 'solid' },
  { color: '#ffb042', lineStyle: 'long-dash' },
  { color: '#e86bff', lineStyle: 'dash-dot' },
  { color: '#7aa7ff', lineStyle: 'short-dash' },
]);

interface ChannelGroupMeta {
  readonly label: string;
  readonly unit: string;
}

const CHANNEL_GROUP_IDS: readonly OscilloscopeChannelGroupId[] = Object.freeze([
  'loads',
  'ride',
  'forces',
  'speed',
  'aero',
  'tires',
  'forces_fl',
  'forces_fr',
  'forces_rl',
  'forces_rr',
  'forces_all',
  'gap',
  'travel',
  'road',
  'torsion',
  'grip',
  'handling',
  'aero_balance',
  'tire_forces',
  'driver',
]);

const CHANNEL_GROUP_META: Readonly<Record<OscilloscopeChannelGroupId, ChannelGroupMeta>> = Object.freeze({
  loads: { label: '四角轮载', unit: 'N' },
  ride: { label: '姿态车高', unit: 'mm / °×10' },
  forces: { label: '力元分解 (FL)', unit: 'N' },
  speed: { label: '车速轮速', unit: 'km/h' },
  aero: { label: '气动载荷', unit: 'N / G×1k' },
  tires: { label: '轮胎利用', unit: '%' },
  forces_fl: { label: '力元分解 · FL', unit: 'N' },
  forces_fr: { label: '力元分解 · FR', unit: 'N' },
  forces_rl: { label: '力元分解 · RL', unit: 'N' },
  forces_rr: { label: '力元分解 · RR', unit: 'N' },
  forces_all: { label: '四角全量力元 (16轨)', unit: 'N' },
  gap: { label: '动态车高与限位余量', unit: 'mm' },
  travel: { label: '悬架行程与升沉', unit: 'mm' },
  road: { label: '四轮路面高度输入', unit: 'mm' },
  torsion: { label: '弹性件扭矩 (扭杆/防倾杆)', unit: 'N·m' },
  grip: { label: '四轮抓地倍率 (grip_scale)', unit: '×' },
  handling: { label: '横摆 · 侧偏角 β · 转向不足', unit: '° / °/s' },
  aero_balance: { label: '动态气动平衡与 G 值', unit: '% / G×10' },
  tire_forces: { label: '四轮轮胎切向力与包络', unit: 'N' },
  driver: { label: '试车手闭环调节', unit: '° / ×10 / m' },
});

function dashArrayForStyle(style: OverlayDashStyle): string | undefined {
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

function formatFlagPillText(flag: KeypointFlagSnapshot): string {
  const label = flag.label.trim();
  const sym = flag.symbol.trim();
  const base = !sym || label.startsWith(sym) ? label : `${sym} ${label}`;
  return `${base} ${flag.timeSec.toFixed(2)}s`;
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
    const disposeMount = osc.mountLaneCanvas(props.laneId, canvasRef, { attachInteraction: true });
    const resizable = osc as unknown as ResizableOscilloscopeStackBridge;
    const disposeResize = observeCanvasResize(canvasRef, ({ width, height, dpr }) => {
      resizable.resizeLane?.(props.laneId, width, height, dpr);
    });
    onCleanup(() => {
      disposeResize();
      disposeMount();
    });
  });

  const channelGroup = (): OscilloscopeChannelGroupId => props.lane()?.channelGroup ?? 'loads';
  const groupDef = () => CHANNEL_GROUP_META[channelGroup()];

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
            <For each={CHANNEL_GROUP_IDS}>
              {(gid) => (
                <option value={gid}>
                  {CHANNEL_GROUP_META[gid].label} ({CHANNEL_GROUP_META[gid].unit})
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
              <Index each={readout().traces.slice(0, 4)}>
                {(tr) => (
                  <span class="ch-val">
                    <span class="ch-dot" style={{ background: tr().color }} />
                    <span>{tr().label}</span>
                    <b style={{ color: 'var(--text-primary)' }}>
                      {Number.isFinite(tr().value) ? tr().value.toFixed(1) : '—'}
                    </b>
                  </span>
                )}
              </Index>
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
      </div>
    </div>
  );
}

function FrictionCanvasHost() {
  const osc = useOscilloscopeStack();
  let canvasRef: HTMLCanvasElement | undefined;

  onMount(() => {
    if (!canvasRef) return;
    const disposeMount = osc.mountFrictionCanvas(canvasRef);
    const resizable = osc as unknown as ResizableOscilloscopeStackBridge;
    const disposeResize = observeCanvasResize(canvasRef, ({ width, height, dpr }) => {
      resizable.resizeFrictionCanvas?.(width, height, dpr);
    });
    onCleanup(() => {
      disposeResize();
      disposeMount();
    });
  });

  return <canvas ref={canvasRef} id="oscFrictionCanvas" class="ss-canvas" />;
}

function GgCanvasHost() {
  const osc = useOscilloscopeStack();
  let canvasRef: HTMLCanvasElement | undefined;

  onMount(() => {
    if (!canvasRef) return;
    const disposeMount = osc.mountGgCanvas(canvasRef);
    const resizable = osc as unknown as ResizableOscilloscopeStackBridge;
    const disposeResize = observeCanvasResize(canvasRef, ({ width, height, dpr }) => {
      resizable.resizeGgCanvas?.(width, height, dpr);
    });
    onCleanup(() => {
      disposeResize();
      disposeMount();
    });
  });

  return <canvas ref={canvasRef} id="oscGgCanvas" class="ss-canvas" />;
}

export interface RightOscilloscopeColumnProps {
  readonly stateSpaceCollapsed?: boolean;
  readonly onStateSpaceCollapsedChange?: (collapsed: boolean) => void;
}

export function RightOscilloscopeColumn(props: RightOscilloscopeColumnProps = {}) {
  const store = useWorkstation();
  const physics = usePhysics();
  const playback = usePlayback();
  const setupTabs = useSetupTabs();
  const osc = useOscilloscopeStack();

  const stateSpaceCollapsed = () => props.stateSpaceCollapsed === true;
  const toggleStateSpace = () => props.onStateSpaceCollapsedChange?.(!stateSpaceCollapsed());

  const permissions = () => resolveStorePermissions(store);
  const isImportedReadonly = () => !permissions().canEditSetup;
  const isSuspended = () => resolveStoreSourceMode(store) === 'live-suspended';
  const canManageCompare = () => permissions().canManageCompare;
  const compareChoices = createMemo(() => setupTabs.presets());
  const isCompareActive = () =>
    !isImportedReadonly()
    && (osc.comparePresetIds().length >= 2
      || (physics.compareTrackCount
        ? physics.compareTrackCount() >= 2
        : physics.tracks().length >= 2));
  const isComparePending = () =>
    !isImportedReadonly() && !isCompareActive() && osc.comparePresetIds().length === 1;
  const canUseDeltaMode = () =>
    physics.tracks().length >= 2 || osc.compareResults().length >= 2 || osc.baselineA() !== null;
  const isDeltaDisabled = () => isSuspended() || !canUseDeltaMode();

  const focusedTrack = createMemo(() => {
    const tracks = physics.tracks();
    if (tracks.length === 0) return null;
    const focusId = playback.focusTrackId();
    return tracks.find((t) => t.id === focusId) ?? tracks[0] ?? null;
  });

  const terminationSummaryText = createMemo(() => {
    if (isSuspended()) return '物理未闭合 · 已挂起';
    const tr = focusedTrack();
    if (!tr) return '稳态配平';
    return formatTerminationLabel(tr.terminationKind, tr.settlingTimeS);
  });

  const terminationTone = createMemo<'nominal' | 'warn' | 'danger'>(() => {
    if (isSuspended()) return 'danger';
    const tk = focusedTrack()?.terminationKind;
    if (tk === 'departed_cutoff' || tk === 'diverged') return 'danger';
    if (tk === 'unsettled_tail_cap' || tk === 'global_time_cap') return 'warn';
    return 'nominal';
  });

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
    if (!canManageCompare()) return;
    osc.toggleComparePreset(presetId);
  };

  const handleToggleCaliper = () => {
    if (isSuspended()) return;
    if (osc.caliperRange()) {
      osc.clearCaliper();
    } else {
      const vp = osc.sharedViewport();
      const t1 = vp.viewStartSec + vp.viewWindowSec * 0.25;
      const t2 = vp.viewStartSec + vp.viewWindowSec * 0.65;
      osc.setCaliperRange(t1, t2);
    }
  };

  const jumpToViolationTarget = (target: ViolationJumpTarget) => {
    if (!jumpToParameterPath(store, target.path)) {
      if (target.kind === 'setup' && target.subsystemId) {
        setupTabs.openTab(target.subsystemId);
        store.setLeftBenchMode('setup');
      } else {
        store.setLeftBenchMode('excitation');
      }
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
  const violations = () => physics.feasibilityReport().violations;
  const isBootLoading = () => {
    const appReady = typeof store.appReady === 'function' ? store.appReady() : true;
    const bundle = typeof physics.bundle === 'function' ? physics.bundle() : null;
    const bootError = typeof store.bootError === 'function' ? store.bootError() : null;
    return !appReady && bundle === null && !bootError;
  };
  const delayedSolving = createDelayedBusy(
    () =>
      !isSuspended()
      && !isBootLoading()
      && (physics.status?.() === 'solving' || Boolean(osc.compareBusy?.())),
    { showDelayMs: 150, minVisibleMs: 220 },
  );
  const showSolvingPill = createMemo(() => !isSuspended() && !isBootLoading() && delayedSolving());
  const solvingPillNode = createMemo(() =>
    showSolvingPill() ? (
      <div
        class="fs01-busy-pill fs01-osc-solving-pill"
        data-osc-solving-pill="true"
        role="status"
      >
        <LoadingSpinner size="xs" tone="amber" />
        <span>轨迹求解中…</span>
      </div>
    ) : null,
  );

  return (
    <aside
      id="rightOscilloscopeColumn"
      class="osc-column"
      aria-label="右侧全高多通道示波器"
      data-suspended={isSuspended() ? 'true' : 'false'}
    >
      <div id="oscCompBar" class="osc-comp-bar">
        <span class="grp-cap">预设对比</span>
        <div
          id="presetCheckGroup"
          class="preset-checks"
          role="group"
          aria-label="跨调校预设同屏对比"
          data-compare-active={isCompareActive() ? 'true' : 'false'}
          data-compare-state={isCompareActive() ? 'active' : isComparePending() ? 'pending' : 'idle'}
        >
          <For each={compareChoices()}>
            {(preset) => {
              const selIdx = () => osc.comparePresetIds().indexOf(preset.id);
              const checked = () => selIdx() >= 0;
              const styleDef = () =>
                selIdx() >= 0
                  ? TRACK_OVERLAY_PALETTE[selIdx() % TRACK_OVERLAY_PALETTE.length]!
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
              const isFocused3d = () =>
                isCompareActive() && checked() && playback.focusTrackId() === preset.id;
              const canFocusTrack = () =>
                isCompareActive()
                && checked()
                && (physics.tracks().length === 0 || physics.tracks().some((t) => t.id === preset.id));
              const isPresetDisabled = () => !canManageCompare();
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
                    data-compare-pending={checked() && isComparePending() ? 'true' : 'false'}
                    aria-pressed={checked()}
                    aria-disabled={isPresetDisabled() ? 'true' : undefined}
                    class={itemClass()}
                    disabled={isPresetDisabled()}
                    title={
                      isImportedReadonly()
                        ? '文件回放只读模式已锁定，请先克隆或退出回放后再切换预设对比'
                        : isCompareActive()
                          ? `勾选对比：${preset.name}${isFocused3d() ? '（当前 3D 聚焦方案）' : ''}`
                          : checked()
                            ? `已待命勾选：${preset.name}（再勾选 1 套预设以启动同屏对比，当前主轨仍为实时调校）`
                            : `点击切换同工况预设对比：${preset.name}（勾选 2 套及以上立即同屏对比）`
                    }
                    onClick={() => handleTogglePreset(preset.id)}
                  >
                    <span class="p-check-box">✓</span>
                    <svg width="12" height="6" aria-hidden="true">
                      <line
                        x1="0"
                        y1="3"
                        x2="12"
                        y2="3"
                        stroke={strokeColor()}
                        stroke-opacity={checked() ? (isCompareActive() ? 1 : 0.65) : 0.45}
                        stroke-width="1.8"
                        stroke-dasharray={strokeDash()}
                      />
                    </svg>
                    <span>{preset.name}</span>
                  </button>
                  <Show when={canFocusTrack()}>
                    <button
                      type="button"
                      data-osc-focus-track={preset.id}
                      aria-pressed={isFocused3d()}
                      disabled={!canManageCompare()}
                      aria-disabled={!canManageCompare() ? 'true' : undefined}
                      class={isFocused3d() ? 'p-focus-btn active' : 'p-focus-btn'}
                      title={
                        !canManageCompare()
                          ? '当前状态不可切换 3D 聚焦方案'
                          : `将左上 3D 台架聚焦至 ${preset.name}`
                      }
                      onClick={() => {
                        if (canManageCompare()) playback.setFocusTrack(preset.id);
                      }}
                    >
                      3D
                    </button>
                  </Show>
                </div>
              );
            }}
          </For>
          <Show when={isComparePending()}>
            <span id="comparePendingHint" class="compare-pending-hint mono">
              再选 1 套启动对比
            </span>
          </Show>
        </div>

        <div class="osc-tools">
          <button
            id="btnDeltaMode"
            type="button"
            class={osc.deltaMode().enabled ? 'osc-mini-btn active' : 'osc-mini-btn'}
            aria-pressed={osc.deltaMode().enabled}
            aria-disabled={isDeltaDisabled() ? 'true' : undefined}
            disabled={isDeltaDisabled()}
            title={
              isDeltaDisabled() && !isSuspended()
                ? '需勾选 2 套及以上对比预设或先固定基线 A 后方可启用差值曲线'
                : '切换显示 方案B - 方案A 净差值曲线'
            }
            onClick={() => {
              if (!isDeltaDisabled()) osc.setDeltaMode(!osc.deltaMode().enabled);
            }}
          >
            Δ B-A
          </button>

          <button
            id="btnCaliper"
            type="button"
            class={osc.caliperRange() ? 'osc-mini-btn active' : 'osc-mini-btn'}
            aria-pressed={Boolean(osc.caliperRange())}
            disabled={isSuspended()}
            title="开启/关闭双游标区间统计卡尺"
            onClick={handleToggleCaliper}
          >
            卡尺
          </button>

          <Show when={osc.caliperRange()}>
            {(range) => (
              <span id="caliperReadout" class="caliper-readout">
                Δt <b>{Math.abs(range().t2Sec - range().t1Sec).toFixed(2)}s</b>
                <Show when={firstCaliperStats()?.traces[0]}>
                  {(tr) => (
                    <>
                      {' · '}
                      {tr().label}{' '}
                      <b>{tr().max.toFixed(0)}{tr().unit}</b>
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
            disabled={isSuspended() || osc.lanes().length >= MULTI_LANE_MAX_LANES}
            aria-disabled={isSuspended() || osc.lanes().length >= MULTI_LANE_MAX_LANES ? 'true' : undefined}
            title={
              isSuspended()
                ? '物理未闭合挂起态已锁定示波栏位操作'
                : '添加示波栏位（最多 6 栏）'
            }
            onClick={() => {
              if (!isSuspended()) osc.addLane();
            }}
          >
            ＋栏
          </button>
        </div>
      </div>

      <div id="oscEventFlagsBar" class="osc-flags-bar" role="region" aria-label="事件时间锚点与内生收敛状态">
        <span
          id="oscTerminationStatus"
          class={`osc-term-pill is-${terminationTone()} mono`}
          data-termination-kind={isSuspended() ? undefined : (focusedTrack()?.terminationKind ?? 'steady_point')}
          title={
            isSuspended()
              ? '当前参数落入物理不可行域，轨迹与终止状态已挂起'
              : focusedTrack()
                ? focusedTrack()!.totalDurationS + 1e-3 < playback.durationS()
                  ? `聚焦轨激励段 T_exc=${focusedTrack()!.activeExcitationDurationS.toFixed(2)}s · 聚焦轨截断 T_focus=${focusedTrack()!.totalDurationS.toFixed(2)}s / 全局 T_max=${playback.durationS().toFixed(2)}s`
                  : `激励段 T_exc=${focusedTrack()!.activeExcitationDurationS.toFixed(2)}s · 总时长 T=${focusedTrack()!.totalDurationS.toFixed(2)}s`
                : '单点稳态平衡解'
          }
        >
          {terminationSummaryText()}
        </span>
        <div class="osc-flags-list" role="group" aria-label="事件时间锚点旗标">
          <Show
            when={osc.keypoints().length > 0}
            fallback={<span class="osc-flags-empty mono">无关键事件旗标</span>}
          >
            <Index each={osc.keypoints()}>
              {(flagItem) => {
                const aligned = () => {
                  const flag = flagItem();
                  return !isSuspended() && playback.isFlagAligned(flag.simTimeSec);
                };
                return (
                  <button
                    type="button"
                    class={aligned() ? 'osc-flag-pill active mono' : 'osc-flag-pill mono'}
                    data-flag-id={flagItem().id}
                    data-flag-kind={flagItem().kind}
                    data-aligned={aligned() ? 'true' : 'false'}
                    aria-pressed={aligned()}
                    disabled={isSuspended()}
                    style={{ '--flag-accent': flagItem().color }}
                    title={`${flagItem().detail}（点击纯时间定位并暂停于 t = ${flagItem().simTimeSec.toFixed(3)}s，不修改任何 3D 图层）`}
                    onClick={() => {
                      const flag = flagItem();
                      if (!isSuspended()) playback.seekAndPause(flag.simTimeSec);
                    }}
                  >
                    <span class="osc-flag-dot" style={{ background: flagItem().color }} aria-hidden="true" />
                    <span>{formatFlagPillText(flagItem())}</span>
                  </button>
                );
              }}
            </Index>
          </Show>
        </div>
      </div>

      <div class="osc-body-region">
        <div
          id="oscBodyUnderlay"
          class="osc-body-underlay"
          inert={isSuspended()}
          aria-hidden={isSuspended() ? 'true' : undefined}
        >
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
          <Show when={isBootLoading()}>
            <div class="osc-boot-loading" data-osc-boot-loading="true" role="status">
              <LoadingSpinner size="md" tone="neutral" />
              <span class="osc-boot-loading-text">正在求解初态周期轨迹…</span>
            </div>
          </Show>
          {solvingPillNode as unknown as JSX.Element}
        </div>

        <div class="osc-time-axis">
          <div
            class="osc-time-ticks"
            style={{
              'padding-left': `${LANE_DEFAULT_PAD_LEFT}px`,
              'padding-right': `${LANE_DEFAULT_PAD_RIGHT}px`,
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
              'padding-left': `${LANE_DEFAULT_PAD_LEFT}px`,
              'padding-right': `${LANE_DEFAULT_PAD_RIGHT}px`,
            }}
          >
            <span class="osc-time-window-label">
              Δt {osc.sharedViewport().viewWindowSec.toFixed(2)} s
              <Show when={playback.durationS() > 0}>
                <Show
                  when={focusedTrack() && focusedTrack()!.totalDurationS + 1e-3 < playback.durationS()}
                  fallback={<>{' · '}T={playback.durationS().toFixed(2)}s</>}
                >
                  {' · '}T_focus={(focusedTrack()?.totalDurationS ?? playback.durationS()).toFixed(2)}s / T_max={playback.durationS().toFixed(2)}s
                </Show>
              </Show>
            </span>
            <div class="osc-time-btns">
              <button
                type="button"
                class={osc.alignToTrigger() ? 'osc-mini-btn active' : 'osc-mini-btn'}
                aria-pressed={osc.alignToTrigger()}
                disabled={isSuspended()}
                style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
                onClick={() => osc.setAlignToTrigger(!osc.alignToTrigger())}
              >
                t=0对齐
              </button>
              <button
                type="button"
                class="osc-mini-btn"
                disabled={isSuspended()}
                style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
                title="放大时间轴"
                onClick={() => osc.zoomIn()}
              >
                +
              </button>
              <button
                type="button"
                class="osc-mini-btn"
                disabled={isSuspended()}
                style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
                title="缩小时间轴"
                onClick={() => osc.zoomOut()}
              >
                −
              </button>
              <button
                type="button"
                class="osc-mini-btn"
                disabled={isSuspended()}
                style={{ height: '16px', padding: '0 4px', 'font-size': '9px' }}
                title="复位时间窗"
                onClick={() => osc.resetView()}
              >
                复位
              </button>
            </div>
          </div>
        </div>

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
                    <Show when={osc.ggSnapshot()} fallback={<span>等待 G-G 采样</span>}>
                      {(gg) => (
                        <>
                          <span>
                            max|ay| <b>{gg().peakLatG.toFixed(2)}g</b>
                          </span>
                          <span>
                            max|ax| <b>{Math.max(gg().peakAccelG, gg().peakBrakeG).toFixed(2)}g</b>
                          </span>
                        </>
                      )}
                    </Show>
                  }
                >
                  <Show when={osc.frictionState()} fallback={<span>四轮抓地监控就绪</span>}>
                    {(fs) => (
                      <Index each={fs().corners}>
                        {(c) => (
                          <span>
                            {c().key}{' '}
                            <b
                              style={{
                                color:
                                  c().state === 'LOCK' || c().state === 'SLIDE'
                                    ? 'var(--crimson)'
                                    : c().usage >= 0.85
                                      ? 'var(--amber)'
                                      : 'var(--text-primary)',
                              }}
                            >
                              {Math.round(c().usage * 100)}%
                            </b>
                          </span>
                        )}
                      </Index>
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
        </div>

        <Show when={isSuspended()}>
          <div
            id="oscSuspendedOverlay"
            class="suspended-overlay osc-suspended-overlay"
            role="alert"
            aria-label="示波器物理不可行暂态挂起遮罩"
          >
            <div class="suspended-overlay-card">
              <div class="suspended-overlay-head">
                <span class="suspended-badge mono">示波器已挂起</span>
                <span class="suspended-title">当前调校未通过物理约束预检</span>
              </div>
              <p class="suspended-desc">
                波形游标与状态空间图已置灰锁定。修复下列冲突约束后自动重新求解并解除挂起。
              </p>
              <Show when={isCompareActive()}>
                <div class="suspended-compare-actions">
                  <button
                    id="btnDropSuspendedCompare"
                    type="button"
                    class="suspended-escape-btn"
                    title="退出当前多预设对比，重新检查当前单车调校可行域"
                    onClick={() => osc.clearPresetCompare()}
                  >
                    退出对比，重新检查当前调校
                  </button>
                </div>
              </Show>
              <div class="suspended-violation-list">
                <For each={violations()}>
                  {(violation) => {
                    const targets = resolveViolationJumpTargets(violation);
                    return (
                      <div class="suspended-violation-item" data-violation-id={violation.id}>
                        <div class="suspended-violation-main">
                          <span class="suspended-violation-msg">{violation.message}</span>
                          <span class="suspended-violation-margin mono">
                            {violation.margin.toFixed(2)} {formatViolationUnit(violation.unit, violation.id)}
                          </span>
                        </div>
                        <Show when={targets.length > 0}>
                          <div class="suspended-jump-group">
                            <For each={targets}>
                              {(target) => (
                                <button
                                  type="button"
                                  class="suspended-jump-btn"
                                  data-violation-jump={target.key}
                                  title={`跳转至 ${target.label}（${target.path}）`}
                                  onClick={() => jumpToViolationTarget(target)}
                                >
                                  定位 · {target.label}
                                </button>
                              )}
                            </For>
                          </div>
                        </Show>
                      </div>
                    );
                  }}
                </For>
              </div>
            </div>
          </div>
        </Show>
      </div>
    </aside>
  );
}
