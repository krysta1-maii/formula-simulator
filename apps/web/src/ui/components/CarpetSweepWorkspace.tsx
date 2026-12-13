import { For, Show, createMemo, onCleanup, onMount } from 'solid-js';
import type { NumericSetupPath } from '@fs01/protocol';
import type { CarpetCellStatus, CarpetColormapId, CarpetMetricId } from '../../domain/ports/viewport';
import {
  SWEEP_MANEUVER_BY_ID,
  type SweepGridPreset,
  type SweepManeuverPresetId,
} from '../../domain/sweep/catalog';
import type { SelectedSweepCellKey } from '../../domain/sweep/controller';
import { needsSweepForwardSpeedWarning } from '../../domain/rules';
import { usePhysics, useSweep, useWorkstation } from '../../domain/workstation';
import {
  commitNumericInputElement,
  formatPlainNumericValue,
  handleNumericInputElementKeyDown,
  type NumericInputElementLike,
} from '../hooks/numeric-input-sync';
import { LoadingSpinner } from './LoadingSpinner';

const VIRIDIS_STOPS: readonly (readonly [number, number, number])[] = Object.freeze([
  [68, 1, 84],
  [72, 36, 117],
  [65, 68, 135],
  [53, 95, 141],
  [42, 120, 142],
  [33, 145, 140],
  [34, 168, 132],
  [68, 191, 112],
  [122, 209, 81],
  [189, 223, 38],
  [253, 231, 37],
]);

const TURBO_STOPS: readonly (readonly [number, number, number])[] = Object.freeze([
  [48, 18, 59],
  [70, 62, 159],
  [62, 123, 235],
  [30, 181, 227],
  [46, 219, 163],
  [125, 242, 87],
  [206, 234, 50],
  [251, 186, 55],
  [247, 112, 29],
  [209, 47, 6],
  [122, 4, 3],
]);

function buildColormapCssGradient(colormap: CarpetColormapId, direction = 'to right'): string {
  const stops = colormap === 'turbo' ? TURBO_STOPS : VIRIDIS_STOPS;
  const last = stops.length - 1;
  const entries = stops.map(([r, g, b], idx) => `rgb(${r}, ${g}, ${b}) ${Math.round((idx / last) * 100)}%`);
  return `linear-gradient(${direction}, ${entries.join(', ')})`;
}

function fmtNum(val: number | null | undefined, digits = 2): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs >= 1000) return String(Math.round(val));
  return val.toFixed(digits);
}

export function isFailedSweepCellStatus(status: CarpetCellStatus | undefined): boolean {
  return status !== undefined && status !== 'ok';
}

export function describeSweepCellStatus(status: CarpetCellStatus | undefined): {
  readonly badge: string;
  readonly detail: string;
} | null {
  switch (status) {
    case 'trim':
      return {
        badge: '配平失败',
        detail: '该参数组合无法完成稳态配平或超出可行域，禁止应用到实验台',
      };
    case 'numerics':
      return {
        badge: '数值发散',
        detail: '该参数组合仿真出现数值发散或非有限状态，禁止应用到实验台',
      };
    case 'invalid':
      return {
        badge: '参数不可行',
        detail: '该参数组合违反物理几何或可行域约束，禁止应用到实验台',
      };
    case 'cancelled':
      return {
        badge: '已取消',
        detail: '该格点在扫掠完成前被取消，无法应用到实验台',
      };
    case 'pending':
      return {
        badge: '未计算',
        detail: '该格点尚未完成计算，无法应用到实验台',
      };
    case 'internal':
      return {
        badge: '内部异常',
        detail: '该格点求解触发内部异常，禁止应用到实验台',
      };
    default:
      return null;
  }
}

export function commitSweepRangeInput(
  input: NumericInputElementLike,
  currentValue: number | (() => number),
  apply: (next: number) => void,
): boolean {
  const getValue = typeof currentValue === 'function' ? currentValue : () => currentValue;
  return commitNumericInputElement({
    input,
    getValue,
    apply,
    formatValue: formatPlainNumericValue,
  });
}

export function handleSweepRangeKeyDown(
  e: KeyboardEvent & { currentTarget: NumericInputElementLike },
  currentValue: number | (() => number),
  apply?: (next: number) => void,
): void {
  const getValue = typeof currentValue === 'function' ? currentValue : () => currentValue;
  handleNumericInputElementKeyDown(e, {
    getValue,
    ...(apply ? { apply } : {}),
    formatValue: formatPlainNumericValue,
  });
}

export function CarpetSweepWorkspace() {
  const store = useWorkstation();
  const physics = usePhysics();
  const sw = useSweep();
  let canvasRef: HTMLCanvasElement | undefined;
  let unmounted = false;

  onCleanup(() => {
    unmounted = true;
  });

  onMount(() => {
    if (!canvasRef) return;
    const dispose = sw.mountCanvas(canvasRef);
    onCleanup(dispose);
  });

  const returnToRig = () => {
    if (store.transitionWorkspaceMode) {
      store.transitionWorkspaceMode('rig');
    } else {
      store.setWorkspaceMode('rig');
    }
  };

  const handleApplyCell = async (ix: number, iy: number, runId?: string) => {
    const applied = runId !== undefined
      ? await sw.applyCell(ix, iy, runId)
      : await sw.applyCell(ix, iy);
    if (applied && !unmounted) {
      returnToRig();
    }
  };

  const isRunning = () => sw.status() === 'running';

  const xAxisMeta = createMemo(
    () => sw.axesCatalog.find((a) => a.path === sw.xAxisPath()) ?? sw.axesCatalog[0]!,
  );
  const yAxisMeta = createMemo(
    () => sw.axesCatalog.find((a) => a.path === sw.yAxisPath()) ?? sw.axesCatalog[1]!,
  );

  const completedMeta = createMemo(() => {
    if (typeof sw.completedMeta === 'function') {
      return sw.completedMeta();
    }
    const req = typeof sw.getCompletedRequest === 'function' ? sw.getCompletedRequest() : null;
    if (!req) return null;
    return {
      runId: req.runId,
      xPath: req.axes[0].path,
      yPath: req.axes[1].path,
    };
  });

  const stageXAxisMeta = createMemo(() => {
    if (isRunning()) return xAxisMeta();
    const path = completedMeta()?.xPath;
    if (!path) return xAxisMeta();
    return sw.axesCatalog.find((a) => a.path === path) ?? xAxisMeta();
  });
  const stageYAxisMeta = createMemo(() => {
    if (isRunning()) return yAxisMeta();
    const path = completedMeta()?.yPath;
    if (!path) return yAxisMeta();
    return sw.axesCatalog.find((a) => a.path === path) ?? yAxisMeta();
  });

  const activeMetricMeta = createMemo(
    () => sw.metricCatalog[sw.metricId()] ?? sw.metricCatalog.cplvN,
  );
  const activeManeuverMeta = createMemo(() => SWEEP_MANEUVER_BY_ID[sw.maneuverId()]);
  const showSpeedWarning = createMemo(() =>
    needsSweepForwardSpeedWarning(activeManeuverMeta(), physics.boundary()),
  );
  const isImportedReadonly = () =>
    typeof store.sourceMode === 'function'
      ? store.sourceMode() === 'imported-readonly'
      : physics.sourceKind() === 'imported-file';

  const selectedCellKey = createMemo<SelectedSweepCellKey | null>(() => {
    const sel = sw.selectedCell();
    if (!sel) return null;
    if (isRunning() && !sw.applyingCell()) return null;
    if (typeof sel.runId === 'string') {
      const meta = completedMeta();
      if (!meta || sel.runId !== meta.runId) return null;
    }
    return sel;
  });

  const selectedCellInfo = createMemo(() => {
    const sel = selectedCellKey();
    if (!sel) return null;
    return typeof sel.runId === 'string'
      ? sw.getCellInfo(sel.ix, sel.iy, sel.runId)
      : sw.getCellInfo(sel.ix, sel.iy);
  });

  const activeCell = createMemo(() => {
    if (isRunning()) return null;
    return sw.hoverCell() ?? selectedCellInfo();
  });

  const progressPct = () => {
    const tot = sw.totalCells();
    if (tot <= 0) return 0;
    return Math.min(100, Math.max(0, (sw.completedCells() / tot) * 100));
  };

  const parquetSupported = () =>
    (typeof store.capabilities === 'function' ? Boolean(store.capabilities().nativeParquetExport) : false)
    && Boolean(sw.hasNativeParquetExport);

  const statusText = () => {
    switch (sw.status()) {
      case 'running':
        return `计算中 ${sw.completedCells()} / ${sw.totalCells()} (${progressPct().toFixed(0)}%)`;
      case 'completed':
        return `完成 ${sw.completedCells()} / ${sw.totalCells()} · ${sw.elapsedMs().toFixed(0)} ms${sw.stale() ? ' · 已过期' : ''}`;
      case 'cancelled':
        return `已取消 (${sw.completedCells()} / ${sw.totalCells()})`;
      case 'error':
        return sw.errorMessage() ? `异常：${sw.errorMessage()}` : '执行异常';
      default:
        return sw.hasNativeSweep
          ? '就绪 · 点击「开始扫掠」'
          : '未连接原生扫掠宿主（需 Tauri 桌面端或本地开发桥接）';
    }
  };

  return (
    <section id="carpetSweepWorkspace" class="heatmap-workspace" aria-label="双参扫掠热力图室">
      <div class="hm-sidebar">
        <div class="hm-title">
          <span>双参扫掠热力图室 · Carpet Sweep</span>
          <Show when={sw.hasNativeSweep}>
            <span class="mono" style={{ 'font-size': '9.5px', color: 'var(--emerald)' }}>
              rayon
            </span>
          </Show>
        </div>

        <div class="hm-field">
          <div class="hm-label">
            <span>X 调校轴</span>
            <span class="mono">{xAxisMeta().unit || '数值'}</span>
          </div>
          <select
            id="sweepAxisX"
            class="scrubber-select"
            value={sw.xAxisPath()}
            disabled={isRunning()}
            onChange={(e) => sw.setXAxis(e.currentTarget.value as NumericSetupPath)}
          >
            <For each={sw.axesCatalog}>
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
              min={xAxisMeta().min}
              max={xAxisMeta().max}
              step={xAxisMeta().step}
              value={sw.xMin()}
              disabled={isRunning()}
              onChange={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.xMin, (v) => sw.setXRange(v, sw.xMax()));
              }}
              onBlur={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.xMin, (v) => sw.setXRange(v, sw.xMax()));
              }}
              onKeyDown={(e) => {
                handleSweepRangeKeyDown(e, sw.xMin, (v) => sw.setXRange(v, sw.xMax()));
              }}
            />
            <input
              id="sweepXMax"
              type="number"
              class="hm-num-input"
              aria-label="X 轴最大值"
              min={xAxisMeta().min}
              max={xAxisMeta().max}
              step={xAxisMeta().step}
              value={sw.xMax()}
              disabled={isRunning()}
              onChange={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.xMax, (v) => sw.setXRange(sw.xMin(), v));
              }}
              onBlur={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.xMax, (v) => sw.setXRange(sw.xMin(), v));
              }}
              onKeyDown={(e) => {
                handleSweepRangeKeyDown(e, sw.xMax, (v) => sw.setXRange(sw.xMin(), v));
              }}
            />
          </div>
        </div>

        <div class="hm-field">
          <div class="hm-label">
            <span>Y 调校轴</span>
            <span class="mono">{yAxisMeta().unit || '数值'}</span>
          </div>
          <select
            id="sweepAxisY"
            class="scrubber-select"
            value={sw.yAxisPath()}
            disabled={isRunning()}
            onChange={(e) => sw.setYAxis(e.currentTarget.value as NumericSetupPath)}
          >
            <For each={sw.axesCatalog}>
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
              min={yAxisMeta().min}
              max={yAxisMeta().max}
              step={yAxisMeta().step}
              value={sw.yMin()}
              disabled={isRunning()}
              onChange={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.yMin, (v) => sw.setYRange(v, sw.yMax()));
              }}
              onBlur={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.yMin, (v) => sw.setYRange(v, sw.yMax()));
              }}
              onKeyDown={(e) => {
                handleSweepRangeKeyDown(e, sw.yMin, (v) => sw.setYRange(v, sw.yMax()));
              }}
            />
            <input
              id="sweepYMax"
              type="number"
              class="hm-num-input"
              aria-label="Y 轴最大值"
              min={yAxisMeta().min}
              max={yAxisMeta().max}
              step={yAxisMeta().step}
              value={sw.yMax()}
              disabled={isRunning()}
              onChange={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.yMax, (v) => sw.setYRange(sw.yMin(), v));
              }}
              onBlur={(e) => {
                commitSweepRangeInput(e.currentTarget, sw.yMax, (v) => sw.setYRange(sw.yMin(), v));
              }}
              onKeyDown={(e) => {
                handleSweepRangeKeyDown(e, sw.yMax, (v) => sw.setYRange(sw.yMin(), v));
              }}
            />
          </div>
        </div>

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
            提示：当前初始车速为 0 km/h，机动扫掠将使用预设初速覆盖，或先在激励编排栏设定初速。
          </div>
        </Show>

        <div class="hm-field">
          <div class="hm-label">
            <span>网格密度</span>
            <span class="mono">{sw.gridPresetId()}</span>
          </div>
          <div class="seg-selector">
            <For each={sw.gridPresets}>
              {(preset: SweepGridPreset) => (
                <button
                  type="button"
                  style={{ flex: 1 }}
                  class={sw.gridPresetId() === preset.id ? 'seg-btn active' : 'seg-btn'}
                  disabled={isRunning()}
                  onClick={() => sw.setGridSize(preset.id)}
                >
                  {preset.label}
                </button>
              )}
            </For>
          </div>
        </div>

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
            <For each={sw.metricIds}>
              {(id) => {
                const m = sw.metricCatalog[id];
                return <option value={id}>{m.label}</option>;
              }}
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

        <div class="kv-cell" style={{ border: '1px solid var(--border)' }}>
          <div class="kv-k">状态 · Epoch #{physics.episodeEpoch()}</div>
          <div class="kv-v" id="sweepStatusText">
            <Show when={isRunning()}>
              <span class="fs01-inline-busy" data-sweep-running-spinner="true">
                <LoadingSpinner size="xs" tone="amber" />
              </span>
            </Show>
            <span>{statusText()}</span>
          </div>
          <div class="hm-progress" style={{ 'margin-top': '5px' }}>
            <div class="hm-progress-fill" style={{ width: `${progressPct().toFixed(1)}%` }} />
          </div>
        </div>

        <Show when={!sw.hasNativeSweep}>
          <div id="sweepHostUnavailableHint" class="hm-warn">
            当前宿主未挂载原生多核 Rayon 扫掠引擎。请使用 Tauri 桌面客户端，或在本地开发态构建 fs01-parity-cli 后刷新页面。
          </div>
        </Show>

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
              disabled={!sw.hasNativeSweep || sw.applyingCell()}
              aria-disabled={!sw.hasNativeSweep || sw.applyingCell() ? 'true' : undefined}
              title={
                !sw.hasNativeSweep
                  ? '双参网格扫掠需原生桌面端（Tauri）或本地开发扫掠桥接宿主'
                  : sw.applyingCell()
                    ? '正在套用所选格点，完成后方可启动新一轮扫掠'
                    : '启动原生多核 Rayon 双参网格扫掠'
              }
              onClick={() => {
                if (sw.hasNativeSweep && !sw.applyingCell()) void sw.startSweep();
              }}
            >
              ▶ 开始扫掠
            </button>
          </Show>
          <button
            id="btnSweepExportParquet"
            type="button"
            class="act-btn mono"
            disabled={!parquetSupported() || !sw.hasResult() || sw.exportingParquet() || sw.status() !== 'completed'}
            aria-disabled={
              !parquetSupported() || !sw.hasResult() || sw.exportingParquet() || sw.status() !== 'completed'
                ? 'true'
                : undefined
            }
            title={
              !parquetSupported()
                ? 'Parquet 列式导出仅在原生桌面端（Tauri）宿主可用'
                : !sw.hasResult() || sw.status() !== 'completed'
                  ? '请先完成一次双参扫掠后再导出 Parquet'
                  : '导出当前扫掠网格为 Apache Parquet 列式归档'
            }
            onClick={() => void sw.exportParquet()}
          >
            {sw.exportingParquet() ? '导出中…' : 'Parquet'}
          </button>
        </div>

        <button
          id="btnBackToRig"
          type="button"
          class="act-btn"
          style={{ 'margin-top': 'auto', 'justify-content': 'center' }}
          onClick={() => returnToRig()}
        >
          ← 返回台架主工作区
        </button>
      </div>

      <div class="hm-stage">
        <div class="hm-stage-head">
          <span id="sweepStageTitle" style={{ 'font-weight': 600 }}>
            {stageXAxisMeta().label} × {stageYAxisMeta().label} · {activeMetricMeta().label}
          </span>
          <Show when={selectedCellInfo()}>
            {(cell) => {
              const failedInfo = () => describeSweepCellStatus(cell().status);
              const isFailed = () => isFailedSweepCellStatus(cell().status);
              const isDisabled = () => isRunning() || sw.applyingCell() || isImportedReadonly() || isFailed();
              const applyTitle = () => {
                if (isRunning()) {
                  return '扫掠运行中，无法应用上一轮格点';
                }
                if (isImportedReadonly()) {
                  return '文件回放只读模式已锁定，请先克隆或退出回放后再应用格参数';
                }
                const info = failedInfo();
                if (info) {
                  return `${info.badge}：${info.detail}`;
                }
                return undefined;
              };
              return (
                <button
                  id="btnSweepApplyCell"
                  type="button"
                  class="btn-primary-sq"
                  data-cell-status={cell().status ?? 'ok'}
                  disabled={isDisabled()}
                  aria-disabled={isDisabled() ? 'true' : undefined}
                  title={applyTitle()}
                  onClick={() => {
                    const sel = selectedCellKey();
                    if (!sel || isDisabled()) return;
                    void handleApplyCell(
                      cell().ix,
                      cell().iy,
                      typeof sel.runId === 'string' ? sel.runId : undefined,
                    );
                  }}
                >
                  <Show when={sw.applyingCell()}>
                    <span class="fs01-inline-busy" data-sweep-applying-spinner="true">
                      <LoadingSpinner size="xs" tone="amber" />
                    </span>
                  </Show>
                  {sw.applyingCell()
                    ? '应用中…'
                    : isFailed()
                      ? `不可应用 · ${failedInfo()?.badge ?? '失败格点'}`
                      : `应用该格 (${fmtNum(cell().xValue, stageXAxisMeta().precision)}, ${fmtNum(cell().yValue, stageYAxisMeta().precision)})`}
                </button>
              );
            }}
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
              {(cell) => {
                const failedInfo = () => describeSweepCellStatus(cell().status);
                const isFailed = () => isFailedSweepCellStatus(cell().status);
                return (
                  <span
                    id="sweepActiveCellReadout"
                    data-cell-status={cell().status ?? 'ok'}
                    title={failedInfo()?.detail}
                  >
                    X={fmtNum(cell().xValue, stageXAxisMeta().precision)} {stageXAxisMeta().unit} · Y=
                    {fmtNum(cell().yValue, stageYAxisMeta().precision)} {stageYAxisMeta().unit} →{' '}
                    <Show
                      when={!isFailed()}
                      fallback={
                        <>
                          <b style={{ color: 'var(--crimson)' }}>
                            不可行/失败 ({failedInfo()?.badge ?? cell().status})
                          </b>
                          <span
                            class="hm-cell-status-badge"
                            data-cell-status={cell().status}
                            title={failedInfo()?.detail}
                            style={{
                              color: 'var(--crimson)',
                              background: 'var(--crimson-dim)',
                              border: '1px solid var(--crimson-border)',
                              padding: '1px 5px',
                              'border-radius': 'var(--radius)',
                              'margin-left': '6px',
                              'font-weight': 600,
                            }}
                          >
                            ⚠ {failedInfo()?.badge ?? cell().status}
                          </span>
                        </>
                      }
                    >
                      <b style={{ color: 'var(--amber)' }}>
                        {fmtNum(cell().value, activeMetricMeta().precision)} {activeMetricMeta().unit}
                      </b>
                    </Show>
                  </span>
                );
              }}
            </Show>
          </div>
          <div style={{ display: 'flex', 'align-items': 'center', gap: '8px' }}>
            <span>{fmtNum(sw.viewport()?.minVal, activeMetricMeta().precision)}</span>
            <div
              class="hm-colorbar"
              style={{ background: buildColormapCssGradient(sw.colormap(), 'to right') }}
            />
            <span>{fmtNum(sw.viewport()?.maxVal, activeMetricMeta().precision)}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
