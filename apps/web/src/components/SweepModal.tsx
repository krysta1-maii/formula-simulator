import { For, Show, createEffect, onCleanup, onMount } from 'solid-js';
import type { NumericSetupPath } from '@fs01/protocol';
import {
  buildColormapCssGradient,
  type CarpetColormapId,
  type CarpetMetricId,
} from '@fs01/oscilloscope';
import {
  SWEEP_AXIS_BY_PATH,
  SWEEP_MANEUVER_BY_ID,
  type SweepGridPreset,
  type SweepManeuverPresetId,
} from '../sweep/catalog';
import type { WorkbenchStore } from '../stores/workbench';

export interface SweepModalProps {
  store: WorkbenchStore;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function fmtNum(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 1000) return String(Math.round(val));
  return val.toFixed(digits);
}

function SweepModalInner(props: SweepModalProps) {
  const s = props.store;
  const sw = s.sweep;
  let canvasRef: HTMLCanvasElement | undefined;
  let modalCardRef: HTMLDivElement | undefined;
  let closeBtnRef: HTMLButtonElement | undefined;

  onMount(() => {
    const previouslyFocused =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    const cleanups: Array<() => void> = [];
    if (canvasRef) {
      cleanups.push(sw.mountCanvas(canvasRef));
    }
    queueMicrotask(() => closeBtnRef?.focus());
    onCleanup(() => {
      for (const fn of cleanups) fn();
      if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
        queueMicrotask(() => previouslyFocused.focus());
      }
    });
  });

  createEffect(() => {
    if (s.carpetPlotOpen()) {
      queueMicrotask(() => closeBtnRef?.focus());
    }
  });

  const handleModalKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Tab' || !modalCardRef) return;
    const focusables = Array.from(modalCardRef.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (focusables.length === 0) return;
    const first = focusables[0]!;
    const last = focusables[focusables.length - 1]!;
    if (e.shiftKey) {
      if (document.activeElement === first || !modalCardRef.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !modalCardRef.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  };

  // Sidebar draft axis metadata (updates immediately when user picks a new axis in the sidebar).
  const draftXAxisMeta = () => sw.axes.find((a) => a.path === sw.xAxisPath()) ?? sw.axes[0]!;
  const draftYAxisMeta = () => sw.axes.find((a) => a.path === sw.yAxisPath()) ?? sw.axes[1]!;

  // Rendered chart axis metadata (bound to the actual plotted grid so sidebar edits
  // never mislabel already-rendered ticks or hover readouts before re-running, R4-F40).
  const plotXAxisMeta = () => {
    const path = sw.viewport()?.xAxis.path as NumericSetupPath | undefined;
    return (path && SWEEP_AXIS_BY_PATH[path]) || draftXAxisMeta();
  };
  const plotYAxisMeta = () => {
    const path = sw.viewport()?.yAxis.path as NumericSetupPath | undefined;
    return (path && SWEEP_AXIS_BY_PATH[path]) || draftYAxisMeta();
  };

  const activeMetricMeta = () => sw.metrics.find((m) => m.id === sw.metricId()) ?? sw.metrics[0]!;
  const activeManeuverMeta = () => SWEEP_MANEUVER_BY_ID[sw.maneuverId()];
  const needsForwardSpeedWarning = () => {
    if (!activeManeuverMeta()?.requiresForwardSpeed) return false;
    const cond = s.condition();
    return cond.venue === 'rig' || cond.speedKph < 10;
  };
  const isRunning = () => sw.status() === 'running';

  const progressPct = () => {
    const tot = sw.totalCells();
    if (tot <= 0) return 0;
    return Math.min(100, Math.max(0, (sw.completedCells() / tot) * 100));
  };

  const activeReadoutCell = () => sw.hoveredCell() ?? sw.selectedCell();

  const statusText = () => {
    switch (sw.status()) {
      case 'running':
        return `计算中 ${sw.completedCells()} / ${sw.totalCells()} (${progressPct().toFixed(0)}%)`;
      case 'completed':
        return `完成 ${sw.completedCells()} / ${sw.totalCells()} · ${sw.elapsedMs().toFixed(0)} ms`;
      case 'cancelled':
        return `已取消 (${sw.completedCells()} / ${sw.totalCells()})`;
      case 'error':
        return '执行异常';
      default:
        return '就绪 · 点击「开始扫掠」';
    }
  };

  return (
    <div
      id="sweepModal"
      class="modal sweep-modal"
      role="dialog"
      aria-modal="true"
      aria-labelledby="sweepModalTitle"
    >
      <div
        class="modal-backdrop"
        data-close-modal
        onClick={() => s.setCarpetPlotOpen(false)}
      />
      <div ref={modalCardRef} class="modal-card sweep-modal-card" onKeyDown={handleModalKeyDown}>
        <div class="modal-head sweep-modal-head">
          <div>
            <div class="modal-kicker">R4-3 · DUAL-PARAMETER SETUP CARPET PLOT · 17 AXES</div>
            <h2 id="sweepModalTitle">双参数调校响应曲面（Setup Carpet Plot）</h2>
          </div>
          <div class="sweep-head-actions">
            <Show when={sw.isNativeBackend()}>
              <span id="sweepBackendBadge" class="sweep-rev-pill">
                tauri-hybrid · rayon
              </span>
            </Show>
            <span class="sweep-rev-pill">
              rev {s.revisions().geometryRevision}/{s.revisions().setupRevision}
            </span>
            <button
              ref={closeBtnRef}
              type="button"
              id="btnSweepClose"
              class="icon-btn"
              aria-label="关闭调校热力图弹窗"
              onClick={() => s.setCarpetPlotOpen(false)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </button>
          </div>
        </div>

        <div class="sweep-layout">
          {/* ==================== LEFT CONFIG SIDEBAR ==================== */}
          <div class="sweep-sidebar">
            <div class="sweep-field">
              <label for="sweepAxisX">
                X 调校轴 <span class="label-note">({draftXAxisMeta().unit || '数值'})</span>
              </label>
              <select
                id="sweepAxisX"
                class="sweep-select"
                value={sw.xAxisPath()}
                disabled={isRunning()}
                onChange={(e) => sw.setXAxis(e.currentTarget.value as NumericSetupPath)}
              >
                <For each={sw.axes}>
                  {(axis) => (
                    <option value={axis.path}>
                      {axis.label} {axis.unit ? `(${axis.unit})` : ''}
                    </option>
                  )}
                </For>
              </select>
              <div class="sweep-range-row">
                <label class="sweep-range-cell">
                  <span>Min</span>
                  <input
                    id="sweepXMin"
                    type="number"
                    class="sweep-num-input"
                    min={draftXAxisMeta().min}
                    max={draftXAxisMeta().max}
                    step={draftXAxisMeta().step}
                    value={sw.xMin()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const raw = e.currentTarget.value.trim();
                      const v = raw === '' ? Number.NaN : Number(raw);
                      if (Number.isFinite(v)) sw.setXRange(v, sw.xMax());
                      e.currentTarget.value = String(sw.xMin());
                    }}
                    onBlur={(e) => {
                      e.currentTarget.value = String(sw.xMin());
                    }}
                  />
                </label>
                <label class="sweep-range-cell">
                  <span>Max</span>
                  <input
                    id="sweepXMax"
                    type="number"
                    class="sweep-num-input"
                    min={draftXAxisMeta().min}
                    max={draftXAxisMeta().max}
                    step={draftXAxisMeta().step}
                    value={sw.xMax()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const raw = e.currentTarget.value.trim();
                      const v = raw === '' ? Number.NaN : Number(raw);
                      if (Number.isFinite(v)) sw.setXRange(sw.xMin(), v);
                      e.currentTarget.value = String(sw.xMax());
                    }}
                    onBlur={(e) => {
                      e.currentTarget.value = String(sw.xMax());
                    }}
                  />
                </label>
              </div>
            </div>

            <div class="sweep-field">
              <label for="sweepAxisY">
                Y 调校轴 <span class="label-note">({draftYAxisMeta().unit || '数值'})</span>
              </label>
              <select
                id="sweepAxisY"
                class="sweep-select"
                value={sw.yAxisPath()}
                disabled={isRunning()}
                onChange={(e) => sw.setYAxis(e.currentTarget.value as NumericSetupPath)}
              >
                <For each={sw.axes}>
                  {(axis) => (
                    <option value={axis.path}>
                      {axis.label} {axis.unit ? `(${axis.unit})` : ''}
                    </option>
                  )}
                </For>
              </select>
              <div class="sweep-range-row">
                <label class="sweep-range-cell">
                  <span>Min</span>
                  <input
                    id="sweepYMin"
                    type="number"
                    class="sweep-num-input"
                    min={draftYAxisMeta().min}
                    max={draftYAxisMeta().max}
                    step={draftYAxisMeta().step}
                    value={sw.yMin()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const raw = e.currentTarget.value.trim();
                      const v = raw === '' ? Number.NaN : Number(raw);
                      if (Number.isFinite(v)) sw.setYRange(v, sw.yMax());
                      e.currentTarget.value = String(sw.yMin());
                    }}
                    onBlur={(e) => {
                      e.currentTarget.value = String(sw.yMin());
                    }}
                  />
                </label>
                <label class="sweep-range-cell">
                  <span>Max</span>
                  <input
                    id="sweepYMax"
                    type="number"
                    class="sweep-num-input"
                    min={draftYAxisMeta().min}
                    max={draftYAxisMeta().max}
                    step={draftYAxisMeta().step}
                    value={sw.yMax()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const raw = e.currentTarget.value.trim();
                      const v = raw === '' ? Number.NaN : Number(raw);
                      if (Number.isFinite(v)) sw.setYRange(sw.yMin(), v);
                      e.currentTarget.value = String(sw.yMax());
                    }}
                    onBlur={(e) => {
                      e.currentTarget.value = String(sw.yMax());
                    }}
                  />
                </label>
              </div>
            </div>

            <div class="sweep-field">
              <label for="sweepGridSize">网格分辨率</label>
              <select
                id="sweepGridSize"
                class="sweep-select"
                value={sw.gridSize()}
                disabled={isRunning()}
                onChange={(e) => sw.setGridSize(e.currentTarget.value as SweepGridPreset['id'])}
              >
                <For each={sw.gridPresets}>
                  {(g) => <option value={g.id}>{g.label}</option>}
                </For>
              </select>
            </div>

            <div class="sweep-field">
              <label for="sweepManeuver">独立测试工况（t = 0 非循环）</label>
              <select
                id="sweepManeuver"
                class="sweep-select"
                value={sw.maneuverId()}
                disabled={isRunning()}
                onChange={(e) => sw.setManeuver(e.currentTarget.value as SweepManeuverPresetId)}
              >
                <For each={sw.maneuverPresets}>
                  {(m) => (
                    <option value={m.id}>
                      {m.label} ({m.durationS.toFixed(1)}s)
                    </option>
                  )}
                </For>
              </select>
              <Show when={needsForwardSpeedWarning()}>
                <div id="sweepZeroSpeedNotice" class="sweep-speed-warning" role="note">
                  当前为静态台架或车速 &lt; 10 km/h，制动/转向扫掠将产生近零响应；请先切换至「试车场 / 赛道」并提高初速度，或改选路肩/脉冲工况。
                </div>
              </Show>
            </div>

            <div class="sweep-field">
              <label for="sweepMetric">热力图响应指标</label>
              <select
                id="sweepMetric"
                class="sweep-select"
                value={sw.metricId()}
                onChange={(e) => sw.setMetric(e.currentTarget.value as CarpetMetricId)}
              >
                <For each={sw.metrics}>
                  {(m) => (
                    <option value={m.id}>
                      {m.label} {m.unit ? `(${m.unit})` : ''}
                    </option>
                  )}
                </For>
              </select>
            </div>

            <div class="sweep-visual-row">
              <div class="pill-row-venue" role="group" aria-label="色带选择">
                {(['viridis', 'turbo'] as const).map((cm: CarpetColormapId) => (
                  <button
                    type="button"
                    class={sw.colormap() === cm ? 'chip is-active' : 'chip'}
                    aria-pressed={sw.colormap() === cm}
                    onClick={() => sw.setColormap(cm)}
                  >
                    {cm === 'viridis' ? 'Viridis' : 'Turbo'}
                  </button>
                ))}
              </div>
              <label class="mini-check">
                <input
                  type="checkbox"
                  checked={sw.showContours()}
                  onChange={(e) => sw.setShowContours(e.currentTarget.checked)}
                />
                <span>等高线</span>
              </label>
            </div>

            <div class="sweep-run-actions">
              <button
                type="button"
                id="btnSweepRun"
                class="btn btn-accent"
                disabled={isRunning()}
                onClick={() => void sw.startSweep()}
              >
                {isRunning() ? '扫掠中…' : '开始扫掠'}
              </button>
              <button
                type="button"
                id="btnSweepCancel"
                class="btn btn-ghost"
                disabled={!isRunning()}
                onClick={() => void sw.cancelSweep()}
              >
                取消
              </button>
            </div>

            <div id="sweepProgress" class="sweep-progress-box" role="status" aria-live="polite">
              <div class="sweep-progress-text">{statusText()}</div>
              <div class="sweep-progress-track">
                <i style={{ transform: `scaleX(${(progressPct() / 100).toFixed(4)})` }} />
              </div>
            </div>
          </div>

          {/* ==================== RIGHT CARPET PLOT AREA ==================== */}
          <div class="sweep-plot-area">
            <Show when={sw.stale() || sw.staleError()}>
              <div id="sweepStaleBanner" class="sweep-stale-banner" role="alert">
                <b>{sw.staleError() ? 'E_STALE_REVISION · 套用被拒绝' : '配置已变更 · 当前热力图已过期'}</b>
                <span>
                  {sw.staleError() ??
                    '实时车辆的 spec/setup/condition 已偏离扫掠基准，请重新运行扫掠后再套用格点（E_STALE_REVISION 保护生效）。'}
                </span>
              </div>
            </Show>

            <Show when={sw.lastError() && !sw.staleError()}>
              {(err) => (
                <div class="sweep-stale-banner" role="alert">
                  <b>扫掠错误</b>
                  <span>{err()}</span>
                </div>
              )}
            </Show>

            <div class="carpet-stage">
              <div class="carpet-canvas-wrap">
                <canvas
                  ref={canvasRef}
                  id="carpetPlotCanvas"
                  class="carpet-canvas"
                  aria-label="双参数调校响应曲面 WebGL2 等高线热力图，悬停读数，点击格点一键原子套用"
                />

                <Show when={sw.viewport()}>
                  {(vp) => (
                    <div class="carpet-axis-overlay" aria-hidden="true">
                      <For each={vp().yTicks}>
                        {(tick) => (
                          <span
                            class="carpet-y-tick"
                            style={{
                              top: `${vp().plotRect.y + (1 - tick.normPos) * vp().plotRect.height}px`,
                              width: `${Math.max(30, vp().plotRect.x - 6)}px`,
                            }}
                          >
                            {fmtNum(tick.value, plotYAxisMeta().precision)}
                          </span>
                        )}
                      </For>
                      <For each={vp().xTicks}>
                        {(tick) => (
                          <span
                            class="carpet-x-tick"
                            style={{
                              left: `${vp().plotRect.x + tick.normPos * vp().plotRect.width}px`,
                              top: `${vp().plotRect.y + vp().plotRect.height + 4}px`,
                            }}
                          >
                            {fmtNum(tick.value, plotXAxisMeta().precision)}
                          </span>
                        )}
                      </For>
                      <span class="carpet-axis-label-x">
                        {plotXAxisMeta().shortLabel} {plotXAxisMeta().unit ? `(${plotXAxisMeta().unit})` : ''}
                      </span>
                      <span class="carpet-axis-label-y">
                        {plotYAxisMeta().shortLabel} {plotYAxisMeta().unit ? `(${plotYAxisMeta().unit})` : ''}
                      </span>
                    </div>
                  )}
                </Show>
              </div>

              <div class="carpet-colorbar" aria-label="热力图色带标尺">
                <div class="carpet-colorbar-title">
                  {activeMetricMeta().shortLabel}
                  {activeMetricMeta().unit ? ` (${activeMetricMeta().unit})` : ''}
                </div>
                <div class="carpet-colorbar-body">
                  <div
                    class="carpet-colorbar-gradient"
                    style={{
                      background:
                        sw.viewport()?.colorbarCssGradient ??
                        buildColormapCssGradient(sw.colormap(), 'to top'),
                    }}
                  />
                  <div class="carpet-colorbar-ticks">
                    <span>{fmtNum(sw.viewport()?.valueMax, activeMetricMeta().precision)}</span>
                    <span>
                      {sw.viewport()
                        ? fmtNum(
                            (sw.viewport()!.valueMin + sw.viewport()!.valueMax) * 0.5,
                            activeMetricMeta().precision,
                          )
                        : '—'}
                    </span>
                    <span>{fmtNum(sw.viewport()?.valueMin, activeMetricMeta().precision)}</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Live hover readout strip */}
            <div id="sweepHoverReadout" class="sweep-hover-strip" role="status" aria-live="polite">
              <Show
                when={activeReadoutCell()}
                fallback={
                  <span class="osc-cursor-hint">
                    悬停热力图查看精确参数与 KPI 指标；点击任意已完成格点即可一键原子套用并逐位验证。
                  </span>
                }
              >
                {(cell) => (
                  <>
                    <span class="sweep-ro-coord">
                      [{cell().ix},{cell().iy}] {plotXAxisMeta().shortLabel}={fmtNum(cell().xValue, plotXAxisMeta().precision)}
                      {plotXAxisMeta().unit} · {plotYAxisMeta().shortLabel}={fmtNum(cell().yValue, plotYAxisMeta().precision)}
                      {plotYAxisMeta().unit}
                    </span>
                    <span class="sweep-ro-primary">
                      {activeMetricMeta().shortLabel}: <b>{fmtNum(cell().metricValue, activeMetricMeta().precision)}</b>{' '}
                      {activeMetricMeta().unit}
                    </span>
                    <span class="sweep-ro-kpis">
                      CPLV {fmtNum(cell().metrics.cplvN, 0)}N · Bottom {fmtNum(cell().metrics.bottomMs, 0)}ms ·
                      MinRH {fmtNum(cell().metrics.minRideHeightMm, 1)}mm · PeakLat {fmtNum(cell().metrics.peakLatG, 2)}G
                    </span>
                    <span class={cell().status === 'ok' ? 'st-badge is-pass' : 'st-badge is-fail'}>
                      {cell().status.toUpperCase()}
                    </span>
                  </>
                )}
              </Show>
            </div>

            {/* Selected cell & Apply status strip */}
            <div id="sweepApplyStatus" class="sweep-apply-strip">
              <div class="sweep-apply-info">
                <Show
                  when={sw.lastApplyResult()}
                  fallback={
                    <Show
                      when={sw.selectedCell()}
                      fallback={<span>未套用格点 · 点击热力图格点将原子写入两轴参数</span>}
                    >
                      {(sel) => (
                        <span>
                          已选中格点 ({sel().ix}, {sel().iy}) · {fmtNum(sel().xValue, plotXAxisMeta().precision)} /{' '}
                          {fmtNum(sel().yValue, plotYAxisMeta().precision)}
                        </span>
                      )}
                    </Show>
                  }
                >
                  {(res) => {
                    const resX = SWEEP_AXIS_BY_PATH[res().xPath];
                    const resY = SWEEP_AXIS_BY_PATH[res().yPath];
                    return (
                      <span>
                        <b class="sweep-apply-ok">已套用格点 ({res().ix}, {res().iy})</b> ·{' '}
                        {res().xPath.replace('setup.', '')}={fmtNum(res().xValue, resX?.precision ?? 2)},{' '}
                        {res().yPath.replace('setup.', '')}={fmtNum(res().yValue, resY?.precision ?? 2)} ·{' '}
                        {res().bitExact
                          ? '逐位一致 maxAbsDiff=0'
                          : res().crossBackend && res().withinTolerance
                            ? `跨引擎校验通过 (<1e-6) maxAbsDiff=${res().maxAbsDiff.toExponential(2)}`
                            : Number.isFinite(res().maxAbsDiff)
                              ? `maxAbsDiff=${res().maxAbsDiff.toExponential(2)}`
                              : '未返回校验指标'}
                      </span>
                    );
                  }}
                </Show>
              </div>
              <Show when={sw.isNativeBackend()}>
                <button
                  type="button"
                  id="btnSweepExportParquet"
                  class="btn btn-ghost"
                  disabled={isRunning() || sw.status() !== 'completed'}
                  title="将已完成扫参网格导出为 Apache Parquet（§8.6.2 冻结列定义）"
                  onClick={() => {
                    void sw.exportParquet().catch((err) => {
                      s.showToast(`导出 Parquet 失败：${err instanceof Error ? err.message : String(err)}`);
                    });
                  }}
                >
                  导出 .parquet
                </button>
              </Show>
              <button
                type="button"
                id="btnSweepApplyCell"
                class="btn btn-accent"
                disabled={
                  sw.applying() ||
                  isRunning() ||
                  sw.selectedCell() === null ||
                  sw.status() !== 'completed'
                }
                onClick={() => {
                  const sel = sw.selectedCell();
                  if (sel) void sw.applyCell(sel.ix, sel.iy);
                }}
              >
                {sw.applying() ? '套用中…' : '套用选中格点'}
              </button>
            </div>
          </div>
        </div>

        <div class="modal-foot">
          <span>
            {sw.isNativeBackend()
              ? '后台原生 Rust Rayon 多核并行扫掠（纯二进制流）· 前台 3D 视口零阻塞'
              : '后台 Web WASM Worker Pool 并行执行 · 前台 3D 视口零阻塞'}
          </span>
          <span>按 C 切换热力图 · 按 Esc 关闭</span>
        </div>
      </div>
    </div>
  );
}

export function SweepModal(props: SweepModalProps) {
  return (
    <Show when={props.store.carpetPlotOpen()}>
      <SweepModalInner store={props.store} />
    </Show>
  );
}
