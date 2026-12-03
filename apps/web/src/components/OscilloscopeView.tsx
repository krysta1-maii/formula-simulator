import { For, Show, onCleanup, onMount, type JSX } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import {
  FRICTION_CORNER_KEYS,
  FRICTION_STATE_LABELS,
  GRAVITY_MPS2,
  OSCILLOSCOPE_CHANNEL_GROUPS,
  OSCILLOSCOPE_CHANNEL_GROUP_IDS,
  getChannelGroupDef,
  isSummaryDeltaBetter,
  type OscilloscopeChannelGroupId,
  type SeriesSummaryDelta,
} from '@fs01/oscilloscope';
import type { OscilloscopeViewModel } from '../replay/oscilloscope-view-model';

export interface OscilloscopeViewIds {
  readonly root: string;
  readonly modeBadge: string;
  readonly zoomInBtn: string;
  readonly zoomOutBtn: string;
  readonly resetViewBtn: string;
  readonly stats: string;
  readonly returnLiveBtn: string;
  readonly popoutBtn?: string | undefined;
  readonly closeBtn?: string | undefined;
  readonly redockBtn?: string | undefined;
  readonly pinABtn: string;
  readonly clearABtn: string;
  readonly compareToggleBtn: string;
  readonly waveformCanvas: string;
  readonly cursorReadout: string;
  readonly frictionCanvas: string;
  readonly scorecard: string;
}

export interface OscilloscopeViewProps {
  readonly variant: 'dock' | 'detached';
  readonly model: OscilloscopeViewModel;
  readonly ids: OscilloscopeViewIds;
  readonly toolbarRight?: JSX.Element | undefined;
  readonly onPopout?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
  readonly onRedock?: (() => void) | undefined;
}

// W1-1 integration: import from ./format
function fmtCompact(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1000) return String(Math.round(v));
  if (abs >= 100) return v.toFixed(0);
  return (abs < Math.pow(10, -digits) * 0.5 ? 0 : v).toFixed(digits);
}

// W1-1 integration: import from ./format
function fmtSigned(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  const clean = Math.abs(v) < Math.pow(10, -digits) * 0.5 ? 0 : v;
  const sign = clean > 0 ? '+' : clean < 0 ? '−' : '';
  return `${sign}${fmtCompact(Math.abs(clean), digits)}`;
}

// W1-1 integration: import from ./format
function deltaClass(metric: keyof SeriesSummaryDelta, deltaVal: number | undefined | null): string {
  if (deltaVal === undefined || deltaVal === null || !Number.isFinite(deltaVal)) return 'osc-kpi-delta';
  const better = isSummaryDeltaBetter(metric, deltaVal);
  if (better === true) return 'osc-kpi-delta is-better';
  if (better === false) return 'osc-kpi-delta is-worse';
  return 'osc-kpi-delta';
}

/**
 * Unified oscilloscope presentation layer shared by the main workbench dock
 * (`variant="dock"`) and the secondary Tauri detached window (`variant="detached"`).
 * Implements full D-4 Option A feature parity (6-item KPI scorecard, zoom controls,
 * friction-circle utilization% badges, cursor event pills, and keyboard/ARIA accessibility).
 */
export function OscilloscopeView(props: OscilloscopeViewProps) {
  let tablistRef: HTMLDivElement | undefined;
  let waveformCanvasRef: HTMLCanvasElement | undefined;
  let frictionCanvasRef: HTMLCanvasElement | undefined;

  onMount(() => {
    const cleanups: Array<() => void> = [];
    if (waveformCanvasRef) {
      cleanups.push(props.model.mountWaveformCanvas(waveformCanvasRef));
    }
    if (frictionCanvasRef) {
      cleanups.push(props.model.mountFrictionCanvas(frictionCanvasRef));
    }
    onCleanup(() => {
      for (const fn of cleanups) fn();
    });
  });

  const units = () => props.model.units();
  const forceScale = () => (units() === 'kg' ? 1 / GRAVITY_MPS2 : 1);
  const forceUnitLabel = () => (units() === 'kg' ? 'kg' : 'N');
  const activeGroupDef = () => getChannelGroupDef(props.model.channelGroup());

  const isReplayMode = () => props.model.isReplay() || props.model.sourceMode() === 'file';
  const modeBadgeText = () => {
    if (props.model.sourceMode() === 'file') return 'FILE REPLAY';
    if (props.model.isReplay()) return 'REPLAY';
    if (props.model.running()) {
      return props.variant === 'detached' ? 'LIVE · BINARY' : 'LIVE';
    }
    return 'PAUSED';
  };
  const modeBadgeClass = () => {
    if (isReplayMode()) return 'osc-mode-badge is-replay';
    return props.model.running() ? 'osc-mode-badge is-live' : 'osc-mode-badge is-paused';
  };

  const rootClass = () => {
    if (props.variant === 'detached') {
      return isReplayMode() ? 'osc-dock is-detached-window is-replay' : 'osc-dock is-detached-window';
    }
    return isReplayMode() ? 'osc-dock is-replay' : 'osc-dock';
  };

  const rootAriaLabel = () =>
    props.variant === 'detached'
      ? 'FS-01 独立副屏示波坞'
      : '100 Hz 硬件加速时域示波坞与 2×2 呼吸摩擦圆';

  const handleTabKeyDown = (idx: number, e: KeyboardEvent) => {
    const ids = OSCILLOSCOPE_CHANNEL_GROUP_IDS;
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % ids.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + ids.length) % ids.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = ids.length - 1;
    if (next >= 0) {
      e.preventDefault();
      e.stopPropagation();
      const targetId = ids[next]!;
      props.model.setChannelGroup(targetId);
      const scope: ParentNode = tablistRef ?? document;
      const btn = scope.querySelector(`[data-osc-channel="${targetId}"]`) as HTMLButtonElement | null;
      btn?.focus();
    }
  };

  const windowSummaryText = () => {
    const vp = props.model.viewport();
    const win = vp ? vp.viewWindowSec : Math.min(60, Math.max(0.5, props.model.durationSec() || 60));
    const rx = props.model.framesReceived();
    if (rx !== null) {
      return `${win.toFixed(1)}s · ${props.model.sampleCount()} 帧 · ${props.model.durationSec().toFixed(1)}s · rx ${rx}`;
    }
    return `${win.toFixed(1)}s · ${props.model.sampleCount()} 帧`;
  };

  const cursorFallbackText = () => {
    const err = props.model.bridgeError();
    if (err) return `示波桥连接异常：${err}`;
    if (props.variant === 'detached') {
      return `独立副屏二进制示波桥已连接 · ${activeGroupDef().label} · 滚轮缩放 · 点击定格游标`;
    }
    return '滚轮缩放 · 中键/Shift+左键拖动平移 · 点击或拖动波形定格 3D 姿态（方向键逐帧）';
  };

  const summary = () => props.model.activeSummary();
  const delta = () => (props.model.compareEnabled() ? props.model.summaryDelta() : null);

  return (
    <Dynamic
      component={props.variant === 'detached' ? 'main' : 'section'}
      id={props.ids.root}
      class={rootClass()}
      aria-label={rootAriaLabel()}
    >
      {/* ==================== ROW 1: CHANNEL TABS, ZOOM & MODE ==================== */}
      <div class="osc-dock-bar">
        <div ref={tablistRef} class="osc-tabs" role="tablist" aria-label="示波器通道组">
          <For each={OSCILLOSCOPE_CHANNEL_GROUP_IDS}>
            {(groupId: OscilloscopeChannelGroupId, idx) => {
              const def = OSCILLOSCOPE_CHANNEL_GROUPS[groupId];
              const active = () => props.model.channelGroup() === groupId;
              return (
                <button
                  type="button"
                  role="tab"
                  class={active() ? 'osc-tab is-active' : 'osc-tab'}
                  data-osc-channel={groupId}
                  aria-selected={active()}
                  aria-controls={props.ids.waveformCanvas}
                  tabIndex={active() ? 0 : -1}
                  onClick={() => props.model.setChannelGroup(groupId)}
                  onKeyDown={(e) => handleTabKeyDown(idx(), e)}
                >
                  {def.label}
                </button>
              );
            }}
          </For>
        </div>

        <span class={modeBadgeClass()} id={props.ids.modeBadge}>
          {modeBadgeText()}
        </span>

        <div class="osc-zoom-group" role="group" aria-label="时间轴缩放控制">
          <button
            type="button"
            id={props.ids.zoomInBtn}
            class="osc-btn"
            title="放大时间窗 (+)"
            aria-label="放大时间窗"
            onClick={() => props.model.zoomIn()}
          >
            Zoom +
          </button>
          <button
            type="button"
            id={props.ids.zoomOutBtn}
            class="osc-btn"
            title="缩小时间窗 (-)"
            aria-label="缩小时间窗"
            onClick={() => props.model.zoomOut()}
          >
            Zoom −
          </button>
          <button
            type="button"
            id={props.ids.resetViewBtn}
            class="osc-btn"
            title="重置为 60 s 全窗 (0)"
            onClick={() => props.model.resetView()}
          >
            Reset 60s
          </button>
          <span class="osc-window-badge" id={props.ids.stats}>
            {windowSummaryText()}
          </span>
        </div>

        <span class="osc-bar-spacer" />

        <Show when={isReplayMode()}>
          <button
            type="button"
            id={props.ids.returnLiveBtn}
            class="osc-btn is-replay-live"
            title="退出回放并恢复实时采集"
            onClick={() => void props.model.returnToLive()}
          >
            回到实时
          </button>
        </Show>

        <Show when={props.onPopout}>
          <button
            type="button"
            id={props.ids.popoutBtn}
            class="osc-btn is-accent"
            title="弹出为独立副屏示波窗口（纯二进制跨窗同步）"
            onClick={() => props.onPopout?.()}
          >
            独立副屏
          </button>
        </Show>

        <Show when={props.onClose}>
          <button
            type="button"
            id={props.ids.closeBtn}
            class="osc-btn"
            title="收起示波坞 (O)"
            aria-label="收起示波坞"
            onClick={() => props.onClose?.()}
          >
            收起
          </button>
        </Show>

        <Show when={props.onRedock}>
          <button
            type="button"
            id={props.ids.redockBtn}
            class="osc-btn is-accent"
            onClick={() => props.onRedock?.()}
          >
            回归主窗
          </button>
        </Show>
      </div>

      {/* ==================== ROW 2: A/B BASELINE, LEGEND & OPTIONAL FILE I/O ==================== */}
      <div class="osc-dock-toolbar">
        <div class="osc-io-group" role="group" aria-label="A/B 基准对比控制">
          <button
            type="button"
            id={props.ids.pinABtn}
            class="osc-btn is-primary"
            disabled={props.model.sampleCount() === 0}
            title="锁定当前波形与成绩单为基准 A"
            onClick={() => props.model.pinBaselineA()}
          >
            Pin A
          </button>
          <button
            type="button"
            id={props.ids.clearABtn}
            class="osc-btn"
            disabled={props.model.baseline() === null}
            title="清除基准 A"
            onClick={() => props.model.clearBaselineA()}
          >
            Clear A
          </button>
          <Show when={props.model.baseline()}>
            {(pin) => (
              <button
                type="button"
                id={props.ids.compareToggleBtn}
                class={props.model.compareEnabled() ? 'osc-baseline-pill is-active' : 'osc-baseline-pill'}
                aria-pressed={props.model.compareEnabled()}
                title="点击开关 A/B 虚实叠图与差值显示"
                onClick={() => props.model.setCompareEnabled(!props.model.compareEnabled())}
              >
                A: {pin().label} ({pin().sampleCount})
              </button>
            )}
          </Show>
        </div>

        <div class="osc-legend-inline" aria-label="当前通道图例">
          <For each={activeGroupDef().traces}>
            {(trace) => (
              <span class="osc-legend-item">
                <i class="osc-legend-swatch" style={{ background: trace.color }} aria-hidden="true" />
                {trace.label}
              </span>
            )}
          </For>
          <Show when={props.model.baseline() && props.model.compareEnabled()}>
            <span class="osc-legend-ab">虚线 A / 实线 B</span>
          </Show>
        </div>

        <Show when={props.toolbarRight}>{props.toolbarRight}</Show>
      </div>

      {/* ==================== ROW 3: SIDE-BY-SIDE GPU CANVASES ==================== */}
      <div class="osc-dock-main">
        {/* Left: WebGL2 Time-Domain Waveform + Lightweight Axis Overlay */}
        <div class="osc-waveform-col">
          <div class="osc-waveform-wrap">
            <canvas
              ref={waveformCanvasRef}
              id={props.ids.waveformCanvas}
              class="osc-waveform-canvas"
              tabIndex={0}
              role="slider"
              aria-label="100 Hz 时域示波波形，支持滚轮缩放、中键或 Shift+左键拖动平移与点击游标定格 3D 姿态"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, props.model.sampleCount() - 1)}
              aria-valuenow={props.model.cursorIndex() ?? Math.max(0, props.model.sampleCount() - 1)}
            />

            {/* Lightweight pointer-events-none axis ticks (updated only on viewport change) */}
            <Show when={props.model.viewport()}>
              {(vp) => (
                <div class="osc-axis-overlay" aria-hidden="true">
                  <For each={vp().yTicks}>
                    {(tick) => (
                      <span
                        class="osc-y-tick"
                        style={{
                          top: `${vp().plotRect.y + (1 - tick.normPos) * vp().plotRect.height}px`,
                          width: `${Math.max(24, vp().plotRect.x - 5)}px`,
                        }}
                      >
                        {fmtCompact(tick.value, 1)}
                      </span>
                    )}
                  </For>
                  <For each={vp().xTicks}>
                    {(tick) => (
                      <span
                        class="osc-x-tick"
                        style={{
                          left: `${vp().plotRect.x + tick.normPos * vp().plotRect.width}px`,
                          top: `${vp().plotRect.y + vp().plotRect.height + 3}px`,
                        }}
                      >
                        {tick.value.toFixed(1)}s
                      </span>
                    )}
                  </For>
                </div>
              )}
            </Show>
          </div>

          <div class="osc-cursor-readout" id={props.ids.cursorReadout} aria-label="当前游标采样读数">
            <Show
              when={props.model.cursorReadout()}
              fallback={<span class="osc-cursor-hint">{cursorFallbackText()}</span>}
            >
              {(ro) => (
                <>
                  <span class="osc-cursor-time">
                    t={ro().t.toFixed(3)}s · step {ro().stepCount}
                  </span>
                  <For each={ro().traces}>
                    {(tr) => (
                      <span class="osc-cursor-val">
                        <i style={{ background: tr.color }} aria-hidden="true" />
                        {tr.label} <b>{fmtCompact(tr.valueB, 1)}</b>
                        {tr.unit}
                        <Show when={tr.delta !== null && props.model.compareEnabled()}>
                          <em class="osc-cursor-delta">({fmtSigned(tr.delta!, 1)})</em>
                        </Show>
                      </span>
                    )}
                  </For>
                  <Show when={ro().bottomed}>
                    <span class="osc-event-pill is-alert">BOTTOM</span>
                  </Show>
                  <Show when={ro().lifted}>
                    <span class="osc-event-pill is-warn">LIFT</span>
                  </Show>
                  <Show when={ro().lockWheel !== null}>
                    <span class="osc-event-pill is-alert">LOCK {ro().lockWheel}</span>
                  </Show>
                </>
              )}
            </Show>
          </div>
        </div>

        {/* Right: WebGL2 2x2 Breathing Friction Circles */}
        <div class="osc-friction-col">
          <div class="osc-friction-head">
            <span>2×2 呼吸摩擦圆</span>
            <span class="osc-friction-ref">
              F<sub>ref</sub> {Math.round(props.model.frictionState()?.fRefN ?? 4500)} N
            </span>
          </div>
          <div class="osc-friction-wrap">
            <canvas
              ref={frictionCanvasRef}
              id={props.ids.frictionCanvas}
              class="osc-friction-canvas"
              aria-label="四轮动态载荷敏感呼吸摩擦圆"
            />
            <div class="osc-friction-badges" aria-hidden="true">
              <For each={FRICTION_CORNER_KEYS}>
                {(cornerKey, idx) => {
                  const corner = () => props.model.frictionState()?.corners[idx()];
                  const stateCode = () => corner()?.state ?? 'NORMAL';
                  const usagePct = () => {
                    const u = corner()?.usage ?? 0;
                    return Number.isFinite(u) ? Math.round(Math.min(1, Math.max(0, u)) * 100) : 0;
                  };
                  return (
                    <div class="osc-fric-cell-label" data-friction-corner={cornerKey}>
                      <span class="osc-fric-corner">{cornerKey}</span>
                      <span
                        class="osc-fric-state"
                        style={{ color: corner()?.color ?? '#45d9c8' }}
                      >
                        {FRICTION_STATE_LABELS[stateCode()]} {usagePct()}%
                      </span>
                    </div>
                  );
                }}
              </For>
            </div>
          </div>
        </div>
      </div>

      {/* ==================== ROW 4: LIVE A vs B 6-ITEM KPI SCORECARD STRIP ==================== */}
      <div class="osc-scorecard-strip" id={props.ids.scorecard} aria-label="工况自动成绩单与 A/B 对比">
        <div class="osc-kpi-cell">
          <span>CPLV 波动</span>
          <b>
            {summary() ? `${fmtCompact(summary()!.cplvN * forceScale(), units() === 'kg' ? 1 : 0)} ${forceUnitLabel()}` : '—'}
          </b>
          <Show when={delta()}>
            {(d) => (
              <small class={deltaClass('cplvN', d().cplvN)}>
                Δ {fmtSigned(d().cplvN * forceScale(), units() === 'kg' ? 1 : 0)}
              </small>
            )}
          </Show>
        </div>

        <div class="osc-kpi-cell">
          <span>触底时长</span>
          <b>{summary() ? `${Math.round(summary()!.bottomMs)} ms` : '—'}</b>
          <Show when={delta()}>
            {(d) => (
              <small class={deltaClass('bottomMs', d().bottomMs)}>
                Δ {fmtSigned(d().bottomMs, 0)} ms
              </small>
            )}
          </Show>
        </div>

        <div class="osc-kpi-cell">
          <span>峰值俯仰 / 侧倾</span>
          <b>
            {summary()
              ? `${summary()!.peakPitchDeg.toFixed(2)}° / ${summary()!.peakRollDeg.toFixed(2)}°`
              : '—'}
          </b>
          <Show when={delta()}>
            {(d) => (
              <small class={deltaClass('peakRollDeg', d().peakRollDeg)}>
                Δ {fmtSigned(d().peakPitchDeg, 2)}° / {fmtSigned(d().peakRollDeg, 2)}°
              </small>
            )}
          </Show>
        </div>

        <div class="osc-kpi-cell">
          <span>最小车高 F / R</span>
          <b>
            {summary()
              ? `${summary()!.minRhFrontMm.toFixed(1)} / ${summary()!.minRhRearMm.toFixed(1)} mm`
              : '—'}
          </b>
          <Show when={delta()}>
            {(d) => (
              <small class={deltaClass('minRhFrontMm', d().minRhFrontMm)}>
                Δ {fmtSigned(d().minRhFrontMm, 1)} / {fmtSigned(d().minRhRearMm, 1)}
              </small>
            )}
          </Show>
        </div>

        <div class="osc-kpi-cell">
          <span>峰值轮载</span>
          <b>
            {summary() ? `${fmtCompact(summary()!.peakLoadN * forceScale(), units() === 'kg' ? 1 : 0)} ${forceUnitLabel()}` : '—'}
          </b>
          <Show when={delta()}>
            {(d) => (
              <small class={deltaClass('peakLoadN', d().peakLoadN)}>
                Δ {fmtSigned(d().peakLoadN * forceScale(), units() === 'kg' ? 1 : 0)}
              </small>
            )}
          </Show>
        </div>

        <div class="osc-kpi-cell">
          <span>制动距离</span>
          <b>
            {summary() && summary()!.brakingDistM > 0.05
              ? `${summary()!.brakingDistM.toFixed(1)} m`
              : '—'}
          </b>
          <Show when={summary() && summary()!.brakingDistM > 0.05 ? delta() : null}>
            {(d) => (
              <small class={deltaClass('brakingDistM', d().brakingDistM)}>
                Δ {fmtSigned(d().brakingDistM, 1)} m
              </small>
            )}
          </Show>
        </div>
      </div>
    </Dynamic>
  );
}
