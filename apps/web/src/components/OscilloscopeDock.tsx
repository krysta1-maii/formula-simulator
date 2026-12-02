import { For, Show, onCleanup, onMount } from 'solid-js';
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
import type { WorkbenchStore } from '../stores/workbench';
import { isTauriDesktop } from '../desktop';

export interface OscilloscopeDockProps {
  store: WorkbenchStore;
}

function fmtCompact(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  if (abs >= 1000) return String(Math.round(v));
  if (abs >= 100) return v.toFixed(0);
  return (abs < Math.pow(10, -digits) * 0.5 ? 0 : v).toFixed(digits);
}

function fmtSigned(v: number, digits = 1): string {
  if (!Number.isFinite(v)) return '—';
  const clean = Math.abs(v) < Math.pow(10, -digits) * 0.5 ? 0 : v;
  const sign = clean > 0 ? '+' : clean < 0 ? '−' : '';
  return `${sign}${fmtCompact(Math.abs(clean), digits)}`;
}

function deltaClass(metric: keyof SeriesSummaryDelta, deltaVal: number | undefined | null): string {
  if (deltaVal === undefined || deltaVal === null || !Number.isFinite(deltaVal)) return 'osc-kpi-delta';
  const better = isSummaryDeltaBetter(metric, deltaVal);
  if (better === true) return 'osc-kpi-delta is-better';
  if (better === false) return 'osc-kpi-delta is-worse';
  return 'osc-kpi-delta';
}

function OscilloscopeDockInner(props: OscilloscopeDockProps) {
  const s = props.store;
  const osc = s.oscilloscope;
  let waveformCanvasRef: HTMLCanvasElement | undefined;
  let frictionCanvasRef: HTMLCanvasElement | undefined;
  let replayFileInputRef: HTMLInputElement | undefined;

  onMount(() => {
    const cleanups: Array<() => void> = [];
    if (waveformCanvasRef) {
      cleanups.push(osc.mountWaveformCanvas(waveformCanvasRef));
    }
    if (frictionCanvasRef) {
      cleanups.push(osc.mountFrictionCanvas(frictionCanvasRef));
    }
    onCleanup(() => {
      for (const fn of cleanups) fn();
    });
  });

  const units = () => s.view().units;
  const forceScale = () => (units() === 'kg' ? 1 / GRAVITY_MPS2 : 1);
  const forceUnitLabel = () => (units() === 'kg' ? 'kg' : 'N');
  const activeGroupDef = () => getChannelGroupDef(osc.channelGroup());

  const isReplayMode = () => s.replaySession() !== null || osc.sourceMode() === 'file';
  const modeBadgeText = () => {
    if (osc.sourceMode() === 'file') return 'FILE REPLAY';
    if (s.replaySession() !== null) return 'REPLAY';
    return s.running() ? 'LIVE' : 'PAUSED';
  };
  const modeBadgeClass = () => {
    if (osc.sourceMode() === 'file' || s.replaySession() !== null) return 'osc-mode-badge is-replay';
    return s.running() ? 'osc-mode-badge is-live' : 'osc-mode-badge is-paused';
  };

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
      osc.setChannelGroup(targetId);
      const btn = document.querySelector(`[data-osc-channel="${targetId}"]`) as HTMLButtonElement | null;
      btn?.focus();
    }
  };

  const handleImportReplayFile = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    try {
      await osc.importReplayFile(file);
    } catch (err) {
      s.showToast(`导入回放失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleExport = async (format: 'fs01replay' | 'csv', compression: 'gzip' | 'none') => {
    try {
      await osc.exportReplayFile(format, compression, true);
    } catch (err) {
      s.showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const windowSummaryText = () => {
    const vp = osc.viewport();
    const win = vp ? vp.viewWindowSec : Math.min(60, Math.max(0.5, osc.durationSec() || 60));
    return `${win.toFixed(1)}s · ${osc.sampleCount()} 帧`;
  };

  const summary = () => osc.activeSummary();
  const delta = () => (osc.compareEnabled() ? osc.summaryDelta() : null);

  return (
    <section
      id="oscDock"
      class={isReplayMode() ? 'osc-dock is-replay' : 'osc-dock'}
      aria-label="100 Hz 硬件加速时域示波坞与 2×2 呼吸摩擦圆"
    >
      {/* ==================== ROW 1: CHANNEL TABS, ZOOM & MODE ==================== */}
      <div class="osc-dock-bar">
        <div class="osc-tabs" role="tablist" aria-label="示波器通道组">
          <For each={OSCILLOSCOPE_CHANNEL_GROUP_IDS}>
            {(groupId: OscilloscopeChannelGroupId, idx) => {
              const def = OSCILLOSCOPE_CHANNEL_GROUPS[groupId];
              const active = () => osc.channelGroup() === groupId;
              return (
                <button
                  type="button"
                  role="tab"
                  class={active() ? 'osc-tab is-active' : 'osc-tab'}
                  data-osc-channel={groupId}
                  aria-selected={active()}
                  tabIndex={active() ? 0 : -1}
                  onClick={() => osc.setChannelGroup(groupId)}
                  onKeyDown={(e) => handleTabKeyDown(idx(), e)}
                >
                  {def.label}
                </button>
              );
            }}
          </For>
        </div>

        <span class={modeBadgeClass()} id="oscModeBadge">
          {modeBadgeText()}
        </span>

        <div class="osc-zoom-group" role="group" aria-label="时间轴缩放控制">
          <button
            type="button"
            id="btnOscZoomIn"
            class="osc-btn"
            title="放大时间窗 (+)"
            aria-label="放大时间窗"
            onClick={() => osc.zoomIn()}
          >
            Zoom +
          </button>
          <button
            type="button"
            id="btnOscZoomOut"
            class="osc-btn"
            title="缩小时间窗 (-)"
            aria-label="缩小时间窗"
            onClick={() => osc.zoomOut()}
          >
            Zoom −
          </button>
          <button
            type="button"
            id="btnOscResetView"
            class="osc-btn"
            title="重置为 60 s 全窗 (0)"
            onClick={() => osc.resetView()}
          >
            Reset 60s
          </button>
          <span class="osc-window-badge" id="oscWindowBadge">
            {windowSummaryText()}
          </span>
        </div>

        <span class="osc-bar-spacer" />

        <Show when={isReplayMode()}>
          <button
            type="button"
            id="btnOscReturnLive"
            class="osc-btn is-replay-live"
            title="退出回放并恢复实时采集"
            onClick={() => void osc.returnToLive()}
          >
            回到实时
          </button>
        </Show>

        <Show when={isTauriDesktop()}>
          <button
            type="button"
            id="btnOscPopout"
            class="osc-btn is-accent"
            title="弹出为独立副屏示波窗口（纯二进制跨窗同步）"
            onClick={() => {
              void s.popoutOscilloscope().catch((err) => {
                s.showToast(`独立副屏弹出失败：${err instanceof Error ? err.message : String(err)}`);
              });
            }}
          >
            独立副屏
          </button>
        </Show>

        <button
          type="button"
          id="btnOscDockClose"
          class="osc-btn"
          title="收起示波坞 (O)"
          aria-label="收起示波坞"
          onClick={() => s.setOscilloscopeOpen(false)}
        >
          收起
        </button>
      </div>

      {/* ==================== ROW 2: A/B BASELINE & REPLAY FILE I/O ==================== */}
      <div class="osc-dock-toolbar">
        <div class="osc-io-group" role="group" aria-label="A/B 基准对比控制">
          <button
            type="button"
            id="btnOscPinA"
            class="osc-btn is-primary"
            disabled={osc.sampleCount() === 0}
            title="锁定当前波形与成绩单为基准 A"
            onClick={() => osc.pinBaselineA()}
          >
            Pin A
          </button>
          <button
            type="button"
            id="btnOscClearA"
            class="osc-btn"
            disabled={osc.baselineA() === null}
            title="清除基准 A"
            onClick={() => osc.clearBaselineA()}
          >
            Clear A
          </button>
          <Show when={osc.baselineA()}>
            {(pin) => (
              <button
                type="button"
                id="btnOscCompareToggle"
                class={osc.compareEnabled() ? 'osc-baseline-pill is-active' : 'osc-baseline-pill'}
                aria-pressed={osc.compareEnabled()}
                title="点击开关 A/B 虚实叠图与差值显示"
                onClick={() => osc.setCompareEnabled(!osc.compareEnabled())}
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
          <Show when={osc.baselineA() && osc.compareEnabled()}>
            <span class="osc-legend-ab">虚线 A / 实线 B</span>
          </Show>
        </div>

        <div class="osc-io-group" role="group" aria-label="回放文件导出与导入">
          <button
            type="button"
            id="btnExportReplayGzip"
            class="osc-btn"
            disabled={osc.busyIo() || osc.sampleCount() === 0}
            title="后台 Worker 异步导出 gzip 压缩 .fs01replay"
            onClick={() => void handleExport('fs01replay', 'gzip')}
          >
            .fs01replay (gz)
          </button>
          <button
            type="button"
            id="btnExportReplayRaw"
            class="osc-btn"
            disabled={osc.busyIo() || osc.sampleCount() === 0}
            title="后台 Worker 异步导出原始未压缩 .fs01replay"
            onClick={() => void handleExport('fs01replay', 'none')}
          >
            .fs01replay (raw)
          </button>
          <button
            type="button"
            id="btnExportCsv"
            class="osc-btn"
            disabled={osc.busyIo() || osc.sampleCount() === 0}
            title="后台 Worker 异步导出 100 Hz .csv 表格"
            onClick={() => void handleExport('csv', 'none')}
          >
            .csv
          </button>
          <button
            type="button"
            id="btnImportReplay"
            class="osc-btn is-accent"
            disabled={osc.busyIo()}
            title="导入 .fs01replay 文件（独立回放隔离，不污染实时仿真）"
            onClick={() => {
              if (isTauriDesktop()) {
                void osc.openReplayFromNativeDialog().catch((err) => {
                  s.showToast(`导入回放失败：${err instanceof Error ? err.message : String(err)}`);
                });
              } else {
                replayFileInputRef?.click();
              }
            }}
          >
            导入回放
          </button>
          <input
            ref={replayFileInputRef}
            id="replayFileInput"
            type="file"
            accept=".fs01replay,.bin,.gz,application/octet-stream"
            hidden
            onChange={(e) => void handleImportReplayFile(e)}
          />
        </div>
      </div>

      {/* ==================== ROW 3: SIDE-BY-SIDE GPU CANVASES ==================== */}
      <div class="osc-dock-main">
        {/* Left: WebGL2 Time-Domain Waveform + Lightweight Axis Overlay */}
        <div class="osc-waveform-col">
          <div class="osc-waveform-wrap">
            <canvas
              ref={waveformCanvasRef}
              id="oscWaveformCanvas"
              class="osc-waveform-canvas"
              tabIndex={0}
              role="slider"
              aria-label="100 Hz 时域示波波形，支持滚轮缩放、中键或 Shift+左键拖动平移与点击游标定格 3D 姿态"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, osc.sampleCount() - 1)}
              aria-valuenow={osc.cursorIndex() ?? Math.max(0, osc.sampleCount() - 1)}
            />

            {/* Lightweight pointer-events-none axis ticks (updated only on viewport change) */}
            <Show when={osc.viewport()}>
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

          <div class="osc-cursor-readout" id="oscCursorReadout" aria-label="当前游标采样读数">
            <Show
              when={osc.cursorReadout()}
              fallback={
                <span class="osc-cursor-hint">
                  滚轮缩放 · 中键/Shift+左键拖动平移 · 点击或拖动波形定格 3D 姿态（方向键逐帧）
                </span>
              }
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
                        <Show when={tr.delta !== null && osc.compareEnabled()}>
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
              F<sub>ref</sub> {Math.round(osc.frictionState()?.fRefN ?? 4500)} N
            </span>
          </div>
          <div class="osc-friction-wrap">
            <canvas
              ref={frictionCanvasRef}
              id="oscFrictionCanvas"
              class="osc-friction-canvas"
              aria-label="四轮动态载荷敏感呼吸摩擦圆"
            />
            <div class="osc-friction-badges" aria-hidden="true">
              <For each={FRICTION_CORNER_KEYS}>
                {(cornerKey, idx) => {
                  const corner = () => osc.frictionState()?.corners[idx()];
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

      {/* ==================== ROW 4: LIVE A vs B KPI SCORECARD STRIP ==================== */}
      <div class="osc-scorecard-strip" id="oscScorecard" aria-label="工况自动成绩单与 A/B 对比">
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
    </section>
  );
}

export function OscilloscopeDock(props: OscilloscopeDockProps) {
  return (
    <Show when={props.store.oscilloscopeOpen()}>
      <Show
        when={!props.store.oscilloscopeDetached()}
        fallback={
          <section id="oscDockDetachedBanner" class="osc-dock is-detached-placeholder" aria-label="独立副屏示波坞占位条">
            <div class="osc-dock-bar">
              <span class="osc-mode-badge is-live">副屏独立窗口运行中 · 二进制直传</span>
              <span class="osc-bar-spacer" />
              <button
                type="button"
                id="btnOscRedock"
                class="osc-btn is-accent"
                onClick={() => void props.store.redockOscilloscope()}
              >
                回归主窗
              </button>
            </div>
          </section>
        }
      >
        <OscilloscopeDockInner store={props.store} />
      </Show>
    </Show>
  );
}
