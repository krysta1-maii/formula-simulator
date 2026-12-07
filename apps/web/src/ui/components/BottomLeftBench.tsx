import { For, Show, createEffect, createMemo, createSignal, onCleanup } from 'solid-js';
import {
  SUBSYSTEM_REGISTRY,
  type ChassisPreset,
  type Regime,
  type SetupV3,
  type SpecV3,
  type SubsystemId,
  type TireCompound,
} from '@fs01/protocol';
import {
  CONDITION_NUMERIC_RANGES,
  SETUP_NUMERIC_RANGES,
  SPEC_NUMERIC_RANGES,
  VALID_TIRE_COMPOUNDS,
} from '../../domain/persistence/defaults';
import { resolveRegimeSwitchPatch } from '../../domain/rules/condition-trim';
import {
  EXCITATION_DIMENSION_IDS,
  useExcitationTabs,
  usePhysicsEpisode,
  useSetupTabs,
  useWorkstation,
  type ExcitationDimensionId,
} from '../../domain/workstation';
import { FanCurveEditor } from './FanCurveEditor';
import { NumericScrubber } from './NumericScrubber';
import { SketchPlateViewer } from './SketchPlateViewer';

interface NumericFieldMeta {
  readonly label: string;
  readonly unit: string;
  readonly range: readonly [number, number];
  readonly step: number;
  readonly decimals: number;
}

const SPEC_FIELD_META: Readonly<Partial<Record<keyof SpecV3, NumericFieldMeta>>> = {
  wheelbase: { label: '轴距 L', unit: 'm', range: SPEC_NUMERIC_RANGES.wheelbase, step: 0.01, decimals: 2 },
  trackFront: { label: '前轮距 Tf', unit: 'm', range: SPEC_NUMERIC_RANGES.trackFront, step: 0.01, decimals: 2 },
  trackRear: { label: '后轮距 Tr', unit: 'm', range: SPEC_NUMERIC_RANGES.trackRear, step: 0.01, decimals: 2 },
  wheelRadius: { label: '车轮半径 R', unit: 'm', range: SPEC_NUMERIC_RANGES.wheelRadius, step: 0.005, decimals: 3 },
  tireWidthF: { label: '前胎宽 Wf', unit: 'm', range: SPEC_NUMERIC_RANGES.tireWidthF, step: 0.005, decimals: 3 },
  tireWidthR: { label: '后胎宽 Wr', unit: 'm', range: SPEC_NUMERIC_RANGES.tireWidthR, step: 0.005, decimals: 3 },
  dryMass: { label: '整备干重', unit: 'kg', range: SPEC_NUMERIC_RANGES.dryMass, step: 2, decimals: 0 },
  inertiaScale: { label: '转动惯量倍率', unit: '×', range: SPEC_NUMERIC_RANGES.inertiaScale, step: 0.02, decimals: 2 },
  maxDriveTorque: { label: '峰值驱动扭矩', unit: 'N·m', range: SPEC_NUMERIC_RANGES.maxDriveTorque, step: 50, decimals: 0 },
  maxBrakeTorque: { label: '峰值制动扭矩', unit: 'N·m', range: SPEC_NUMERIC_RANGES.maxBrakeTorque, step: 200, decimals: 0 },
  aeroRefClA: { label: '基准下压力 ClA', unit: 'm²', range: SPEC_NUMERIC_RANGES.aeroRefClA, step: 0.05, decimals: 2 },
  aeroRefCdA: { label: '基准风阻 CdA', unit: 'm²', range: SPEC_NUMERIC_RANGES.aeroRefCdA, step: 0.02, decimals: 2 },
};

const SETUP_FIELD_META: Readonly<Partial<Record<keyof SetupV3, NumericFieldMeta>>> = {
  fuelMass: { label: '载油量', unit: 'kg', range: SETUP_NUMERIC_RANGES.fuelMass, step: 1, decimals: 0 },
  frontWeightPct: { label: '前轴静态配重', unit: '%', range: SETUP_NUMERIC_RANGES.frontWeightPct, step: 0.1, decimals: 1 },
  cgHeight: { label: '质心高度 h_cg', unit: 'm', range: SETUP_NUMERIC_RANGES.cgHeight, step: 0.005, decimals: 3 },
  cgLateral: { label: '质心横向偏置', unit: 'm', range: SETUP_NUMERIC_RANGES.cgLateral, step: 0.005, decimals: 3 },
  wheelRateF: { label: '前轮心率 K_wf', unit: 'N/mm', range: SETUP_NUMERIC_RANGES.wheelRateF, step: 2, decimals: 0 },
  wheelRateR: { label: '后轮心率 K_wr', unit: 'N/mm', range: SETUP_NUMERIC_RANGES.wheelRateR, step: 2, decimals: 0 },
  dampingF: { label: '前阻尼比 ζ_f', unit: 'ζ', range: SETUP_NUMERIC_RANGES.dampingF, step: 0.01, decimals: 2 },
  dampingR: { label: '后阻尼比 ζ_r', unit: 'ζ', range: SETUP_NUMERIC_RANGES.dampingR, step: 0.01, decimals: 2 },
  arbFront: { label: '前防倾杆刚度', unit: '%', range: SETUP_NUMERIC_RANGES.arbFront, step: 1, decimals: 0 },
  arbRear: { label: '后防倾杆刚度', unit: '%', range: SETUP_NUMERIC_RANGES.arbRear, step: 1, decimals: 0 },
  rideHeightF: { label: '前静态车高', unit: 'mm', range: SETUP_NUMERIC_RANGES.rideHeightF, step: 1, decimals: 0 },
  rideHeightR: { label: '后静态车高', unit: 'mm', range: SETUP_NUMERIC_RANGES.rideHeightR, step: 1, decimals: 0 },
  bumpStopGapF: { label: '前限位间隙', unit: 'mm', range: SETUP_NUMERIC_RANGES.bumpStopGapF, step: 1, decimals: 0 },
  bumpStopGapR: { label: '后限位间隙', unit: 'mm', range: SETUP_NUMERIC_RANGES.bumpStopGapR, step: 1, decimals: 0 },
  brakeBias: { label: '前轴制动分配', unit: '%', range: SETUP_NUMERIC_RANGES.brakeBias, step: 0.5, decimals: 1 },
  aeroLevel: { label: '翼片下压力挡位', unit: '%', range: SETUP_NUMERIC_RANGES.aeroLevel, step: 1, decimals: 0 },
  aeroBalance: { label: '前气动平衡 CoP', unit: '%', range: SETUP_NUMERIC_RANGES.aeroBalance, step: 0.5, decimals: 1 },
};

const EXC_DIM_META: Readonly<Record<ExcitationDimensionId, { label: string; code: string; desc: string }>> = {
  road: { label: '路面高程 z(x)', code: 'E01', desc: '路肩凸包、锯齿与四轮垂向扫频' },
  grip: { label: '路面附着 μ(x)', code: 'E02', desc: '局部湿斑、μ-Split 非对称附着' },
  aero: { label: '气动扰动 Cl/CoP', code: 'E03', desc: '前车脏空气下压力骤降与侧风' },
  driver: { label: '车手操作', code: 'E04', desc: '制动、油门与方向盘阶跃曲线' },
};

const REGIME_LABELS: Readonly<Record<Regime, string>> = {
  static: '原地配平',
  cruise: '稳态巡航',
  corner: '稳态过弯',
};

const CHASSIS_LABELS: Readonly<Record<ChassisPreset, string>> = {
  modern: '2026 新规 F1',
  lightweight: '轻量化短轴 F1',
  custom: '自定义几何',
};

/**
 * Bottom-Left On-Demand `+` Tab Bench supporting `[车辆调校]` (70% `#FAF8F2` engineering
 * sketch plate + 30% square numeric scrubbers) and `[激励编排]` (embedded ConditionV3
 * baseline bar + 70% interactive fan-curve editor + 30% keypoint scrubbers).
 */
export function BottomLeftBench() {
  const store = useWorkstation();
  const episode = usePhysicsEpisode();
  const setupTabs = useSetupTabs();
  const excTabs = useExcitationTabs();

  const [addMenuOpen, setAddMenuOpen] = createSignal(false);
  const [saveOpen, setSaveOpen] = createSignal(false);
  const [presetNameDraft, setPresetNameDraft] = createSignal('');
  const [saveStorageError, setSaveStorageError] = createSignal<string | null>(null);
  const [onlyChanged, setOnlyChanged] = createSignal(false);
  let addWrapRef: HTMLDivElement | undefined;

  createEffect(() => {
    if (!addMenuOpen()) return;
    const onDown = (e: PointerEvent) => {
      if (addWrapRef && !addWrapRef.contains(e.target as Node)) {
        setAddMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    onCleanup(() => document.removeEventListener('pointerdown', onDown));
  });

  const isSetup = () => store.leftBenchMode() === 'setup';
  const activeSubMeta = createMemo(() => {
    const id = setupTabs.activeTab();
    return id ? SUBSYSTEM_REGISTRY[id] : null;
  });

  const modifiedSet = createMemo(() => new Set(setupTabs.modifiedSubsystems()));

  /* ---- 调校参数分组与「仅已改」过滤 ---- */
  const specFieldList = createMemo<readonly (keyof SpecV3)[]>(() => {
    const meta = activeSubMeta();
    if (!meta) return [];
    return meta.specFields.filter((field) => field === 'chassisPreset' || Boolean(SPEC_FIELD_META[field]));
  });
  const setupFieldList = createMemo<readonly (keyof SetupV3)[]>(() => {
    const meta = activeSubMeta();
    if (!meta) return [];
    return meta.setupFields.filter((field) => field === 'tireCompound' || Boolean(SETUP_FIELD_META[field]));
  });

  const isSpecFieldChanged = (field: keyof SpecV3): boolean =>
    setupTabs.spec()[field] !== setupTabs.baselineSpec()[field];
  const isSetupFieldChanged = (field: keyof SetupV3): boolean =>
    setupTabs.setup()[field] !== setupTabs.baselineSetup()[field];

  const visibleSpecFields = createMemo(() =>
    onlyChanged() ? specFieldList().filter(isSpecFieldChanged) : specFieldList(),
  );
  const visibleSetupFields = createMemo(() =>
    onlyChanged() ? setupFieldList().filter(isSetupFieldChanged) : setupFieldList(),
  );
  const changedSpecCount = createMemo(() => specFieldList().filter(isSpecFieldChanged).length);
  const changedSetupCount = createMemo(() => setupFieldList().filter(isSetupFieldChanged).length);
  const changedTotal = createMemo(() => changedSpecCount() + changedSetupCount());

  const renderSpecField = (field: keyof SpecV3) => {
    if (field === 'chassisPreset') {
      return (
        <div class="scrubber-row">
          <div class="scrubber-meta">
            <span class="scrubber-name">底盘规格模板</span>
            <span class="scrubber-delta">
              {setupTabs.spec().chassisPreset !== setupTabs.baselineSpec().chassisPreset ? '已改' : '—'}
            </span>
          </div>
          <select
            id="scrubber-chassisPreset"
            class="scrubber-select"
            disabled={isImportedReadonly()}
            value={setupTabs.spec().chassisPreset}
            onChange={(e) =>
              void setupTabs.updateSpecField('chassisPreset', e.currentTarget.value as ChassisPreset)}
          >
            <For each={['modern', 'lightweight', 'custom'] as ChassisPreset[]}>
              {(preset) => <option value={preset}>{CHASSIS_LABELS[preset]}</option>}
            </For>
          </select>
        </div>
      );
    }
    const fm = SPEC_FIELD_META[field];
    if (!fm) return null;
    return (
      <NumericScrubber
        id={`scrubber-${field}`}
        label={fm.label}
        value={setupTabs.spec()[field] as number}
        baseline={setupTabs.baselineSpec()[field] as number}
        min={fm.range[0]}
        max={fm.range[1]}
        step={fm.step}
        decimals={fm.decimals}
        unit={fm.unit}
        disabled={isImportedReadonly()}
        onChange={(v) => void setupTabs.updateSpecField(field, v as never)}
      />
    );
  };

  const renderSetupField = (field: keyof SetupV3) => {
    if (field === 'tireCompound') {
      return (
        <div class="scrubber-row">
          <div class="scrubber-meta">
            <span class="scrubber-name">轮胎配方 Compound</span>
            <span
              class={
                setupTabs.setup().tireCompound !== setupTabs.baselineSetup().tireCompound
                  ? 'scrubber-delta changed'
                  : 'scrubber-delta'
              }
            >
              {setupTabs.setup().tireCompound !== setupTabs.baselineSetup().tireCompound
                ? `← ${setupTabs.baselineSetup().tireCompound}`
                : '—'}
            </span>
          </div>
          <select
            id="scrubber-tireCompound"
            class="scrubber-select"
            disabled={isImportedReadonly()}
            value={setupTabs.setup().tireCompound}
            onChange={(e) =>
              void setupTabs.updateSetupField('tireCompound', e.currentTarget.value as TireCompound)}
          >
            <For each={Array.from(VALID_TIRE_COMPOUNDS)}>
              {(compound) => <option value={compound}>{compound}</option>}
            </For>
          </select>
        </div>
      );
    }
    const fm = SETUP_FIELD_META[field];
    if (!fm) return null;
    return (
      <NumericScrubber
        id={`scrubber-${field}`}
        label={fm.label}
        value={setupTabs.setup()[field] as number}
        baseline={setupTabs.baselineSetup()[field] as number}
        min={fm.range[0]}
        max={fm.range[1]}
        step={fm.step}
        decimals={fm.decimals}
        unit={fm.unit}
        disabled={isImportedReadonly()}
        onChange={(v) => void setupTabs.updateSetupField(field, v as never)}
      />
    );
  };

  const handleSavePresetSubmit = (e: Event) => {
    e.preventDefault();
    const trimmed = presetNameDraft().trim();
    if (!trimmed) return;
    const res = isSetup() ? setupTabs.savePreset(trimmed) : excTabs.savePreset(trimmed);
    if (res.persisted) {
      setSaveStorageError(null);
      setPresetNameDraft('');
      setSaveOpen(false);
    } else {
      // IO-04: Retain draft name & form so user can retry after freeing storage quota.
      setSaveStorageError('本地存储写入失败（配额不足或不可用），预设仅在本会话有效，请清理后重试');
    }
  };

  const cond = () => excTabs.condition();
  const isStaticRegime = () => cond().regime === 'static';
  const isImportedReadonly = () => episode.sourceKind() === 'imported-file';
  const showManualDirtyHint = () =>
    !isImportedReadonly() && !episode.autoSolve() && (episode.isDirty() || episode.status() === 'dirty');
  const activeParametric = () => excTabs.activeParametricExcitation();
  const hasAnyExcitation = () =>
    excTabs.openTabs().length > 0 || excTabs.isProgramActive() || activeParametric() !== null;

  return (
    <section id="bottomLeftBench" class="bottom-bench" aria-label="左下按需标签调校与激励编排工作台">
      {/* Top Bench Header: Mode Switch + Dynamic Tabs + [+] + Save Preset */}
      <div class="bench-header">
        <div class="mode-switch" role="tablist" aria-label="工作台模式切换">
          <button
            id="modeTuningBtn"
            type="button"
            role="tab"
            aria-selected={isSetup()}
            class={isSetup() ? 'mode-btn active' : 'mode-btn'}
            onClick={() => {
              store.setLeftBenchMode('setup');
              setAddMenuOpen(false);
            }}
          >
            车辆调校
          </button>
          <button
            id="modeExcitationBtn"
            type="button"
            role="tab"
            aria-selected={!isSetup()}
            class={!isSetup() ? 'mode-btn active' : 'mode-btn'}
            onClick={() => {
              store.setLeftBenchMode('excitation');
              setAddMenuOpen(false);
            }}
          >
            激励编排
          </button>
        </div>

        {/* Dynamic tab strip */}
        <div id="dynamicTabStrip" class="tab-strip" role="tablist">
          <Show
            when={isSetup()}
            fallback={
              <For each={excTabs.openTabs()}>
                {(dim) => (
                  <div
                    role="tab"
                    tabIndex={0}
                    data-exc-tab={dim}
                    aria-selected={excTabs.activeTab() === dim}
                    class={excTabs.activeTab() === dim ? 'dyn-tab active' : 'dyn-tab'}
                    onClick={() => excTabs.activateDimension(dim)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        excTabs.activateDimension(dim);
                      }
                    }}
                  >
                    <span class="tab-dot" />
                    <span>{EXC_DIM_META[dim].label}</span>
                    <button
                      type="button"
                      class="tab-close"
                      disabled={isImportedReadonly()}
                      title={
                        isImportedReadonly()
                          ? '文件回放只读模式已锁定，请先克隆或退出回放'
                          : `关闭并清空 ${EXC_DIM_META[dim].label}`
                      }
                      aria-label={`关闭 ${EXC_DIM_META[dim].label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        excTabs.closeDimension(dim);
                      }}
                    >
                      ×
                    </button>
                  </div>
                )}
              </For>
            }
          >
            <For each={setupTabs.openTabs()}>
              {(subId) => {
                const meta = SUBSYSTEM_REGISTRY[subId];
                return (
                  <div
                    role="tab"
                    tabIndex={0}
                    data-setup-tab={subId}
                    aria-selected={setupTabs.activeTab() === subId}
                    class={setupTabs.activeTab() === subId ? 'dyn-tab active' : 'dyn-tab'}
                    onClick={() => setupTabs.activateTab(subId)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setupTabs.activateTab(subId);
                      }
                    }}
                  >
                    <Show when={modifiedSet().has(subId)}>
                      <span class="tab-dot" title="相对原厂基线已修改" />
                    </Show>
                    <span>{meta.shortLabelZh}</span>
                    <button
                      type="button"
                      class="tab-close"
                      disabled={isImportedReadonly()}
                      title={
                        isImportedReadonly()
                          ? '文件回放只读模式已锁定，请先克隆或退出回放'
                          : `关闭并将 ${meta.labelZh} 复位至基线`
                      }
                      aria-label={`关闭 ${meta.labelZh}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        void setupTabs.closeTab(subId);
                      }}
                    >
                      ×
                    </button>
                  </div>
                );
              }}
            </For>
          </Show>
        </div>

        {/* [+] Add Tab Dropdown */}
        <div ref={addWrapRef} class="add-tab-wrap">
          <button
            id="btnAddTab"
            type="button"
            class="add-tab-btn"
            disabled={isImportedReadonly()}
            aria-expanded={addMenuOpen()}
            title={
              isImportedReadonly()
                ? '文件回放只读模式已锁定，请先克隆或退出回放'
                : isSetup()
                  ? '按需添加调校部件标签页'
                  : '按需添加激励维度标签页'
            }
            onClick={() => {
              if (!isImportedReadonly()) setAddMenuOpen((v) => !v);
            }}
          >
            ＋
          </button>
          <Show when={addMenuOpen()}>
            <div id="addTabMenu" class="add-menu" role="menu">
              <Show
                when={isSetup()}
                fallback={
                  <For each={EXCITATION_DIMENSION_IDS}>
                    {(dim) => {
                      const opened = () => excTabs.openTabs().includes(dim);
                      return (
                        <button
                          type="button"
                          role="menuitem"
                          data-add-exc={dim}
                          class={opened() ? 'add-menu-item opened' : 'add-menu-item'}
                          onClick={() => {
                            excTabs.openDimension(dim);
                            setAddMenuOpen(false);
                          }}
                        >
                          <span>{EXC_DIM_META[dim].label}</span>
                          <span class="add-menu-code">{EXC_DIM_META[dim].code}</span>
                        </button>
                      );
                    }}
                  </For>
                }
              >
                <For each={setupTabs.availableSubsystems}>
                  {(sub) => {
                    const opened = () => setupTabs.openTabs().includes(sub.id);
                    return (
                      <button
                        type="button"
                        role="menuitem"
                        data-add-subsystem={sub.id}
                        class={opened() ? 'add-menu-item opened' : 'add-menu-item'}
                        onClick={() => {
                          setupTabs.openTab(sub.id);
                          setAddMenuOpen(false);
                        }}
                      >
                        <span>{sub.labelZh}</span>
                        <span class="add-menu-code">{sub.code}</span>
                      </button>
                    );
                  }}
                </For>
              </Show>
            </div>
          </Show>
        </div>

        <Show when={!isSetup()}>
          <button
            id="btnClearExcitation"
            type="button"
            class="save-preset-btn clear-exc-btn"
            disabled={isImportedReadonly() || !hasAnyExcitation()}
            title={
              isImportedReadonly()
                ? '文件回放只读模式已锁定，请先克隆或退出回放'
                : '清空全部激励维度并退回稳态配平 (T=0)'
            }
            onClick={() => void excTabs.clearProgram()}
          >
            清空激励
          </button>
        </Show>

        <button
          id="btnSavePreset"
          type="button"
          class="save-preset-btn"
          onClick={() => {
            setSaveStorageError(null);
            setPresetNameDraft(isSetup() ? '自定义调校' : '自定义激励');
            setSaveOpen((v) => !v);
          }}
        >
          保存预设
        </button>
      </div>

      {/* Inline non-blocking Save Preset bar */}
      <Show when={saveOpen()}>
        <form class="save-preset-inline" onSubmit={handleSavePresetSubmit}>
          <span class="mono" style={{ 'font-size': '10px', color: 'var(--amber)' }}>
            {isSetup() ? '保存调校预设' : '保存激励预设'}
          </span>
          <input
            id="savePresetNameInput"
            type="text"
            class="save-preset-input"
            placeholder="输入预设名称…"
            value={presetNameDraft()}
            onInput={(e) => {
              setPresetNameDraft(e.currentTarget.value);
              if (saveStorageError()) setSaveStorageError(null);
            }}
          />
          <button type="submit" class="btn-primary-sq">
            {saveStorageError() ? '重试保存' : '确认'}
          </button>
          <button
            type="button"
            class="reset-sub-btn"
            onClick={() => {
              setSaveStorageError(null);
              setSaveOpen(false);
            }}
          >
            取消
          </button>
        </form>
        <Show when={saveStorageError()}>
          {(err) => (
            <div id="savePresetError" class="save-preset-error mono" role="alert">
              ⚠ {err()}
            </div>
          )}
        </Show>
      </Show>

      {/* Read-only Imported File Notice Banner */}
      <Show when={isImportedReadonly()}>
        <div id="importedReadonlyBanner" class="bench-status-banner readonly" role="status">
          <span class="mono">
            文件回放 (只读)：{episode.importedFileName() ?? '.fs01replay'} · 参数与激励编辑已锁定，请先克隆或退出回放
          </span>
          <div class="bench-status-actions">
            <button
              type="button"
              class="ttb-ctx-action primary"
              onClick={() => void episode.cloneImportedToEditable()}
            >
              克隆为当前调校
            </button>
            <button
              type="button"
              class="ttb-ctx-action"
              onClick={() => void episode.exitImportedFile()}
            >
              退出回放
            </button>
          </div>
        </div>
      </Show>

      {/* Manual-Mode Pending Re-solve Sync Hint */}
      <Show when={showManualDirtyHint()}>
        <div id="benchDirtyBanner" class="bench-status-banner dirty" role="status">
          <span class="mono">待重算：手动模式下参数/激励改动尚未提交至轨迹</span>
          <div class="bench-status-actions">
            <button
              id="btnBenchSolveNow"
              type="button"
              class="ttb-ctx-action primary"
              onClick={() => void episode.solveNow({ resetCursor: false, autoPlay: false })}
            >
              ↻ 立即重算
            </button>
          </div>
        </div>
      </Show>

      {/* ==================== MODE A: VEHICLE TUNING BENCH ==================== */}
      <Show when={isSetup()}>
        <Show
          when={activeSubMeta()}
          fallback={
            <div class="bench-empty">
              <div class="bench-empty-title">当前处于原厂基准状态 · 点击上方 3D 部件或「＋」按需展开调校</div>
              <div class="bench-empty-sub">
                关闭任意子系统标签即刻回退至原厂基线，避免参数墙干扰核心判断。
              </div>
              <div class="bench-empty-chips">
                <For each={['frontTorsion', 'aeroWings', 'rideAndBumpStop', 'brakesAndTires'] as SubsystemId[]}>
                  {(subId) => (
                    <button
                      type="button"
                      class="act-btn"
                      onClick={() => setupTabs.openTab(subId)}
                    >
                      ＋ {SUBSYSTEM_REGISTRY[subId].labelZh}
                    </button>
                  )}
                </For>
              </div>
            </div>
          }
        >
          {(meta) => {
            const plate = () => setupTabs.getSketchPlate(meta().id);
            const state = () => setupTabs.getSketchState(meta().id);
            return (
              <div id="tuningBody" class="bench-body">
                <SketchPlateViewer
                  plate={plate()}
                  playbackState={state()}
                  onVideoError={(reason) => setupTabs.reportSketchVideoError(meta().id, reason)}
                />

                <div class="scrubber-pane">
                  <div class="scrubber-pane-head">
                    <span id="scrubberGroupTitle">
                      {meta().shortLabelZh}
                      <span class="scrubber-pane-sub"> · 拖拽微调</span>
                    </span>
                    <div class="scrubber-pane-actions">
                      <button
                        id="btnOnlyChanged"
                        type="button"
                        class={onlyChanged() ? 'filter-chip on' : 'filter-chip'}
                        aria-pressed={onlyChanged()}
                        title="只显示相对原厂基线已修改的参数"
                        onClick={() => setOnlyChanged((v) => !v)}
                      >
                        仅已改{changedTotal() > 0 ? ` ${changedTotal()}` : ''}
                      </button>
                      <button
                        id="btnResetSub"
                        type="button"
                        class="reset-sub-btn"
                        disabled={isImportedReadonly()}
                        onClick={() => void setupTabs.resetSubsystem(meta().id)}
                      >
                        恢复默认
                      </button>
                    </div>
                  </div>

                  <div id="scrubberList" class="scrubber-list">
                    <Show when={visibleSpecFields().length > 0}>
                      <section class="scrubber-section">
                        <header class="scrubber-section-head">
                          <span class="scrubber-section-title">整车规格</span>
                          <span class="scrubber-section-count mono">
                            {changedSpecCount() > 0 ? `已改 ${changedSpecCount()} / ` : ''}
                            {specFieldList().length} 项
                          </span>
                        </header>
                        <For each={visibleSpecFields()}>{(field) => renderSpecField(field)}</For>
                      </section>
                    </Show>

                    <Show when={visibleSetupFields().length > 0}>
                      <section class="scrubber-section">
                        <header class="scrubber-section-head">
                          <span class="scrubber-section-title">调校参数</span>
                          <span class="scrubber-section-count mono">
                            {changedSetupCount() > 0 ? `已改 ${changedSetupCount()} / ` : ''}
                            {setupFieldList().length} 项
                          </span>
                        </header>
                        <For each={visibleSetupFields()}>{(field) => renderSetupField(field)}</For>
                      </section>
                    </Show>

                    <Show
                      when={
                        onlyChanged()
                        && visibleSpecFields().length === 0
                        && visibleSetupFields().length === 0
                      }
                    >
                      <div class="scrubber-empty">
                        该子系统全部参数处于原厂基线 · 关闭「仅已改」可查看全部
                      </div>
                    </Show>
                  </div>
                </div>
              </div>
            );
          }}
        </Show>
      </Show>

      {/* ==================== MODE B: EXCITATION PROGRAM BENCH ==================== */}
      <Show when={!isSetup()}>
        <div id="excitationWrap" class="excitation-wrap">
          {/* Compact Embedded Initial Steady-State Condition Baseline Bar */}
          <div id="condBaselineBar" class="cond-baseline-bar">
            <span class="cond-tag">初始稳态工况</span>

            <label class="cond-item">
              <span>v0</span>
              <input
                id="condSpeedInput"
                type="number"
                class="cond-num"
                min={CONDITION_NUMERIC_RANGES.speedKph[0]}
                max={CONDITION_NUMERIC_RANGES.speedKph[1]}
                step={10}
                disabled={isStaticRegime() || isImportedReadonly()}
                aria-disabled={isStaticRegime() || isImportedReadonly()}
                title={
                  isStaticRegime()
                    ? '原地配平模式下有效初速恒为 0 km/h（切换至稳态巡航或稳态过弯以设置初速）'
                    : undefined
                }
                value={isStaticRegime() ? 0 : Math.round(cond().speedKph)}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  if (Number.isFinite(v)) {
                    void excTabs.updateCondition({
                      speedKph: v,
                      regime: v <= 0.5 ? 'static' : cond().regime === 'static' ? 'cruise' : cond().regime,
                      ...(v <= 0.5 ? { speedHold: false } : {}),
                    });
                  }
                }}
              />
              <span>km/h</span>
            </label>

            <label class="cond-item">
              <span>配平</span>
              <select
                id="condTrimSelect"
                class="cond-select"
                disabled={isImportedReadonly()}
                value={cond().regime}
                onChange={(e) => {
                  const nextRegime = e.currentTarget.value as Regime;
                  const patch = resolveRegimeSwitchPatch(nextRegime, cond());
                  void excTabs.updateCondition({ ...patch, venue: 'rig' });
                }}
              >
                <For each={['static', 'cruise', 'corner'] as Regime[]}>
                  {(r) => <option value={r}>{REGIME_LABELS[r]}</option>}
                </For>
              </select>
            </label>

            <label class="cond-item">
              <span>μ0</span>
              <input
                id="condGripInput"
                type="number"
                class="cond-num"
                style={{ width: '54px' }}
                disabled={isImportedReadonly()}
                min={CONDITION_NUMERIC_RANGES.surfaceGrip[0]}
                max={CONDITION_NUMERIC_RANGES.surfaceGrip[1]}
                step={0.05}
                value={cond().surfaceGrip.toFixed(2)}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  if (Number.isFinite(v)) void excTabs.updateCondition({ surfaceGrip: v });
                }}
              />
            </label>

            <span class="cond-sep" aria-hidden="true" />

            <label class="cond-item">
              <span>坡度</span>
              <input
                id="condSlopeInput"
                type="number"
                class="cond-num"
                style={{ width: '52px' }}
                disabled={isImportedReadonly()}
                min={CONDITION_NUMERIC_RANGES.slope[0]}
                max={CONDITION_NUMERIC_RANGES.slope[1]}
                step={0.5}
                value={cond().slope.toFixed(1)}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  if (Number.isFinite(v)) void excTabs.updateCondition({ slope: v });
                }}
              />
              <span>°</span>
            </label>

            <label class="cond-item">
              <span>倾角</span>
              <input
                id="condBankInput"
                type="number"
                class="cond-num"
                style={{ width: '52px' }}
                disabled={isImportedReadonly()}
                min={CONDITION_NUMERIC_RANGES.bank[0]}
                max={CONDITION_NUMERIC_RANGES.bank[1]}
                step={0.5}
                value={cond().bank.toFixed(1)}
                onChange={(e) => {
                  const v = Number(e.currentTarget.value);
                  if (Number.isFinite(v)) void excTabs.updateCondition({ bank: v });
                }}
              />
              <span>°</span>
            </label>

            <button
              id="condSpeedHoldBtn"
              type="button"
              disabled={isStaticRegime() || isImportedReadonly()}
              aria-disabled={isStaticRegime() || isImportedReadonly()}
              title={isStaticRegime() ? '原地配平模式下巡航定速控制器已禁用' : undefined}
              class={!isStaticRegime() && cond().speedHold ? 'cond-chip on' : 'cond-chip'}
              onClick={() => void excTabs.updateCondition({ speedHold: !cond().speedHold })}
            >
              定速 {!isStaticRegime() && cond().speedHold ? '开' : '关'}
            </button>

            <div class="seg-selector" style={{ 'margin-left': 'auto' }}>
              <button
                type="button"
                disabled={isImportedReadonly()}
                class={excTabs.program().domain === 'distance_x' ? 'seg-btn active' : 'seg-btn'}
                onClick={() => excTabs.setDomain('distance_x')}
              >
                位置域(m)
              </button>
              <button
                type="button"
                disabled={isImportedReadonly()}
                class={excTabs.program().domain === 'time_t' ? 'seg-btn active' : 'seg-btn'}
                onClick={() => excTabs.setDomain('time_t')}
              >
                时间域(s)
              </button>
            </div>
          </div>

          <Show when={activeParametric()}>
            {(summary) => (
              <div id="parametricExcitationBanner" class="bench-status-banner parametric" role="status">
                <span class="mono">
                  当前激活参数化激励：{summary().label}（{summary().detail}）· 添加任意曲线维度或点「清空激励」切回曲线编排
                </span>
              </div>
            )}
          </Show>

          <Show
            when={excTabs.activeTab()}
            fallback={
              <div class="bench-empty">
                <div class="bench-empty-title">
                  {activeParametric()
                    ? `参数化激励「${activeParametric()!.label}」运行中 · 点击下方维度即可切回自定义曲线编排`
                    : '尚未启用激励维度 · 点击「＋」添加路面 / 附着 / 气动 / 车手曲线'}
                </div>
                <div class="bench-empty-chips">
                  <For each={EXCITATION_DIMENSION_IDS}>
                    {(dim) => (
                      <button
                        type="button"
                        class="act-btn"
                        disabled={isImportedReadonly()}
                        onClick={() => excTabs.openDimension(dim)}
                      >
                        ＋ {EXC_DIM_META[dim].label}
                      </button>
                    )}
                  </For>
                </div>
              </div>
            }
          >
            {(dim) => <FanCurveEditor dimension={dim()} />}
          </Show>
        </div>
      </Show>
    </section>
  );
}
