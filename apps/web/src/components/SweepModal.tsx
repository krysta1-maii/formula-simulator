import { For, Show, createEffect, onCleanup, onMount } from 'solid-js';
import type { NumericSetupPath } from '@fs01/protocol';
import type { CarpetColormapId, CarpetMetricId } from '@fs01/oscilloscope';
import type { SweepGridPreset, SweepManeuverPresetId } from '../sweep/catalog';
import type { WorkbenchStore } from '../stores/workbench';

export interface SweepModalProps {
  store: WorkbenchStore;
}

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
  let closeBtnRef: HTMLButtonElement | undefined;

  onMount(() => {
    const cleanups: Array<() => void> = [];
    if (canvasRef) {
      cleanups.push(sw.mountCanvas(canvasRef));
    }
    queueMicrotask(() => closeBtnRef?.focus());
    onCleanup(() => {
      for (const fn of cleanups) fn();
    });
  });

  createEffect(() => {
    if (s.carpetPlotOpen()) {
      queueMicrotask(() => closeBtnRef?.focus());
    }
  });

  const xAxisMeta = () => sw.axes.find((a) => a.path === sw.xAxisPath()) ?? sw.axes[0]!;
  const yAxisMeta = () => sw.axes.find((a) => a.path === sw.yAxisPath()) ?? sw.axes[1]!;
  const activeMetricMeta = () => sw.metrics.find((m) => m.id === sw.metricId()) ?? sw.metrics[0]!;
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
      <div class="modal-card sweep-modal-card">
        <div class="modal-head sweep-modal-head">
          <div>
            <div class="modal-kicker">R4-3 · DUAL-PARAMETER SETUP CARPET PLOT · 17 AXES</div>
            <h2 id="sweepModalTitle">双参数调校响应曲面（Setup Carpet Plot）</h2>
          </div>
          <div class="sweep-head-actions">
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
                X 调校轴 <span class="label-note">({xAxisMeta().unit || '数值'})</span>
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
                    min={xAxisMeta().min}
                    max={xAxisMeta().max}
                    step={xAxisMeta().step}
                    value={sw.xMin()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const v = Number(e.currentTarget.value);
                      if (Number.isFinite(v)) sw.setXRange(v, sw.xMax());
                    }}
                  />
                </label>
                <label class="sweep-range-cell">
                  <span>Max</span>
                  <input
                    id="sweepXMax"
                    type="number"
                    class="sweep-num-input"
                    min={xAxisMeta().min}
                    max={xAxisMeta().max}
                    step={xAxisMeta().step}
                    value={sw.xMax()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const v = Number(e.currentTarget.value);
                      if (Number.isFinite(v)) sw.setXRange(sw.xMin(), v);
                    }}
                  />
                </label>
              </div>
            </div>

            <div class="sweep-field">
              <label for="sweepAxisY">
                Y 调校轴 <span class="label-note">({yAxisMeta().unit || '数值'})</span>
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
                    min={yAxisMeta().min}
                    max={yAxisMeta().max}
                    step={yAxisMeta().step}
                    value={sw.yMin()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const v = Number(e.currentTarget.value);
                      if (Number.isFinite(v)) sw.setYRange(v, sw.yMax());
                    }}
                  />
                </label>
                <label class="sweep-range-cell">
                  <span>Max</span>
                  <input
                    id="sweepYMax"
                    type="number"
                    class="sweep-num-input"
                    min={yAxisMeta().min}
                    max={yAxisMeta().max}
                    step={yAxisMeta().step}
                    value={sw.yMax()}
                    disabled={isRunning()}
                    onChange={(e) => {
                      const v = Number(e.currentTarget.value);
                      if (Number.isFinite(v)) sw.setYRange(sw.yMin(), v);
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
                            {fmtNum(tick.value, yAxisMeta().precision)}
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
                            {fmtNum(tick.value, xAxisMeta().precision)}
                          </span>
                        )}
                      </For>
                      <span class="carpet-axis-label-x">
                        {xAxisMeta().shortLabel} {xAxisMeta().unit ? `(${xAxisMeta().unit})` : ''}
                      </span>
                      <span class="carpet-axis-label-y">
                        {yAxisMeta().shortLabel} {yAxisMeta().unit ? `(${yAxisMeta().unit})` : ''}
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
                        'linear-gradient(to top, #440154, #21918c, #fde725)',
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
                      [{cell().ix},{cell().iy}] {xAxisMeta().shortLabel}={fmtNum(cell().xValue, xAxisMeta().precision)}
                      {xAxisMeta().unit} · {yAxisMeta().shortLabel}={fmtNum(cell().yValue, yAxisMeta().precision)}
                      {yAxisMeta().unit}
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
                          已选中格点 ({sel().ix}, {sel().iy}) · {fmtNum(sel().xValue, xAxisMeta().precision)} /{' '}
                          {fmtNum(sel().yValue, yAxisMeta().precision)}
                        </span>
                      )}
                    </Show>
                  }
                >
                  {(res) => (
                    <span>
                      <b class="sweep-apply-ok">已套用格点 ({res().ix}, {res().iy})</b> ·{' '}
                      {res().xPath.replace('setup.', '')}={fmtNum(res().xValue, xAxisMeta().precision)},{' '}
                      {res().yPath.replace('setup.', '')}={fmtNum(res().yValue, yAxisMeta().precision)} ·{' '}
                      {res().bitExact ? '逐位一致 maxAbsDiff=0' : `maxAbsDiff=${res().maxAbsDiff.toExponential(2)}`}
                    </span>
                  )}
                </Show>
              </div>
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
          <span>后台 Web WASM Worker Pool 并行执行 · 前台 3D 视口零阻塞</span>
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
