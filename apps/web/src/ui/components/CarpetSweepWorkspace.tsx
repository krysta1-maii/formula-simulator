import { For, Show, onCleanup, onMount } from 'solid-js';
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
} from '../../domain/sweep/catalog';
import { needsSweepForwardSpeedWarning } from '../../domain/rules';
import { useExcitationTabs, useWorkstation } from '../../domain/workstation';

function fmtNum(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 1000) return String(Math.round(val));
  return val.toFixed(digits);
}

/**
 * Peer Dual-Parameter 2D Carpet Heatmap Sweep Workspace (Option A matte charcoal)
 * reusing the existing `SweepController` & `CarpetPlotRenderer`.
 */
export function CarpetSweepWorkspace() {
  const store = useWorkstation();
  const exc = useExcitationTabs();
  const sw = store.sweep;
  let canvasRef: HTMLCanvasElement | undefined;

  onMount(() => {
    if (!canvasRef) return;
    const dispose = sw.mountCanvas(canvasRef);
    onCleanup(dispose);
  });

  const draftXAxisMeta = () => sw.axes.find((a) => a.path === sw.xAxisPath()) ?? sw.axes[0]!;
  const draftYAxisMeta = () => sw.axes.find((a) => a.path === sw.yAxisPath()) ?? sw.axes[1]!;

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
  const showSpeedWarning = () => needsSweepForwardSpeedWarning(activeManeuverMeta(), exc.condition());
  const isRunning = () => sw.status() === 'running';
  const activeCell = () => sw.hoveredCell() ?? sw.selectedCell();

  const progressPct = () => {
    const tot = sw.totalCells();
    if (tot <= 0) return 0;
    return Math.min(100, Math.max(0, (sw.completedCells() / tot) * 100));
  };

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
    <section id="carpetSweepWorkspace" class="heatmap-workspace" aria-label="双参扫掠热力图室">
      {/* Left Config Sidebar */}
      <div class="hm-sidebar">
        <div class="hm-title">
          <span>双参扫掠热力图室 · Carpet Sweep</span>
          <Show when={sw.isNativeBackend()}>
            <span class="mono" style={{ 'font-size': '9.5px', color: 'var(--emerald)' }}>
              rayon
            </span>
          </Show>
        </div>

        {/* X Axis */}
        <div class="hm-field">
          <div class="hm-label">
            <span>X 调校轴</span>
            <span class="mono">{draftXAxisMeta().unit || '数值'}</span>
          </div>
          <select
            id="sweepAxisX"
            class="scrubber-select"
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
          <div class="hm-range-row">
            <input
              id="sweepXMin"
              type="number"
              class="hm-num-input"
              aria-label="X 轴最小值"
              min={draftXAxisMeta().min}
              max={draftXAxisMeta().max}
              step={draftXAxisMeta().step}
              value={sw.xMin()}
              disabled={isRunning()}
              onChange={(e) => {
                const v = Number(e.currentTarget.value);
                if (Number.isFinite(v)) sw.setXRange(v, sw.xMax());
              }}
            />
            <input
              id="sweepXMax"
              type="number"
              class="hm-num-input"
              aria-label="X 轴最大值"
              min={draftXAxisMeta().min}
              max={draftXAxisMeta().max}
              step={draftXAxisMeta().step}
              value={sw.xMax()}
              disabled={isRunning()}
              onChange={(e) => {
                const v = Number(e.currentTarget.value);
                if (Number.isFinite(v)) sw.setXRange(sw.xMin(), v);
              }}
            />
          </div>
        </div>

        {/* Y Axis */}
        <div class="hm-field">
          <div class="hm-label">
            <span>Y 调校轴</span>
            <span class="mono">{draftYAxisMeta().unit || '数值'}</span>
          </div>
          <select
            id="sweepAxisY"
            class="scrubber-select"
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
          <div class="hm-range-row">
            <input
              id="sweepYMin"
              type="number"
              class="hm-num-input"
              aria-label="Y 轴最小值"
              min={draftYAxisMeta().min}
              max={draftYAxisMeta().max}
              step={draftYAxisMeta().step}
              value={sw.yMin()}
              disabled={isRunning()}
              onChange={(e) => {
                const v = Number(e.currentTarget.value);
                if (Number.isFinite(v)) sw.setYRange(v, sw.yMax());
              }}
            />
            <input
              id="sweepYMax"
              type="number"
              class="hm-num-input"
              aria-label="Y 轴最大值"
              min={draftYAxisMeta().min}
              max={draftYAxisMeta().max}
              step={draftYAxisMeta().step}
              value={sw.yMax()}
              disabled={isRunning()}
              onChange={(e) => {
                const v = Number(e.currentTarget.value);
                if (Number.isFinite(v)) sw.setYRange(sw.yMin(), v);
              }}
            />
          </div>
        </div>

        {/* Maneuver & Grid */}
        <div class="hm-field">
          <div class="hm-label">
            <span>扫掠实验工况</span>
          </div>
          <select
            id="sweepManeuver"
            class="scrubber-select"
            value={sw.maneuverId()}
            disabled={isRunning()}
            onChange={(e) => sw.setManeuver(e.currentTarget.value as SweepManeuverPresetId)}
          >
            <For each={sw.maneuverPresets}>
              {(m) => <option value={m.id}>{m.label}</option>}
            </For>
          </select>
        </div>

        <Show when={showSpeedWarning()}>
          <div class="hm-warn">
            提示：当前初始车速为 0 km/h，建议先在激励编排栏设定初速后再执行机动扫掠。
          </div>
        </Show>

        <div class="hm-field">
          <div class="hm-label">
            <span>网格密度</span>
            <span class="mono">{sw.gridSize()}</span>
          </div>
          <div class="seg-selector">
            <For each={sw.gridPresets}>
              {(preset: SweepGridPreset) => (
                <button
                  type="button"
                  style={{ flex: 1 }}
                  class={sw.gridSize() === preset.id ? 'seg-btn active' : 'seg-btn'}
                  disabled={isRunning()}
                  onClick={() => sw.setGridSize(preset.id)}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>
        </div>

        {/* Metric & Colormap */}
        <div class="hm-field">
          <div class="hm-label">
            <span>目标响应指标</span>
            <span class="mono">{activeMetricMeta().unit}</span>
          </div>
          <select
            id="sweepMetric"
            class="scrubber-select"
            value={sw.metricId()}
            onChange={(e) => sw.setMetric(e.currentTarget.value as CarpetMetricId)}
          >
            <For each={sw.metrics}>
              {(m) => <option value={m.id}>{m.label}</option>}
            </For>
          </select>
        </div>

        <div class="hm-field">
          <div class="hm-label">
            <span>色带映射</span>
          </div>
          <div class="seg-selector">
            <For each={['viridis', 'turbo'] as CarpetColormapId[]}>
              {(cm) => (
                <button
                  type="button"
                  style={{ flex: 1 }}
                  class={sw.colormap() === cm ? 'seg-btn active' : 'seg-btn'}
                  onClick={() => sw.setColormap(cm)}
                >
                  {cm}
                </button>
              )}
            </For>
          </div>
        </div>

        {/* Status & Progress */}
        <div class="kv-cell" style={{ border: '1px solid var(--border)' }}>
          <div class="kv-k">状态 · 修订 {store.revisions().geometryRevision}/{store.revisions().setupRevision}</div>
          <div class="kv-v" id="sweepStatusText">{statusText()}</div>
          <div class="hm-progress" style={{ 'margin-top': '5px' }}>
            <div class="hm-progress-fill" style={{ width: `${progressPct().toFixed(1)}%` }} />
          </div>
        </div>

        {/* Action buttons */}
        <div style={{ display: 'flex', gap: '6px' }}>
          <Show
            when={!isRunning()}
            fallback={
              <button
                id="btnSweepCancel"
                type="button"
                class="act-btn fail"
                style={{ flex: 1, 'justify-content': 'center' }}
                onClick={() => void sw.cancelSweep()}
              >
                取消扫掠
              </button>
            }
          >
            <button
              id="btnSweepStart"
              type="button"
              class="btn-primary-sq"
              style={{ flex: 1 }}
              onClick={() => void sw.startSweep()}
            >
              ▶ 开始扫掠
            </button>
          </Show>
          <button
            id="btnSweepExportParquet"
            type="button"
            class="act-btn mono"
            disabled={sw.status() !== 'completed' || !sw.getCompletedResult()}
            onClick={() => void sw.exportParquet()}
          >
            Parquet
          </button>
        </div>

        <button
          id="btnBackToRig"
          type="button"
          class="act-btn"
          style={{ 'margin-top': 'auto', 'justify-content': 'center' }}
          onClick={() => store.setWorkspaceMode('rig')}
        >
          ← 返回台架主工作区
        </button>
      </div>

      {/* Right Stage: Carpet Heatmap Canvas */}
      <div class="hm-stage">
        <div class="hm-stage-head">
          <span style={{ 'font-weight': 600 }}>
            {plotXAxisMeta().label} × {plotYAxisMeta().label} · {activeMetricMeta().label}
          </span>
          <Show when={sw.selectedCell()}>
            {(cell) => (
              <button
                id="btnSweepApplyCell"
                type="button"
                class="btn-primary-sq"
                disabled={sw.applying()}
                onClick={() => void sw.applyCell(cell().ix, cell().iy)}
              >
                {sw.applying()
                  ? '应用中…'
                  : `应用该格 (${fmtNum(cell().xValue, 1)}, ${fmtNum(cell().yValue, 1)})`}
              </button>
            )}
          </Show>
        </div>

        <div class="hm-canvas-wrap">
          <canvas ref={canvasRef} id="carpetHeatmapCanvas" />
        </div>

        <div class="hm-stage-foot">
          <div>
            <Show
              when={activeCell()}
              fallback={<span>悬停或点击热力图网格查看参数组合与指标值</span>}
            >
              {(cell) => (
                <span>
                  X={fmtNum(cell().xValue, 2)} {plotXAxisMeta().unit} · Y={fmtNum(cell().yValue, 2)}{' '}
                  {plotYAxisMeta().unit} →{' '}
                  <b style={{ color: 'var(--amber)' }}>
                    {fmtNum(cell().metricValue, 2)} {activeMetricMeta().unit}
                  </b>
                </span>
              )}
            </Show>
          </div>
          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
            <span>{fmtNum(sw.viewport()?.valueMin)}</span>
            <div
              class="hm-colorbar"
              style={{ background: buildColormapCssGradient(sw.colormap()) }}
            />
            <span>{fmtNum(sw.viewport()?.valueMax)}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
